import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { normalizeJiraIssue } from '../src/connectors/jira/normalize.js';
import { available } from '../src/core/model.js';
import { conceptPath, markdownLinks, parseConcept, validateBundle } from '../src/export/okf.js';
import { commentIdentity, renderNormalizedBundle } from '../src/export/normalized.js';

import { snapshotAt, options, exportOptions, ticket, edge, fixture } from './normalized-fixture.js';
function readTree(root: string, relative = ''): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(result, readTree(root, path));
    else result[path] = readFileSync(join(root, path), 'utf8');
  }
  return result;
}

test('normalized exports match committed goldens and pass the pinned profile and link completeness gate', () => {
  const actual = renderNormalizedBundle(fixture(), exportOptions);
  assert.deepEqual(validateBundle(actual.files, { profile: true }), { valid: true, diagnostics: [] });
  assert.deepEqual(Object.fromEntries(Object.entries(actual.files).filter(([path]) => path.endsWith('.md'))), readTree('fixtures/export/bundle'));
  assert.equal(actual.tickets.length, 2);
  const first = parseConcept(actual.files[conceptPath(fixture()[0]!.identity)]!);
  assert.equal(first.metadata.verified, undefined);
  assert.equal(first.metadata.status, undefined);
  assert.match(first.body, /not human verification/);
});

test('identical snapshots and reordered input/vendor keys generate byte-identical files', () => {
  const records = fixture();
  const first = renderNormalizedBundle(records, exportOptions);
  const second = renderNormalizedBundle([...records].reverse().map(record => ({ ...record, vendorMetadata: Object.fromEntries(Object.entries(record.vendorMetadata).reverse()) })), exportOptions);
  assert.deepEqual(second, first);
  assert.deepEqual(renderNormalizedBundle(records, { snapshotAt: '2027-01-01T00:00:00Z' }), first, 'source timestamps prevent wall-clock churn');
});

test('observation time alone causes no managed output churn', () => {
  const records = fixture();
  const changed = records.map(record => ({ ...record, evidence: { ...record.evidence, observedAt: '2026-10-10T12:00:00Z' }, comments: 'items' in record.comments ? { ...record.comments, items: record.comments.items.map(comment => ({ ...comment, evidence: { ...comment.evidence, observedAt: '2026-10-10T12:00:00Z' } })) } : record.comments }));
  assert.deepEqual(renderNormalizedBundle(records, exportOptions), renderNormalizedBundle(changed, exportOptions));
});

test('moving a bundle preserves ordinary relative Markdown navigation including cross-project links', () => {
  const root = mkdtempSync(join(tmpdir(), 'contextory-portable-'));
  try {
    const first = join(root, 'old'); const moved = join(root, 'new-location');
    const { files } = renderNormalizedBundle(fixture(), exportOptions);
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(first, path)), { recursive: true }); writeFileSync(join(first, path), content); }
    renameSync(first, moved);
    const reloaded = readTree(moved);
    assert.deepEqual(validateBundle(reloaded, { profile: true }), { valid: true, diagnostics: [] });
    for (const [path, content] of Object.entries(reloaded).filter(([path]) => path.endsWith('.md'))) for (const link of markdownLinks(content)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith('#')) continue;
      assert.ok(!link.startsWith('/'), 'generated links must work in ordinary Markdown viewers');
      assert.ok(Object.hasOwn(reloaded, posix.normalize(posix.join(posix.dirname(path), link))));
      assert.ok(readFileSync(fileURLToPath(new URL(link, `file://${join(moved, path)}`)), 'utf8'));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('key/title/project/parent changes never relocate a stable ticket or its comment concept', () => {
  const records = fixture(); const original = renderNormalizedBundle(records, exportOptions);
  const changed = records.map(record => ({ ...record, displayKey: available('RENAMED-9'), title: available('Renamed title'), vendorMetadata: { ...record.vendorMetadata, project: { id: '900', key: 'NEW' } }, relationships: { state: 'complete' as const, items: [edge(record.identity, record.identity)] } }));
  const next = renderNormalizedBundle(changed, exportOptions);
  const conceptFiles = (files: Record<string, string>) => Object.keys(files).filter(path => path.startsWith('concepts/'));
  assert.deepEqual(conceptFiles(next.files), conceptFiles(original.files));
  assert.equal(next.tickets[0]!.outputPath, original.tickets[0]!.outputPath);
});

test('same display keys and immutable IDs from different instances remain distinct', () => {
  const records = [ticket('10001', '100', 'one'), ticket('10001', '100', 'two')];
  const rendered = renderNormalizedBundle(records, exportOptions);
  assert.equal(new Set(rendered.tickets.map(record => record.outputPath)).size, 2);
  assert.equal(Object.keys(rendered.files).filter(path => /^sources\/[^/]+\/index.md$/.test(path)).length, 2);
});

test('local cycles, self-links, and cross-instance links stay typed and directed', () => {
  const first = ticket(); const second = ticket('10001', '100', 'other-instance');
  const records = [{ ...first, relationships: { state: 'complete' as const, items: [edge(first.identity, first.identity), edge(first.identity, second.identity)] } }, { ...second, relationships: { state: 'complete' as const, items: [edge(second.identity, first.identity, 'inbound')] } }];
  const result = renderNormalizedBundle(records, exportOptions);
  assert.deepEqual(validateBundle(result.files, { profile: true }).diagnostics, []);
  const concept = parseConcept(result.files[conceptPath(second.identity)]!);
  const extension = concept.metadata.x_contextory as { relations: Array<{ direction: string; source_type: string; label: string }> };
  assert.equal(extension.relations[0]!.direction, 'inbound'); assert.equal(extension.relations[0]!.source_type, 'Blocks'); assert.equal(extension.relations[0]!.label, 'is blocked by');
});

test('external, key-only, and explicitly inaccessible targets never invent local records', () => {
  const first = ticket(); const inaccessible = { ...first.identity, immutableId: 'private' };
  const unknown = { state: 'unresolved' as const, connector: first.identity.connector, instance: first.identity.instance, displayKey: 'HIDDEN-2', diagnostic: { code: 'unknown-target', message: 'Unknown immutable ID.' } };
  const record = { ...first, relationships: { state: 'complete' as const, items: [edge(first.identity, { ...first.identity, immutableId: 'external' }), edge(first.identity, unknown), edge(first.identity, inaccessible)] } };
  const result = renderNormalizedBundle([record], { ...exportOptions, externalTargets: [{ identity: inaccessible, state: 'inaccessible' }] });
  assert.equal(Object.keys(result.files).filter(path => path.startsWith('concepts/')).length, 1);
  const content = result.files[conceptPath(first.identity)]!;
  for (const state of ['external', 'unresolved', 'inaccessible']) assert.match(content, new RegExp(`resolution: ${state}`));
  assert.deepEqual(validateBundle(result.files, { profile: true }).diagnostics, []);
});

test('key-only relation resolves only against the exact supplied source inventory', () => {
  const first = ticket(); const second = ticket('10002');
  const target = { state: 'unresolved' as const, connector: second.identity.connector, instance: second.identity.instance, displayKey: 'DEMO-10002', diagnostic: { code: 'key-only', message: 'Only source key supplied.' } };
  const result = renderNormalizedBundle([{ ...first, relationships: { state: 'complete', items: [edge(first.identity, target)] } }, second], exportOptions);
  assert.match(result.files[conceptPath(first.identity)]!, /resolution: local/);
});

test('every requirement and comment retains source URL, original body, source version and content hash', () => {
  const records = fixture(); const result = renderNormalizedBundle(records, exportOptions);
  const first = records[0]!; const comments = first.comments;
  assert.ok('items' in comments);
  const comment = comments.items[0]!;
  const source = parseConcept(result.files[conceptPath(first.identity)]!);
  const child = parseConcept(result.files[conceptPath(commentIdentity(comment))]!);
  assert.match(source.body, /Keep the imported requirement/); assert.match(source.body, /All source links survive/);
  assert.match(child.body, /Preserve this original comment/);
  for (const [concept, evidence, url] of [[source, first.evidence, first.sourceUrls[0]!.url], [child, comment.evidence, comment.sourceUrls[0]!.url]] as const) {
    assert.equal(concept.metadata.resource, url);
    const ext = concept.metadata.x_contextory as { evidence: { contentHash: unknown; sourceVersion: unknown }; origin: string };
    assert.equal(ext.origin, 'imported-source'); assert.deepEqual(ext.evidence.contentHash, evidence.contentHash); assert.deepEqual(ext.evidence.sourceVersion, evidence.sourceVersion);
  }
});

test('partial and unavailable source fields and collections are explicit; empty is distinct', () => {
  const source = ticket();
  const result = renderNormalizedBundle([{ ...source, acceptanceCriteria: { state: 'unconfigured', diagnostic: { code: 'criteria-unconfigured', message: 'No field mapping.' } }, description: available({ format: 'plain', text: '' }), comments: { state: 'inaccessible', diagnostic: { code: 'restricted', message: 'Comments inaccessible.' } }, attachments: { state: 'partial', items: [], diagnostics: [{ code: 'partial', message: 'Incomplete.' }] } }], exportOptions);
  const text = result.files[conceptPath(source.identity)]!;
  assert.match(text, /explicitly empty/); assert.match(text, /unconfigured/); assert.match(text, /Comments: inaccessible/); assert.match(text, /Attachments: 0 retrieved; partial/);
});

test('duplicate ticket and derived comment identity collisions fail instead of overwriting', () => {
  assert.throws(() => renderNormalizedBundle([ticket(), ticket()], exportOptions), /Duplicate immutable/);
  const records = fixture(); const first = records[0]!; assert.ok('items' in first.comments);
  const identity = commentIdentity(first.comments.items[0]!);
  assert.throws(() => renderNormalizedBundle([...records, { ...ticket(identity.immutableId), identity }], exportOptions), /collide/);
});

test('obvious credentials, credential URLs, unsafe local links, and dangling imported links fail safely', () => {
  const source = ticket();
  for (const record of [
    { ...source, vendorMetadata: { access_token: 'test-secret-value' } },
    { ...source, description: available({ format: 'plain' as const, text: 'Authorization: Bearer test-secret-value' }) },
    { ...source, sourceUrls: [{ url: 'https://example.com/?access_token=test-secret-value' }] },
    { ...source, description: available({ format: 'markdown' as const, text: '[Unsafe](file:///home/private.txt)' }) },
    { ...source, description: available({ format: 'markdown' as const, text: '[Missing](missing.md)' }) },
  ]) assert.throws(() => renderNormalizedBundle([record], exportOptions), error => error instanceof Error && !error.message.includes('test-secret-value'));
});

test('source timestamps are used when available and explicit stable snapshot time otherwise', () => {
  const source = normalizeJiraIssue({ id: '1' }, options);
  const result = renderNormalizedBundle([source], exportOptions);
  const parsed = parseConcept(result.files[conceptPath(source.identity)]!);
  assert.deepEqual(parsed.metadata.generated, { by: 'contextory/0.0.0', at: snapshotAt });
  assert.throws(() => renderNormalizedBundle([], { snapshotAt: 'today' }), /snapshotAt/);
});


test('Jira hierarchy level determines epic kind independently of mutable or localized names', () => {
  for (const [issueType, expected] of [[{ hierarchyLevel: 1, name: 'Localized feature' }, 'Epic'], [{ hierarchyLevel: 0, name: 'Epic' }, 'Ticket'], [{ hierarchyLevel: -1, subtask: true, name: 'Child' }, 'Subtask']] as const) {
    const source = ticket(); const rendered = renderNormalizedBundle([{ ...source, vendorMetadata: { ...source.vendorMetadata, issueType } }], exportOptions);
    assert.equal(parseConcept(rendered.files[conceptPath(source.identity)]!).metadata.type, expected);
  }
});

test('credential URL screening covers evidence, imported Markdown and encoded query or fragment names', () => {
  const source = ticket();
  for (const url of ['https://user:secret@example.test/', 'https://example.test/?access%5Ftoken=PRIVATE_TEST_MARKER', 'https://example.test/#access%5Ftoken=PRIVATE_TEST_MARKER', 'https://example.test/#/callback?access%5Ftoken=PRIVATE_TEST_MARKER', 'https://example.test/?client_secret=short', 'https://example.test/#access_token=short']) {
    for (const record of [
      { ...source, evidence: { ...source.evidence, sourceUrls: [{ url }] } },
      { ...source, description: available({ format: 'markdown' as const, text: `[Docs](${url})` }) },
      { ...source, sourceUrls: [{ url }] },
    ]) assert.throws(() => renderNormalizedBundle([record], exportOptions), error => error instanceof Error && !error.message.includes('PRIVATE_TEST_MARKER'));
  }
});

test('safe ticket context identifies concept and comment policy failures, never shared indexes', async () => {
  const { ticketForError } = await import('../src/core/ticket-diagnostic.js');
  const { OutputError } = await import('../src/output/index.js');
  const records = fixture(); const first = records[0]!; const second = records[1]!;
  assert.ok('items' in first.comments);
  const badDescription = { ...second, description: available({ format: 'markdown' as const, text: '[Unsafe](file:///PRIVATE_TEST_MARKER)' }) };
  const badComment = { ...first, comments: { state: 'complete' as const, items: first.comments.items.map(comment => ({ ...comment, body: available({ format: 'markdown' as const, text: '[Unsafe](file:///PRIVATE_TEST_MARKER)' }) })) } };
  for (const [changed, key, field] of [[badDescription, 'DEMO-10002', 'description'], [badComment, 'DEMO-10001', 'comment']] as const) {
    assert.throws(() => renderNormalizedBundle([changed], exportOptions), error => error instanceof OutputError && error.reason === 'unsafe-link' && error.field === field && ticketForError(error) === key && !error.message.includes('PRIVATE_TEST_MARKER'));
  }
  const shared = { ...first, vendorMetadata: { ...first.vendorMetadata, project: { id: '100', name: '\u0000PRIVATE_TEST_MARKER' } } };
  assert.throws(() => renderNormalizedBundle([shared], exportOptions), error => error instanceof OutputError && error.code === 'unsafe-content' && ticketForError(error) === undefined);
});

test('exporter credential and provenance guards are typed safety failures with exact ticket context', async () => {
  const { ticketForError } = await import('../src/core/ticket-diagnostic.js');
  const { OutputError } = await import('../src/output/index.js');
  const source = ticket();
  for (const [record, reason] of [
    [{ ...source, vendorMetadata: { password: 'PRIVATE_TEST_MARKER' } }, 'credential-shaped-text'],
    [{ ...source, description: available({ format: 'plain' as const, text: 'Bearer PRIVATE_TEST_MARKER' }) }, 'credential-shaped-text'],
    [{ ...source, sourceUrls: [{ url: 'https://example.test/?password=PRIVATE_TEST_MARKER' }] }, 'unsafe-link'],
  ] as const) assert.throws(() => renderNormalizedBundle([record], exportOptions), error => error instanceof OutputError && error.code === 'unsafe-content' && error.reason === reason && ticketForError(error) === 'DEMO-10001' && !error.message.includes('PRIVATE_TEST_MARKER'));
});
