import test from 'node:test';
import assert from 'node:assert/strict';
import { JiraConnector } from '../src/connectors/jira/connector.js';
import type { JiraConnectorOptions } from '../src/connectors/jira/connector.js';
import type { JiraRequest, JiraResponse } from '../src/connectors/jira/transport.js';
import { collectPages } from '../src/connectors/contract.js';
import { readScopeSnapshot } from '../src/connectors/read.js';
const options = { instance: 'synthetic-cloud', siteUrl: 'https://fixture.atlassian.net', scope: { kind: 'jql' as const, value: 'project = TEST ORDER BY created ASC' }, now: () => '2026-10-08T14:00:00Z', retry: { maxAttempts: 1 } };
const identity = { connector: 'jira-cloud', instance: options.instance, immutableId: '1' };
const issue = (id = '1') => ({ id, key: `TEST-${id}`, fields: { summary: `Ticket ${id}`, description: '', status: { id: '1', name: 'Open' }, created: '2026-10-01T00:00:00.000+0000', updated: '2026-10-08T00:00:00.000+0000', attachment: [] } });
const comment = (id = '11') => ({ id, body: `Comment ${id}`, created: '2026-10-01T00:00:00.000+0000', updated: '2026-10-08T00:00:00.000+0000' });
function connector(responses: JiraResponse[], extra: Partial<JiraConnectorOptions> = {}) {
  const requests: JiraRequest[] = [];
  const adapter = new JiraConnector({ ...options, ...extra, transport: async request => { requests.push(request); const response = responses.shift(); assert.ok(response, 'unexpected Jira request'); return response; } });
  return { adapter, requests };
}
const ok = (body: unknown): JiraResponse => ({ status: 200, body });

test('Jira discovers multi-page stable IDs and preserves exact JQL', async () => {
  const { adapter, requests } = connector([ok({ issues: [{ id: '1' }], isLast: false, nextPageToken: 'next' }), ok({ issues: [{ id: '2' }], isLast: true })]);
  const result = await collectPages(request => adapter.discoverTicketIds({ ...request, scopeId: 'configured' }), { pageSize: 1 });
  assert.equal(result.state, 'complete');
  if (result.state === 'complete') assert.deepEqual(result.items.map(x => x.immutableId), ['1', '2']);
  assert.equal(requests[0]?.body?.jql, options.scope.value);
  assert.equal(requests[1]?.body?.nextPageToken, 'next');
  assert.equal(requests[0]?.path, '/rest/api/3/search/jql');
});
test('Jira checkpoint resumes in a fresh adapter without repeating discovered work', async () => {
  const a = connector([ok({ issues: [{ id: '1' }], isLast: false, nextPageToken: 'next' })]).adapter;
  const first = await a.discoverTicketIds({ scopeId: 'configured' });
  assert.equal(first.state, 'page');
  if (first.state !== 'page' || first.nextCursor === null) return assert.fail();
  const b = connector([ok({ issues: [{ id: '1' }, { id: '2' }], isLast: true })]).adapter;
  const resumed = await b.discoverTicketIds({ scopeId: 'configured', pageCursor: first.nextCursor });
  assert.equal(resumed.state, 'page');
  if (resumed.state === 'page') { assert.equal(resumed.coverage, 'partial'); assert.deepEqual(resumed.items.map(x => x.immutableId), ['2']); }
});
test('Jira checkpoint is source/scope/resource bound', async () => {
  const a = connector([ok({ issues: [], isLast: false, nextPageToken: 'next' })]).adapter;
  const first = await a.discoverTicketIds({ scopeId: 'configured' });
  if (first.state !== 'page' || !first.nextCursor) return assert.fail();
  const { adapter, requests } = connector([], { instance: 'other-source' });
  assert.equal((await adapter.discoverTicketIds({ scopeId: 'configured', pageCursor: first.nextCursor })).state, 'unavailable');
  assert.equal((await a.listComments({ ticket: identity, pageCursor: first.nextCursor })).state, 'unavailable');
  assert.equal(requests.length, 0);
});
test('Jira successful empty scope differs from denied or failed scope', async () => {
  const empty = await connector([ok({ issues: [], isLast: true })]).adapter.discoverTicketIds({ scopeId: 'configured' });
  assert.equal(empty.state, 'page');
  if (empty.state === 'page') { assert.equal(empty.coverage, 'complete'); assert.deepEqual(empty.items, []); }
  assert.equal((await connector([{ status: 403, body: {} }]).adapter.discoverTicketIds({ scopeId: 'configured' })).state, 'inaccessible');
  assert.equal((await connector([{ status: 500, body: {} }]).adapter.discoverTicketIds({ scopeId: 'configured' })).state, 'unavailable');
});
test('Jira project scope checks access before interpreting empty search', async () => {
  const { adapter, requests } = connector([{ status: 404, body: {} }], { scope: { kind: 'project', value: 'TEST' } });
  const result = await adapter.discoverTicketIds({ scopeId: 'configured' });
  assert.equal(result.state, 'inaccessible');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.path, '/rest/api/3/project/TEST');
});
test('Jira project scope uses validated exact project key', async () => {
  const { adapter, requests } = connector([ok({ id: '100' }), ok({ issues: [], isLast: true })], { scope: { kind: 'project', value: 'TEST' } });
  assert.equal((await adapter.discoverTicketIds({ scopeId: 'configured' })).state, 'page');
  assert.equal(requests[1]?.body?.jql, 'project = "TEST"');
});
test('Jira malformed JQL yields one configuration failure without leaking the response', async () => {
  const { adapter, requests } = connector([{ status: 400, body: { errorMessages: ['user-secret'] } }]);
  const result = await adapter.discoverTicketIds({ scopeId: 'configured' });
  assert.equal(result.state, 'unavailable');
  assert.equal(requests.length, 1);
  assert.ok(!JSON.stringify(result).includes('user-secret'));
});
for (const next of [undefined, '', 'repeat']) {
  test(`Jira missing or repeating search cursor is partial (${String(next)})`, async () => {
    const responses = next === 'repeat' ? [ok({ issues: [], isLast: false, nextPageToken: 'repeat' }), ok({ issues: [], isLast: false, nextPageToken: 'repeat' })] : [ok({ issues: [], isLast: false, ...(next === undefined ? {} : { nextPageToken: next }) })];
    const adapter = connector(responses).adapter;
    const result = await collectPages(request => adapter.discoverTicketIds({ ...request, scopeId: 'configured' }));
    assert.equal(result.state, 'partial');
  });
}
test('Jira malformed entries retain valid IDs but do not claim complete discovery', async () => {
  const { adapter } = connector([ok({ issues: [{ id: '1' }, { key: 'TEST-2' }], isLast: true })]);
  const result = await adapter.discoverTicketIds({ scopeId: 'configured' });
  if (result.state !== 'page') return assert.fail();
  assert.equal(result.coverage, 'partial');
  assert.deepEqual(result.items.map(x => x.immutableId), ['1']);
});
test('Jira rejects malformed and expired cursors before transport', async () => {
  const { adapter, requests } = connector([]);
  for (const value of ['', 'not-json', Buffer.from(JSON.stringify({ version: 1, createdAt: 0 })).toString('base64url')]) assert.equal((await adapter.discoverTicketIds({ scopeId: 'configured', pageCursor: value })).state, 'unavailable');
  assert.equal(requests.length, 0);
});
test('Jira rejects wrong scope, foreign identities and invalid page sizes before transport', async () => {
  const { adapter, requests } = connector([]);
  assert.equal((await adapter.discoverTicketIds({ scopeId: 'other' })).state, 'unavailable');
  for (const pageSize of [0, 101, NaN, 1.1]) assert.equal((await adapter.discoverTicketIds({ scopeId: 'configured', pageSize })).state, 'unavailable');
  assert.equal((await adapter.readTicket({ ...identity, instance: 'other' })).state, 'unavailable');
  assert.equal(requests.length, 0);
});
test('Jira listTickets retrieves full details and reports per-ticket failure distinctly', async () => {
  const { adapter, requests } = connector([ok({ issues: [{ id: '1' }, { id: '2' }], isLast: true }), ok(issue('1')), { status: 403, body: 'do-not-echo' }], { acceptanceCriteriaField: 'customfield_10001' });
  const result = await adapter.listTickets({ scopeId: 'configured' });
  if (result.state !== 'page') return assert.fail();
  assert.equal(result.coverage, 'partial');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.identity.immutableId, '1');
  assert.match(requests[1]?.query?.fields ?? '', /customfield_10001/);
  assert.ok(!JSON.stringify(result).includes('do-not-echo'));
  if (result.coverage === 'partial') assert.match(result.diagnostics[0].message, /Issue ID 2/);
});
test('Jira readTicket rejects mismatched response IDs', async () => {
  const result = await connector([ok(issue('2'))]).adapter.readTicket(identity);
  assert.equal(result.state, 'unavailable');
});
test('Jira comments drain multiple pages with stable source identity', async () => {
  const { adapter, requests } = connector([ok({ startAt: 0, total: 3, comments: [comment('11'), comment('12')] }), ok({ startAt: 2, total: 3, comments: [comment('13')] })]);
  const result = await collectPages(request => adapter.listComments({ ...request, ticket: identity }), { pageSize: 2 });
  assert.equal(result.state, 'complete');
  if (result.state === 'complete') { assert.deepEqual(result.items.map(x => x.immutableId), ['11', '12', '13']); assert.equal(result.items[2]?.ticket.immutableId, '1'); }
  assert.equal(requests[1]?.query?.startAt, '2');
});
test('Jira changing comment totals remain partial without inferring deletion', async () => {
  const { adapter } = connector([ok({ startAt: 0, total: 3, comments: [comment('11')] }), ok({ startAt: 1, total: 2, comments: [comment('13')] })]);
  const result = await collectPages(request => adapter.listComments({ ...request, ticket: identity }));
  assert.equal(result.state, 'partial');
  if (result.state === 'partial') assert.equal(result.items.length, 2);
});
test('Jira repeated comments deduplicate and report moving pages', async () => {
  const { adapter } = connector([ok({ startAt: 0, total: 2, comments: [comment('11')] }), ok({ startAt: 1, total: 2, comments: [comment('11')] })]);
  const result = await collectPages(request => adapter.listComments({ ...request, ticket: identity }));
  assert.equal(result.state, 'partial');
  if (result.state === 'partial') assert.equal(result.items.length, 1);
});
test('Jira comment gap retains earlier evidence', async () => {
  const { adapter } = connector([ok({ startAt: 0, total: 2, comments: [comment()] }), { status: 403, body: {} }]);
  const result = await collectPages(request => adapter.listComments({ ...request, ticket: identity }));
  assert.equal(result.state, 'partial');
  if (result.state === 'partial') assert.equal(result.items.length, 1);
});
test('Jira empty nonfinal and mismatched-offset comment pages never complete', async () => {
  const result = await connector([ok({ startAt: 0, total: 2, comments: [] })]).adapter.listComments({ ticket: identity });
  if (result.state !== 'page') return assert.fail();
  assert.equal(result.coverage, 'partial');
  assert.equal(result.nextCursor, null);
  assert.equal((await connector([ok({ startAt: 1, total: 1, comments: [] })]).adapter.listComments({ ticket: identity })).state, 'unavailable');
});
test('Jira all-accessible empty comments are complete', async () => {
  const result = await connector([ok({ startAt: 0, total: 0, comments: [] })]).adapter.listComments({ ticket: identity });
  if (result.state !== 'page') return assert.fail();
  assert.equal(result.coverage, 'complete');
});
test('Jira core snapshot traverses full tickets, all comment pages and relationship fields', async () => {
  const { adapter } = connector([ok({ issues: [{ id: '1' }], isLast: true }), ok(issue()), ok({ startAt: 0, total: 2, comments: [comment('11')] }), ok({ startAt: 1, total: 2, comments: [comment('12')] }), ok({ id: '1', fields: { subtasks: [], issuelinks: [] } })]);
  const result = await readScopeSnapshot(adapter, 'configured');
  assert.equal(result.state, 'complete');
  if (result.state === 'complete') {
    assert.equal(result.items[0]?.comments.state, 'complete');
    assert.equal(result.items[0]?.relationships.state, 'complete');
  }
});
test('Jira authentication is explicit and incremental coverage states its full-read limit', async () => {
  const { adapter, requests } = connector([]);
  assert.equal((await adapter.authenticate({ credentialReference: 'not-a-secret' })).state, 'unsupported');
  assert.equal(adapter.capabilities.relationships.state, 'supported');
  assert.equal(adapter.capabilities.changes.state, 'partial');
  assert.deepEqual(adapter.capabilities.changes.modes, ['updated-since']);
  assert.equal(requests.length, 0);
});
test('Jira cancellation never becomes an empty successful scan', async () => {
  const { adapter, requests } = connector([]);
  await assert.rejects(adapter.discoverTicketIds({ scopeId: 'configured', signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(requests.length, 0);
});
test('Jira unsafe URLs, ambiguous project scopes and guessed field names are rejected', () => {
  const transport = async () => ok({});
  for (const siteUrl of ['http://jira.example', 'https://user:pass@jira.example', 'https://jira.example/path', 'https://jira.example/?token=secret']) assert.throws(() => new JiraConnector({ ...options, transport, siteUrl }), /origin/);
  assert.throws(() => new JiraConnector({ ...options, transport, scope: { kind: 'project', value: 'TEST OR project=OTHER' } }), /configuration/);
  assert.throws(() => new JiraConnector({ ...options, transport, acceptanceCriteriaField: 'Acceptance Criteria' }), /customfield/);
});
test('Jira detail failure never returns an advancing convenience checkpoint', async () => {
  const { adapter, requests } = connector([ok({ issues: [{ id: '1' }], isLast: false, nextPageToken: 'next' }), { status: 403, body: {} }]);
  const result = await adapter.listTickets({ scopeId: 'configured' });
  if (result.state !== 'page') return assert.fail();
  assert.equal(result.coverage, 'partial');
  assert.equal(result.nextCursor, null);
  assert.equal(requests.length, 2);
});
test('Jira rejects padded or control-character instance configuration up front', () => {
  for (const instance of [' tenant', 'tenant ', 'tenant\nvalue']) assert.throws(() => new JiraConnector({ ...options, instance, transport: async () => ok({}) }), /configuration/);
});
test('Jira real checkpoint expires, and changed JQL/site/field mapping cannot reuse it', async () => {
  const first = await connector([ok({ issues: [{ id: '1' }], isLast: false, nextPageToken: 'next' })]).adapter.discoverTicketIds({ scopeId: 'configured' });
  if (first.state !== 'page' || !first.nextCursor) return assert.fail();
  const expired = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8')) as Record<string, unknown>;
  expired.createdAt = Date.now() - 86_400_001;
  const encoded = Buffer.from(JSON.stringify(expired)).toString('base64url');
  const same = connector([]);
  assert.equal((await same.adapter.discoverTicketIds({ scopeId: 'configured', pageCursor: encoded })).state, 'unavailable');
  assert.equal(same.requests.length, 0);
  for (const changed of [{ scope: { kind: 'jql' as const, value: 'project = OTHER' } }, { siteUrl: 'https://other.atlassian.net' }, { acceptanceCriteriaField: 'customfield_10001' }]) {
    const { adapter, requests } = connector([], changed);
    assert.equal((await adapter.discoverTicketIds({ scopeId: 'configured', pageCursor: first.nextCursor })).state, 'unavailable');
    assert.equal(requests.length, 0);
  }
});
test('Jira discovery partial coverage remains sticky after checkpoint resume', async () => {
  const first = await connector([ok({ issues: [{ id: '1' }, { id: '1' }], isLast: false, nextPageToken: 'next' })]).adapter.discoverTicketIds({ scopeId: 'configured' });
  if (first.state !== 'page' || !first.nextCursor) return assert.fail();
  assert.equal(first.coverage, 'partial');
  const resumed = await connector([ok({ issues: [{ id: '2' }], isLast: true })]).adapter.discoverTicketIds({ scopeId: 'configured', pageCursor: first.nextCursor });
  if (resumed.state !== 'page') return assert.fail();
  assert.equal(resumed.coverage, 'partial');
});
test('Jira comment partial coverage remains sticky after checkpoint resume', async () => {
  const first = await connector([ok({ startAt: 0, total: 3, comments: [comment('11'), comment('11')] })]).adapter.listComments({ ticket: identity });
  if (first.state !== 'page' || !first.nextCursor) return assert.fail();
  assert.equal(first.coverage, 'partial');
  const resumed = await connector([ok({ startAt: 2, total: 3, comments: [comment('13')] })]).adapter.listComments({ ticket: identity, pageCursor: first.nextCursor });
  if (resumed.state !== 'page') return assert.fail();
  assert.equal(resumed.coverage, 'partial');
});
test('Jira checkpoint binding does not depend on configuration property insertion order', async () => {
  const first = await connector([ok({ issues: [{ id: '1' }], isLast: false, nextPageToken: 'next' })]).adapter.discoverTicketIds({ scopeId: 'configured' });
  if (first.state !== 'page' || !first.nextCursor) return assert.fail();
  const { adapter } = connector([ok({ issues: [{ id: '2' }], isLast: true })], { scope: { value: options.scope.value, kind: 'jql' } });
  const resumed = await adapter.discoverTicketIds({ scopeId: 'configured', pageCursor: first.nextCursor });
  if (resumed.state !== 'page') return assert.fail();
  assert.equal(resumed.coverage, 'complete');
});
test('Jira refuses oversized pages rather than processing unbounded source collections', async () => {
  assert.equal((await connector([ok({ issues: [{ id: '1' }, { id: '2' }], isLast: true })]).adapter.discoverTicketIds({ scopeId: 'configured', pageSize: 1 })).state, 'unavailable');
  assert.equal((await connector([ok({ startAt: 0, total: 2, comments: [comment('11'), comment('12')] })]).adapter.listComments({ ticket: identity, pageSize: 1 })).state, 'unavailable');
});
test('Jira final page cannot silently exceed the checkpoint identity bound', async () => {
  const first = await connector([ok({ issues: [], isLast: false, nextPageToken: 'next' })]).adapter.discoverTicketIds({ scopeId: 'configured' });
  if (first.state !== 'page' || !first.nextCursor) return assert.fail();
  const checkpoint = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8')) as { seen: string[] };
  checkpoint.seen = Array.from({ length: 100_000 }, (_, index) => String(index + 1));
  const pageCursor = Buffer.from(JSON.stringify(checkpoint)).toString('base64url');
  const result = await connector([ok({ issues: [{ id: '100001' }], isLast: true })]).adapter.discoverTicketIds({ scopeId: 'configured', pageCursor });
  if (result.state !== 'page') return assert.fail();
  assert.equal(result.coverage, 'partial');
});
