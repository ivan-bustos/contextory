import test from 'node:test';
import assert from 'node:assert/strict';
import { JiraConnector } from '../src/connectors/jira/connector.js';
import type { JiraConnectorOptions } from '../src/connectors/jira/connector.js';
import type { JiraRequest, JiraResponse } from '../src/connectors/jira/transport.js';
import { jiraScopePredicate, jiraUpdatedSinceJql } from '../src/connectors/jira/incremental.js';
import { normalizedRelevantContentHash } from '../src/core/relevant-content.js';
import { available } from '../src/core/model.js';
import { fixture } from './normalized-fixture.js';

const at = '2026-10-13T14:00:00.000Z';
const since = { kind: 'updated-since' as const, value: '2026-10-13T13:00:00.000Z' };
const options = { instance: 'synthetic-cloud', siteUrl: 'https://fixture.atlassian.net', scope: { kind: 'jql' as const, value: 'project = TEST ORDER BY created DESC' }, now: () => at, retry: { maxAttempts: 1 } };
const ok = (body: unknown): JiraResponse => ({ status: 200, body });
function connector(responses: JiraResponse[], extra: Partial<JiraConnectorOptions> = {}) {
  const requests: JiraRequest[] = [];
  const adapter = new JiraConnector({ ...options, ...extra, transport: async request => {
    requests.push(request); const response = responses.shift(); assert.ok(response, 'unexpected Jira request'); return response;
  } });
  return { adapter, requests };
}

test('Jira incremental discovery uses inclusive epoch overlap without changing scope precedence', async () => {
  const { adapter, requests } = connector([ok({ issues: [{ id: '1' }, { id: '2' }], isLast: true })], { scope: { kind: 'jql', value: 'project = TEST OR project = OTHER ORDER BY priority DESC' } });
  const result = await adapter.discoverChanges({ scopeId: 'configured', since });
  assert.equal(requests[0]?.body?.jql, `(project = TEST OR project = OTHER) AND updated >= ${Date.parse(since.value) - 300_000} ORDER BY updated ASC, key ASC`);
  if (result.state !== 'page') return assert.fail();
  assert.deepEqual(result.items.map(item => [item.identity.immutableId, item.kind]), [['1', 'upsert'], ['2', 'upsert']]);
  assert.deepEqual(result.checkpoint, { kind: 'updated-since', value: at });
});

test('initial full discovery preserves exact custom JQL and yields a future incremental checkpoint', async () => {
  const { adapter, requests } = connector([ok({ issues: [], isLast: true })]);
  const result = await adapter.discoverChanges({ scopeId: 'configured' });
  if (result.state !== 'page') return assert.fail();
  assert.equal(requests[0]?.body?.jql, options.scope.value);
  assert.equal(result.checkpoint?.value, at);
});

test('change discovery preserves optional normalized revision hints without losing IDs on absent or invalid timestamps', async () => {
  const { adapter, requests } = connector([ok({ issues: [
    { id: '1', fields: { updated: '2026-10-13T13:00:00.000+0000' } },
    { id: '2' }, { id: '3', fields: { updated: 'invalid' } },
  ], isLast: true })]);
  const result = await adapter.discoverChanges({ scopeId: 'configured', since });
  if (result.state !== 'page') return assert.fail();
  assert.equal(result.coverage, 'complete');
  assert.deepEqual(requests[0]?.body?.fields, ['id', 'updated']);
  assert.equal(result.items[0]?.sourceUpdatedAt, '2026-10-13T13:00:00.000+00:00');
  assert.deepEqual(result.items.slice(1).map(item => item.sourceUpdatedAt), [undefined, undefined]);
  assert.deepEqual(result.items.map(item => item.identity.immutableId), ['1', '2', '3']);
  const ordinary = connector([ok({ issues: [{ id: '1', fields: { updated: since.value } }], isLast: true })]);
  const ids = await ordinary.adapter.discoverTicketIds({ scopeId: 'configured' });
  assert.deepEqual(ordinary.requests[0]?.body?.fields, ['id']);
  if (ids.state !== 'page') return assert.fail();
  assert.deepEqual(ids.items, [{ connector: 'jira-cloud', instance: options.instance, immutableId: '1' }]);
});

test('equal timestamps on separate pages are retained and checkpoint is anchored to scan start', async () => {
  const first = await connector([ok({ issues: [{ id: '1', fields: { updated: since.value } }], isLast: false, nextPageToken: 'second' })]).adapter.discoverChanges({ scopeId: 'configured', since, pageSize: 1 });
  if (first.state !== 'page' || !first.nextCursor) return assert.fail();
  assert.equal(first.checkpoint, null);
  const { adapter, requests } = connector([ok({ issues: [{ id: '2', fields: { updated: since.value } }], isLast: true })], { now: () => '2026-10-13T15:00:00Z' });
  const second = await adapter.discoverChanges({ scopeId: 'configured', since, pageSize: 1, pageCursor: first.nextCursor });
  if (second.state !== 'page') return assert.fail();
  assert.deepEqual(second.items.map(item => item.identity.immutableId), ['2']);
  assert.equal(requests[0]?.body?.nextPageToken, 'second');
  assert.equal(second.checkpoint?.value, at);
});

test('a failed middle page never advances and retries the same opaque position in a fresh adapter', async () => {
  const first = await connector([ok({ issues: [{ id: '1' }], isLast: false, nextPageToken: 'middle' })]).adapter.discoverChanges({ scopeId: 'configured', since });
  if (first.state !== 'page' || !first.nextCursor) return assert.fail();
  const failed = await connector([{ status: 500, body: { token: 'do-not-echo' } }]).adapter.discoverChanges({ scopeId: 'configured', since, pageCursor: first.nextCursor });
  assert.equal(failed.state, 'unavailable');
  assert.ok(!JSON.stringify(failed).includes('do-not-echo'));
  const { adapter, requests } = connector([ok({ issues: [{ id: '2' }], isLast: false, nextPageToken: 'last' }), ok({ issues: [{ id: '3' }], isLast: true })]);
  const retry = await adapter.discoverChanges({ scopeId: 'configured', since, pageCursor: first.nextCursor });
  if (retry.state !== 'page' || !retry.nextCursor) return assert.fail();
  assert.equal(requests[0]?.body?.nextPageToken, 'middle');
  assert.equal(retry.checkpoint, null);
  const last = await adapter.discoverChanges({ scopeId: 'configured', since, pageCursor: retry.nextCursor });
  if (last.state !== 'page') return assert.fail();
  assert.equal(last.checkpoint?.value, at);
});

test('late indexed changes inside the overlap remain discoverable on the next run', async () => {
  const first = await connector([ok({ issues: [], isLast: true })]).adapter.discoverChanges({ scopeId: 'configured', since });
  if (first.state !== 'page' || first.checkpoint === null) return assert.fail();
  const lateAt = Date.parse(at) - 120_000;
  const { adapter, requests } = connector([ok({ issues: [{ id: '9', fields: { updated: new Date(lateAt).toISOString() } }], isLast: true })], { now: () => '2026-10-13T14:03:00Z' });
  const next = await adapter.discoverChanges({ scopeId: 'configured', since: first.checkpoint });
  if (next.state !== 'page') return assert.fail();
  const lower = Number(/updated >= (\d+)/.exec(String(requests[0]?.body?.jql))?.[1]);
  assert.ok(lower <= lateAt);
  assert.deepEqual(next.items.map(item => item.identity.immutableId), ['9']);
});

test('partial pages, repeated IDs and malformed pagination cannot produce a checkpoint', async () => {
  for (const final of [{ issues: [{ id: '1' }], isLast: true }, { issues: [{ key: 'TEST-2' }], isLast: true }, { issues: [{ id: '2' }], isLast: false }]) {
    const { adapter } = connector([ok({ issues: [{ id: '1' }], isLast: false, nextPageToken: 'next' }), ok(final)]);
    const first = await adapter.discoverChanges({ scopeId: 'configured', since });
    if (first.state !== 'page' || !first.nextCursor) return assert.fail();
    const last = await adapter.discoverChanges({ scopeId: 'configured', since, pageCursor: first.nextCursor });
    if (last.state !== 'page') return assert.fail();
    assert.equal(last.coverage, 'partial'); assert.equal(last.checkpoint, null);
  }
});

test('Jira change cursors reject a different since, scope, overlap, and resource before I/O', async () => {
  const first = await connector([ok({ issues: [], isLast: false, nextPageToken: 'next' })]).adapter.discoverChanges({ scopeId: 'configured', since });
  if (first.state !== 'page' || !first.nextCursor) return assert.fail();
  for (const extra of [{}, { scope: { kind: 'project' as const, value: 'OTHER' } }, { changeOverlapMs: 600_000 }]) {
    const { adapter, requests } = connector([], extra);
    const result = await adapter.discoverChanges({ scopeId: 'configured', since: { ...since, value: '2026-10-13T12:00:00Z' }, pageCursor: first.nextCursor });
    assert.equal(result.state, 'unavailable');
    assert.equal((await adapter.discoverTicketIds({ scopeId: 'configured', pageCursor: first.nextCursor })).state, 'unavailable');
    assert.equal(requests.length, 0);
  }
});

test('invalid checkpoints, uncertain custom JQL and clock rollback fail closed', async () => {
  for (const invalidSince of [{ kind: 'cursor' as const, value: 'cursor' }, { ...since, value: 'not-time' }, { ...since, value: '2026-10-14T00:00:00Z' }]) {
    const { adapter, requests } = connector([]);
    assert.equal((await adapter.discoverChanges({ scopeId: 'configured', since: invalidSince })).state, 'unavailable');
    assert.equal(requests.length, 0);
  }
  for (const scope of ['project = TEST ORDER BY priority; project = OTHER', 'project = TEST ORDER BY priority WHERE x = y', 'project = "TEST', 'project = TEST /* unknown */ ORDER BY key', '(project = TEST', 'ORDER BY key', 'project = TEST ORDER BY key ORDER BY id']) {
    const { adapter, requests } = connector([], { scope: { kind: 'jql', value: scope } });
    assert.equal((await adapter.discoverChanges({ scopeId: 'configured', since })).state, 'unavailable');
    assert.equal(requests.length, 0);
  }
});

test('JQL scanner honors escaped quoted ORDER BY text and nested function parameters', () => {
  const predicate = String.raw`(project = TEST OR issue in linkedIssues("OTHER-1")) AND summary ~ "order by \"x\""`;
  assert.equal(jiraScopePredicate(`${predicate} ORDER BY "Custom field" DESC, cf[123] ASC`), predicate);
  assert.equal(jiraScopePredicate(`summary ~ 'order by' AND project = TEST`), `summary ~ 'order by' AND project = TEST`);
  assert.match(jiraUpdatedSinceJql(predicate, since, 60_000), /ORDER BY updated ASC, key ASC$/);
  assert.throws(() => jiraUpdatedSinceJql(predicate, since, 0));
});

test('relevant hashes ignore timestamp and observation-only churn without replacing evidence', () => {
  const original = fixture()[0]!;
  const changed = structuredClone(original);
  const newer = available('2026-10-13T14:00:00Z');
  const retimed = { ...changed, updatedAt: newer, evidence: { ...changed.evidence, observedAt: at, sourceVersion: newer, contentHash: { ...changed.evidence.contentHash, value: 'f'.repeat(64) } },
    comments: { state: 'complete' as const, items: ('items' in changed.comments ? changed.comments.items : []).map(comment => ({ ...comment, updatedAt: newer, vendorMetadata: { ...comment.vendorMetadata, edited: true }, evidence: { ...comment.evidence, observedAt: at, sourceVersion: newer, contentHash: { ...comment.evidence.contentHash, value: 'e'.repeat(64) } } })) } };
  assert.equal(normalizedRelevantContentHash(retimed), normalizedRelevantContentHash(original));
  assert.equal(original.evidence.observedAt, '2026-10-09T14:00:00Z');
});

test('relevant hashes detect description, acceptance criteria, status, comments and relationship edits/deletions', () => {
  const original = fixture()[0]!;
  const hash = normalizedRelevantContentHash(original);
  for (const updated of [
    { ...original, description: available({ format: 'plain' as const, text: 'Changed requirement.' }) },
    { ...original, acceptanceCriteria: available({ format: 'plain' as const, text: 'Changed criteria.' }) },
    { ...original, status: available({ id: '2', label: 'Open' }) },
    { ...original, comments: { state: 'complete' as const, items: [] } },
    { ...original, comments: { state: 'complete' as const, items: ('items' in original.comments ? original.comments.items : []).map(comment => ({ ...comment, body: available({ format: 'plain' as const, text: 'Edited comment without issue timestamp change.' }) })) } },
    { ...original, relationships: { state: 'complete' as const, items: [] } },
    { ...original, relationships: { state: 'complete' as const, items: ('items' in original.relationships ? original.relationships.items : []).map(edge => ({ ...edge, label: 'new relationship label' })) } },
    { ...original, comments: { state: 'unavailable' as const, diagnostic: { code: 'coverage', message: 'No read.' } } },
  ]) assert.notEqual(normalizedRelevantContentHash(updated), hash);
});

test('relevant hashes normalize collection order but retain coverage changes', () => {
  const original = fixture()[0]!;
  if (!('items' in original.comments)) return assert.fail();
  const comments = [original.comments.items[0]!, { ...original.comments.items[0]!, immutableId: '901', evidence: { ...original.comments.items[0]!.evidence, subject: { kind: 'comment' as const, identity: original.identity, immutableId: '901' } } }];
  assert.equal(normalizedRelevantContentHash({ ...original, comments: { state: 'complete', items: comments } }), normalizedRelevantContentHash({ ...original, comments: { state: 'complete', items: [...comments].reverse() } }));
});
