import test from 'node:test';
import assert from 'node:assert/strict';
import { JiraConnector } from '../src/connectors/jira/connector.js';
import { normalizeJiraIssue, normalizeJiraRelationships } from '../src/connectors/jira/normalize.js';
import type { JiraRequest, JiraResponse } from '../src/connectors/jira/transport.js';
import type { Collection, Relationship, SourceIdentity, UnresolvedRelationshipTarget } from '../src/core/model.js';
import { createRelationshipResolver } from '../src/core/relationships.js';
import { assertNormalizedTicket } from '../src/core/validation.js';
import { conceptPath, parseConcept, validateBundle } from '../src/export/okf.js';
import { renderNormalizedBundle } from '../src/export/normalized.js';

const options = { instance: 'cloud-one', siteUrl: 'https://fixture.atlassian.net', observedAt: '2026-10-09T14:00:00Z' };
const identity = (immutableId: string, instance = options.instance, connector = 'jira-cloud'): SourceIdentity => ({ connector, instance, immutableId });
const rawIssue = (fields: Record<string, unknown> = {}, id = '100'): { id: string; key: string; fields: Record<string, unknown> } => ({ id, key: `DEMO-${id}`, fields: { parent: null, subtasks: [], issuelinks: [], ...fields } });
const normalize = (fields: Record<string, unknown> = {}) => normalizeJiraRelationships(rawIssue(fields), options);
const items = (value: Collection<Relationship>): readonly Relationship[] => {
  assert.ok(value.state === 'complete' || value.state === 'partial');
  return value.items;
};
const link = (target = '200', direction = 'outwardIssue', id = '900') => ({ id, type: { id: '50', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, [direction]: { id: target, key: `OTHER-${target}` } });
const unresolved = (displayKey?: string, instance = options.instance, connector = 'jira-cloud'): UnresolvedRelationshipTarget => ({ state: 'unresolved', connector, instance,
  ...(displayKey === undefined ? {} : { displayKey }), diagnostic: { code: 'unknown-id', message: 'Only a source reference was available.' } });
const ok = (body: unknown): JiraResponse => ({ status: 200, body });
function connector(responses: JiraResponse[], extra: { epicLinkField?: string } = {}) {
  const requests: JiraRequest[] = [];
  const adapter = new JiraConnector({ ...options, ...extra, scope: { kind: 'project', value: 'DEMO' }, now: () => options.observedAt, retry: { maxAttempts: 1 },
    transport: async request => { requests.push(request); const response = responses.shift(); assert.ok(response, 'Unexpected linked-issue fetch'); return response; } });
  return { adapter, requests };
}

test('Jira parent, epic and subtask relationships retain stable source identities and field types', () => {
  const relationships = normalize({ parent: { id: '10', key: 'DEMO-1' }, subtasks: [{ id: '101', key: 'DEMO-101' }] });
  assert.equal(relationships.state, 'complete');
  assert.deepEqual(items(relationships).map(edge => [edge.kind, edge.sourceType, edge.direction, edge.target]), [
    ['parent', 'parent', 'outbound', identity('10')], ['subtask', 'subtasks', 'outbound', identity('101')],
  ]);
  for (const edge of items(relationships)) assert.deepEqual(edge.source, identity('100'));
  const epic = items(normalize({ parent: { id: '10', key: 'OTHER-1', fields: { issuetype: { id: '1', name: 'Localized and renamed Epic', hierarchyLevel: 1 } } } }))[0]!;
  assert.equal(epic.kind, 'epic');
  assert.equal(epic.sourceType, 'parent');
  assert.equal(epic.vendorMetadata.targetDisplayKey, 'OTHER-1');
  // Names are user-customizable. A label alone cannot establish a hierarchy level.
  assert.equal(items(normalize({ parent: { id: '10', fields: { issuetype: { name: 'Epic' } } } }))[0]?.kind, 'parent');
});

test('issue-link labels, original type ID/name and exact source direction survive normalization', () => {
  const relationships = items(normalize({ issuelinks: [link(), link('300', 'inwardIssue', '901')] }));
  assert.deepEqual(relationships.map(edge => [edge.kind, edge.sourceType, edge.direction, edge.label, edge.immutableId]), [
    ['issue-link', 'Blocks', 'outbound', 'blocks', '900'], ['issue-link', 'Blocks', 'inbound', 'is blocked by', '901'],
  ]);
  assert.deepEqual(relationships[1]?.vendorMetadata.linkType, { id: '50', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' });
  assert.equal(relationships[1]?.vendorMetadata.end, 'inwardIssue');
  assert.deepEqual(relationships[0]?.sourceUrls, [
    { url: `${options.siteUrl}/rest/api/3/issueLink/900`, label: 'Relationship source' },
    { url: `${options.siteUrl}/rest/api/3/issue/200`, label: 'Relationship target' },
  ]);
});

test('custom and symmetric link names remain intact without inferred semantics', () => {
  const relationships = items(normalize({ issuelinks: [{ ...link(), type: { id: '99', name: 'Future / 関連', inward: 'related to 🐙', outward: 'related to 🐙' } }] }));
  assert.equal(relationships[0]?.kind, 'issue-link');
  assert.equal(relationships[0]?.sourceType, 'Future / 関連');
  assert.equal(relationships[0]?.direction, 'outbound');
  assert.equal(relationships[0]?.label, 'related to 🐙');
});

test('normalized Jira relationship types, labels and directions survive portable export', () => {
  const raw = rawIssue({ parent: { id: '10', fields: { issuetype: { hierarchyLevel: 1 } } }, subtasks: [{ id: '101' }], issuelinks: [link(), link('300', 'inwardIssue', '901')] });
  const source = { ...normalizeJiraIssue(raw, options), relationships: normalizeJiraRelationships(raw, options) };
  const target = normalizeJiraIssue(rawIssue({ project: { id: '2', key: 'OTHER' } }, '200'), options);
  const bundle = renderNormalizedBundle([source, target], { snapshotAt: options.observedAt });
  assert.deepEqual(validateBundle(bundle.files, { profile: true }), { valid: true, diagnostics: [] });
  const concept = parseConcept(bundle.files[conceptPath(source.identity)]!);
  const extension = concept.metadata.x_contextory as { relations: Array<{ kind: string; source_type: string; direction: string; label?: string; resolution: string }> };
  const outward = extension.relations.find(edge => edge.direction === 'outbound' && edge.kind === 'issue-link');
  const inward = extension.relations.find(edge => edge.direction === 'inbound');
  assert.equal(outward?.source_type, 'Blocks'); assert.equal(outward?.label, 'blocks'); assert.equal(outward?.resolution, 'local');
  assert.equal(inward?.source_type, 'Blocks'); assert.equal(inward?.label, 'is blocked by'); assert.equal(inward?.resolution, 'external');
  assert.deepEqual(extension.relations.map(edge => edge.kind).sort(), ['epic', 'issue-link', 'issue-link', 'subtask']);
  assert.equal(Object.keys(bundle.files).filter(path => path.startsWith('concepts/')).length, 2, 'Unexported parents and subtasks do not create placeholders');
});

test('key-only parent, epic, subtask and issue-link references never invent immutable IDs', () => {
  const relationships = normalizeJiraRelationships(rawIssue({ parent: { key: 'PARENT-1' }, subtasks: [{ key: 'CHILD-1' }], issuelinks: [{ ...link(), outwardIssue: { key: 'REMOTE-1' } }], customfield_123: 'EPIC-1' }), { ...options, epicLinkField: 'customfield_123' });
  assert.equal(relationships.state, 'complete');
  assert.deepEqual(items(relationships).map(edge => 'displayKey' in edge.target ? edge.target.displayKey : undefined), ['PARENT-1', 'CHILD-1', 'REMOTE-1', 'EPIC-1']);
  for (const edge of items(relationships)) {
    assert.equal('immutableId' in edge.target, false);
    assert.equal('state' in edge.target && edge.target.state, 'unresolved');
  }
  assertNormalizedTicket({ ...normalizeJiraIssue(rawIssue(), options), relationships });
});

test('legacy epic fields are explicit, optional, and never guessed by ID or name', () => {
  assert.deepEqual(items(normalize({ customfield_10014: 'EPIC-1' })), []);
  const configured = (value: unknown) => normalizeJiraRelationships(rawIssue({ customfield_10014: value }), { ...options, epicLinkField: 'customfield_10014' });
  const edge = items(configured('EPIC-1'))[0]!;
  assert.equal(edge.kind, 'epic');
  assert.equal(edge.sourceType, 'customfield_10014');
  assert.deepEqual(items(configured(null)), []);
  assert.deepEqual(items(configured('')), []);
  assert.equal(normalizeJiraRelationships(rawIssue(), { ...options, epicLinkField: 'customfield_10014' }).state, 'partial');
  assert.throws(() => normalizeJiraRelationships(rawIssue(), { ...options, epicLinkField: 'Epic Link' }), /customfield/);
  assert.throws(() => connector([], { epicLinkField: 'Epic Link' }), /customfield/);
});

test('missing or malformed relationship families are explicit rather than known empty', () => {
  assert.deepEqual(normalize(), { state: 'complete', items: [] });
  assert.equal(normalizeJiraRelationships({ id: '100' }, options).state, 'unavailable');
  assert.equal(normalizeJiraRelationships({ id: '100', fields: {} }, options).state, 'partial');
  assert.equal(normalize({ issuelinks: null }).state, 'partial');
  assert.equal(normalize({ subtasks: {} }).state, 'partial');
  assert.throws(() => normalizeJiraRelationships({ fields: {} }, options), /immutable source/);
});

test('hidden or malformed targets remain unresolved and malformed directions/types are partial', () => {
  const relationships = normalize({ parent: {}, subtasks: [null], issuelinks: [{ id: '900', type: {}, outwardIssue: {} }, { ...link('1', 'outwardIssue', '901'), inwardIssue: { id: '2' } }, null, { id: '902', type: { name: 'No endpoint' } }] });
  assert.equal(relationships.state, 'partial');
  assert.equal(items(relationships).length, 5);
  assert.equal(items(relationships).filter(edge => 'state' in edge.target).length, 3);
  assert.deepEqual(items(relationships).slice(-2).map(edge => edge.direction), ['inbound', 'outbound']);
  assertNormalizedTicket({ ...normalizeJiraIssue(rawIssue(), options), relationships });
});

test('invalid source target IDs and unsafe source URLs cannot escape the configured source', () => {
  const relationships = normalize({ parent: { id: '..', key: 'PARENT-1', self: 'https://secret@example.test' }, issuelinks: [{ ...link(), self: 'https://token-sentinel@example.test', outwardIssue: { id: '200', key: 'OTHER-200', connector: 'injected-source', instance: 'injected-instance', self: 'https://password-sentinel@example.test', headers: { authorization: 'credential-sentinel' } } }] });
  assert.equal('state' in items(relationships)[0]!.target, true);
  assert.deepEqual(items(relationships)[1]?.target, identity('200'));
  assert.doesNotMatch(JSON.stringify(relationships), /secret@example|token-sentinel|password-sentinel|credential-sentinel|injected-source|injected-instance/);
});

test('duplicate issue links are bounded and explicit; conflicting same-ID edges are not silently overwritten', () => {
  const relationships = normalize({ issuelinks: [link(), link(), link('201')] });
  assert.equal(relationships.state, 'partial');
  assert.deepEqual(items(relationships).map(edge => edge.target), [identity('200'), identity('201')]);
});

test('large relationship collections are bounded with a visible truncation diagnostic', () => {
  const relationships = normalize({ subtasks: Array.from({ length: 10_002 }, (_, index) => ({ id: String(index + 1000) })) });
  assert.equal(relationships.state, 'partial');
  assert.equal(items(relationships).length, 10_000);
  if (relationships.state === 'partial') assert.ok(relationships.diagnostics.some(value => value.code === 'jira-relationships-truncated'));
});

test('normalization is pure and does not retain mutable raw relationship references', () => {
  const raw = rawIssue({ parent: { id: '10', key: 'PARENT-1' }, issuelinks: [link()] });
  const before = JSON.stringify(raw);
  const relationships = normalizeJiraRelationships(raw, options);
  assert.equal(JSON.stringify(raw), before);
  (raw.fields.parent as { key: string }).key = 'CHANGED';
  ((raw.fields.issuelinks as ReturnType<typeof link>[])[0]!.type).name = 'CHANGED';
  assert.equal(items(relationships)[0]?.vendorMetadata.targetDisplayKey, 'PARENT-1');
  assert.equal(items(relationships)[1]?.sourceType, 'Blocks');
});

test('display key, title and parent changes never relocate or duplicate an immutable concept', () => {
  const before = normalizeJiraIssue(rawIssue({ parent: { id: '10' }, summary: 'Before' }), options);
  const after = normalizeJiraIssue({ ...rawIssue({ parent: { id: '20' }, summary: 'After' }), key: 'MOVED-999' }, options);
  assert.equal(conceptPath(before.identity), conceptPath(after.identity));
  assert.deepEqual(before.identity, after.identity);
  assert.notDeepEqual(items(normalize({ parent: { id: '10' } }))[0]?.target, items(normalize({ parent: { id: '20' } }))[0]?.target);
});

test('resolver links exact immutable identity across projects, instances and sources', () => {
  const sameSource = identity('200'); const otherInstance = identity('200', 'cloud-two'); const otherSource = identity('200', 'cloud-one', 'storyboard-fixture');
  const resolve = createRelationshipResolver([{ identity: sameSource, displayKey: 'OTHER-1' }, { identity: otherInstance, displayKey: 'OTHER-1' }, { identity: otherSource, displayKey: 'OTHER-1' }]);
  for (const target of [sameSource, otherInstance, otherSource]) assert.deepEqual(resolve(target), { state: 'local', identity: target });
  assert.notEqual(conceptPath(sameSource), conceptPath(otherInstance));
  assert.notEqual(conceptPath(sameSource), conceptPath(otherSource));
  assert.equal(resolve(identity('201')).state, 'external');
});

test('unresolved keys resolve only against one exact same-source current key', () => {
  const resolve = createRelationshipResolver([{ identity: identity('10'), displayKey: 'EPIC-1' }, { identity: identity('20', 'cloud-two'), displayKey: 'EPIC-1' }, { identity: identity('30', options.instance, 'other'), displayKey: 'EPIC-1' }]);
  assert.deepEqual(resolve(unresolved('EPIC-1')), { state: 'local', identity: identity('10') });
  assert.deepEqual(resolve(unresolved('EPIC-1', 'cloud-two')), { state: 'local', identity: identity('20', 'cloud-two') });
  assert.deepEqual(resolve(unresolved('EPIC-1', options.instance, 'other')), { state: 'local', identity: identity('30', options.instance, 'other') });
  assert.equal(resolve(unresolved('epic-1')).state, 'unresolved');
  assert.equal(resolve(unresolved('OLD-1')).state, 'unresolved');
  assert.equal(resolve(unresolved()).state, 'unresolved');
  const ambiguous = createRelationshipResolver([{ identity: identity('10'), displayKey: 'EPIC-1' }, { identity: identity('11'), displayKey: 'EPIC-1' }])(unresolved('EPIC-1'));
  assert.equal(ambiguous.state, 'unresolved');
  if (ambiguous.state === 'unresolved') assert.equal(ambiguous.diagnostic.code, 'relationship-target-ambiguous');
});

test('known immutable targets never fall back to display keys or collide with foreign identities', () => {
  const resolve = createRelationshipResolver([{ identity: identity('10'), displayKey: 'SAME-1' }]);
  assert.equal(resolve(identity('10', 'other')).state, 'external');
  assert.equal(resolve(identity('10', options.instance, 'other')).state, 'external');
  assert.equal(resolve(identity('SAME-1')).state, 'external');
});

test('outside scope, inaccessible and unknown targets stay explicit without placeholder records', () => {
  const inaccessible = { code: 'permission-denied', message: 'The source denied this known target.' };
  const inventory = [{ identity: identity('10'), state: 'external' as const }, { identity: identity('20'), displayKey: 'HIDDEN-1', state: 'inaccessible' as const, diagnostic: inaccessible }];
  const resolve = createRelationshipResolver(inventory);
  assert.equal(resolve(identity('10')).state, 'external');
  assert.deepEqual(resolve(identity('20')), { state: 'inaccessible', identity: identity('20'), diagnostic: inaccessible });
  assert.deepEqual(resolve(unresolved('HIDDEN-1')), { state: 'inaccessible', identity: identity('20'), diagnostic: inaccessible });
  const unknown = resolve(identity('99'));
  assert.equal(unknown.state, 'external');
  if (unknown.state === 'external') assert.match(unknown.diagnostic.message, /accessibility are unknown/);
  assert.equal(inventory.length, 2);
});

test('self-links and relationship cycles resolve without traversal, recursion or hierarchy-dependent paths', () => {
  const resolve = createRelationshipResolver([{ identity: identity('100') }, { identity: identity('200') }]);
  const a = items(normalize({ parent: { id: '200' }, issuelinks: [link('100')] }));
  const b = items(normalizeJiraRelationships(rawIssue({ parent: { id: '100' } }, '200'), options));
  assert.deepEqual([...a, ...b].map(edge => resolve(edge.target).state), ['local', 'local', 'local']);
  assert.equal(conceptPath(a[1]!.source), conceptPath(identity('100')));
  assertNormalizedTicket({ ...normalizeJiraIssue(rawIssue(), options), relationships: { state: 'complete', items: a } });
});

test('relationship inventory and resolver results are isolated from caller mutation', () => {
  const original = { identity: { ...identity('10') }, displayKey: 'EPIC-1' };
  const resolve = createRelationshipResolver([original]);
  original.identity.immutableId = 'CHANGED'; original.displayKey = 'CHANGED';
  const first = resolve(unresolved('EPIC-1'));
  assert.deepEqual(first, { state: 'local', identity: identity('10') });
  if (first.state === 'local') (first.identity as { immutableId: string }).immutableId = 'CHANGED AGAIN';
  assert.deepEqual(resolve(identity('10')), { state: 'local', identity: identity('10') });
  assert.throws(() => createRelationshipResolver([{ identity: identity('10') }, { identity: identity('10') }]), /duplicate immutable/);
});

test('runtime boundary rejects fake, ambiguous or malformed target identities', () => {
  const base = normalizeJiraIssue(rawIssue(), options);
  const edge = items(normalize({ parent: { id: '10' } }))[0]!;
  for (const target of [{ state: 'unresolved', connector: 'jira-cloud', instance: options.instance, displayKey: 'KEY-1' }, { ...unresolved('KEY-1'), immutableId: 'invented' }, { ...identity('10'), state: 'unresolved' }, { ...identity('10'), state: 'local' }, { ...unresolved('KEY-1'), connector: '' }]) {
    assert.throws(() => assertNormalizedTicket({ ...base, relationships: { state: 'complete', items: [{ ...edge, target }] } }), /relationships/);
  }
});

test('connector retrieves a bounded relationship snapshot for the source issue only', async () => {
  const { adapter, requests } = connector([ok(rawIssue({ parent: { id: '999', key: 'OUTSIDE-1' }, issuelinks: [link()] }))]);
  const result = await adapter.listRelationships({ ticket: identity('100'), pageSize: 1 });
  assert.equal(adapter.capabilities.relationships.state, 'supported');
  assert.equal(result.state, 'page');
  if (result.state !== 'page') return;
  assert.equal(result.coverage, 'complete');
  assert.equal(result.nextCursor, null);
  assert.equal(result.items.length, 2);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.query, { fields: 'parent,subtasks,issuelinks' });
  assert.equal(requests[0]?.path, '/rest/api/3/issue/100');
});

test('connector requests only explicitly configured legacy epic fields', async () => {
  const { adapter, requests } = connector([ok(rawIssue({ customfield_123: 'EPIC-1' }))], { epicLinkField: 'customfield_123' });
  const result = await adapter.listRelationships({ ticket: identity('100') });
  assert.equal(result.state, 'page');
  assert.equal(requests[0]?.query?.fields, 'parent,subtasks,issuelinks,customfield_123');
});

test('connector relationship requests reject wrong identities, continuations and sizes without transport', async () => {
  const { adapter, requests } = connector([]);
  for (const ticket of [identity('100', 'other'), identity('100', options.instance, 'other'), identity('../100')]) assert.equal((await adapter.listRelationships({ ticket })).state, 'unavailable');
  assert.equal((await adapter.listRelationships({ ticket: identity('100'), pageCursor: 'fake' })).state, 'unavailable');
  assert.equal((await adapter.listRelationships({ ticket: identity('100'), pageSize: 0 })).state, 'unavailable');
  await assert.rejects(adapter.listRelationships({ ticket: identity('100'), signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(requests.length, 0);
});

test('connector denied, malformed and partial relationship retrieval never becomes complete empty', async () => {
  for (const status of [403, 404]) assert.equal((await connector([{ status, body: { secret: 'credential-sentinel' } }]).adapter.listRelationships({ ticket: identity('100') })).state, 'inaccessible');
  assert.equal((await connector([{ status: 500, body: {} }]).adapter.listRelationships({ ticket: identity('100') })).state, 'unavailable');
  assert.equal((await connector([ok(rawIssue({}, '101'))]).adapter.listRelationships({ ticket: identity('100') })).state, 'unavailable');
  assert.equal((await connector([ok({ id: '100' })]).adapter.listRelationships({ ticket: identity('100') })).state, 'unavailable');
  const result = await connector([ok({ id: '100', fields: { parent: { id: '10' } } })]).adapter.listRelationships({ ticket: identity('100') });
  assert.equal(result.state, 'page');
  if (result.state === 'page') { assert.equal(result.coverage, 'partial'); assert.equal(result.items.length, 1); }
});
