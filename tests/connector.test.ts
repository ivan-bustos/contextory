import test from 'node:test';
import assert from 'node:assert/strict';
import { available, sourceIdentityKey } from '../src/core/model.js';
import type { Collection, Diagnostic, NormalizedTicket, SourceIdentity } from '../src/core/model.js';
import { canonicalJson, contentHash, createEvidence } from '../src/core/evidence.js';
import { assertNormalizedTicket } from '../src/core/validation.js';
import { collectPages } from '../src/connectors/contract.js';
import type { Connector, Page } from '../src/connectors/contract.js';
import { FixtureConnector, fixtureTickets } from '../src/connectors/fixture.js';
import { readScopeSnapshot } from '../src/connectors/read.js';
import { conceptPath } from '../src/export/okf.js';

const source: SourceIdentity = { connector: 'storyboard-fixture', instance: 'synthetic-team', immutableId: 'work-1' };
const limit: Diagnostic = { code: 'visibility-limited', message: 'The source omitted records outside the granted scope.' };
const make = () => new FixtureConnector({ acceptanceCriteriaField: 'criteria_v1' });
const items = <T>(result: Collection<T>): readonly T[] => {
  assert.ok(result.state === 'complete' || result.state === 'partial', `Expected data, got ${result.state}`);
  return result.items;
};
const firstTicket = async (connector: Connector = make()): Promise<NormalizedTicket> => items(await readScopeSnapshot(connector, 'demo', { pageSize: 1 }))[0]!;

/** Register this same suite for each synthetic adapter/configuration. No Jira types. */
function connectorConformance(name: string, create: () => Connector): void {
  test(`${name}: authentication, scope discovery, independent paging and stable identities conform`, async () => {
    const connector = create();
    assert.deepEqual(await connector.authenticate(), { state: 'authenticated', mode: 'not-required' });
    const scopes = await collectPages(request => connector.discoverScopes(request), { pageSize: 1 });
    assert.equal(scopes.state, 'complete');
    assert.equal(items(scopes)[0]!.id, 'demo');
    const result = await readScopeSnapshot(connector, 'demo', { pageSize: 1 });
    assert.equal(result.state, 'complete');
    assert.equal(items(result).length, 3);
    const identities = new Set<string>();
    for (const ticket of items(result)) {
      assertNormalizedTicket(ticket);
      assert.equal(ticket.identity.connector, connector.id);
      assert.equal(ticket.identity.instance, connector.instance);
      identities.add(sourceIdentityKey(ticket.identity));
      assert.equal(ticket.evidence.subject.kind, 'ticket');
    }
    assert.equal(identities.size, 3);
    for (const [capability, state] of [
      [connector.capabilities.comments, items(result)[0]!.comments.state],
      [connector.capabilities.relationships, items(result)[0]!.relationships.state],
    ] as const) {
      if (capability.state === 'unsupported') assert.equal(state, 'unsupported');
      else assert.ok(state === 'complete' || state === 'partial');
    }
    const changes = await connector.discoverChanges({ scopeId: 'demo', since: { kind: 'cursor', value: 'old-source-cursor' } });
    assert.equal(connector.capabilities.changes.state, 'unsupported');
    assert.equal(changes.state, 'unsupported');
    assert.equal('items' in changes, false);
  });
}

connectorConformance('full non-Jira fixture', make);
connectorConformance('connector with missing capabilities', () => new FixtureConnector({
  acceptanceCriteriaField: 'criteria_v1',
  gaps: { comments: { state: 'unsupported', diagnostic: { code: 'comments-unsupported', message: 'This source has no comments API.' } }, relationships: { state: 'unsupported', diagnostic: { code: 'relations-unsupported', message: 'This source has no relationships API.' } } },
}));

test('missing, unconfigured, unsupported and known-empty source fields remain distinct', async () => {
  const tickets = items(await readScopeSnapshot(make(), 'demo'));
  assert.deepEqual(tickets[1]!.description, available({ format: 'plain', text: '' }));
  assert.deepEqual(tickets[1]!.acceptanceCriteria, available({ format: 'plain', text: '' }));
  assert.equal(tickets[2]!.description.state, 'missing');
  assert.equal(tickets[2]!.acceptanceCriteria.state, 'missing');
  assert.equal(tickets[2]!.comments.state, 'unavailable');
  assert.equal(tickets[2]!.attachments.state, 'unavailable');
  assert.deepEqual(tickets[1]!.comments, { state: 'complete', items: [] });
  assert.equal((await firstTicket(new FixtureConnector())).acceptanceCriteria.state, 'unconfigured');
  const unsupported = new FixtureConnector({ acceptanceCriteriaField: 'criteria_v1', tickets: [{ ...fixtureTickets[0]!, fields: { criteria_v1: { rich: true } } }] });
  assert.equal((await firstTicket(unsupported)).acceptanceCriteria.state, 'unsupported');
  const absentTitle = new FixtureConnector({ tickets: [{ id: 'minimal', scopeId: 'demo' }] });
  const minimal = await firstTicket(absentTitle);
  assert.equal(minimal.title.state, 'missing');
  assert.equal(minimal.displayKey.state, 'missing');
  assert.equal(minimal.status.state, 'missing');
  assert.equal(minimal.evidence.sourceVersion.state, 'missing');
});

test('mutable display keys never affect identities or OKF paths', async () => {
  const before = await firstTicket();
  const after = await firstTicket(new FixtureConnector({ tickets: [{ ...fixtureTickets[0]!, key: 'RENAMED-99' }] }));
  assert.notDeepEqual(before.displayKey, after.displayKey);
  assert.equal(sourceIdentityKey(before.identity), sourceIdentityKey(after.identity));
  assert.equal(conceptPath(before.identity), conceptPath(after.identity));
  assert.notEqual(before.evidence.contentHash.value, after.evidence.contentHash.value);
});

test('duplicate display keys across source instances do not collide', async () => {
  const a = await firstTicket(new FixtureConnector({ instance: 'team-a' }));
  const b = await firstTicket(new FixtureConnector({ instance: 'team-b' }));
  assert.deepEqual(a.displayKey, b.displayKey);
  assert.equal(a.identity.immutableId, b.identity.immutableId);
  assert.notEqual(sourceIdentityKey(a.identity), sourceIdentityKey(b.identity));
  assert.notEqual(conceptPath(a.identity), conceptPath(b.identity));
  assert.notEqual(sourceIdentityKey({ connector: 'a:b', instance: 'c', immutableId: 'd' }), sourceIdentityKey({ connector: 'a', instance: 'b:c', immutableId: 'd' }));
});

test('unknown relationship types and cross-source targets survive unchanged', async () => {
  const fixture = new FixtureConnector({ tickets: [{ ...fixtureTickets[0]!, relationships: [{ type: 'unrecognized:future/type', targetId: '100', targetConnector: 'another-source', targetInstance: 'another-team', direction: 'inbound', metadata: { custom: ['untouched'] } }] }] });
  const relation = items((await firstTicket(fixture)).relationships)[0]!;
  assert.equal(relation.kind, 'unrecognized:future/type');
  assert.equal(relation.sourceType, 'unrecognized:future/type');
  assert.equal(relation.direction, 'inbound');
  assert.deepEqual(relation.target, { connector: 'another-source', instance: 'another-team', immutableId: '100' });
  assert.deepEqual(relation.vendorMetadata, { custom: ['untouched'] });
});

test('partial pages remain partial after all cursors have been drained', async () => {
  const fixture = new FixtureConnector({ partial: { tickets: limit, comments: limit, relationships: limit } });
  const result = await readScopeSnapshot(fixture, 'demo', { pageSize: 1 });
  assert.equal(result.state, 'partial');
  assert.equal(items(result).length, 3);
  const first = items(result)[0]!;
  assert.equal(first.comments.state, 'partial');
  assert.equal(first.relationships.state, 'partial');
  const empty = items(result)[1]!.comments;
  assert.equal(empty.state, 'partial');
  assert.deepEqual(items(empty), []);
});

test('unsupported, inaccessible, unavailable and never-requested collections cannot look complete', async () => {
  for (const state of ['unsupported', 'inaccessible', 'unavailable'] as const) {
    const fixture = new FixtureConnector({ gaps: { tickets: { state, diagnostic: limit } } });
    const result = await readScopeSnapshot(fixture, 'demo');
    assert.deepEqual(result, { state, diagnostic: limit });
    assert.equal('items' in result, false);
  }
  const page = await make().listTickets({ scopeId: 'demo' });
  assert.equal(page.state, 'page');
  if (page.state === 'page') {
    assert.equal(page.items[0]!.comments.state, 'not-requested');
    assert.equal(page.items[0]!.relationships.state, 'not-requested');
  }
});

test('comment identifiers, content hashes and source versions survive downstream snapshots', async () => {
  const ticket = await firstTicket();
  const comment = items(ticket.comments)[0]!;
  assert.equal(comment.immutableId, 'comment-1');
  assert.deepEqual(comment.evidence.subject, { kind: 'comment', identity: ticket.identity, immutableId: 'comment-1' });
  assert.deepEqual(comment.evidence.sourceVersion, available('2'));
  assert.deepEqual(ticket.evidence.sourceVersion, available('7'));
  const decisionInput = JSON.parse(JSON.stringify({ ticket: ticket.evidence, comment: comment.evidence })) as unknown;
  assert.deepEqual(decisionInput, { ticket: ticket.evidence, comment: comment.evidence });
  assert.match(comment.evidence.contentHash.value, /^[0-9a-f]{64}$/);
  assert.notEqual(comment.evidence.contentHash.value, ticket.evidence.contentHash.value);
  assert.ok(comment.sourceUrls[0]!.url.endsWith('#comment-comment-1'));
});

test('attachment metadata and links are retained without downloaded content', async () => {
  const attachment = items((await firstTicket()).attachments)[0]!;
  assert.equal(attachment.immutableId, 'attachment-1');
  assert.deepEqual(attachment.filename, available('requirements.pdf'));
  assert.deepEqual(attachment.sizeBytes, available(1234));
  assert.equal(attachment.sourceUrls[0]!.url, 'https://fixture.example/attachments/attachment-1');
  assert.equal('content' in attachment, false);
});

test('canonical evidence hashes ignore object order but preserve content and array order', () => {
  assert.equal(canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
  assert.deepEqual(contentHash({ b: [false, null], a: '001' }), contentHash({ a: '001', b: [false, null] }));
  assert.notDeepEqual(contentHash([1, 2]), contentHash([2, 1]));
  assert.notDeepEqual(contentHash({ text: 'a' }), contentHash({ text: 'b' }));
  const shared = { x: 1 };
  assert.equal(canonicalJson([shared, shared]), '[{"x":1},{"x":1}]');
  const cyclic: unknown[] = []; cyclic.push(cyclic);
  for (const invalid of [undefined, NaN, Infinity, new Date(), { x: undefined }, cyclic, new Array(2), { [Symbol('hidden')]: 1 }]) assert.throws(() => contentHash(invalid), /Evidence/);
});

test('re-observation changes neither evidence content hash nor previously retained references', () => {
  const input = { subject: { kind: 'ticket' as const, identity: { ...source } }, sourceVersion: available('1'), content: { body: 'original' }, observedAt: '2026-10-07T12:00:00Z', sourceUrls: [{ url: 'https://fixture.example/ticket' }] };
  const a = createEvidence(input);
  const b = createEvidence({ ...input, observedAt: '2026-10-08T12:00:00Z', sourceVersion: available('2') });
  assert.deepEqual(a.contentHash, b.contentHash);
  assert.notEqual(a.observedAt, b.observedAt);
  assert.notDeepEqual(a.sourceVersion, b.sourceVersion);
  input.subject.identity.immutableId = 'changed';
  input.sourceUrls[0]!.url = 'https://fixture.example/changed';
  assert.equal(a.subject.identity.immutableId, 'work-1');
  assert.equal(a.sourceUrls[0]!.url, 'https://fixture.example/ticket');
  for (const observedAt of ['2026-02-30T12:00:00Z', '2026-10-07T24:00:00Z', '2026-10-07T12:00:00', 'yesterday']) assert.throws(() => createEvidence({ ...input, observedAt }), /observedAt/);
});

test('vendor metadata, unknown fields and prototype-shaped keys remain ordinary data', async () => {
  const metadata = JSON.parse('{"fields":{"keep":"me"},"__proto__":{"polluted":true},"status":"vendor","nested":[0,false,null]}') as Record<string, never>;
  const ticket = await firstTicket(new FixtureConnector({ tickets: [{ ...fixtureTickets[0]!, metadata }] }));
  assert.deepEqual(ticket.vendorMetadata.metadata, metadata);
  assert.deepEqual(ticket.vendorMetadata.fields, { criteria_v1: 'Source versions remain available.' });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('pagination resumes independently and refuses foreign, malformed or cross-resource cursors', async () => {
  const fixture = make();
  const page = await fixture.listTickets({ scopeId: 'demo', pageSize: 1 });
  assert.equal(page.state, 'page');
  if (page.state !== 'page' || page.nextCursor === null) throw new Error('Expected a next page.');
  const next = await fixture.listTickets({ scopeId: 'demo', pageCursor: page.nextCursor, pageSize: 1 });
  assert.equal(next.state, 'page');
  if (next.state === 'page') assert.equal(next.items[0]!.identity.immutableId, 'work-2');
  const foreign = await new FixtureConnector({ instance: 'other' }).listTickets({ scopeId: 'demo', pageCursor: page.nextCursor });
  const family = await fixture.listComments({ ticket: source, pageCursor: page.nextCursor });
  for (const result of [foreign, family, await fixture.listTickets({ scopeId: 'demo', pageCursor: 'not-a-cursor' })]) {
    assert.equal(result.state, 'unavailable');
    assert.equal('items' in result, false);
  }
  for (const pageSize of [0, -1, 1.5, NaN, 101]) await assert.rejects(fixture.listTickets({ scopeId: 'demo', pageSize }), /pageSize/);
});

test('unsupported change cursors report a capability gap and never an empty change set', async () => {
  const connector = make();
  const result = await connector.discoverChanges({ scopeId: 'demo', since: { kind: 'cursor', value: '123' } });
  assert.equal(result.state, 'unsupported');
  assert.equal('items' in result, false);
  assert.equal('checkpoint' in result, false);
  assert.equal(result.diagnostic.code, 'change-cursor-unsupported');
  assert.deepEqual(connector.capabilities.changes.modes, []);
});

test('scope, comment and relationship collections each drain their own multiple pages', async () => {
  const fixture = new FixtureConnector({ tickets: [
    { ...fixtureTickets[0]!, comments: [{ id: 'c1', body: 'First' }, { id: 'c2', body: 'Second' }, { id: 'c3', body: 'Third' }], relationships: [{ targetId: 'r1', type: 'first' }, { targetId: 'r2', type: 'second' }, { targetId: 'r3', type: 'third' }] },
    { ...fixtureTickets[1]!, scopeId: 'another-scope' },
    { ...fixtureTickets[2]!, scopeId: 'third-scope' },
  ] });
  const scopes = await collectPages(request => fixture.discoverScopes(request), { pageSize: 1 });
  assert.deepEqual(items(scopes).map(scope => scope.id), ['demo', 'another-scope', 'third-scope']);
  const ticket = await firstTicket(fixture);
  assert.deepEqual(items(ticket.comments).map(comment => comment.immutableId), ['c1', 'c2', 'c3']);
  assert.deepEqual(items(ticket.relationships).map(relation => relation.kind), ['first', 'second', 'third']);
});

test('an empty nonterminal page does not truncate retrieval', async () => {
  const visited: Array<string | undefined> = [];
  const result = await collectPages<number>(async request => {
    visited.push(request.pageCursor);
    return request.pageCursor === undefined
      ? { state: 'page', items: [], coverage: 'complete', nextCursor: 'continue' }
      : { state: 'page', items: [1], coverage: 'complete', nextCursor: null };
  });
  assert.deepEqual(visited, [undefined, 'continue']);
  assert.deepEqual(result, { state: 'complete', items: [1] });
});

test('a gap after a received page preserves received data with a partial result', async () => {
  let calls = 0;
  const result = await collectPages<number>(async request => {
    calls++;
    if (!request.pageCursor) return { state: 'page', items: [1], coverage: 'complete', nextCursor: 'next' };
    return { state: 'inaccessible', diagnostic: limit };
  });
  assert.equal(calls, 2);
  assert.deepEqual(result, { state: 'partial', items: [1], diagnostics: [limit] });
});

test('a terminal partial empty page stays partial, while terminal complete empty is known-empty', async () => {
  assert.deepEqual(await collectPages(async () => ({ state: 'page', items: [], coverage: 'complete', nextCursor: null })), { state: 'complete', items: [] });
  assert.deepEqual(await collectPages(async () => ({ state: 'page', items: [], coverage: 'partial', diagnostics: [limit], nextCursor: null })), { state: 'partial', items: [], diagnostics: [limit] });
  await assert.rejects(collectPages(async () => ({ state: 'page', items: [], coverage: 'partial', diagnostics: [], nextCursor: null }) as unknown as Page<never>), /requires a diagnostic/);
});

test('repeated or invalid pagination cursors stop safely and remain incomplete', async () => {
  let count = 0;
  const repeated = await collectPages(async () => ({ state: 'page', items: [++count], coverage: 'complete', nextCursor: 'loop' }));
  assert.equal(count, 2);
  assert.equal(repeated.state, 'partial');
  if (repeated.state === 'partial') assert.equal(repeated.diagnostics[0].code, 'invalid-pagination');
  const empty = await collectPages(async () => ({ state: 'page', items: [], coverage: 'complete', nextCursor: '' }));
  assert.equal(empty.state, 'partial');
});

test('source identity, required fields, timestamps and false completion claims are validated', async () => {
  const ticket = await firstTicket();
  for (const required of ['title', 'displayKey', 'description', 'acceptanceCriteria', 'status', 'createdAt', 'updatedAt', 'sourceUrls', 'comments', 'relationships', 'attachments', 'vendorMetadata', 'evidence']) {
    const invalid = { ...ticket } as Record<string, unknown>;
    delete invalid[required];
    assert.throws(() => assertNormalizedTicket(invalid), /Invalid normalized/);
  }
  for (const identity of [{ ...source, connector: '' }, { ...source, instance: ' ' }, { ...source, immutableId: '' }]) assert.throws(() => sourceIdentityKey(identity), /Identity requires/);
  for (const invalid of [
    { ...ticket, createdAt: available('not-a-date') },
    { ...ticket, description: { state: 'missing', value: '', diagnostic: limit } },
    { ...ticket, comments: { state: 'unsupported', items: [], diagnostic: limit } },
    { ...ticket, comments: { state: 'partial', items: [], diagnostics: [] } },
    { ...ticket, sourceUrls: [{ url: 'javascript:alert(1)' }] },
    { ...ticket, sourceUrls: [{ url: 'https://username:password@fixture.example' }] },
    { ...ticket, evidence: { ...ticket.evidence, subject: { kind: 'ticket', identity: { ...source, immutableId: 'different' } } } },
  ]) assert.throws(() => assertNormalizedTicket(invalid), /Invalid normalized/);
});

test('duplicated comment IDs and wrong comment evidence subjects fail conformance', async () => {
  const ticket = await firstTicket();
  const comment = items(ticket.comments)[0]!;
  assert.throws(() => assertNormalizedTicket({ ...ticket, comments: { state: 'complete', items: [comment, comment] } }), /comments/);
  assert.throws(() => assertNormalizedTicket({ ...ticket, comments: { state: 'complete', items: [{ ...comment, evidence: { ...comment.evidence, subject: { kind: 'comment', identity: source, immutableId: 'wrong' } } }] } }), /comments/);
});

test('core consumer rejects duplicate immutable IDs and cross-instance adapter output', async () => {
  assert.throws(() => new FixtureConnector({ tickets: [fixtureTickets[0]!, fixtureTickets[0]!] }), /unique immutable IDs/);
  const fixture = make();
  const ticket = await firstTicket(fixture);
  fixture.listTickets = async () => ({ state: 'page', coverage: 'complete', nextCursor: null, items: [ticket, ticket] });
  await assert.rejects(readScopeSnapshot(fixture, 'demo'), /duplicate immutable/);
  const other = await firstTicket(new FixtureConnector({ instance: 'other' }));
  fixture.listTickets = async () => ({ state: 'page', coverage: 'complete', nextCursor: null, items: [other] });
  await assert.rejects(readScopeSnapshot(fixture, 'demo'), /different source instance/);
});

test('fixture values are isolated from caller mutation and credential requests are refused', async () => {
  const fixture = make();
  const a = await firstTicket(fixture);
  (a.identity as { immutableId: string }).immutableId = 'mutated';
  assert.equal((await firstTicket(fixture)).identity.immutableId, 'work-1');
  assert.equal((await fixture.authenticate({ credentialReference: 'env:SYNTHETIC_TOKEN' })).state, 'unsupported');
});

test('cancellation interrupts reads without inventing a complete empty snapshot', async () => {
  const controller = new AbortController();
  controller.abort(new Error('test cancellation'));
  const signal = controller.signal;
  const fixture = make();
  await assert.rejects(readScopeSnapshot(fixture, 'demo', { signal }), /test cancellation/);
  await assert.rejects(fixture.discoverScopes({ signal }), /test cancellation/);
  await assert.rejects(fixture.listComments({ ticket: source, signal }), /test cancellation/);
  await assert.rejects(fixture.listRelationships({ ticket: source, signal }), /test cancellation/);
  await assert.rejects(fixture.discoverChanges({ scopeId: 'demo', signal }), /test cancellation/);
  await assert.rejects(fixture.authenticate({ signal }), /test cancellation/);
});
