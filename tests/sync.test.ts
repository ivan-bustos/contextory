import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConfig, initialize } from '../src/config/index.js';
import type { ContextoryConfig } from '../src/config/index.js';
import { available, sourceIdentityKey } from '../src/core/model.js';
import type { NormalizedTicket, SourceIdentity } from '../src/core/model.js';
import { conceptPath, validateBundle } from '../src/export/okf.js';
import { exportNormalizedSnapshot } from '../src/export/snapshot.js';
import { RunStateStore } from '../src/state/index.js';
import { FixtureSyncSource, readSyncStatus, requestPause, runSync, SyncSourceError } from '../src/sync/index.js';
import type { SyncSource } from '../src/sync/index.js';
import { edge, fixture, snapshotAt, ticket } from './normalized-fixture.js';

async function directory(run: (root: string, config: ContextoryConfig) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-sync-')));
  const config = createConfig({ connector: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', project: 'DEMO', output: 'knowledge' });
  initialize(config, undefined, root);
  try { await run(root, config); } finally { rmSync(root, { recursive: true, force: true }); }
}
class Source implements SyncSource {
  readonly id = 'jira-cloud'; readonly instance = 'sample-cloud';
  tickets: NormalizedTicket[]; readonly reads: string[] = []; readonly pages: number[] = [];
  readonly failures = new Set<string>(); partial = false;
  constructor(tickets = [ticket('1'), ticket('2'), ticket('3')]) { this.tickets = tickets; }
  async discover(request: Parameters<SyncSource['discover']>[0]): ReturnType<SyncSource['discover']> {
    request.signal?.throwIfAborted(); const start = request.pageCursor ? Number(request.pageCursor.slice(7)) : 0;
    this.pages.push(request.pageSize); const items = this.tickets.slice(start, start + request.pageSize);
    return { items: items.map(item => ({ identity: item.identity, ...('value' in item.displayKey ? { sourceKey: item.displayKey.value } : {}), ...('value' in item.updatedAt ? { sourceUpdatedAt: item.updatedAt.value } : {}) })), nextCursor: start + items.length < this.tickets.length ? `cursor-${start + items.length}` : null, complete: !this.partial, discoveryMode: 'full' };
  }
  async read(identity: SourceIdentity): Promise<NormalizedTicket> {
    this.reads.push(identity.immutableId);
    if (this.failures.has(identity.immutableId)) throw new Error('secret source payload and Authorization: Bearer private-token-value');
    const found = this.tickets.find(item => sourceIdentityKey(item.identity) === sourceIdentityKey(identity));
    if (!found) throw new SyncSourceError('retrieval-failed', false);
    return structuredClone(found);
  }
}
function state(root: string, config: ContextoryConfig) {
  const store = RunStateStore.open({ root, config }); try { return store.snapshot(); } finally { store.close(); }
}
function generated(root: string, config: ContextoryConfig, item: NormalizedTicket): string { return readFileSync(join(root, config.output.generated, conceptPath(item.identity)), 'utf8'); }

test('bounded pages/resume preserve completed work, aggregate navigation, and local cross-batch relationships', () => directory(async (root, config) => {
  const tickets = fixture(); const source = new Source(tickets);
  const first = await runSync({ root, config, source, limits: { batchSize: 1 } });
  assert.equal(first.status, 'incomplete'); assert.equal(first.processed, 1); assert.equal(first.counts.current, 1);
  assert.match(generated(root, config, tickets[0]!), /resolution: external/);
  const second = await runSync({ root, config, source, mode: 'resume', limits: { batchSize: 1 } });
  assert.equal(second.status, 'complete'); assert.deepEqual(source.reads, ['10001', '10002']); assert.equal(second.counts.current, 2);
  assert.match(generated(root, config, tickets[0]!), /resolution: local/);
  const index = readFileSync(join(root, config.output.generated, 'index.md'), 'utf8'); assert.match(index, /sources\//);
  const third = await runSync({ root, config, source, mode: 'resume' });
  assert.equal(third.processed, 0); assert.deepEqual(source.reads, ['10001', '10002']);
  const checkpoint = readFileSync(join(root, '.contextory/state/checkpoint.json'), 'utf8');
  assert.doesNotMatch(checkpoint, /Preserve this original comment|Keep the imported requirement|secret source payload/);
}));

test('repetitions, max-ticket, and batch size are independent hard item bounds', () => directory(async (root, config) => {
  const source = new Source(Array.from({ length: 7 }, (_, index) => ticket(String(index))));
  const first = await runSync({ root, config, source, limits: { batchSize: 2, repetitions: 3, maxTickets: 3 } });
  assert.equal(first.processed, 3); assert.equal(source.reads.length, 3); assert.deepEqual(source.pages, [2, 1]); assert.equal(first.status, 'incomplete');
  const second = await runSync({ root, config, source, mode: 'resume', limits: { batchSize: 2, repetitions: 1, maxTickets: 7 } });
  assert.equal(second.processed, 2); assert.equal(second.counts.current, 5);
  const final = await runSync({ root, config, source, mode: 'resume', limits: { repetitions: 4 } }); assert.equal(final.status, 'complete');
}));

test('per-item failures retain successful siblings and exhaust bounded retries across resumes and scans', () => directory(async (root, config) => {
  const source = new Source(); source.failures.add('1'); const seen: string[] = [];
  const options = { root, config, source, retry: { maxAttempts: 2, delaySeconds: 0 }, onProgress: (value: unknown) => seen.push(JSON.stringify(value)) };
  const first = await runSync(options); assert.equal(first.counts.current, 2); assert.equal(first.counts.failed, 1);
  const second = await runSync({ ...options, mode: 'resume' }); assert.equal(second.processed, 1);
  const exhausted = await runSync({ ...options, mode: 'resume' }); assert.equal(exhausted.processed, 0);
  await runSync(options); assert.equal(source.reads.filter(id => id === '1').length, 2);
  assert.doesNotMatch(seen.join('\n'), /private-token|DEMO-|Requirement|sample-cloud|example.atlassian|knowledge/);
  source.failures.clear();
  const retry = await runSync({ ...options, mode: 'resume', retryFailed: true }); assert.equal(retry.status, 'complete'); assert.equal(retry.processed, 1);
}));

test('failed changed refresh preserves prior successful snapshot and navigation', () => directory(async (root, config) => {
  const source = new Source(fixture()); await runSync({ root, config, source });
  const original = generated(root, config, source.tickets[0]!); const prior = state(root, config).records[0]!.lastSuccessful;
  source.tickets[0] = { ...source.tickets[0]!, title: available('New source title'), updatedAt: available('2026-10-10T00:00:00Z') };
  source.failures.add(source.tickets[0]!.identity.immutableId);
  const result = await runSync({ root, config, source });
  assert.equal(result.counts.failed, 1); assert.equal(generated(root, config, source.tickets[0]!), original);
  assert.deepEqual(state(root, config).records[0]!.lastSuccessful, prior);
}));

test('timestamp-only refresh preserves source bytes and updates verified metadata without stale export', () => directory(async (root, config) => {
  const source = new Source([ticket('1')]); await runSync({ root, config, source });
  const before = generated(root, config, source.tickets[0]!);
  source.tickets[0] = { ...source.tickets[0]!, updatedAt: available('2026-10-12T00:00:00Z') };
  const result = await runSync({ root, config, source }); assert.equal(result.status, 'complete'); assert.equal(generated(root, config, source.tickets[0]!), before);
  assert.equal(state(root, config).records[0]!.lastSuccessful!.sourceUpdatedAt, '2026-10-12T00:00:00Z');
}));

test('pause during an active lease is durable, status read-only, and resume clears it', () => directory(async (root, config) => {
  const source = new Source(); let paused = false;
  const result = await runSync({ root, config, source, onProgress: value => {
    if (!paused && value.counts.current === 1) { paused = true; const snapshot = requestPause({ root, config }); assert.equal(snapshot.status, 'paused'); assert.equal(snapshot.reason, 'paused'); }
  } });
  assert.equal(result.status, 'paused'); assert.equal(result.processed, 1); assert.equal(readSyncStatus({ root, config }).status, 'paused');
  assert.equal((await runSync({ root, config, source })).processed, 0);
  const resumed = await runSync({ root, config, source, mode: 'resume' }); assert.equal(resumed.status, 'complete'); assert.equal(source.reads.length, 3);
}));

test('abort stops a noncooperative read without losing the durable queue', () => directory(async (root, config) => {
  const source = new Source(); const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20);
  const blocked: SyncSource = { id: source.id, instance: source.instance, discover: request => source.discover(request), read: async () => new Promise<NormalizedTicket>(() => {}) };
  const result = await runSync({ root, config, source: blocked, signal: controller.signal }); clearTimeout(timer);
  assert.equal(result.status, 'paused'); assert.equal(result.counts.failed, 1); assert.equal(result.counts.pending, 2);
  const resumed = await runSync({ root, config, source, mode: 'resume' }); assert.equal(resumed.status, 'complete');
}));

test('elapsed time is checked after synchronous output even when promise microtasks starve timers', () => directory(async (root, config) => {
  const source = new Source(); let waited = false;
  const result = await runSync({ root, config, source, limits: { maxDurationSeconds: 1 }, outputFault: point => {
    if (!waited && point === 'after-cleanup') { waited = true; const end = performance.now() + 1100; while (performance.now() < end) { /* Simulate a blocking filesystem flush. */ } }
  } });
  assert.equal(result.reason, 'time-limit'); assert.equal(result.processed, 1); assert.equal(result.counts.current, 1);
}));

test('legacy snapshot output hydrates safely across bounded runs before any replacement', () => directory(async (root, config) => {
  const tickets = fixture(); exportNormalizedSnapshot(tickets, { root, config, exportedAt: snapshotAt, snapshotAt });
  const firstBytes = generated(root, config, tickets[0]!); const source = new Source(tickets);
  source.tickets[0] = { ...source.tickets[0]!, title: available('Updated source after legacy export') };
  const first = await runSync({ root, config, source, limits: { batchSize: 1 } }); assert.equal(first.status, 'incomplete');
  assert.equal(generated(root, config, tickets[0]!), firstBytes);
  const second = await runSync({ root, config, source, mode: 'resume', limits: { batchSize: 1 } });
  assert.equal(second.counts.current, 2); assert.match(generated(root, config, tickets[0]!), /Updated source after legacy export/);
  assert.deepEqual(source.reads, ['10001', '10002']);
  const completed = await runSync({ root, config, source, mode: 'resume', limits: { repetitions: 5 } }); assert.equal(completed.status, 'complete');
}));

test('crash after durable sibling export resumes only unfinished identities and recovers explicit abandoned locks', () => directory(async (root) => {
  // Use a second initialized root with the CLI's packaged synthetic source.
  const childRoot = join(root, 'fixture'); const fs = await import('node:fs'); fs.mkdirSync(childRoot);
  const config = createConfig({ connector: 'storyboard-fixture', output: 'knowledge' }); initialize(config, undefined, childRoot);
  const module = pathToFileURL(resolve('dist/sync/index.js')).href;
  const configModule = pathToFileURL(resolve('dist/config/index.js')).href;
  const program = `import { runSync, FixtureSyncSource } from ${JSON.stringify(module)}; import { loadConfig } from ${JSON.stringify(configModule)}; const root=${JSON.stringify(childRoot)}; const config=loadConfig(undefined,root); const source=new FixtureSyncSource(config); let count=0; const read=source.read.bind(source); source.read=async (...args)=>{ if(++count===2) process.exit(77); return read(...args); }; await runSync({root,config,source});`;
  const exited = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' }); assert.equal(exited.status, 77, exited.stderr);
  const source = new FixtureSyncSource(config); const seen: string[] = []; const read = source.read.bind(source);
  source.read = async (identity, request) => { seen.push(identity.immutableId); return read(identity, request); };
  const resumed = await runSync({ root: childRoot, config, source, mode: 'resume', recoverLocks: true });
  assert.equal(resumed.status, 'complete'); assert.deepEqual(seen, ['work-2', 'work-3']);
}));

test('protected human edits are conflicts and never overwritten', () => directory(async (root, config) => {
  const source = new Source(); await runSync({ root, config, source });
  const path = join(root, config.output.generated, conceptPath(source.tickets[0]!.identity)); writeFileSync(path, 'Human edit');
  const result = await runSync({ root, config, source }); assert.equal(result.status, 'incomplete'); assert.ok(result.counts.conflicts > 0);
  assert.equal(readFileSync(path, 'utf8'), 'Human edit');
}));

test('output interruption replays staged snapshot without refetching completed or cached work', () => directory(async (root, config) => {
  const source = new Source(); let injected = false;
  await assert.rejects(runSync({ root, config, source, outputFault: point => { if (!injected && point === 'after-journal') { injected = true; throw new Error('simulated crash'); } } }));
  const resumed = await runSync({ root, config, source, mode: 'resume' }); assert.equal(resumed.status, 'complete');
  assert.deepEqual(source.reads, ['1', '2', '3']);
}));

test('partial discovery and missing membership never claim complete knowledge', () => directory(async (root, config) => {
  const source = new Source(); source.partial = true;
  const partial = await runSync({ root, config, source }); assert.equal(partial.status, 'incomplete'); assert.equal(partial.discovery.coverageComplete, false);
  source.partial = false; await runSync({ root, config, source }); source.tickets = source.tickets.slice(0, 2);
  const absent = await runSync({ root, config, source }); assert.equal(absent.status, 'incomplete'); assert.equal(absent.reconciliation?.missingCandidates, 1);
}));

test('unsafe source credentials never enter the source cache, progress, or checkpoint', () => directory(async (root, config) => {
  const source = new Source([{ ...ticket('1'), vendorMetadata: { access_token: 'synthetic-secret-marker' } }]);
  const result = await runSync({ root, config, source }); assert.equal(result.counts.failed, 1);
  const fs = await import('node:fs'); assert.equal(fs.existsSync(join(root, '.contextory/cache/snapshots')), false);
  assert.doesNotMatch(JSON.stringify(result) + readFileSync(join(root, '.contextory/state/checkpoint.json'), 'utf8'), /synthetic-secret-marker|access_token/);
}));

test('changed configuration cannot resume or claim old scope status current', () => directory(async (root, config) => {
  const source = new Source(); await runSync({ root, config, source });
  const changed = { ...config, source: { ...config.source, scope: { kind: 'project' as const, value: 'OTHER' } } };
  assert.throws(() => readSyncStatus({ root, config: changed }), /configuration changed/);
  await assert.rejects(runSync({ root, config: changed, source, mode: 'resume' }), /configuration changed/);
}));

for (const stopSignal of ['SIGINT', 'SIGKILL'] as const) test(`real ${stopSignal} interrupt resumes to the uninterrupted fixture output and cache`, { skip: stopSignal === 'SIGINT' && process.platform === 'win32' }, async () => {
  const fs = await import('node:fs'); const cp = await import('node:child_process');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-sync-signal-')));
  const interrupted = join(root, 'interrupted'); const baseline = join(root, 'baseline'); fs.mkdirSync(interrupted); fs.mkdirSync(baseline);
  const config = createConfig({ connector: 'storyboard-fixture', output: 'knowledge' }); initialize(config, undefined, interrupted); initialize(config, undefined, baseline);
  const syncModule = pathToFileURL(resolve('dist/sync/index.js')).href; const configModule = pathToFileURL(resolve('dist/config/index.js')).href;
  const script = `import { runSync, FixtureSyncSource } from ${JSON.stringify(syncModule)}; import { loadConfig } from ${JSON.stringify(configModule)};
    const root = ${JSON.stringify(interrupted)}; const config = loadConfig(undefined, root); const source = new FixtureSyncSource(config);
    const read = source.read.bind(source); let attempts = 0; let keepAlive;
    source.read = async (...args) => { if (++attempts === 2) { keepAlive = setInterval(() => {}, 1000); process.send('ready'); return new Promise(() => {}); } return read(...args); };
    const controller = new AbortController(); process.on('SIGINT', () => controller.abort());
    const progress = await runSync({ root, config, source, signal: controller.signal }); const code = progress.status === 'complete' ? 0 : 3;
    if (keepAlive) clearInterval(keepAlive); process.send({ code, progress }); process.exitCode = code; process.disconnect();`;
  const child = cp.spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let message: { code: number; progress: { status: string } } | undefined; let errors = '';
  child.stderr!.on('data', (data: Buffer) => { errors += data.toString(); });
  const complete = new Promise<void>((resolveChild, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Child did not reach/complete its signal checkpoint.')); }, 15000);
    child.on('message', value => { if (value === 'ready') child.kill(stopSignal); else message = value as typeof message; });
    child.on('error', reject); child.on('exit', () => { clearTimeout(timer); resolveChild(); });
  });
  try {
    await complete;
    if (stopSignal === 'SIGINT') { assert.equal(message?.code, 3, errors); assert.equal(message?.progress.status, 'paused'); }
    const result = await runSync({ root: interrupted, config, source: new FixtureSyncSource(config), mode: 'resume', recoverLocks: stopSignal === 'SIGKILL' }); assert.equal(result.status, 'complete');
    // Match the persisted stable fallback clock for fixtures with absent source timestamps.
    const at = (JSON.parse(readFileSync(join(interrupted, '.contextory/state/sync-control.json'), 'utf8')) as { snapshotAt: string }).snapshotAt;
    await runSync({ root: baseline, config, source: new FixtureSyncSource(config), now: () => at });
    const tree = (path: string, prefix = ''): Record<string, string> => Object.fromEntries(fs.readdirSync(join(path, prefix), { withFileTypes: true }).flatMap(item => {
      const relative = prefix ? `${prefix}/${item.name}` : item.name;
      return item.isDirectory() ? Object.entries(tree(path, relative)) : [[relative, readFileSync(join(path, relative), 'utf8')]];
    }));
    assert.deepEqual(tree(join(interrupted, config.output.generated)), tree(join(baseline, config.output.generated)));
    assert.deepEqual(tree(join(interrupted, '.contextory/cache')), tree(join(baseline, '.contextory/cache')));
    assert.deepEqual(state(interrupted, config).records.map(record => [record.status, record.lastSuccessful!.contentHash]), state(baseline, config).records.map(record => [record.status, record.lastSuccessful!.contentHash]));
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); rmSync(root, { recursive: true, force: true }); }
});

test('oversized but valid adapter cursor survives bounded resume', () => directory(async (root, config) => {
  const original = new Source(); const cursor = 'c'.repeat(100000); let pages = 0;
  const source: SyncSource = { id: original.id, instance: original.instance, read: identity => original.read(identity), discover: async request => {
    pages++; assert.equal(request.pageCursor, pages === 1 ? undefined : cursor);
    return { items: [{ identity: original.tickets[pages - 1]!.identity }], nextCursor: pages === 1 ? cursor : null, discoveryMode: 'full' };
  } };
  assert.equal((await runSync({ root, config, source, limits: { batchSize: 1 } })).status, 'incomplete');
  assert.equal((await runSync({ root, config, source, mode: 'resume', limits: { batchSize: 1 } })).status, 'complete');
}));

test('resume with explicit reconciliation restarts an incremental cursor consistently', () => directory(async (root, config) => {
  const original = new Source(); let pages = 0;
  const source: SyncSource = { id: original.id, instance: original.instance, read: identity => original.read(identity), discover: async request => {
    pages++;
    if (pages === 1) return { items: [{ identity: original.tickets[0]!.identity }], nextCursor: 'bound-cursor', discoveryMode: 'incremental' };
    assert.equal(request.pageCursor, undefined); assert.equal(request.forceFull, true);
    return { items: original.tickets.map(item => ({ identity: item.identity })), nextCursor: null, discoveryMode: 'full' };
  } };
  await runSync({ root, config, source, limits: { batchSize: 1 } });
  const result = await runSync({ root, config, source, mode: 'resume', reconcile: true }); assert.equal(result.status, 'complete');
}));

test('a new configured instance can complete while preserving another instance unfinished state', () => directory(async (root, config) => {
  const old = new Source(); const controller = new AbortController(); controller.abort();
  // Preserve one old-instance failure without successful output, then switch source.
  old.failures.add('1'); await runSync({ root, config, source: old, limits: { batchSize: 1 } });
  const replacement = { ...config, source: { ...config.source, instance: 'replacement-cloud' } };
  const normalized = ticket('9', '100', 'replacement-cloud');
  const source: SyncSource = { id: 'jira-cloud', instance: 'replacement-cloud', discover: async () => ({ items: [{ identity: normalized.identity }], nextCursor: null }), read: async () => normalized };
  const result = await runSync({ root, config: replacement, source }); assert.equal(result.status, 'complete'); assert.equal(result.counts.current, 1); assert.equal(result.counts.failed, 0); assert.equal(result.retainedFromOtherSources, 1);
  const status = readSyncStatus({ root, config: replacement }); assert.equal(status.status, 'complete'); assert.equal(status.retainedFromOtherSources, 1);
}));

test('uncached historical snapshot from another source is retained without blocking the selected source', () => directory(async (root, config) => {
  const historical = ticket('old'); exportNormalizedSnapshot([historical], { root, config, exportedAt: snapshotAt, snapshotAt });
  const oldBytes = generated(root, config, historical);
  const replacement = { ...config, source: { ...config.source, instance: 'replacement-cloud' } };
  const normalized = ticket('9', '100', 'replacement-cloud');
  const source: SyncSource = { id: 'jira-cloud', instance: 'replacement-cloud', discover: async () => ({ items: [{ identity: normalized.identity }], nextCursor: null }), read: async () => normalized };
  const result = await runSync({ root, config: replacement, source }); assert.equal(result.status, 'complete'); assert.equal(result.retainedFromOtherSources, 1);
  assert.equal(generated(root, config, historical), oldBytes); assert.match(generated(root, replacement, normalized), /Requirement 9/);
}));

test('stale or equivalent-timestamp discovery cannot reset exhausted attempts; a genuinely newer revision can', () => directory(async (root, config) => {
  const source = new Source([ticket('1')]); source.failures.add('1');
  const execute = () => runSync({ root, config, source, retry: { maxAttempts: 1, delaySeconds: 0 } });
  const first = await execute(); assert.equal(first.failures[0]!.exhausted, true); assert.equal(first.failures[0]!.code, 'retrieval-failed');
  source.tickets[0] = { ...source.tickets[0]!, updatedAt: available('2026-10-07T09:00:00Z') }; await execute();
  source.tickets[0] = { ...source.tickets[0]!, updatedAt: available('2026-10-08T09:00:00+00:00') }; await execute();
  assert.equal(source.reads.length, 1);
  source.tickets[0] = { ...source.tickets[0]!, updatedAt: available('2026-10-09T09:00:00Z') }; source.failures.clear();
  const next = await execute(); assert.equal(next.status, 'complete'); assert.equal(source.reads.length, 2);
}));


test('unsafe private cache path fails without leaking the run lease', async context => directory(async (root, config) => {
  const fs = await import('node:fs'); const target = join(root, 'unrelated'); fs.mkdirSync(target);
  try { fs.symlinkSync(target, join(root, '.contextory/cache'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) { context.skip('Windows symlink privilege is unavailable.'); return; } throw error; }
  await assert.rejects(runSync({ root, config, source: new Source() }), /Symbolic links/);
  assert.equal(fs.existsSync(join(root, '.contextory/state/run.lock')), false);
  assert.equal(fs.existsSync(join(root, config.output.generated, '.contextory-run.lock')), false);
  assert.deepEqual(fs.readdirSync(target), []);
}));

test('activity precedes source reads and durable completion while progress stays content-free', () => directory(async (root, config) => {
  const original = new Source([ticket('1')]); const activities: import('../src/sync/index.js').SyncActivity[] = []; const progress: string[] = [];
  const source: SyncSource = { id: original.id, instance: original.instance,
    discover: async request => { assert.equal(activities.at(-1)?.phase, 'discovering'); return original.discover(request); },
    read: async (identity, request) => {
      assert.deepEqual(activities.at(-1), { phase: 'reading-ticket', ticket: 'DEMO-1' });
      request.onActivity?.({ phase: 'reading-comments', ticket: 'DEMO-1' });
      request.onActivity?.({ phase: 'reading-relationships', ticket: 'DEMO-1' });
      return original.read(identity);
    },
  };
  const result = await runSync({ root, config, source, onActivity: item => {
    activities.push(item);
    if (item.phase === 'committed') assert.equal(readSyncStatus({ root, config }).counts.current, 1);
  }, onProgress: item => progress.push(JSON.stringify(item)) });
  assert.equal(result.status, 'complete');
  assert.deepEqual(activities.map(item => item.phase), ['recovering', 'discovering', 'reading-ticket', 'reading-comments', 'reading-relationships', 'validating', 'validating', 'exporting', 'committed']);
  assert.equal(activities.at(-1)?.ticket, 'DEMO-1');
  assert.doesNotMatch(progress.join('\n'), /DEMO-|Requirement|sample-cloud|example.atlassian/);
}));

test('good, unsafe, good candidates continue with durable warning-only incomplete status', () => directory(async (root, config) => {
  const blocked = { ...ticket('2'), description: available({ format: 'markdown' as const, text: '[Unsafe](file:///PRIVATE_TEST_MARKER)' }) };
  const source = new Source([ticket('1'), blocked, ticket('3')]); const activities: import('../src/sync/index.js').SyncActivity[] = [];
  const result = await runSync({ root, config, source, onActivity: item => activities.push(item) });
  assert.equal(result.status, 'incomplete'); assert.equal(result.reason, 'safety-blocked'); assert.equal(result.safetyBlocked, 1);
  assert.equal(result.counts.current, 2); assert.equal(result.counts.failed, 1);
  assert.deepEqual(activities.filter(item => item.phase === 'safety-blocked'), [{ phase: 'safety-blocked', ticket: 'DEMO-2', reason: 'unsafe-link', field: 'description' }]);
  assert.deepEqual(activities.filter(item => item.phase === 'committed').map(item => item.ticket), ['DEMO-1', 'DEMO-3']);
  assert.doesNotMatch(JSON.stringify(result) + JSON.stringify(activities), /PRIVATE_TEST_MARKER|file:\/\//);
  const record = state(root, config).records.find(item => item.identity.immutableId === '2')!;
  assert.equal(record.retry.failure?.code, 'safety-blocked'); assert.equal(record.retry.failure?.retryable, false); assert.equal(record.lastSuccessful, undefined);
  const fs = await import('node:fs');
  assert.equal(fs.existsSync(join(root, config.output.generated, conceptPath(blocked.identity))), false);
  assert.ok(fs.readdirSync(join(root, '.contextory/cache/snapshots')).every(file => !readFileSync(join(root, '.contextory/cache/snapshots', file), 'utf8').includes('PRIVATE_TEST_MARKER')));
  const resumed = await runSync({ root, config, source, mode: 'resume' }); assert.equal(resumed.reason, 'safety-blocked'); assert.equal(resumed.processed, 0);
  await runSync({ root, config, source }); assert.equal(source.reads.filter(id => id === '2').length, 1);
  const status = readSyncStatus({ root, config }); assert.equal(status.safetyBlocked, 1); assert.equal(status.reason, 'safety-blocked');
  const { formatProgress } = await import('../src/sync/index.js'); const summary = formatProgress(status);
  assert.match(summary, /failed: 0; safety blocked: 1/); assert.match(summary, /Warnings: 1 safety-blocked/); assert.doesNotMatch(summary, /Failures:/);
  source.tickets[1] = ticket('2');
  const retry = await runSync({ root, config, source, mode: 'resume', retryFailed: true }); assert.equal(retry.status, 'complete'); assert.equal(retry.safetyBlocked, 0);
}));

test('blocked refresh retains published bytes and retries only a newer discovered revision', () => directory(async (root, config) => {
  const source = new Source([ticket('1'), ticket('2'), ticket('3')]); await runSync({ root, config, source });
  const original = generated(root, config, source.tickets[1]!); const previous = state(root, config).records[1]!.lastSuccessful;
  source.tickets[1] = { ...source.tickets[1]!, description: available({ format: 'markdown', text: '[Unsafe](file:///PRIVATE_TEST_MARKER)' }), updatedAt: available('2026-10-11T00:00:00Z') };
  const rejected = await runSync({ root, config, source }); assert.equal(rejected.reason, 'safety-blocked'); assert.equal(generated(root, config, source.tickets[1]!), original);
  assert.deepEqual(state(root, config).records[1]!.lastSuccessful, previous);
  source.tickets[1] = { ...ticket('2'), description: available({ format: 'plain', text: 'Safe newer revision' }), updatedAt: available('2026-10-12T00:00:00Z') };
  const fixed = await runSync({ root, config, source }); assert.equal(fixed.status, 'complete'); assert.match(generated(root, config, source.tickets[1]!), /Safe newer revision/);
}));

test('safety warnings do not mask mixed retrieval failures, partial scans, limits or local write failures', () => directory(async (root, config) => {
  const source = new Source([{ ...ticket('1'), description: available({ format: 'markdown' as const, text: '[Unsafe](file:///PRIVATE_TEST_MARKER)' }) }, ticket('2')]);
  source.failures.add('2');
  const mixed = await runSync({ root, config, source }); assert.equal(mixed.reason, 'failures'); assert.equal(mixed.safetyBlocked, 1);
  source.failures.clear(); source.partial = true;
  const partial = await runSync({ root, config, source, retryFailed: true, limits: { repetitions: 3 } }); assert.equal(partial.reason, 'partial-discovery');
  source.partial = false;
  const limited = await runSync({ root, config, source, retryFailed: true, limits: { batchSize: 1 } }); assert.notEqual(limited.reason, 'safety-blocked');
  const { OutputError } = await import('../src/output/index.js'); const { ticketForError } = await import('../src/core/ticket-diagnostic.js');
  source.tickets = [ticket('1'), ticket('2')];
  await assert.rejects(runSync({ root, config, source, retryFailed: true, outputFault: point => { if (point === 'after-journal') throw new OutputError('disk-full', 'Private failure payload'); } }), error => error instanceof OutputError && error.code === 'disk-full' && ticketForError(error) === undefined);
}));


test('durable safety-blocked failure metadata cannot silently become automatic retry work', async () => {
  const { validateFailure } = await import('../src/state/schema.js');
  assert.deepEqual(validateFailure({ code: 'safety-blocked', retryable: false }), { code: 'safety-blocked', retryable: false });
  for (const invalid of [
    { code: 'safety-blocked', retryable: true },
    { code: 'safety-blocked', retryable: false, nextRetryAt: snapshotAt },
  ]) assert.throws(() => validateFailure(invalid), { code: 'invalid-state' });
});


test('isolated shared-navigation safety rejection warns with its known candidate ticket', () => directory(async (root, config) => {
  const source = new Source([{ ...ticket('1'), vendorMetadata: { project: { id: '1', name: 'Private\u0000marker' } } }, ticket('2')]);
  const activities: import('../src/sync/index.js').SyncActivity[] = [];
  const result = await runSync({ root, config, source, onActivity: item => activities.push(item) });
  assert.equal(result.reason, 'safety-blocked'); assert.equal(result.counts.current, 1);
  assert.deepEqual(activities.filter(item => item.phase === 'safety-blocked'), [{ phase: 'safety-blocked', ticket: 'DEMO-1', reason: 'invalid-text', field: 'generated-document' }]);
  assert.doesNotMatch(JSON.stringify(activities), /Private|marker/);
}));

test('source-thrown safety-shaped errors are not downgraded outside isolated export validation', () => directory(async (root, config) => {
  const { OutputError } = await import('../src/output/index.js');
  const { ticketForError } = await import('../src/core/ticket-diagnostic.js');
  const source = new Source([ticket('1')]);
  const error = new OutputError('unsafe-content', 'Private source error payload', 'unsafe-link', 'description');
  source.read = async () => { throw error; };
  const activities: import('../src/sync/index.js').SyncActivity[] = [];
  await assert.rejects(runSync({ root, config, source, onActivity: value => activities.push(value) }), value => value === error);
  assert.equal(ticketForError(error), 'DEMO-1');
  assert.equal(activities.some(value => value.phase === 'safety-blocked'), false);
}));

for (const earlierHealthy of [false, true]) test(`safety rejection pins published ticket and comment bytes across ${earlierHealthy ? 'earlier and later' : 'later'} healthy sibling writes and resume`, () => directory(async (root, config) => {
  const { commentIdentity } = await import('../src/export/normalized.js');
  const { parsePortablePack } = await import('../src/retrieval/archive.js');
  const fs = await import('node:fs');
  const first = fixture()[0]!; assert.ok('items' in first.comments);
  const before = ticket('1'); const later = ticket('2'); const additional = ticket('3');
  const retained = { ...first, relationships: { state: 'complete' as const, items: [edge(first.identity, before.identity), edge(first.identity, later.identity), edge(first.identity, additional.identity)] } };
  const source = new Source(earlierHealthy ? [before, retained] : [retained]);
  await runSync({ root, config, source });
  const paths = [conceptPath(retained.identity), ...first.comments.items.map(comment => conceptPath(commentIdentity(comment)))];
  const published = (): Record<string, string> => Object.fromEntries(paths.map(path => [path, readFileSync(join(root, config.output.generated, path), 'utf8')]));
  const baseline = published(); assert.match(baseline[paths[0]!]!, /resolution: external/);
  const bad = { ...retained, updatedAt: available('2026-10-12T00:00:00Z'), comments: { state: 'complete' as const, items: first.comments.items.map(comment => ({ ...comment, body: available({ format: 'markdown' as const, text: '[Blocked](file:///PRIVATE_TEST_MARKER)' }) })) } };
  const healthy = { ...before, displayKey: available('RENAMED-1'), title: available('Changed healthy sibling title'), updatedAt: available('2026-10-12T00:00:00Z') };
  source.tickets = earlierHealthy ? [healthy, bad, later] : [bad, later];
  let atRejection: Record<string, string> | undefined;
  const events: string[] = [];
  const result = await runSync({ root, config, source, onActivity: activity => {
    if (activity.phase === 'committed') events.push(`committed:${activity.ticket}`);
    if (activity.phase === 'safety-blocked') { atRejection = published(); events.push(`blocked:${activity.ticket}`); }
  } });
  assert.equal(result.reason, 'safety-blocked'); assert.ok(atRejection);
  assert.deepEqual(published(), atRejection);
  if (earlierHealthy) {
    assert.notEqual(atRejection[paths[0]!], baseline[paths[0]!], 'a healthy transaction before rejection is not rolled back');
    assert.match(atRejection[paths[0]!]!, /RENAMED-1/);
    assert.deepEqual(events, ['committed:RENAMED-1', 'blocked:DEMO-10001', 'committed:DEMO-2']);
  } else { assert.deepEqual(atRejection, baseline); assert.deepEqual(events, ['blocked:DEMO-10001', 'committed:DEMO-2']); }
  assert.equal(atRejection[paths[1]!], baseline[paths[1]!], 'the published comment bytes remain unchanged');
  const files = (relative = ''): Record<string, string> => Object.fromEntries(fs.readdirSync(join(root, config.output.generated, relative), { withFileTypes: true }).flatMap(entry => {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    return entry.isDirectory() ? Object.entries(files(path)) : [[path, readFileSync(join(root, config.output.generated, path), 'utf8')]];
  }));
  const assertPack = (): void => {
    const pack = parsePortablePack(files()); assert.deepEqual(pack.diagnostics, []);
    for (const path of paths) assert.equal(pack.concepts.find(concept => concept.path === path && concept.membership === 'current')?.content, atRejection![path]);
  };
  assertPack();
  const resumed = await runSync({ root, config, source, mode: 'resume' });
  assert.equal(resumed.processed, 0); assert.deepEqual(published(), atRejection); assertPack();
  // A later invocation must reconstruct pins for persisted safety blocks, not
  // merely reuse the in-memory map from the invocation that rejected the item.
  source.tickets = [...source.tickets, additional];
  const laterRun = await runSync({ root, config, source, limits: { repetitions: 3 } });
  assert.equal(laterRun.reason, 'safety-blocked'); assert.deepEqual(published(), atRejection); assertPack();
  source.tickets = source.tickets.map(item => item.identity.immutableId === retained.identity.immutableId ? { ...retained, title: available('Safe newer ticket revision'), updatedAt: available('2026-10-13T00:00:00Z') } : item);
  const repaired = await runSync({ root, config, source, limits: { repetitions: 3 } });
  assert.equal(repaired.status, 'complete'); assert.equal(repaired.safetyBlocked, 0);
  assert.notDeepEqual(published(), atRejection); assert.match(published()[paths[0]!]!, /Safe newer ticket revision/);
  assert.match(published()[paths[1]!]!, /Safe newer ticket revision/);
  assert.deepEqual(parsePortablePack(files()).diagnostics, []);
}));

test('safety preservation refuses to adopt modified published ticket or comment bytes', () => directory(async (root, config) => {
  const { commentIdentity } = await import('../src/export/normalized.js');
  const { OutputError } = await import('../src/output/index.js');
  const retained = fixture()[0]!; assert.ok('items' in retained.comments);
  const source = new Source([retained]); await runSync({ root, config, source });
  const path = join(root, config.output.generated, conceptPath(commentIdentity(retained.comments.items[0]!)));
  writeFileSync(path, 'Human edited comment must never become trusted generated content');
  source.tickets = [{ ...retained, description: available({ format: 'markdown', text: '[Blocked](file:///PRIVATE_TEST_MARKER)' }), updatedAt: available('2026-10-12T00:00:00Z') }, ticket('2')];
  const activities: import('../src/sync/index.js').SyncActivity[] = [];
  await assert.rejects(runSync({ root, config, source, onActivity: value => activities.push(value) }), error => error instanceof OutputError && error.code === 'concurrent-change');
  assert.equal(readFileSync(path, 'utf8'), 'Human edited comment must never become trusted generated content');
  assert.equal(activities.some(item => item.phase === 'safety-blocked'), false);
  assert.equal(activities.some(item => item.phase === 'committed'), false);
}));
