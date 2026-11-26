import test from 'node:test';
import assert from 'node:assert/strict';
import { JiraConnector } from 'contextory-jira/jira/connector.js';
import { JiraSyncSource } from 'contextory-jira/jira/sync-source.js';
import { normalizedRelevantContentHash } from '../src/core/relevant-content.js';
import type { JiraRequest, JiraResponse } from 'contextory-jira/jira/transport.js';

const { downloadDiagnostic } = await import(new URL('../../dist/download/diagnostics.js', import.meta.url).href) as typeof import('../src/download/diagnostics.js');
const { ticketForError } = await import(new URL('../../dist/core/ticket-diagnostic.js', import.meta.url).href) as typeof import('../src/core/ticket-diagnostic.js');

const start = '2026-10-13T14:00:00Z';
const identity = { connector: 'jira-cloud', instance: 'synthetic-cloud', immutableId: '1' };
const ok = (body: unknown): JiraResponse => ({ status: 200, body });
const issue = () => ok({ id: '1', key: 'TEST-1', fields: { summary: 'Ticket', description: 'Description', customfield_10001: 'Criteria', status: { id: '1', name: 'Open' }, created: '2026-10-01T00:00:00Z', updated: '2026-10-01T00:00:00Z', attachment: [] } });
const comment = (body: string) => ({ id: '11', body, created: '2026-10-01T00:00:00Z', updated: '2026-10-01T00:00:00Z' });
function source(responses: JiraResponse[], now = start, instance = identity.instance) {
  const requests: JiraRequest[] = [];
  const adapter = new JiraConnector({ instance, siteUrl: 'https://fixture.atlassian.net', scope: { kind: 'jql', value: 'project = TEST ORDER BY created DESC' }, now: () => now,
    acceptanceCriteriaField: 'customfield_10001', retry: { maxAttempts: 1 }, transport: async request => { requests.push(request); const response = responses.shift(); assert.ok(response, 'unexpected request'); return response; } });
  return { source: new JiraSyncSource(adapter, { now: () => now }), requests };
}

test('Jira sync source checkpoints select full first, incremental next, and complete reads daily', async () => {
  const initial = source([ok({ issues: [{ id: '1' }], isLast: true })]);
  const first = await initial.source.discover({ pageSize: 10 });
  assert.equal(first.discoveryMode, 'full'); assert.ok(first.checkpoint);
  assert.equal(initial.requests[0]?.body?.jql, 'project = TEST ORDER BY created DESC');
  const incremental = source([ok({ issues: [], isLast: true })], '2026-10-13T15:00:00Z');
  const second = await incremental.source.discover({ pageSize: 10, checkpoint: first.checkpoint });
  assert.equal(second.discoveryMode, 'incremental'); assert.ok(second.checkpoint);
  assert.match(String(incremental.requests[0]?.body?.jql), /AND updated >=/);
  const daily = source([ok({ issues: [{ id: '1' }], isLast: true })], '2026-10-14T14:00:00Z');
  const third = await daily.source.discover({ pageSize: 10, checkpoint: second.checkpoint });
  assert.equal(third.discoveryMode, 'full');
  assert.equal(daily.requests[0]?.body?.jql, 'project = TEST ORDER BY created DESC');
  assert.deepEqual(third.items, [{ identity }]);
});

test('explicit reconciliation forces a complete read even within the daily interval', async () => {
  const first = await source([ok({ issues: [], isLast: true })]).source.discover({ pageSize: 10 });
  assert.ok(first.checkpoint);
  const { source: next, requests } = source([ok({ issues: [], isLast: true })]);
  const result = await next.discover({ pageSize: 10, checkpoint: first.checkpoint, forceFull: true });
  assert.equal(result.discoveryMode, 'full');
  assert.equal(requests[0]?.body?.jql, 'project = TEST ORDER BY created DESC');
});

test('Jira scan mode is fixed during a resumed scan crossing the daily deadline', async () => {
  const initial = await source([ok({ issues: [], isLast: true })]).source.discover({ pageSize: 10 });
  assert.ok(initial.checkpoint);
  const first = await source([ok({ issues: [{ id: '1' }], isLast: false, nextPageToken: 'last' })], '2026-10-14T13:59:00Z').source.discover({ pageSize: 10, checkpoint: initial.checkpoint });
  assert.equal(first.discoveryMode, 'incremental'); assert.ok(first.nextCursor);
  const next = source([ok({ issues: [{ id: '2' }], isLast: true })], '2026-10-14T14:01:00Z');
  const result = await next.source.discover({ pageSize: 10, checkpoint: initial.checkpoint, pageCursor: first.nextCursor });
  assert.equal(result.discoveryMode, 'incremental');
  assert.equal(next.requests[0]?.body?.nextPageToken, 'last');
  assert.match(String(next.requests[0]?.body?.jql), /AND updated >=/);
});

test('Jira wrapper binds checkpoints and cursors to source configuration and prior scan input', async () => {
  const first = await source([ok({ issues: [], isLast: true })]).source.discover({ pageSize: 10 });
  assert.ok(first.checkpoint);
  const foreign = source([], start, 'other-cloud');
  await assert.rejects(foreign.source.discover({ pageSize: 10, checkpoint: first.checkpoint }), /Source retrieval/);
  assert.equal(foreign.requests.length, 0);
  const scan = await source([ok({ issues: [{ id: '1' }], isLast: false, nextPageToken: 'next' })]).source.discover({ pageSize: 10, checkpoint: first.checkpoint });
  assert.ok(scan.nextCursor);
  const next = source([]);
  await assert.rejects(next.source.discover({ pageSize: 10, pageCursor: scan.nextCursor }), /Source retrieval/);
  await assert.rejects(next.source.discover({ pageSize: 10, checkpoint: first.checkpoint, pageCursor: scan.nextCursor, forceFull: true }), /Source retrieval/);
  assert.equal(next.requests.length, 0);
});

test('partial discovery never advances the wrapper checkpoint', async () => {
  const result = await source([ok({ issues: [{ id: '1' }, { key: 'TEST-2' }], isLast: true })]).source.discover({ pageSize: 10 });
  assert.equal(result.complete, false); assert.equal(result.checkpoint, undefined);
  assert.deepEqual(result.items, [{ identity }]);
});

test('Jira wrapper queues optional revision hints in the discovery page before any detail read', async () => {
  const { source: scanner, requests } = source([ok({ issues: [{ id: '1', fields: { updated: '2026-10-13T13:00:00.000+0000' } }], isLast: true })]);
  const result = await scanner.discover({ pageSize: 10 });
  assert.deepEqual(result.items, [{ identity, sourceUpdatedAt: '2026-10-13T13:00:00.000+00:00' }]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.path, '/rest/api/3/search/jql');
});

test('complete rereads detect comment edit, removal and relationship changes without issue timestamp movement', async () => {
  const snapshots = [];
  for (const comments of [[comment('Original')], [comment('Edited')], []]) {
    const { source: reader } = source([issue(), ok({ startAt: 0, total: comments.length, comments }), ok({ id: '1', fields: { subtasks: [], issuelinks: [] } })]);
    snapshots.push(await reader.read(identity, {}));
  }
  const { source: linked } = source([issue(), ok({ startAt: 0, total: 0, comments: [] }), ok({ id: '1', fields: { subtasks: [], issuelinks: [{ id: '7', type: { name: 'Blocks', outward: 'blocks', inward: 'is blocked by' }, outwardIssue: { id: '2' } }] } })]);
  snapshots.push(await linked.read(identity, {}));
  assert.equal(new Set(snapshots.map(normalizedRelevantContentHash)).size, 4);
  assert.equal(new Set(snapshots.map(ticket => JSON.stringify(ticket.updatedAt))).size, 1);
});

test('a comment middle-page failure keeps detail work retryable instead of exporting a partial replacement', async () => {
  const { source: reader } = source([issue(), ok({ startAt: 0, total: 2, comments: [comment('first')] }), { status: 500, body: 'do-not-echo' }]);
  await assert.rejects(reader.read(identity, {}), error => error instanceof Error && error.message.includes('Source retrieval') && !error.message.includes('do-not-echo'));
});

test('a relationship retrieval failure remains retryable and does not look known-empty', async () => {
  const { source: reader } = source([issue(), ok({ startAt: 0, total: 0, comments: [] }), { status: 403, body: {} }]);
  await assert.rejects(reader.read(identity, {}), { code: 'access-denied' });
});


for (const [status, code] of [[401, 'jira-authentication'], [403, 'jira-permission'], [404, 'jira-not-found-or-inaccessible'], [429, 'jira-rate-limit'], [503, 'jira-unavailable']] as const) {
  test(`Jira source retains fixed diagnostics for HTTP ${status} ticket and discovery failures`, async () => {
    for (const stage of ['ticket', 'discovery']) {
      const { source: reader } = source([{ status, body: 'synthetic-private-remote-body' }]);
      await assert.rejects(stage === 'ticket' ? reader.read(identity, {}) : reader.discover({ pageSize: 10 }), error => {
        assert.equal(downloadDiagnostic(error).code, code);
        assert.doesNotMatch(JSON.stringify(downloadDiagnostic(error)), /synthetic-private/u);
        return true;
      });
    }
  });
}

test('Jira source reports comment pagination and changing-result failures with a safe ticket key', async () => {
  const cases = [
    { pages: [ok({ startAt: 99, total: 0, comments: [] })], code: 'jira-comment-pagination' },
    { pages: [ok({ startAt: 0, total: 2, comments: [comment('first')] }), ok({ startAt: 1, total: 1, comments: [] })], code: 'jira-changing-results' },
    { pages: [ok({ startAt: 0, total: 1, comments: [{ body: 'synthetic-private-comment' }] })], code: 'jira-invalid-comment' },
  ];
  for (const { pages, code } of cases) {
    const { source: reader } = source([issue(), ...pages]);
    await assert.rejects(reader.read(identity, {}), error => {
      assert.equal(downloadDiagnostic(error).code, code); assert.equal(ticketForError(error), 'TEST-1');
      assert.doesNotMatch(JSON.stringify(downloadDiagnostic(error)), /synthetic-private|first/u);
      return true;
    });
  }
});

test('Jira incomplete discovery retains a safe reason without source metadata', async () => {
  const result = await source([ok({ issues: [{ id: '1' }, { key: 'TEST-2', summary: 'synthetic-private-summary' }], isLast: true })]).source.discover({ pageSize: 10 });
  assert.equal(result.complete, false); assert.ok(result.failure); assert.equal(result.checkpoint, undefined);
  assert.equal(downloadDiagnostic(result.failure).code, 'jira-invalid-issue');
  assert.doesNotMatch(JSON.stringify(downloadDiagnostic(result.failure)), /synthetic-private/u);
});

test('Jira network and request deadline failures stay distinguishable', async () => {
  for (const [mode, code] of [['network', 'jira-network'], ['timeout', 'jira-timeout']] as const) {
    const connector = new JiraConnector({ instance: identity.instance, siteUrl: 'https://fixture.atlassian.net', scope: { kind: 'jql', value: 'project = TEST' },
      retry: { maxAttempts: 1, timeoutMs: 5, maxElapsedMs: 100, baseDelayMs: 0, maxDelayMs: 0 },
      transport: async () => { if (mode === 'network') throw new Error('synthetic-private-network-error'); return new Promise(() => {}); } });
    await assert.rejects(new JiraSyncSource(connector).read(identity, {}), error => {
      assert.equal(downloadDiagnostic(error).code, code);
      assert.doesNotMatch(JSON.stringify(downloadDiagnostic(error)), /synthetic-private/u);
      return true;
    });
  }
});


test('Jira relationship coverage failures keep their exact fixed reason', async () => {
  for (const [fields, code] of [
    [{ issuelinks: [] }, 'jira-subtasks-missing'],
    [{ subtasks: [] }, 'jira-issuelinks-missing'],
    [{ subtasks: [], issuelinks: [{ id: '7', type: { name: 'synthetic-private-label' } }] }, 'jira-issue-link-endpoint-missing'],
    [{ subtasks: [], issuelinks: [{ id: '7', type: { name: 'Blocks' }, outwardIssue: { id: '2' } }] }, 'jira-issue-link-label-missing'],
  ] as const) {
    const { source: reader } = source([issue(), ok({ startAt: 0, total: 0, comments: [] }), ok({ id: '1', fields })]);
    await assert.rejects(reader.read(identity, {}), error => {
      assert.equal(downloadDiagnostic(error).code, code);
      assert.equal(ticketForError(error), 'TEST-1');
      assert.doesNotMatch(JSON.stringify(downloadDiagnostic(error)), /synthetic-private/u);
      return true;
    });
  }
});
