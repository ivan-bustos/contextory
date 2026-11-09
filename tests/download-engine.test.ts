import test from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, readdirSync, symlinkSync, mkdirSync, existsSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeJiraComment } from '../src/connectors/jira/normalize.js';
import type { NormalizedTicket, SourceIdentity } from '../src/core/model.js';
import type { SyncDiscoveryPage, SyncSource } from '../src/sync/source.js';
import { validateDownloadConfig } from '../src/download/config.js';
import { readDownloadStatus, runDownload } from '../src/download/engine.js';
import { downloadDirectory, envelopeFingerprint, hasDownloadState, hashTicket, readDownloadState, readEnvelope, ticketId, ticketPath, withDownloadLock, writeDownloadState } from '../src/download/store.js';
import { sanitizeDownloadTicket } from '../src/download/sanitize.js';
import type { DownloadEnvelope, DownloadRecord } from '../src/download/store.js';
import { canonicalJson } from '../src/core/evidence.js';
import { RunLock } from '../src/state/files.js';
import { hostname } from 'node:os';
import { options, ticket } from './normalized-fixture.js';

const config = validateDownloadConfig({ schemaVersion: 2, downloadDirectory: 'downloads/jira', provider: { name: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', scope: { kind: 'project', value: 'DEMO' } } });
const directory = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'contextory-download-')));
const envelopes = (root: string): DownloadEnvelope[] => readdirSync(join(root, config.downloadDirectory)).filter(name => name.endsWith('.json')).map(name => readEnvelope(join(root, config.downloadDirectory, name)));
function markConverted(root: string, envelope: DownloadEnvelope): void {
  writeFileSync(ticketPath(root, config, envelope.id), `${canonicalJson({ ...envelope, conversion: { ...envelope.conversion, status: 'converted' } })}\n`);
}
class Source implements SyncSource {
  readonly id = 'jira-cloud'; readonly instance = 'sample-cloud';
  reads: string[] = []; requests: Parameters<SyncSource['discover']>[0][] = [];
  constructor(public tickets: NormalizedTicket[], public pages?: SyncDiscoveryPage[], public fail = new Set<string>()) {}
  async discover(request: Parameters<SyncSource['discover']>[0]): Promise<SyncDiscoveryPage> {
    this.requests.push(request);
    return this.pages?.shift() ?? { items: this.tickets.map(ticket => ({ identity: ticket.identity })), nextCursor: null, checkpoint: 'checkpoint-1', complete: true };
  }
  async read(identity: SourceIdentity): Promise<NormalizedTicket> {
    this.reads.push(identity.immutableId);
    if (this.fail.has(identity.immutableId)) throw new Error('Never display secret remote errors');
    return this.tickets.find(ticket => ticket.identity.immutableId === identity.immutableId)!;
  }
}
test('start initializes automatically while resume requires existing state', async () => {
  const root = directory(); const source = new Source([ticket('1')]);
  try {
    assert.equal(hasDownloadState(root), false);
    await assert.rejects(runDownload({ root, config, source, mode: 'resume' }));
    assert.equal(existsSync(join(root, '.contextory')), false);
    assert.equal(source.requests.length, 0);
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).downloaded, 1);
    assert.equal(envelopes(root).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('initial pagination persists every type as JSON, without producing OKF; later unchanged reads do not requeue', async () => {
  const root = directory();
  const tickets = ['Story', 'Bug', 'Epic', 'Subtask', 'Custom type'].map((name, index) => ({ ...ticket(String(index + 1)), vendorMetadata: { issueType: { id: String(index), name } } }));
  const source = new Source(tickets, [
    { items: tickets.slice(0, 2).map(ticket => ({ identity: ticket.identity })), nextCursor: 'next' },
    { items: tickets.slice(2).map(ticket => ({ identity: ticket.identity })), nextCursor: null, checkpoint: 'checkpoint-1' },
  ]);
  try {
    const progress: number[] = [];
    const result = await runDownload({ root, config, source, mode: 'start', onProgress: event => progress.push(event.downloaded) });
    assert.equal(result.status, 'complete'); assert.equal(result.downloaded, 5); assert.ok(progress.includes(1));
    assert.equal(source.requests[1]?.pageCursor, 'next');
    assert.equal(readDownloadState(root, config).checkpoint, 'checkpoint-1');
    assert.equal(envelopes(root).length, 5);
    assert.equal(existsSync(join(root, config.downloadDirectory, 'generated')), false);
    assert.equal(existsSync(join(root, config.downloadDirectory, 'notes')), false);
    for (const envelope of envelopes(root)) markConverted(root, envelope);
    const before = readdirSync(join(root, config.downloadDirectory)).map(name => readFileSync(join(root, config.downloadDirectory, name), 'utf8'));
    const repeat = new Source(tickets);
    const second = await runDownload({ root, config, source: repeat, mode: 'start' });
    assert.equal(second.unchanged, 5); assert.equal(second.pending, 0);
    assert.deepEqual(readdirSync(join(root, config.downloadDirectory)).map(name => readFileSync(join(root, config.downloadDirectory, name), 'utf8')), before);
    assert.equal(repeat.requests[0]?.checkpoint, 'checkpoint-1');
    const resumed = new Source(tickets);
    assert.equal((await runDownload({ root, config, source: resumed, mode: 'resume' })).status, 'complete');
    assert.equal(resumed.requests.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('ticket bound pauses with persisted cursor and pending work; resume finishes without rereading completed tickets', async () => {
  const root = directory(); const source = new Source([ticket('1'), ticket('2'), ticket('3')]);
  const bounded = { ...config, limits: { ...config.limits, maxTickets: 1 } };
  try {
    for (let index = 0; index < 3; index++) {
      const result = await runDownload({ root, config: bounded, source, mode: index ? 'resume' : 'start' });
      assert.equal(result.status, index === 2 ? 'complete' : 'paused');
      if (index < 2) assert.equal(readDownloadState(root, config).checkpoint, undefined);
    }
    assert.deepEqual(source.reads, ['1', '2', '3']); assert.equal(source.requests.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('failed tickets do not block other downloads or advance watermark and retry on resume', async () => {
  const root = directory(); const source = new Source([ticket('1'), ticket('2')], undefined, new Set(['1']));
  try {
    const first = await runDownload({ root, config, source, mode: 'start' });
    assert.equal(first.status, 'incomplete'); assert.equal(first.failed, 1); assert.equal(first.downloaded, 1);
    assert.equal(readDownloadState(root, config).checkpoint, undefined);
    source.fail.clear();
    const second = await runDownload({ root, config, source, mode: 'resume' });
    assert.equal(second.status, 'complete'); assert.equal(second.downloaded, 1);
    assert.deepEqual(source.reads, ['1', '2', '1']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('abort during a read preserves already completed work and retries the interrupted ticket', async () => {
  const root = directory(); const source = new Source([ticket('1'), ticket('2')]); const controller = new AbortController();
  const original = source.read.bind(source);
  source.read = async identity => { if (identity.immutableId === '2') { controller.abort(); throw new Error(); } return original(identity); };
  try {
    assert.equal((await runDownload({ root, config, source, mode: 'start', signal: controller.signal })).status, 'paused');
    assert.equal(envelopes(root).length, 1);
    source.read = original;
    assert.equal((await runDownload({ root, config, source, mode: 'resume' })).status, 'complete');
    assert.deepEqual(source.reads, ['1', '2']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('partial discovery rechecks coverage from last committed checkpoint rather than silently completing', async () => {
  const root = directory(); const source = new Source([ticket('1')], [{ items: [{ identity: ticket('1').identity }], nextCursor: null, complete: false }]);
  try {
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).status, 'incomplete');
    assert.equal(readDownloadState(root, config).checkpoint, undefined);
    assert.equal((await runDownload({ root, config, source, mode: 'resume' })).status, 'complete');
    assert.equal(source.requests.length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('comment edits and deletions, relationship changes and updated timestamps create new revisions', async () => {
  const root = directory(); const original = ticket('1'); const source = new Source([original]);
  const comment = normalizeJiraComment({ id: 'comment', body: 'Comment v1', created: '2026-10-01T08:00:00Z', updated: '2026-10-01T08:00:00Z' }, { ...options, ticket: original.identity });
  const variants: NormalizedTicket[] = [original,
    { ...original, comments: { state: 'complete', items: [comment] } },
    { ...original, comments: { state: 'complete', items: [{ ...comment, body: { state: 'available', value: { format: 'plain', text: 'Comment v2' } } }] } },
    { ...original, relationships: { state: 'complete', items: [{ source: original.identity, target: ticket('2').identity, kind: 'blocks', sourceType: 'blocks', direction: 'outbound', sourceUrls: [], vendorMetadata: {} }] } },
    { ...original, updatedAt: { state: 'available', value: '2026-10-09T08:00:00Z' } }];
  try {
    const revisions = new Set<string>();
    for (const next of variants) {
      source.tickets = [next];
      assert.equal((await runDownload({ root, config, source, mode: 'start' })).downloaded, 1);
      const envelope = envelopes(root)[0]!; revisions.add(envelope.revision);
      assert.deepEqual(envelope.conversion, { status: 'awaiting-conversion', reason: revisions.size === 1 ? 'new' : 'updated' });
      assert.equal(envelopes(root).length, 1);
      markConverted(root, envelope);
    }
    assert.equal(revisions.size, variants.length);
    const laterObservation = { ...variants[1]!, evidence: { ...variants[1]!.evidence, observedAt: '2026-11-06T12:00:00Z' }, comments: { state: 'complete' as const, items: [{ ...comment, evidence: { ...comment.evidence, observedAt: '2026-11-06T12:00:00Z' } }] } };
    assert.equal(hashTicket(sanitizeDownloadTicket(variants[1]!)), hashTicket(sanitizeDownloadTicket(laterObservation)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('corrupt or missing pending JSON and changed scope fail closed without advancing watermark', async () => {
  const root = directory(); const source = new Source([ticket('1')]);
  try {
    await runDownload({ root, config, source, mode: 'start' });
    const envelope = envelopes(root)[0]!;
    writeFileSync(ticketPath(root, config, envelope.id), '{broken');
    await assert.rejects(runDownload({ root, config, source, mode: 'start' }));
    assert.throws(() => readDownloadStatus(root, config));
    const changed = { ...config, provider: { ...config.provider, scope: { kind: 'project' as const, value: 'OTHER' } } };
    assert.throws(() => readDownloadState(root, changed));
    assert.doesNotMatch(readFileSync(join(downloadDirectory(root), 'state.json'), 'utf8'), /Never display/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('provider cursor loops are rejected and filesystem symlinks cannot redirect JSON writes', async () => {
  const root = directory(); const outside = directory(); const source = new Source([], [{ items: [], nextCursor: 'repeat' }, { items: [], nextCursor: 'repeat' }]);
  try {
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).status, 'incomplete');
    assert.equal(readDownloadState(root, config).checkpoint, undefined);
    if (process.platform !== 'win32') {
      rmSync(join(root, config.downloadDirectory), { recursive: true }); symlinkSync(outside, join(root, config.downloadDirectory));
      await assert.rejects(runDownload({ root, config, source: new Source([ticket('1')]), mode: 'start' }));
      assert.deepEqual(readdirSync(outside), []);
    }
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test('downloadedAt is successful read completion in UTC and remains unchanged after conversion', async t => {
  const root = directory(); const source = new Source([ticket('1')]);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-09T10:00:00.000Z') });
  const original = source.read.bind(source);
  source.read = async identity => { const result = await original(identity); t.mock.timers.setTime(Date.parse('2026-11-09T10:00:05.000Z')); return result; };
  try {
    await runDownload({ root, config, source, mode: 'start' });
    const envelope = envelopes(root)[0]!; const state = readDownloadState(root, config);
    assert.equal(envelope.downloadedAt, '2026-11-09T10:00:05.000Z');
    assert.equal(state.tickets[envelope.id]!.readStartedAt, '2026-11-09T10:00:00.000Z');
    assert.deepEqual(envelope.ticket.updatedAt, source.tickets[0]!.updatedAt);
    markConverted(root, envelope);
    source.read = original; t.mock.timers.setTime(Date.parse('2026-11-09T11:00:00.000Z'));
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).unchanged, 1);
    assert.equal(envelopes(root)[0]!.downloadedAt, envelope.downloadedAt);
    assert.equal(envelopes(root)[0]!.conversion.status, 'converted');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('discovery updates after download or during a prior read requeue unchanged content, with updated reason', async t => {
  const root = directory();
  const missing: NormalizedTicket = { ...ticket('1'), updatedAt: { state: 'missing', diagnostic: { code: 'absent', message: 'Source supplies no ticket timestamp.' } } };
  const source = new Source([missing]); const id = ticketId(missing.identity);
  const old = '2026-11-09T09:59:00.000Z'; const during = '2026-11-09T10:00:03.000Z'; const after = '2026-11-09T10:00:09.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-09T10:00:00.000Z') });
  source.pages = [{ items: [{ identity: missing.identity, sourceUpdatedAt: old }], nextCursor: null, checkpoint: 'one' }];
  const original = source.read.bind(source);
  source.read = async identity => { const result = await original(identity); t.mock.timers.setTime(Date.parse('2026-11-09T10:00:05.000Z')); return result; };
  try {
    await runDownload({ root, config, source, mode: 'start' });
    const first = envelopes(root)[0]!; markConverted(root, first);
    assert.equal(first.downloadedAt, '2026-11-09T10:00:05.000Z');
    source.read = original;
    for (const [stamp, now] of [[during, '2026-11-09T10:00:07.000Z'], [after, '2026-11-09T10:00:11.000Z']]) {
      t.mock.timers.setTime(Date.parse(now!));
      source.pages = [{ items: [{ identity: missing.identity, sourceUpdatedAt: stamp! }], nextCursor: null, checkpoint: stamp! }];
      const result = await runDownload({ root, config, source, mode: 'start' });
      assert.equal(result.downloaded, 1); assert.equal(result.unchanged, 0);
      const next = envelopes(root)[0]!;
      assert.equal(next.revision, first.revision);
      assert.equal(next.downloadedAt, now);
      assert.deepEqual(next.conversion, { status: 'awaiting-conversion', reason: 'updated' });
      assert.deepEqual(next.ticket.updatedAt, missing.updatedAt);
      assert.equal(readDownloadState(root, config).tickets[id]!.sourceUpdatedAt, stamp);
      markConverted(root, next);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('future source timestamps are kept truthfully without endless unchanged rewrites', async t => {
  const root = directory(); const future = '2099-01-01T00:00:00Z';
  const futureTicket: NormalizedTicket = { ...ticket('1'), updatedAt: { state: 'available', value: future } };
  const source = new Source([futureTicket]);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-09T10:00:00.000Z') });
  try {
    await runDownload({ root, config, source, mode: 'start' });
    const first = envelopes(root)[0]!; markConverted(root, first);
    source.pages = [{ items: [{ identity: futureTicket.identity, sourceUpdatedAt: future }], nextCursor: null }];
    t.mock.timers.setTime(Date.parse('2026-11-09T10:01:00.000Z'));
    const result = await runDownload({ root, config, source, mode: 'start' });
    assert.equal(result.unchanged, 1); assert.equal(result.downloaded, 0); assert.equal(result.pending, 0);
    assert.equal(envelopes(root)[0]!.downloadedAt, first.downloadedAt);
    assert.deepEqual(envelopes(root)[0]!.ticket.updatedAt, { state: 'available', value: future });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('missing source timestamps use content comparison; invalid discovery and ticket timestamps fail closed', async () => {
  const root = directory();
  const missing: NormalizedTicket = { ...ticket('1'), updatedAt: { state: 'missing', diagnostic: { code: 'absent', message: 'No source timestamp.' } } };
  const source = new Source([missing]);
  try {
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).downloaded, 1);
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).unchanged, 1);
    const before = readFileSync(ticketPath(root, config, ticketId(missing.identity)), 'utf8');
    for (const invalid of ['not-a-date', '2026-02-30T01:00:00Z', '2026-11-09T10:00:00']) {
      source.pages = [{ items: [{ identity: missing.identity, sourceUpdatedAt: invalid }], nextCursor: null, checkpoint: 'unsafe' }];
      const result = await runDownload({ root, config, source, mode: 'start' });
      assert.equal(result.status, 'incomplete'); assert.equal(result.failed, 1);
      assert.equal(readDownloadState(root, config).checkpoint, 'checkpoint-1');
      assert.equal(readFileSync(ticketPath(root, config, ticketId(missing.identity)), 'utf8'), before);
    }
    source.tickets = [{ ...missing, updatedAt: { state: 'available', value: 'invalid' } }];
    const invalidRead = await runDownload({ root, config, source, mode: 'resume' });
    assert.equal(invalidRead.status, 'incomplete');
    assert.equal(readFileSync(ticketPath(root, config, ticketId(missing.identity)), 'utf8'), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('stale reads do not hide the discovery version and retry on resume', async () => {
  const root = directory(); const original = ticket('1');
  const updated = '2026-11-08T10:00:00Z';
  const source = new Source([original], [{ items: [{ identity: original.identity, sourceUpdatedAt: updated }], nextCursor: null, checkpoint: 'new' }]);
  try {
    const result = await runDownload({ root, config, source, mode: 'start' });
    assert.equal(result.status, 'incomplete'); assert.equal(result.downloaded, 0);
    assert.equal(readDownloadState(root, config).checkpoint, undefined);
    assert.equal(readDownloadState(root, config).scan!.pending[0]!.sourceUpdatedAt, updated);
    source.tickets = [{ ...original, updatedAt: { state: 'available', value: updated } }];
    assert.equal((await runDownload({ root, config, source, mode: 'resume' })).status, 'complete');
    assert.equal(readDownloadState(root, config).checkpoint, 'new');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** Simulate the two durable states on either side of a process crash. */
function stageWrite(root: string, raw: NormalizedTicket, outputWritten: boolean): DownloadEnvelope {
  const clean = sanitizeDownloadTicket(raw); const id = ticketId(clean.identity);
  const state = readDownloadState(root, config); const old = state.tickets[id];
  const envelope: DownloadEnvelope = { schemaVersion: 2, id, revision: hashTicket(clean), downloadedAt: '2026-11-09T12:30:00.000Z',
    conversion: { status: 'awaiting-conversion', reason: old ? 'updated' : 'new' }, ticket: clean };
  const record: DownloadRecord = { identity: clean.identity, revision: envelope.revision, downloadedAt: envelope.downloadedAt,
    readStartedAt: '2026-11-09T12:29:59.000Z', fingerprint: envelopeFingerprint(envelope) };
  state.scan = { done: true, coverage: true, candidateCheckpoint: 'after-crash', pending: [{ identity: raw.identity }], seen: [id], cursors: [] };
  state.write = { id, record };
  withDownloadLock(root, () => writeDownloadState(root, state));
  if (outputWritten) writeFileSync(ticketPath(root, config, id), `${canonicalJson(envelope)}\n`);
  return envelope;
}
for (const prior of [false, true]) for (const outputWritten of [false, true]) {
  test(`journal recovers crash ${outputWritten ? 'after' : 'before'} JSON replace for ${prior ? 'updated' : 'new'} ticket`, async () => {
    const root = directory(); const source = new Source(prior ? [ticket('1')] : []);
    try {
      await runDownload({ root, config, source, mode: 'start' });
      const changed: NormalizedTicket = { ...ticket('1'), title: { state: 'available', value: 'Updated after interruption' } };
      const envelope = stageWrite(root, changed, outputWritten);
      source.tickets = [changed]; source.reads = [];
      if (outputWritten) markConverted(root, envelope); // Consumer may finish before checkpoint recovery.
      const result = await runDownload({ root, config, source, mode: 'resume' });
      assert.equal(result.status, 'complete'); assert.equal(result.downloaded, 1);
      assert.equal(source.reads.length, outputWritten ? 0 : 1);
      const saved = envelopes(root)[0]!;
      assert.equal(saved.revision, envelope.revision);
      assert.equal(saved.conversion.status, outputWritten ? 'converted' : 'awaiting-conversion');
      assert.equal(saved.conversion.reason, prior ? 'updated' : 'new');
      if (outputWritten) assert.equal(saved.downloadedAt, envelope.downloadedAt);
      assert.equal(readDownloadState(root, config).write, undefined);
      assert.equal(readDownloadState(root, config).checkpoint, 'after-crash');
      assert.equal(envelopes(root).length, 1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test('journal recovery never adopts a modified output file', async () => {
  const root = directory(); const source = new Source([ticket('1')]);
  try {
    await runDownload({ root, config, source, mode: 'start' });
    const envelope = stageWrite(root, { ...ticket('1'), title: { state: 'available', value: 'Next version' } }, true);
    const modified = { ...envelope, downloadedAt: '2026-11-09T13:00:00.000Z' };
    const path = ticketPath(root, config, envelope.id); const content = canonicalJson(modified);
    writeFileSync(path, content);
    await assert.rejects(runDownload({ root, config, source, mode: 'resume' }));
    assert.equal(readFileSync(path, 'utf8'), content);
    assert.equal(readDownloadState(root, config).checkpoint, 'checkpoint-1');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('untracked, edited, removed, symlinked and hard-linked output files are never overwritten', async () => {
  for (const conflict of ['untracked', 'edited', 'removed', 'symlink', 'hardlink', 'directory']) {
    if (process.platform === 'win32' && ['symlink', 'hardlink'].includes(conflict)) continue;
    const root = directory(); const outside = directory(); const source = new Source([ticket('1')]);
    const path = ticketPath(root, config, ticketId(source.tickets[0]!.identity));
    try {
      if (conflict === 'untracked') {
        mkdirSync(join(root, config.downloadDirectory), { recursive: true }); writeFileSync(path, 'User-owned document');
      } else {
        await runDownload({ root, config, source, mode: 'start' });
        if (conflict === 'edited') {
          const envelope = envelopes(root)[0]!;
          const changedTicket = { ...envelope.ticket, title: { state: 'available' as const, value: 'User local edit' } };
          writeFileSync(path, canonicalJson({ ...envelope, revision: hashTicket(changedTicket), ticket: changedTicket }));
        } else {
          rmSync(path); const other = join(outside, 'private.txt'); writeFileSync(other, 'Do not touch');
          if (conflict === 'symlink') symlinkSync(other, path);
          if (conflict === 'hardlink') linkSync(other, path);
          if (conflict === 'directory') mkdirSync(path);
        }
      }
      const before = existsSync(path) && conflict !== 'directory' ? readFileSync(path, 'utf8') : undefined;
      source.tickets = [{ ...ticket('1'), title: { state: 'available', value: 'Remote changed' } }];
      if (conflict === 'untracked') {
        const result = await runDownload({ root, config, source, mode: 'start' });
        assert.equal(result.status, 'incomplete'); assert.equal(result.downloaded, 0);
        assert.equal(readDownloadState(root, config).scan!.pending.length, 1);
      } else await assert.rejects(runDownload({ root, config, source, mode: 'start' }));
      if (before !== undefined) assert.equal(readFileSync(path, 'utf8'), before);
      if (conflict === 'removed') assert.equal(existsSync(path), false);
    } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
  }
});

test('private namespace preserves all previous files and absent discovery never deletes tickets', async () => {
  const root = directory(); const source = new Source([ticket('1')]);
  try {
    mkdirSync(join(root, '.contextory', 'download', 'inbox'), { recursive: true });
    writeFileSync(join(root, '.contextory', 'download', 'state.json'), 'Existing user state');
    writeFileSync(join(root, '.contextory', 'download', 'inbox', 'old.json'), 'Existing user export');
    mkdirSync(join(root, config.downloadDirectory), { recursive: true }); writeFileSync(join(root, config.downloadDirectory, 'notes.txt'), 'Handwritten');
    await runDownload({ root, config, source, mode: 'start' });
    const saved = readFileSync(ticketPath(root, config, ticketId(ticket('1').identity)), 'utf8');
    source.tickets = [];
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).status, 'complete');
    assert.equal(readFileSync(ticketPath(root, config, ticketId(ticket('1').identity)), 'utf8'), saved);
    assert.equal(readFileSync(join(root, '.contextory', 'download', 'state.json'), 'utf8'), 'Existing user state');
    assert.equal(readFileSync(join(root, '.contextory', 'download', 'inbox', 'old.json'), 'utf8'), 'Existing user export');
    assert.equal(readFileSync(join(root, config.downloadDirectory, 'notes.txt'), 'utf8'), 'Handwritten');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('active locks block a competing run while verified abandoned locks recover automatically', async () => {
  const root = directory(); const source = new Source([ticket('1')]);
  try {
    await runDownload({ root, config, source, mode: 'start' });
    for (const name of ['run.lock', 'state.lock']) {
      const path = join(downloadDirectory(root), name); const lock = new RunLock(path);
      try { await assert.rejects(runDownload({ root, config, source, mode: 'start' })); }
      finally { lock.close(); }
      writeFileSync(path, JSON.stringify({ schemaVersion: 1, pid: 2147483647, hostname: hostname(), nonce: 'abandoned' }));
      assert.equal((await runDownload({ root, config, source, mode: 'start' })).status, 'complete');
      assert.equal(existsSync(path), false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a changed older source read cannot replace a newer download when discovery omits its timestamp', async () => {
  const root = directory(); const source = new Source([ticket('1')]);
  try {
    await runDownload({ root, config, source, mode: 'start' });
    const path = ticketPath(root, config, ticketId(ticket('1').identity)); const before = readFileSync(path, 'utf8');
    source.tickets = [{ ...ticket('1'), updatedAt: { state: 'available', value: '2026-10-07T08:00:00Z' }, title: { state: 'available', value: 'Outdated body' } }];
    source.pages = [{ items: [{ identity: ticket('1').identity }], nextCursor: null, checkpoint: 'new-checkpoint' }];
    const result = await runDownload({ root, config, source, mode: 'start' });
    assert.equal(result.status, 'incomplete'); assert.equal(result.failed, 1); assert.equal(result.downloaded, 0);
    assert.equal(readFileSync(path, 'utf8'), before); assert.equal(readDownloadState(root, config).checkpoint, 'checkpoint-1');
    source.tickets = [ticket('1')];
    assert.equal((await runDownload({ root, config, source, mode: 'resume' })).status, 'complete');
    assert.equal(readDownloadState(root, config).checkpoint, 'new-checkpoint');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const damage of ['missing', 'changed']) for (const timing of ['before-run', 'during-discovery']) {
  test(`${damage} tracked output ${timing} cannot be hidden by empty incremental discovery`, async () => {
    const root = directory(); const source = new Source([ticket('1')]);
    try {
      await runDownload({ root, config, source, mode: 'start' });
      const path = ticketPath(root, config, ticketId(ticket('1').identity));
      const mutateFile = (): void => { if (damage === 'missing') rmSync(path); else writeFileSync(path, '{changed'); };
      const beforeCalls = source.requests.length;
      if (timing === 'before-run') mutateFile();
      source.discover = async request => {
        source.requests.push(request); if (timing === 'during-discovery') mutateFile();
        return { items: [], nextCursor: null, checkpoint: 'new-checkpoint' };
      };
      await assert.rejects(runDownload({ root, config, source, mode: 'start' }));
      assert.equal(source.requests.length, beforeCalls + (timing === 'before-run' ? 0 : 1));
      assert.equal(readDownloadState(root, config).checkpoint, 'checkpoint-1');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test('journal recovery syncs the output directory before acknowledging a failed post-rename flush', async t => {
  const root = directory(); const source = new Source([ticket('1')]);
  const output = join(root, config.downloadDirectory); let outputSyncs = 0; let failOutputSync = true;
  const originalSync = fs.fsyncSync;
  const mocked = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    const info = fs.fstatSync(fd);
    if (info.isDirectory() && existsSync(output)) {
      const target = fs.statSync(output);
      if (info.ino === target.ino && info.dev === target.dev) {
        outputSyncs++;
        if (failOutputSync) throw new Error('Simulated output directory flush failure');
      }
    }
    originalSync(fd);
  });
  syncBuiltinESMExports();
  try {
    const first = await runDownload({ root, config, source, mode: 'start' });
    assert.equal(first.status, 'incomplete'); assert.equal(first.downloaded, 0); assert.equal(outputSyncs, 1);
    assert.ok(readDownloadState(root, config).write); assert.equal(readDownloadState(root, config).checkpoint, undefined);
    await assert.rejects(runDownload({ root, config, source, mode: 'resume' }));
    assert.equal(outputSyncs, 2); assert.ok(readDownloadState(root, config).write);
    assert.equal(readDownloadState(root, config).checkpoint, undefined);
    failOutputSync = false;
    const recovered = await runDownload({ root, config, source, mode: 'resume' });
    assert.equal(recovered.status, 'complete'); assert.equal(outputSyncs, 3);
    assert.equal(readDownloadState(root, config).checkpoint, 'checkpoint-1');
    assert.equal(readDownloadState(root, config).write, undefined);
    assert.equal(source.reads.length, 1);
  } finally {
    mocked.mock.restore(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true });
  }
});
