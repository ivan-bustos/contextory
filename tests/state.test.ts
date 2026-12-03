import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync, mkdirSync, symlinkSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { createConfig, initialize } from '../src/config/index.js';
import type { ContextoryConfig } from '../src/config/index.js';
import { RunStateStore, recoverAbandonedRunLocks, StateError, validateState } from '../src/state/index.js';
import type { Discovery, ExportRecord, StateFaultPoint } from '../src/state/index.js';
import { RecoverableOutputWriter } from '../src/output/index.js';
import type { DurableExportReceipt } from '../src/output/index.js';

const at = '2026-10-09T14:00:00Z';
const later = '2026-10-09T15:00:00Z';
const one: Discovery = { identity: { connector: 'fixture', instance: 'first', immutableId: '100' }, sourceKey: 'SAME-1', sourceUpdatedAt: at, contentHash: 'a'.repeat(64) };
function sandbox(run: (root: string, config: ContextoryConfig) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-state-')));
  const config = createConfig({ connector: 'storyboard-fixture', output: 'knowledge' });
  initialize(config, undefined, root);
  try { run(root, config); } finally { rmSync(root, { recursive: true, force: true }); }
}
function open(root: string, config: ContextoryConfig): RunStateStore { return RunStateStore.open({ root, config, now: () => at }); }
function exported(config: ContextoryConfig, item: Discovery = one, name = 'record'): ExportRecord {
  return { ...item, contentHash: item.contentHash!, outputPath: `${config.output.generated}/records/${name}.md` };
}
function write(store: RunStateStore, config: ContextoryConfig, records: readonly ExportRecord[] = [exported(config)], body = 'Generated source knowledge.\n'): DurableExportReceipt {
  const writer = new RecoverableOutputWriter({ root: store.root, config, lease: store });
  const bundle = Object.fromEntries(records.map(record => [record.outputPath.slice(config.output.generated.length + 1), body]));
  const result = writer.write(bundle, { records, exportedAt: later });
  assert.ok(result.receipt); return result.receipt;
}
const stateModule = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '../src/state/index.js')).href;
const outputModule = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '../src/output/index.js')).href;
function child(root: string, config: ContextoryConfig, operation: string): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { RunStateStore } from ${JSON.stringify(stateModule)};
    import { RecoverableOutputWriter } from ${JSON.stringify(outputModule)};
    const root = ${JSON.stringify(root)}; const config = ${JSON.stringify(config)}; const one = ${JSON.stringify(one)};
    const store = RunStateStore.open({ root, config, now: () => ${JSON.stringify(at)} });
    ${operation}
  `], { encoding: 'utf8' });
}

test('discovery persists before processing; composite identities and duplicate discovery are collision-free', () => sandbox((root, config) => {
  let store = open(root, config);
  assert.throws(() => store.beginAttempt(one.identity), /discovery/u);
  const other = { ...one, identity: { ...one.identity, instance: 'second' } };
  store.discover([one, one, other]);
  assert.equal(store.snapshot().records.length, 2);
  const revision = store.snapshot().revision;
  store.discover([one, other]); assert.equal(store.snapshot().revision, revision);
  const copy = store.snapshot(); (copy.records as unknown as Discovery[]).length = 0;
  assert.equal(store.snapshot().records.length, 2);
  store.close(); store = open(root, config);
  assert.equal(store.unfinished().length, 2); assert.equal(store.snapshot().records[0]?.status, 'pending'); store.close();
}));

test('conflicting duplicate pages are rejected atomically without modifying discovery', () => sandbox((root, config) => {
  const store = open(root, config);
  assert.throws(() => store.discover([one, { ...one, contentHash: 'b'.repeat(64) }]), /conflicting/u);
  assert.equal(store.snapshot().records.length, 0); store.close();
}));

test('pending, attempts, failures, retry metadata, and interrupted processing survive restart', () => sandbox((root, config) => {
  let store = open(root, config); store.discover([one]); store.beginAttempt(one.identity);
  assert.throws(() => store.beginAttempt(one.identity), /active attempt/u);
  store.fail(one.identity, { code: 'rate-limited', retryable: true, nextRetryAt: later }); store.close();
  store = open(root, config);
  assert.deepEqual(store.unfinished()[0]?.retry, { attempts: 1, lastAttemptAt: at, failure: { code: 'rate-limited', retryable: true, nextRetryAt: later } });
  store.beginAttempt(one.identity); store.close(); store = open(root, config);
  assert.equal(store.unfinished()[0]?.status, 'failed'); assert.equal(store.unfinished()[0]?.retry.attempts, 2);
  assert.equal(store.unfinished()[0]?.retry.failure?.code, 'interrupted');
  assert.ok(store.diagnostics.includes('interrupted-work-restored')); store.close();
}));

test('only a branded verified durable export receipt advances success; current records survive restarts', () => sandbox((root, config) => {
  let store = open(root, config); store.discover([one]);
  assert.throws(() => store.commitExport({ records: [exported(config)] } as unknown as DurableExportReceipt), /verified durable/u);
  const receipt = write(store, config);
  assert.equal(store.snapshot().records[0]?.lastSuccessful, undefined);
  assert.equal(store.snapshot().records[0]?.processing, 'in-progress');
  store.commitExport(receipt);
  const revision = store.snapshot().revision; store.commitExport(receipt); assert.equal(store.snapshot().revision, revision);
  const success = store.snapshot().records[0]?.lastSuccessful;
  assert.deepEqual(success, { exportedAt: later, sourceUpdatedAt: at, contentHash: one.contentHash, outputPath: exported(config).outputPath, transactionId: receipt.transactionId });
  store.close(); store = open(root, config); assert.equal(store.unfinished().length, 0);
  assert.deepEqual(store.snapshot().records[0]?.lastSuccessful, success); store.close();
}));

test('batch checkpoints advance all successfully exported records in one revision', () => sandbox((root, config) => {
  const store = open(root, config); const second = { ...one, identity: { ...one.identity, immutableId: '200' } };
  store.discover([one, second]); const receipt = write(store, config, [exported(config), exported(config, second, 'second')]);
  const before = store.snapshot().revision; store.commitExport(receipt);
  assert.equal(store.snapshot().revision, before + 1); assert.ok(store.snapshot().records.every(record => record.status === 'current')); store.close();
}));

test('changed and failed work retain previous success while current siblings remain complete', () => sandbox((root, config) => {
  let store = open(root, config); const second = { ...one, identity: { ...one.identity, immutableId: '200' } };
  store.discover([one, second]); store.commitExport(write(store, config, [exported(config), exported(config, second, 'second')]));
  const checkpoint = store.snapshot().records[0]?.lastSuccessful;
  const changed = { ...one, contentHash: 'b'.repeat(64), sourceUpdatedAt: later };
  store.discover([changed]); assert.equal(store.snapshot().records[0]?.status, 'changed');
  store.discover([one]); assert.equal(store.snapshot().records[0]?.contentHash, changed.contentHash);
  store.beginAttempt(one.identity); store.fail(one.identity, { code: 'export-failed', retryable: true }); store.close();
  store = open(root, config); assert.equal(store.unfinished().length, 1); assert.deepEqual(store.unfinished()[0]?.lastSuccessful, checkpoint);
  assert.equal(store.snapshot().records[1]?.status, 'current'); store.close();
}));

test('a stale receipt or edited output cannot advance a successful checkpoint', () => sandbox((root, config) => {
  const store = open(root, config); store.discover([one]); const receipt = write(store, config);
  store.discover([{ ...one, contentHash: 'b'.repeat(64), sourceUpdatedAt: later }]);
  assert.throws(() => store.commitExport(receipt), /latest durable discovery/u);
  assert.equal(store.snapshot().records[0]?.lastSuccessful, undefined);
  writeFileSync(join(root, exported(config).outputPath), 'Human changes\n');
  assert.throws(() => store.commitExport(receipt), /verified durable/u); store.close();
}));

test('writer cannot replace output before durable discovery and preparation', () => sandbox((root, config) => {
  const store = open(root, config); assert.throws(() => write(store, config));
  assert.ok(!existsSync(join(root, exported(config).outputPath))); store.close();
}));

for (const boundary of ['discovery', 'attempt', 'failure', 'success'] as const) test(`real process exit after ${boundary} reconstructs work after explicit abandoned-lock recovery`, () => sandbox((root, config) => {
  const operations = {
    discovery: 'store.discover([one]);',
    attempt: 'store.discover([one]); store.beginAttempt(one.identity);',
    failure: "store.discover([one]); store.beginAttempt(one.identity); store.fail(one.identity, {code:'retrieval-failed',retryable:true});",
    success: `store.discover([one]); const writer = new RecoverableOutputWriter({root,config,lease:store}); const result = writer.write({'records/record.md':'Generated content\\n'}, {records:[${JSON.stringify(exported(config))}], exportedAt:${JSON.stringify(later)}}); store.commitExport(result.receipt);`,
  };
  const result = child(root, config, `${operations[boundary]} process.exit(0);`);
  assert.equal(result.status, 0, String(result.stderr));
  assert.throws(() => open(root, config), /locked/u);
  recoverAbandonedRunLocks({ root, config });
  const store = open(root, config); const record = store.snapshot().records[0];
  assert.equal(record?.status, boundary === 'success' ? 'current' : boundary === 'discovery' ? 'pending' : 'failed');
  assert.equal(record?.lastSuccessful !== undefined, boundary === 'success'); store.close();
}));

test('concurrent invocation and attempted live-lock recovery are rejected', () => sandbox((root, config) => {
  const store = open(root, config);
  assert.throws(() => open(root, config), /locked/u);
  const result = child(root, config, 'store.close();'); assert.notEqual(result.status, 0);
  assert.throws(() => recoverAbandonedRunLocks({ root, config }), /running/u);
  store.assertActive(); store.close(); assert.ok(!existsSync(join(root, '.contextory/state/run.lock')));
}));

test('the output lock also excludes distinct config roots sharing one generated directory', () => sandbox((root, config) => {
  const nestedRoot = join(root, 'knowledge'); const alternate = createConfig({ connector: 'storyboard-fixture', output: 'elsewhere' });
  mkdirSync(join(nestedRoot, '.contextory/state'), { recursive: true }); writeFileSync(join(nestedRoot, '.contextory/.gitignore'), '*\n');
  const nestedConfig = { ...alternate, output: { ...alternate.output, generated: 'generated' } };
  const store = open(root, config); assert.throws(() => open(nestedRoot, nestedConfig), /locked/u);
  assert.ok(!existsSync(join(nestedRoot, '.contextory/state/run.lock'))); store.close();
}));

for (const target of ['checkpoint', 'backup'] as const) for (const point of ['before-temp-write', 'after-temp-write', 'after-temp-sync', 'before-rename', 'after-rename', 'after-directory-sync'] satisfies StateFaultPoint[]) {
  test(`disk-full injection at ${target}:${point} preserves a valid restart checkpoint`, () => sandbox((root, config) => {
    let armed = false;
    const store = RunStateStore.open({ root, config, now: () => at, fault: (stage, file) => { if (armed && stage === point && file === target) { const error = new Error('private-error-value'); Object.assign(error, { code: 'ENOSPC' }); throw error; } } });
    store.discover([one]); armed = true;
    assert.throws(() => store.beginAttempt(one.identity), error => error instanceof StateError && error.code === 'checkpoint-write-failed' && !error.message.includes('private-error-value'));
    assert.throws(() => store.snapshot(), /uncertain persistence/u); store.close();
    const recovered = open(root, config); assert.equal(recovered.snapshot().records.length, 1);
    assert.equal(recovered.snapshot().records[0]?.lastSuccessful, undefined); assert.equal(recovered.unfinished().length, 1);
    assert.ok(['pending', 'failed'].includes(recovered.unfinished()[0]!.status)); recovered.close();
  }));
}

test('output success followed by checkpoint failure is retried safely without losing the durable export', () => sandbox((root, config) => {
  let armed = false;
  let store = RunStateStore.open({ root, config, now: () => at, fault: (point, target) => { if (armed && point === 'before-temp-write' && target === 'checkpoint') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } });
  store.discover([one]); const receipt = write(store, config); armed = true;
  assert.throws(() => store.commitExport(receipt), /could not be durably committed/u); store.close();
  store = open(root, config); assert.equal(store.unfinished().length, 1); assert.equal(store.unfinished()[0]?.lastSuccessful, undefined);
  store.commitExport(write(store, config)); assert.equal(store.unfinished().length, 0); store.close();
}));

test('corrupt checkpoints are preserved and fail closed; explicit last-good recovery restores successful work', () => sandbox((root, config) => {
  let store = open(root, config); store.discover([one]); store.commitExport(write(store, config));
  const success = store.snapshot().records[0]?.lastSuccessful;
  store.discover([{ ...one, identity: { ...one.identity, immutableId: '200' } }]); store.close();
  const checkpoint = join(root, '.contextory/state/checkpoint.json'); writeFileSync(checkpoint, '{corrupt-private-content');
  assert.throws(() => open(root, config), error => error instanceof StateError && error.code === 'state-corrupt' && !error.message.includes('private-content'));
  assert.equal(readFileSync(checkpoint, 'utf8'), '{corrupt-private-content');
  assert.ok(readdirSync(dirname(checkpoint)).some(path => path.startsWith('checkpoint.corrupt-')));
  store = RunStateStore.open({ root, config, recovery: 'last-good' });
  assert.deepEqual(store.snapshot().records[0]?.lastSuccessful, success); assert.equal(store.unfinished().length, 1);
  assert.equal(store.unfinished()[0]?.status, 'changed');
  assert.ok(store.diagnostics.includes('last-good-recovered')); store.close();
}));

test('unsupported future schema is never downgraded or silently recovered', () => sandbox((root, config) => {
  const path = join(root, '.contextory/state/checkpoint.json'); const original = '{"schemaVersion":99,"secret":"private-value"}'; writeFileSync(path, original);
  assert.throws(() => RunStateStore.open({ root, config, recovery: 'last-good' }), error => error instanceof StateError && error.code === 'unsupported-schema' && !error.message.includes('private-value'));
  assert.equal(readFileSync(path, 'utf8'), original); assert.deepEqual(readdirSync(dirname(path)), ['checkpoint.json']);
}));

test('metadata-only version 0 migration backs up bytes and validates before replacement', () => sandbox((root, config) => {
  let store = open(root, config); store.discover([one]); const current = store.snapshot(); store.close();
  const path = join(root, '.contextory/state/checkpoint.json'); const legacy = JSON.stringify({ schemaVersion: 0, revision: current.revision, entries: current.records }); writeFileSync(path, legacy);
  store = open(root, config); assert.equal(store.snapshot().schemaVersion, 1); assert.deepEqual(store.snapshot().records, current.records);
  const backups = readdirSync(dirname(path)).filter(file => file.startsWith('checkpoint.v0-'));
  assert.equal(backups.length, 1); assert.equal(readFileSync(join(dirname(path), backups[0]!), 'utf8'), legacy); store.close();
  writeFileSync(path, '{"schemaVersion":0,"revision":2,"entries":[{"token":"private-value"}]}');
  assert.throws(() => open(root, config), /could not be migrated/u);
  assert.match(readFileSync(path, 'utf8'), /schemaVersion":0/u);
}));

test('state rejects arbitrary payloads and free-form errors without echoing sensitive values', () => sandbox((root, config) => {
  const store = open(root, config);
  for (const key of ['description', 'token', 'headers', 'comments', 'metadata', 'error']) assert.throws(() => store.discover([{ ...one, [key]: 'private-secret' }]), error => error instanceof StateError && !error.message.includes('private-secret'));
  store.discover([one]); store.beginAttempt(one.identity);
  assert.throws(() => store.fail(one.identity, { code: 'private-secret', retryable: true } as never));
  assert.throws(() => validateState({ schemaVersion: 1, revision: 0, records: [], token: 'private-secret' }));
  const text = readFileSync(join(root, '.contextory/state/checkpoint.json'), 'utf8'); assert.doesNotMatch(text, /private-secret|description|headers/u); store.close();
}));

test('state and output paths refuse hard-link and symbolic-link redirection', { skip: process.platform === 'win32' }, () => sandbox((root, config) => {
  const store = open(root, config); store.close(); const path = join(root, '.contextory/state/checkpoint.json');
  linkSync(path, join(root, 'linked.json')); assert.throws(() => open(root, config)); rmSync(join(root, 'linked.json'));
  const outside = join(root, 'outside.json'); writeFileSync(outside, '{}'); rmSync(path); symlinkSync(outside, path); assert.throws(() => open(root, config));
  assert.equal(readFileSync(outside, 'utf8'), '{}');
}));

test('an unavailable source key/timestamp clears observed metadata while retaining historical success until export', () => sandbox((root, config) => {
  const store = open(root, config); store.discover([one]); store.commitExport(write(store, config));
  const previous = store.snapshot().records[0]!.lastSuccessful;
  const unavailable: Discovery = { identity: one.identity, contentHash: 'b'.repeat(64) };
  store.discover([unavailable]);
  const changed = store.snapshot().records[0]!;
  assert.equal(changed.status, 'changed'); assert.equal(changed.sourceKey, undefined); assert.equal(changed.sourceUpdatedAt, undefined);
  assert.deepEqual(changed.lastSuccessful, previous);
  store.commitExport(write(store, config, [exported(config, unavailable)], 'Updated source knowledge.\n'));
  const current = store.snapshot().records[0]!;
  assert.equal(current.status, 'current'); assert.equal(current.sourceKey, undefined); assert.equal(current.sourceUpdatedAt, undefined);
  assert.equal(current.lastSuccessful?.sourceUpdatedAt, undefined); assert.equal(current.lastSuccessful?.contentHash, unavailable.contentHash);
  store.close();
}));

test('missing checkpoint with an existing backup never silently creates an empty store', () => sandbox((root, config) => {
  let store = open(root, config); store.discover([one]); store.beginAttempt(one.identity); store.close();
  rmSync(join(root, '.contextory/state/checkpoint.json'));
  assert.throws(() => open(root, config), error => error instanceof StateError && error.code === 'state-missing');
  assert.ok(!existsSync(join(root, '.contextory/state/checkpoint.json')));
  store = RunStateStore.open({ root, config, recovery: 'last-good' });
  assert.equal(store.snapshot().records.length, 1); store.close();
}));

test('malformed schema and invalid recovery backup preserve the active bytes', () => sandbox((root, config) => {
  const path = join(root, '.contextory/state/checkpoint.json'); writeFileSync(path, '{"unexpected":"private-value"}');
  writeFileSync(join(root, '.contextory/state/checkpoint.last-good.json'), '{"schemaVersion":1,"records":[]}');
  assert.throws(() => RunStateStore.open({ root, config, recovery: 'last-good' }), error => error instanceof StateError && error.code === 'recovery-unavailable');
  assert.equal(readFileSync(path, 'utf8'), '{"unexpected":"private-value"}');
  assert.ok(readdirSync(dirname(path)).some(name => name.startsWith('checkpoint.corrupt-')));
}));

test('missing runtime privacy protection fails with a redacted diagnostic', () => sandbox((root, config) => {
  rmSync(join(root, '.contextory/.gitignore'));
  assert.throws(() => open(root, config), error => error instanceof StateError && !error.message.includes(root));
  assert.ok(!existsSync(join(root, '.contextory/state/checkpoint.json')));
}));

test('changing the configured output directory invalidates current status but retains success', () => sandbox((root, config) => {
  let store = open(root, config); store.discover([one]); store.commitExport(write(store, config));
  const success = store.snapshot().records[0]?.lastSuccessful; store.close();
  const changed = { ...config, output: { ...config.output, generated: 'new-generated' } }; mkdirSync(join(root, changed.output.generated));
  store = open(root, changed);
  assert.equal(store.unfinished()[0]?.status, 'changed'); assert.deepEqual(store.unfinished()[0]?.lastSuccessful, success);
  assert.ok(store.diagnostics.includes('output-location-changed')); store.close();
}));
