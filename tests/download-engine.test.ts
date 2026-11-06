import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeJiraComment } from '../src/connectors/jira/normalize.js';
import type { NormalizedTicket, SourceIdentity } from '../src/core/model.js';
import type { SyncDiscoveryPage, SyncSource } from '../src/sync/source.js';
import { validateDownloadConfig } from '../src/download/config.js';
import { initializeDownload, runDownload } from '../src/download/engine.js';
import { downloadDirectory, hashTicket, inboxPath, readDownloadState, readEnvelope, ticketId, withDownloadLock, writeDownloadState, writeEnvelope } from '../src/download/store.js';
import { sanitizeDownloadTicket } from '../src/download/sanitize.js';
import { listInbox } from '../src/download/conversion.js';
import { options, ticket } from './normalized-fixture.js';

const config = validateDownloadConfig({ schemaVersion: 2, provider: { name: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', scope: { kind: 'project', value: 'DEMO' } } });
const directory = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'contextory-download-')));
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
test('resume immediately after initialization performs the initial download', async () => {
  const root = directory(); const source = new Source([ticket('1')]);
  try {
    initializeDownload({ root, config, source });
    assert.equal((await runDownload({ root, config, source, mode: 'resume' })).downloaded, 1);
    assert.equal(listInbox(root, config).items.length, 1);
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
    initializeDownload({ root, config, source });
    const progress: number[] = [];
    const result = await runDownload({ root, config, source, mode: 'start', onProgress: event => progress.push(event.downloaded) });
    assert.equal(result.status, 'complete'); assert.equal(result.downloaded, 5); assert.ok(progress.includes(1));
    assert.equal(source.requests[1]?.pageCursor, 'next');
    assert.equal(readDownloadState(root, config).checkpoint, 'checkpoint-1');
    assert.equal(listInbox(root, config).items.length, 5);
    assert.deepEqual(readdirSync(join(root, config.output, 'generated')), []);
    withDownloadLock(root, () => { const state = readDownloadState(root, config); for (const entry of Object.values(state.tickets)) entry.pending = false; writeDownloadState(root, state); });
    const repeat = new Source(tickets);
    const second = await runDownload({ root, config, source: repeat, mode: 'start' });
    assert.equal(second.unchanged, 5); assert.equal(second.pending, 0);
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
    initializeDownload({ root, config, source });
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
    initializeDownload({ root, config, source });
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
    initializeDownload({ root, config, source });
    assert.equal((await runDownload({ root, config, source, mode: 'start', signal: controller.signal })).status, 'paused');
    assert.equal(listInbox(root, config).items.length, 1);
    source.read = original;
    assert.equal((await runDownload({ root, config, source, mode: 'resume' })).status, 'complete');
    assert.deepEqual(source.reads, ['1', '2']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('partial discovery rechecks coverage from last committed checkpoint rather than silently completing', async () => {
  const root = directory(); const source = new Source([ticket('1')], [{ items: [{ identity: ticket('1').identity }], nextCursor: null, complete: false }]);
  try {
    initializeDownload({ root, config, source });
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
    { ...original, updatedAt: { state: 'available', value: '2026-10-02T08:00:00Z' } }];
  try {
    initializeDownload({ root, config, source });
    const revisions = new Set<string>();
    for (const next of variants) {
      source.tickets = [next];
      assert.equal((await runDownload({ root, config, source, mode: 'start' })).downloaded, 1);
      const envelope = listInbox(root, config).items[0]!; revisions.add(envelope.revision);
    }
    assert.equal(revisions.size, variants.length);
    const laterObservation = { ...variants[1]!, evidence: { ...variants[1]!.evidence, observedAt: '2026-11-06T12:00:00Z' }, comments: { state: 'complete' as const, items: [{ ...comment, evidence: { ...comment.evidence, observedAt: '2026-11-06T12:00:00Z' } }] } };
    assert.equal(hashTicket(sanitizeDownloadTicket(variants[1]!)), hashTicket(sanitizeDownloadTicket(laterObservation)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('an inbox file durable before checkpoint commit is safely replayed without duplicating work', async () => {
  const root = directory(); const source = new Source([ticket('1')]);
  try {
    initializeDownload({ root, config, source });
    const clean = sanitizeDownloadTicket(source.tickets[0]!); const id = ticketId(clean.identity); const revision = hashTicket(clean);
    writeEnvelope(root, { schemaVersion: 1, id, revision, ticket: clean });
    assert.equal(readDownloadState(root, config).tickets[id], undefined);
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).status, 'complete');
    assert.equal(readdirSync(join(downloadDirectory(root), 'inbox')).length, 1);
    assert.deepEqual(readEnvelope(inboxPath(root, id, revision)).ticket, clean);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('corrupt or missing pending JSON and changed scope fail closed without advancing watermark', async () => {
  const root = directory(); const source = new Source([ticket('1')]);
  try {
    initializeDownload({ root, config, source }); await runDownload({ root, config, source, mode: 'start' });
    const envelope = listInbox(root, config).items[0]!;
    writeFileSync(inboxPath(root, envelope.id, envelope.revision), '{broken');
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).status, 'incomplete');
    assert.throws(() => listInbox(root, config));
    const changed = { ...config, provider: { ...config.provider, scope: { kind: 'project' as const, value: 'OTHER' } } };
    assert.throws(() => readDownloadState(root, changed));
    assert.doesNotMatch(readFileSync(join(downloadDirectory(root), 'state.json'), 'utf8'), /Never display/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('provider cursor loops are rejected and filesystem symlinks cannot redirect inbox writes', async () => {
  const root = directory(); const outside = directory(); const source = new Source([], [{ items: [], nextCursor: 'repeat' }, { items: [], nextCursor: 'repeat' }]);
  try {
    initializeDownload({ root, config, source });
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).status, 'incomplete');
    assert.equal(readDownloadState(root, config).checkpoint, undefined);
    if (process.platform !== 'win32') {
      rmSync(join(downloadDirectory(root), 'inbox'), { recursive: true }); symlinkSync(outside, join(downloadDirectory(root), 'inbox'));
      const clean = sanitizeDownloadTicket(ticket('1'));
      assert.throws(() => writeEnvelope(root, { schemaVersion: 1, id: ticketId(clean.identity), revision: hashTicket(clean), ticket: clean }));
      assert.deepEqual(readdirSync(outside), []);
    }
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});
