import test from 'node:test';
import assert from 'node:assert/strict';
import { JiraConnector } from '../src/connectors/jira/connector.js';
import { JiraSyncSource } from '../src/connectors/jira/sync-source.js';
import type { JiraRequest, JiraResponse, JiraTransport } from '../src/connectors/jira/transport.js';
import { ticketForError } from '../src/core/ticket-diagnostic.js';
import type { SyncReadActivity } from '../src/sync/activity.js';
import { SyncSourceError } from '../src/sync/source.js';

const now = '2026-10-13T14:00:00Z';
const identity = { connector: 'jira-cloud', instance: 'synthetic-cloud', immutableId: '1' };
const ok = (body: unknown): JiraResponse => ({ status: 200, body });
const issue = (key: unknown = 'TEST-1') => ok({ id: '1', ...(key === undefined ? {} : { key }), fields: {
  summary: 'Synthetic ticket', description: 'Description', customfield_10001: 'Criteria',
  status: { id: '1', name: 'Open' }, created: '2026-10-01T00:00:00Z', updated: '2026-10-01T00:00:00Z', attachment: [],
} });
const comment = (id: string) => ({ id, body: `Synthetic comment ${id}`, created: '2026-10-01T00:00:00Z', updated: '2026-10-01T00:00:00Z' });
const relationships = () => ok({ id: '1', fields: { subtasks: [], issuelinks: [] } });

function source(responses: JiraResponse[] | JiraTransport) {
  const requests: JiraRequest[] = [];
  const connector = new JiraConnector({ instance: identity.instance, siteUrl: 'https://fixture.atlassian.net',
    scope: { kind: 'jql', value: 'project = TEST ORDER BY created DESC' }, now: () => now,
    acceptanceCriteriaField: 'customfield_10001', retry: { maxAttempts: 1 }, transport: async request => {
      requests.push(request);
      if (typeof responses === 'function') return responses(request);
      const response = responses.shift(); assert.ok(response, 'unexpected request'); return response;
    } });
  return { source: new JiraSyncSource(connector, { now: () => now }), connector, requests };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('Jira sync activity precedes awaited detail, all comment pages and relationships', async () => {
  const stages = Array.from({ length: 4 }, () => ({ entered: deferred<void>(), response: deferred<JiraResponse>() }));
  const activity: SyncReadActivity[] = [];
  let index = 0;
  const { source: reader, requests } = source(async () => {
    const stage = stages[index++]; assert.ok(stage, 'unexpected request');
    stage.entered.resolve();
    return stage.response.promise;
  });
  let settled = false;
  const read = reader.read(identity, { onActivity: event => activity.push(event) });
  void read.then(() => { settled = true; }, () => { settled = true; });
  await stages[0]!.entered.promise;
  assert.deepEqual(activity, [{ phase: 'reading-ticket' }]);
  assert.equal(settled, false);

  stages[0]!.response.resolve(issue());
  await stages[1]!.entered.promise;
  assert.deepEqual(activity, [{ phase: 'reading-ticket' }, { phase: 'reading-comments', ticket: 'TEST-1' }]);
  assert.equal(requests[1]?.path, '/rest/api/3/issue/1/comment');
  assert.equal(requests[1]?.query?.startAt, '0');
  assert.equal(settled, false);

  stages[1]!.response.resolve(ok({ startAt: 0, total: 2, comments: [comment('11')] }));
  await stages[2]!.entered.promise;
  assert.deepEqual(activity, [{ phase: 'reading-ticket' }, { phase: 'reading-comments', ticket: 'TEST-1' }]);
  assert.equal(requests[2]?.path, '/rest/api/3/issue/1/comment');
  assert.equal(requests[2]?.query?.startAt, '1');
  assert.equal(settled, false);

  stages[2]!.response.resolve(ok({ startAt: 1, total: 2, comments: [comment('12')] }));
  await stages[3]!.entered.promise;
  assert.deepEqual(activity, [{ phase: 'reading-ticket' }, { phase: 'reading-comments', ticket: 'TEST-1' }, { phase: 'reading-relationships', ticket: 'TEST-1' }]);
  assert.equal(requests[3]?.query?.fields, 'parent,subtasks,issuelinks');
  assert.equal(settled, false);
  stages[3]!.response.resolve(relationships());
  const ticket = await read;
  assert.equal(ticket.comments.state, 'complete');
  assert.ok('items' in ticket.comments);
  assert.deepEqual(ticket.comments.items.map(item => item.immutableId), ['11', '12']);
  assert.equal(ticket.relationships.state, 'complete');
  assert.equal(requests.length, 4);
});

test('a later comment page failure preserves safe ticket attribution and source error classification', async () => {
  const activity: SyncReadActivity[] = [];
  const { source: reader, requests } = source([issue('TEST-42'),
    ok({ startAt: 0, total: 2, comments: [comment('11')] }), { status: 500, body: 'synthetic-private-error-body' }]);
  await assert.rejects(reader.read(identity, { onActivity: event => activity.push(event) }), error => {
    assert.ok(error instanceof SyncSourceError);
    assert.equal(error.code, 'retrieval-failed');
    assert.equal(error.retryable, true);
    assert.equal(ticketForError(error), 'TEST-42');
    assert.doesNotMatch(error.message, /synthetic-private-error-body/);
    assert.equal(Object.hasOwn(error, 'ticket'), false);
    return true;
  });
  assert.deepEqual(activity, [{ phase: 'reading-ticket' }, { phase: 'reading-comments', ticket: 'TEST-42' }]);
  assert.equal(requests.length, 3);
  assert.equal(requests[2]?.query?.startAt, '1');
});

test('relationship failure retains ticket attribution without changing access-denied semantics', async () => {
  const activity: SyncReadActivity[] = [];
  const { source: reader } = source([issue('TEST-42'), ok({ startAt: 0, total: 0, comments: [] }), { status: 403, body: {} }]);
  await assert.rejects(reader.read(identity, { onActivity: event => activity.push(event) }), error => {
    assert.ok(error instanceof SyncSourceError);
    assert.equal(error.code, 'access-denied');
    assert.equal(error.retryable, false);
    assert.equal(ticketForError(error), 'TEST-42');
    return true;
  });
  assert.deepEqual(activity, [{ phase: 'reading-ticket' }, { phase: 'reading-comments', ticket: 'TEST-42' }, { phase: 'reading-relationships', ticket: 'TEST-42' }]);
});

test('detail failure reports its phase without inventing a ticket key from the immutable ID or remote body', async () => {
  const activity: SyncReadActivity[] = [];
  const { source: reader, requests } = source([{ status: 404, body: { key: 'FAKE-99' } }]);
  await assert.rejects(reader.read(identity, { onActivity: event => activity.push(event) }), error => {
    assert.ok(error instanceof SyncSourceError);
    assert.equal(error.code, 'access-denied');
    assert.equal(ticketForError(error), undefined);
    assert.doesNotMatch(error.message, /FAKE-99/);
    return true;
  });
  assert.deepEqual(activity, [{ phase: 'reading-ticket' }]);
  assert.equal(requests.length, 1);
});

test('invalid or missing detail keys never appear in activity or failure attribution', async () => {
  for (const key of [null, 1, '', '12345', 'test-1', 'TEST-1\n', '\u001b[31mTEST-1', 'TÉST-1', 'TEST-0', 'https://fixture.atlassian.net/browse/TEST-1', `${'A'.repeat(63)}-1`]) {
    const activity: SyncReadActivity[] = [];
    const { source: reader } = source([issue(key), ok({ startAt: 0, total: 0, comments: [] }), { status: 500, body: {} }]);
    await assert.rejects(reader.read(identity, { onActivity: event => activity.push(event) }), error => {
      assert.ok(error instanceof SyncSourceError);
      assert.equal(ticketForError(error), undefined);
      return true;
    });
    assert.deepEqual(activity, [{ phase: 'reading-ticket' }, { phase: 'reading-comments' }, { phase: 'reading-relationships' }]);
  }
  const missing = issue();
  assert.ok(typeof missing.body === 'object' && missing.body !== null);
  Reflect.deleteProperty(missing.body, 'key');
  const activity: SyncReadActivity[] = [];
  const { source: reader } = source([missing, { status: 500, body: {} }]);
  await assert.rejects(reader.read(identity, { onActivity: event => activity.push(event) }), error => error instanceof SyncSourceError && ticketForError(error) === undefined);
  assert.deepEqual(activity, [{ phase: 'reading-ticket' }, { phase: 'reading-comments' }]);
});

test('discovery retains only a validated top-level Jira key without expanding search projections', async () => {
  const issues = [{ id: '1', key: 'TEST-1', fields: { updated: '2026-10-13T13:00:00.000+0000' } },
    { id: '2', key: 'TEST-2\n' }, { id: '3', key: 'test-3' }, { id: '4', key: '12345' },
    { id: '5', fields: { key: 'NESTED-5' }, displayKey: 'FAKE-5', sourceKey: 'FAKE-5' },
    { id: '6', key: 6 }, { id: '7', key: 'A_B2-7' }, { id: '8' }];
  const { source: scanner, requests } = source([ok({ issues, isLast: true })]);
  const result = await scanner.discover({ pageSize: 10 });
  assert.deepEqual(result.items, issues.map((value, index) => ({ identity: { ...identity, immutableId: value.id },
    ...(index === 0 ? { sourceKey: 'TEST-1', sourceUpdatedAt: '2026-10-13T13:00:00.000+00:00' } : {}),
    ...(index === 6 ? { sourceKey: 'A_B2-7' } : {}),
  })));
  assert.equal(result.complete, true);
  assert.deepEqual(requests[0]?.body?.fields, ['id', 'updated']);
  assert.equal(requests.length, 1);
  const plain = source([ok({ issues: [issues[0]], isLast: true })]);
  const ids = await plain.connector.discoverTicketIds({ scopeId: 'configured', pageSize: 10 });
  assert.equal(ids.state, 'page');
  assert.ok('items' in ids);
  assert.deepEqual(ids.items, [identity]);
  assert.deepEqual(plain.requests[0]?.body?.fields, ['id']);
});
