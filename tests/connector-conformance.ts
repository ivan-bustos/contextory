import test from 'node:test';
import assert from 'node:assert/strict';
import type { Authentication, Capability, ChangeCheckpoint, Connector, ConnectorCapabilities, PageRequest } from '../src/connectors/contract.js';
import { collectPages } from '../src/connectors/contract.js';
import { readScopeSnapshot } from '../src/connectors/read.js';
import type { Collection, NormalizedTicket, Relationship, SourceIdentity } from '../src/core/model.js';
import { sourceIdentityKey } from '../src/core/model.js';
import { assertNormalizedTicket } from '../src/core/validation.js';
import { commentIdentity, renderNormalizedBundle } from '../src/export/normalized.js';
import { conceptPath, parseConcept, validateBundle } from '../src/export/okf.js';

export type ExpectedCollection =
  | { readonly state: 'complete' | 'partial'; readonly count: number }
  | { readonly state: 'unsupported' | 'inaccessible' | 'unavailable' };

export interface ConformanceScenario {
  readonly name: string;
  readonly create: () => Connector;
  readonly tickets: ExpectedCollection;
  readonly comments?: ExpectedCollection;
  readonly relationships?: ExpectedCollection;
  readonly emptyComments?: ExpectedCollection;
  readonly changes?: ExpectedCollection;
}

/** Adapter-owned fixture data, not adapter-specific assertions or a production API. */
export interface ConnectorConformanceFixture {
  readonly name: string;
  /** Each call returns an isolated, deterministic adapter with no network/credentials. */
  readonly create: (variant?: 'renamed' | 'other-instance') => Connector;
  readonly scopeId: string;
  readonly scopeIds: readonly string[];
  readonly scopeCoverage: 'complete' | 'partial';
  readonly capabilities: {
    readonly authentication: ConnectorCapabilities['authentication'];
    readonly scopeDiscovery: Capability['state'];
    readonly tickets: Capability['state'];
    readonly comments: Capability['state'];
    readonly relationships: Capability['state'];
    readonly changes: Capability['state'];
    readonly changeModes: ConnectorCapabilities['changes']['modes'];
  };
  readonly authentication: {
    readonly request?: { readonly credentialReference: string };
    readonly result: Authentication;
    readonly rejectedRequest: { readonly credentialReference: string };
    readonly rejectedState: 'unauthenticated' | 'unsupported';
  };
  readonly ticketIds: readonly string[];
  readonly populatedId: string;
  readonly emptyId: string;
  readonly commentIds: readonly string[];
  readonly unknownRelationship?: Pick<Relationship, 'kind' | 'sourceType' | 'direction' | 'vendorMetadata'> & { readonly targetId: string };
  readonly changeCheckpoints: Readonly<Partial<Record<ChangeCheckpoint['kind'], ChangeCheckpoint>>>;
  readonly changeIds: readonly string[];
  readonly scenarios: readonly ConformanceScenario[];
}

function data<T>(collection: Collection<T>): readonly T[] {
  assert.ok(collection.state === 'complete' || collection.state === 'partial', `Expected data, received ${collection.state}`);
  return collection.items;
}
function entries<T>(collection: Collection<T>): readonly T[] {
  return 'items' in collection ? collection.items : [];
}
function assertCollection(collection: Collection<unknown>, expected: ExpectedCollection): void {
  assert.equal(collection.state, expected.state);
  if ('count' in expected) {
    assert.equal(data(collection).length, expected.count);
    if (collection.state === 'partial') {
      assert.ok(collection.diagnostics.length > 0);
      for (const diagnostic of collection.diagnostics) { assert.ok(diagnostic.code); assert.ok(diagnostic.message); }
    }
  } else {
    assert.equal('items' in collection, false, 'A retrieval gap must not masquerade as known-empty');
    assert.ok('diagnostic' in collection && collection.diagnostic.code && collection.diagnostic.message);
  }
}
function findTicket(tickets: readonly NormalizedTicket[], id: string): NormalizedTicket {
  const ticket = tickets.find(item => item.identity.immutableId === id);
  assert.ok(ticket, `Fixture must contain expected immutable ID ${id}`);
  return ticket;
}
function extension(content: string): Record<string, unknown> {
  return parseConcept(content).metadata.x_contextory as Record<string, unknown>;
}
function checkCapability(capability: Capability): void {
  if (capability.state !== 'supported') { assert.ok(capability.diagnostic.code); assert.ok(capability.diagnostic.message); }
}
const exportOptions = { snapshotAt: '2026-10-08T14:00:00Z' };

/** Register unchanged for every adapter. All provider imports belong in fixture files. */
export function connectorConformance(fixture: ConnectorConformanceFixture): void {
  const register = (name: string, run: () => Promise<void>) => test(`${fixture.name}: ${name}`, run);
  const snapshot = async (connector: Connector, pageSize = 1) => data(await readScopeSnapshot(connector, fixture.scopeId, { pageSize }));

  register('declared capabilities, authentication and discovery use fixture expectations', async () => {
    const connector = fixture.create();
    assert.equal(connector.capabilities.authentication, fixture.capabilities.authentication);
    for (const family of ['scopeDiscovery', 'tickets', 'comments', 'relationships', 'changes'] as const) {
      const capability = connector.capabilities[family];
      assert.equal(capability.state, fixture.capabilities[family]); checkCapability(capability);
    }
    assert.deepEqual(connector.capabilities.changes.modes, fixture.capabilities.changeModes);
    assert.equal(new Set(connector.capabilities.changes.modes).size, connector.capabilities.changes.modes.length);
    assert.deepEqual(await connector.authenticate(fixture.authentication.request), fixture.authentication.result);
    const rejected = await connector.authenticate(fixture.authentication.rejectedRequest);
    assert.equal(rejected.state, fixture.authentication.rejectedState);
    assert.ok('diagnostic' in rejected && rejected.diagnostic.code);
    const scopes = await collectPages(request => connector.discoverScopes(request), { pageSize: 1 });
    assert.equal(scopes.state, fixture.scopeCoverage);
    assert.deepEqual(data(scopes).map(scope => scope.id), fixture.scopeIds);
    assert.ok(fixture.scopeIds.includes(fixture.scopeId));
  });

  register('independent pages preserve all tickets, comments, identities and unknown relationships', async () => {
    const connector = fixture.create();
    const result = await readScopeSnapshot(connector, fixture.scopeId, { pageSize: 1 });
    assert.equal(result.state, 'complete');
    const tickets = data(result);
    assert.deepEqual(tickets.map(ticket => ticket.identity.immutableId), fixture.ticketIds);
    assert.equal(new Set(tickets.map(ticket => sourceIdentityKey(ticket.identity))).size, fixture.ticketIds.length);
    assert.deepEqual(await snapshot(fixture.create(), 100), tickets, 'Page size must not change normalized content');
    for (const ticket of tickets) {
      assertNormalizedTicket(ticket);
      assert.equal(ticket.identity.connector, connector.id); assert.equal(ticket.identity.instance, connector.instance);
      assert.deepEqual(ticket.evidence.subject, { kind: 'ticket', identity: ticket.identity });
    }
    const populated = findTicket(tickets, fixture.populatedId);
    if (connector.capabilities.comments.state === 'unsupported') assertCollection(populated.comments, { state: 'unsupported' });
    else {
      assert.ok(fixture.commentIds.length > 1, 'Conformance fixture must exercise multiple comment pages');
      assert.deepEqual(data(populated.comments).map(comment => comment.immutableId), fixture.commentIds);
    }
    for (const comment of entries(populated.comments)) {
      assert.deepEqual(comment.ticket, populated.identity);
      assert.deepEqual(comment.evidence.subject, { kind: 'comment', identity: populated.identity, immutableId: comment.immutableId });
      assert.match(comment.evidence.contentHash.value, /^[0-9a-f]{64}$/);
      assert.ok(comment.sourceUrls.length > 0);
    }
    const expected = fixture.unknownRelationship;
    if (connector.capabilities.relationships.state === 'unsupported') assertCollection(populated.relationships, { state: 'unsupported' });
    else {
      assert.ok(expected, 'Supply an unfamiliar relationship for supported relationship coverage');
      const relationship = data(populated.relationships).find(item => item.sourceType === expected.sourceType);
      assert.ok(relationship, 'An unfamiliar relationship type must not be dropped');
      assert.equal(relationship.kind, expected.kind); assert.equal(relationship.direction, expected.direction);
      assert.deepEqual(relationship.source, populated.identity);
      assert.deepEqual(relationship.target, { connector: connector.id, instance: connector.instance, immutableId: expected.targetId });
      assert.deepEqual(relationship.vendorMetadata, expected.vendorMetadata);
    }
    const empty = findTicket(tickets, fixture.emptyId);
    for (const family of ['comments', 'relationships'] as const) {
      if (connector.capabilities[family].state === 'unsupported') assertCollection(empty[family], { state: 'unsupported' });
      else assert.deepEqual(empty[family], { state: 'complete', items: [] });
    }
  });

  register('the same core exporter retains provenance, comments, relationships and deterministic bytes', async () => {
    const tickets = await snapshot(fixture.create());
    const bundle = renderNormalizedBundle(tickets, exportOptions);
    assert.deepEqual(validateBundle(bundle.files, { profile: true }), { valid: true, diagnostics: [] });
    assert.deepEqual(renderNormalizedBundle([...tickets].reverse(), exportOptions), bundle);
    assert.deepEqual(renderNormalizedBundle(await snapshot(fixture.create(), 100), exportOptions), bundle);
    assert.equal(bundle.tickets.length, fixture.ticketIds.length);
    for (const ticket of tickets) {
      const concept = parseConcept(bundle.files[conceptPath(ticket.identity)]!);
      const ext = extension(bundle.files[conceptPath(ticket.identity)]!);
      assert.equal(ext.origin, 'imported-source');
      assert.deepEqual(ext.identity, ticket.identity);
      assert.deepEqual(ext.vendor, ticket.vendorMetadata);
      assert.equal(concept.metadata.verified, undefined, 'Source facts are not human verification');
      assert.deepEqual((ext.evidence as { contentHash: unknown }).contentHash, ticket.evidence.contentHash);
      assert.deepEqual((ext.evidence as { sourceVersion: unknown }).sourceVersion, ticket.evidence.sourceVersion);
      assert.ok(ticket.sourceUrls.some(source => source.url === concept.metadata.resource));
      for (const comment of entries(ticket.comments)) {
        const content = bundle.files[conceptPath(commentIdentity(comment))];
        assert.ok(content, 'Every retrieved comment must have a stable exported concept');
        const child = extension(content);
        assert.deepEqual(child.ticket, ticket.identity); assert.equal(child.source_comment_id, comment.immutableId);
        assert.deepEqual((child.evidence as { contentHash: unknown }).contentHash, comment.evidence.contentHash);
        assert.deepEqual((child.evidence as { sourceVersion: unknown }).sourceVersion, comment.evidence.sourceVersion);
        assert.equal(parseConcept(content).metadata.resource, comment.sourceUrls[0]!.url);
      }
    }
    const ticket = findTicket(tickets, fixture.populatedId);
    const ext = extension(bundle.files[conceptPath(ticket.identity)]!);
    const relations = ext.relations as Array<Record<string, unknown>>;
    const expected = fixture.unknownRelationship;
    if (fixture.capabilities.relationships === 'unsupported') {
      assert.deepEqual(relations, []);
      assert.equal((ext.coverage as { relationships: { state: string } }).relationships.state, 'unsupported');
    } else {
      assert.ok(expected);
      const relation = relations.find(item => item.source_type === expected.sourceType);
      assert.ok(relation); assert.equal(relation.kind, expected.kind); assert.equal(relation.direction, expected.direction);
      assert.deepEqual(relation.vendor, expected.vendorMetadata); assert.equal(relation.resolution, 'local');
    }
  });

  register('mutable keys never relocate tickets/comments and source instances cannot collide', async () => {
    const original = findTicket(await snapshot(fixture.create()), fixture.populatedId);
    const renamed = findTicket(await snapshot(fixture.create('renamed')), fixture.populatedId);
    const other = findTicket(await snapshot(fixture.create('other-instance')), fixture.populatedId);
    assert.notDeepEqual(original.displayKey, renamed.displayKey);
    assert.deepEqual(original.identity, renamed.identity);
    assert.equal(conceptPath(original.identity), conceptPath(renamed.identity));
    assert.notEqual(original.evidence.contentHash.value, renamed.evidence.contentHash.value);
    assert.deepEqual(entries(original.comments).map(comment => conceptPath(commentIdentity(comment))), entries(renamed.comments).map(comment => conceptPath(commentIdentity(comment))));
    assert.deepEqual(original.displayKey, other.displayKey); assert.equal(original.identity.immutableId, other.identity.immutableId);
    assert.notEqual(sourceIdentityKey(original.identity), sourceIdentityKey(other.identity));
    assert.notEqual(conceptPath(original.identity), conceptPath(other.identity));
    const before = renderNormalizedBundle([original], exportOptions);
    const after = renderNormalizedBundle([renamed], exportOptions);
    assert.deepEqual(after.tickets.map(ticket => ticket.outputPath), before.tickets.map(ticket => ticket.outputPath));
    const merged = renderNormalizedBundle([original, other], exportOptions);
    assert.equal(new Set(merged.tickets.map(ticket => ticket.outputPath)).size, 2);
  });

  register('continuation cursors resume independently and reject foreign resources and instances', async () => {
    const connector = fixture.create();
    assert.ok(fixture.ticketIds.length > 1, 'Conformance fixture must exercise multiple ticket pages');
    const first = await connector.listTickets({ scopeId: fixture.scopeId, pageSize: 1 });
    assert.ok(first.state === 'page' && first.nextCursor !== null);
    const rest = await collectPages(request => connector.listTickets({ ...request, scopeId: fixture.scopeId, ...(request.pageCursor === undefined ? { pageCursor: first.nextCursor! } : {}) }), { pageSize: 1 });
    assert.deepEqual([...first.items, ...data(rest)].map(ticket => ticket.identity.immutableId), fixture.ticketIds);
    const identity: SourceIdentity = { connector: connector.id, instance: connector.instance, immutableId: fixture.populatedId };
    const rejected = [
      await connector.listComments({ ticket: identity, pageCursor: first.nextCursor }),
      await fixture.create('other-instance').listTickets({ scopeId: fixture.scopeId, pageCursor: first.nextCursor }),
      await connector.listTickets({ scopeId: fixture.scopeId, pageCursor: 'invalid-conformance-cursor' }),
    ];
    for (const result of rejected) { assert.notEqual(result.state, 'page'); assert.equal('items' in result, false); }
  });

  register('change discovery follows advertised modes instead of assuming unsupported', async () => {
    const connector = fixture.create();
    if (connector.capabilities.changes.state === 'unsupported') {
      assert.deepEqual(connector.capabilities.changes.modes, []);
      for (const since of [undefined, { kind: 'cursor' as const, value: 'synthetic-old-cursor' }]) {
        const result = await connector.discoverChanges({ scopeId: fixture.scopeId, ...(since === undefined ? {} : { since }) });
        assert.equal(result.state, 'unsupported'); assert.equal('items' in result, false); assert.equal('checkpoint' in result, false);
      }
      return;
    }
    assert.ok(connector.capabilities.changes.modes.length > 0);
    for (const mode of connector.capabilities.changes.modes) {
      const since = fixture.changeCheckpoints[mode];
      assert.ok(since, `Provide a synthetic checkpoint for advertised ${mode} changes`);
      assert.equal(since.kind, mode);
      const ids: string[] = []; const cursors = new Set<string>();
      let pageCursor: string | undefined;
      do {
        const result = await connector.discoverChanges({ scopeId: fixture.scopeId, since, pageSize: 1, ...(pageCursor === undefined ? {} : { pageCursor }) });
        assert.equal(result.state, 'page');
        if (result.state !== 'page') return assert.fail('Advertised change fixture must return data');
        assert.equal(result.coverage, 'complete');
        for (const change of result.items) { assert.equal(change.identity.connector, connector.id); assert.equal(change.identity.instance, connector.instance); ids.push(change.identity.immutableId); }
        if (result.nextCursor !== null) {
          assert.equal(result.checkpoint, null, 'Intermediate pages cannot commit a change checkpoint');
          assert.ok(!cursors.has(result.nextCursor)); cursors.add(result.nextCursor); pageCursor = result.nextCursor;
        } else {
          assert.ok(result.checkpoint); assert.equal(result.checkpoint.kind, mode); assert.ok(result.checkpoint.value); pageCursor = undefined;
        }
      } while (pageCursor !== undefined);
      assert.deepEqual(ids, fixture.changeIds);
    }
  });

  for (const scenario of fixture.scenarios) register(`coverage remains explicit: ${scenario.name}`, async () => {
    const connector = scenario.create();
    const result = await readScopeSnapshot(connector, fixture.scopeId, { pageSize: 1 });
    assertCollection(result, scenario.tickets);
    if (!('items' in result)) return;
    const primary = findTicket(result.items, fixture.populatedId);
    if (scenario.comments) assertCollection(primary.comments, scenario.comments);
    if (scenario.relationships) assertCollection(primary.relationships, scenario.relationships);
    if (scenario.emptyComments) assertCollection(findTicket(result.items, fixture.emptyId).comments, scenario.emptyComments);
    for (const family of ['comments', 'relationships'] as const) {
      if (connector.capabilities[family].state === 'unsupported') assert.equal(primary[family].state, 'unsupported');
    }
    const bundle = renderNormalizedBundle(result.items, exportOptions);
    assert.deepEqual(validateBundle(bundle.files, { profile: true }), { valid: true, diagnostics: [] });
    const coverage = extension(bundle.files[conceptPath(primary.identity)]!).coverage as Record<string, { state: string; count?: number }>;
    for (const family of ['comments', 'relationships'] as const) {
      assert.equal(coverage[family]!.state, primary[family].state);
      if (!('items' in primary[family])) assert.equal(coverage[family]!.count, undefined, 'Export must not flatten gaps to zero');
    }
  });

  for (const scenario of fixture.scenarios) if (scenario.changes) register(`change coverage remains explicit: ${scenario.name}`, async () => {
    const connector = scenario.create();
    const mode = connector.capabilities.changes.modes[0];
    const since = mode === undefined ? undefined : fixture.changeCheckpoints[mode];
    const changes = await collectPages(async request => {
      const page = await connector.discoverChanges({ ...request, scopeId: fixture.scopeId, ...(since === undefined ? {} : { since }) });
      if (page.state === 'page' && (page.coverage === 'partial' || page.nextCursor !== null)) {
        assert.equal(page.checkpoint, null, 'Incomplete change discovery must not supply a committed checkpoint');
      } else if (page.state !== 'page') assert.equal('checkpoint' in page, false);
      return page;
    }, { pageSize: 1 });
    assertCollection(changes, scenario.changes!);
  });

  register('cancellation rejects every operation and stops before another page', async () => {
    const connector = fixture.create(); const controller = new AbortController(); controller.abort();
    const signal = controller.signal;
    const ticket = { connector: connector.id, instance: connector.instance, immutableId: fixture.populatedId };
    for (const operation of [
      () => connector.authenticate({ ...fixture.authentication.request, signal }),
      () => connector.discoverScopes({ signal }),
      () => connector.listTickets({ scopeId: fixture.scopeId, signal }),
      () => connector.listComments({ ticket, signal }),
      () => connector.listRelationships({ ticket, signal }),
      () => connector.discoverChanges({ scopeId: fixture.scopeId, signal }),
      () => readScopeSnapshot(connector, fixture.scopeId, { signal }),
    ]) await assert.rejects(operation, { name: 'AbortError' });
    const betweenPages = new AbortController(); let calls = 0;
    await assert.rejects(collectPages(async (request: PageRequest) => {
      calls++;
      const page = await connector.listTickets({ ...request, scopeId: fixture.scopeId });
      assert.ok(page.state === 'page' && page.nextCursor !== null);
      betweenPages.abort(); return page;
    }, { pageSize: 1, signal: betweenPages.signal }), { name: 'AbortError' });
    assert.equal(calls, 1);
  });
}
