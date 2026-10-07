import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  conceptPath, exportBundle, exportConcept, markdownLinks, parseConcept,
  safeBundlePath, serializeConcept, trustTier, validateBundle, verificationEvents,
} from '../src/export/okf.js';
import type { ExportRecord, KnowledgeBundle, SourceIdentity } from '../src/export/okf.js';

const fixtures = join(process.cwd(), 'fixtures/okf');
const records = JSON.parse(readFileSync(join(fixtures, 'records.json'), 'utf8')) as ExportRecord[];
const options = { at: '2026-10-07T12:00:00Z' };
const identity: SourceIdentity = { connector: 'jira', instance: 'https://acme.atlassian.net', immutableId: '10002' };
const ticket = records.find(record => record.kind === 'ticket')!;

function readBundle(directory: string, prefix = ''): KnowledgeBundle {
  const result: KnowledgeBundle = {};
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) Object.assign(result, readBundle(join(directory, entry.name), `${path}/`));
    else result[path] = readFileSync(join(directory, entry.name), 'utf8');
  }
  return result;
}

test('committed fixture bundle matches the reference producer deterministically', () => {
  const bundle = exportBundle(records, options);
  assert.deepEqual(bundle, readBundle(join(fixtures, 'valid/bundle')));
  assert.deepEqual(exportBundle([...records].reverse(), options), bundle);
  assert.equal(Object.keys(bundle).length, 9);
  assert.deepEqual(validateBundle(bundle, { profile: true }), { valid: true, diagnostics: [] });
});

test('all fixture concepts round-trip YAML values and Markdown bodies', () => {
  for (const [path, content] of Object.entries(readBundle(join(fixtures, 'valid/bundle')))) {
    if (path === 'index.md') continue;
    const concept = parseConcept(content);
    assert.deepEqual(parseConcept(serializeConcept(concept)), concept);
  }
});

test('unknown keys, unknown types, multiline YAML and missing optional families survive', () => {
  const text = readFileSync(join(fixtures, 'consumer/minimal.md'), 'utf8');
  const concept = parseConcept(text);
  const result = validateBundle({ 'minimal.md': text });
  assert.equal(result.valid, true);
  assert.deepEqual(result.diagnostics.map(item => [item.code, item.severity]), [['broken-link', 'warning']]);
  assert.deepEqual(parseConcept(serializeConcept(concept)), concept);
  assert.equal(trustTier(concept.metadata), 'unverified');
  assert.equal(validateBundle({ 'minimal.md': text }, { profile: true }).valid, false);
  const multiline = parseConcept('---\ntype: Future Type\ndescription: |\n  line one\n  line two\nfuture:\n  quoted: "001"\n  number: 3\n  flag: true\n  empty: null\n---\n\n# Body\n');
  assert.equal(multiline.metadata.description, 'line one\nline two\n');
  assert.deepEqual(parseConcept(serializeConcept(multiline)), multiline);
});

test('bare verification mapping is treated as one event without rewriting metadata', () => {
  const concept = parseConcept(readFileSync(join(fixtures, 'consumer/verified-mapping.md'), 'utf8'));
  assert.equal(verificationEvents(concept.metadata).length, 1);
  assert.equal(trustTier(concept.metadata), 'human-reviewed');
  assert.equal(trustTier({ verified: [{ by: 'process:check' }] }), 'machine-confirmed');
  assert.equal(trustTier({}), 'unverified');
  assert.deepEqual(parseConcept(serializeConcept(concept)), concept);
});

test('source identity, not titles, project or display key, determines the filename', () => {
  const original = exportConcept(ticket, options);
  const renamed = exportConcept({ ...ticket, title: 'Renamed', project: 'OTHER', vendorMetadata: { key: 'OTHER-99' } }, options);
  assert.equal(original.path, renamed.path);
  assert.match(original.path, /^concepts\/c-[0-9a-f]{64}\.md$/);
  for (const changed of [
    { ...identity, connector: 'linear' }, { ...identity, instance: 'different-tenant' }, { ...identity, immutableId: '10003' },
  ]) assert.notEqual(conceptPath(changed), conceptPath(identity));
  assert.notEqual(conceptPath({ connector: 'a:b', instance: 'c', immutableId: 'd' }), conceptPath({ connector: 'a', instance: 'b:c', immutableId: 'd' }));
});

test('source IDs containing reserved names and traversal remain safe hashed filenames', () => {
  for (const immutableId of ['index', 'index.md', 'log.md', 'CON', 'NUL', '../x', '/etc/passwd', 'C:\\temp\\x', 'a\u0000b', '你好', '%2e%2e%2fx']) {
    const path = conceptPath({ ...identity, immutableId });
    assert.equal(safeBundlePath(path), true);
    assert.match(path, /^concepts\/c-[0-9a-f]{64}\.md$/);
  }
  assert.throws(() => conceptPath({ ...identity, immutableId: '' }), /Identity requires/);
});

test('duplicate identities are rejected instead of silently overwriting', () => {
  assert.throws(() => exportBundle([ticket, { ...ticket, title: 'second copy' }], options), /Duplicate source identity/);
});

test('vendor metadata preserves source-specific nested values without polluting top-level semantics', () => {
  const metadata = JSON.parse('{"type":"Vendor Ticket","status":"Done","verified":true,"__proto__":{"polluted":true},"nested":[0,false,null,{"x":"001"}]}') as Record<string, unknown>;
  const concept = parseConcept(exportConcept({ ...ticket, vendorMetadata: metadata }, options).content);
  assert.deepEqual((concept.metadata.x_contextory as Record<string, unknown>).vendor, metadata);
  assert.equal(concept.metadata.type, 'Ticket');
  assert.equal(concept.metadata.verified, undefined);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('epics, subtasks, comments and cross-project relationships are explicit Markdown links', () => {
  const bundle = exportBundle(records, options);
  for (const record of records) {
    const concept = parseConcept(bundle[conceptPath(record.identity)]!);
    for (const relation of record.relations ?? []) assert.ok(markdownLinks(concept.body).includes(`/${conceptPath(relation.target)}`));
  }
  const comment = records.find(record => record.kind === 'comment')!;
  const metadata = parseConcept(bundle[conceptPath(comment.identity)]!).metadata;
  assert.equal(metadata.type, 'Comment');
  assert.deepEqual((metadata.x_contextory as Record<string, unknown>).vendor, comment.vendorMetadata);
});

test('unresolved conflict retains both alternatives and never claims a human resolution', () => {
  const record = records.find(record => record.kind === 'conflict')!;
  const concept = parseConcept(exportConcept(record, options).content);
  assert.equal(concept.metadata.status, 'draft');
  assert.equal(trustTier(concept.metadata), 'unverified');
  assert.deepEqual((concept.metadata.x_contextory as Record<string, unknown>).conflict, record.conflict);
  assert.throws(() => exportConcept({ ...record, conflict: { ...record.conflict!, resolutionDecision: identity } }, options), /unresolved conflict/i);
  assert.throws(() => exportConcept({ ...record, conflict: { state: 'resolved', alternatives: record.conflict!.alternatives } }, options), /human decision/);
});

test('human decisions and inferences stay distinguishable from source facts and verification', () => {
  const decision = records.find(record => record.kind === 'decision')!;
  const inference = records.find(record => record.kind === 'inference')!;
  const decisionConcept = parseConcept(exportConcept(decision, options).content);
  const inferredConcept = parseConcept(exportConcept(inference, options).content);
  assert.equal(decisionConcept.metadata.type, 'Human Decision');
  assert.equal(trustTier(decisionConcept.metadata), 'unverified');
  assert.equal(inferredConcept.metadata.status, 'draft');
  assert.equal(inferredConcept.metadata.type, 'Inference');
  assert.match(inferredConcept.body, /This content is inferred/);
  assert.deepEqual((inferredConcept.metadata.x_contextory as Record<string, unknown>).inference, inference.inference);
  assert.throws(() => exportConcept({ ...decision, decision: { ...decision.decision!, actor: 'agent/v1' } }, options), /human actor/);
  assert.throws(() => exportConcept({ ...inference, inference: { ...inference.inference!, inputs: [] } }, options), /source inputs/);
});

test('malformed frontmatter, duplicate YAML keys, missing type and scalar metadata fail clearly', () => {
  for (const [filename, code] of [['duplicate-key.md', 'malformed-frontmatter'], ['malformed-yaml.md', 'malformed-frontmatter'], ['missing-type.md', 'missing-type']] as const) {
    const result = validateBundle({ 'concept.md': readFileSync(join(fixtures, 'invalid', filename), 'utf8') });
    assert.equal(result.valid, false);
    assert.equal(result.diagnostics[0]!.code, code);
  }
  for (const text of ['# No frontmatter\n', '---\ntype: Ticket\n', '---\n- list\n---\n', '---\ntype: 42\n---\n', '---\ntype: "  "\n---\n']) assert.throws(() => parseConcept(text));
});

test('CRLF and UTF-8 BOM inputs preserve the exact Markdown body', () => {
  const concept = parseConcept('\uFEFF---\r\ntype: Ticket\r\n---\r\n\r\n# Café\r\n\r\nBody.\r\n');
  assert.equal(concept.body, '\r\n# Café\r\n\r\nBody.\r\n');
  assert.deepEqual(parseConcept(serializeConcept(concept)), concept);
});

test('Markdown AST link extraction ignores code and resolves reference links and footnotes', () => {
  const body = '# Example\n\n[inline](/one.md) and [ref][target].\n\n`[code](/ignored.md)`\n\n```md\n[fenced](/also-ignored.md)\n```\n\n[target]: ../two.md\n\nA claim.[^source]\n\n[^source]: [support](/three.md)\n';
  assert.deepEqual(markdownLinks(body), ['/one.md', '../two.md', '/three.md']);
});

test('index.md and log.md are reserved at every directory level', () => {
  const invalidIndex = readFileSync(join(fixtures, 'invalid/reserved-index.md'), 'utf8');
  for (const path of ['index.md', 'nested/index.md', 'log.md', 'nested/log.md']) {
    const result = validateBundle({ [path]: invalidIndex });
    assert.equal(result.valid, false);
    assert.equal(result.diagnostics[0]!.code, 'reserved-concept');
  }
  assert.equal(validateBundle({ 'index.md': '---\nokf_version: "0.2"\n---\n# Contents\n', 'nested/index.md': '# Contents\n' }).valid, true);
  assert.equal(validateBundle({ 'nested/index.md': '---\nokf_version: "0.2"\n---\n# Contents\n' }).valid, false);
});

test('log date headings require real ISO calendar dates', () => {
  assert.equal(validateBundle({ 'log.md': '# Updates\n\n## 2026-10-07\n- Created.\n' }).valid, true);
  for (const date of ['October 7', '2026-02-30', '2026-13-01']) assert.equal(validateBundle({ 'log.md': `# Updates\n\n## ${date}\n- Created.\n` }).valid, false);
});

test('unsafe bundle entry paths are rejected without filesystem access', () => {
  for (const path of ['../escape.md', '/absolute.md', 'a/../escape.md', 'a//b.md', 'a\\b.md', 'C:/drive.md', 'a\u0000b.md', 'a/%2e%2e/b.md']) {
    assert.equal(safeBundlePath(path), false);
    assert.equal(validateBundle({ [path]: '---\ntype: Ticket\n---\n' }).diagnostics[0]!.code, 'unsafe-path');
  }
});

test('broken links remain warnings, including producer profile bundles', () => {
  const { path, content } = exportConcept({ ...ticket, relations: [{ kind: 'Depends on', target: { ...identity, immutableId: 'missing' } }] }, options);
  const result = validateBundle({ [path]: content }, { profile: true });
  assert.equal(result.valid, true);
  assert.ok(result.diagnostics.length > 0);
  assert.ok(result.diagnostics.every(item => item.code === 'broken-link' && item.severity === 'warning'));
});

test('relative links, root links, anchors and external URIs resolve without network access', () => {
  const bundle = { 'nested/from.md': '---\ntype: Ticket\n---\n[relative](../target.md#heading) [root](/target.md?view=1) [local](#heading) [external](https://example.test/x) [mail](mailto:a@example.test)\n', 'target.md': '---\ntype: Unknown\n---\n# Heading\n' };
  assert.deepEqual(validateBundle(bundle), { valid: true, diagnostics: [] });
});

test('unsafe links are diagnostics, never traversed, and block profile release', () => {
  const unsafe = ['../../escape.md', '/../../escape.md', '%2e%2e/%2e%2e/escape.md', '/a%2fb.md', 'file:///etc/passwd', 'javascript:alert(1)', '//host/path'];
  for (const target of unsafe) {
    const document = `---\ntype: Ticket\n---\n[unsafe](<${target}>)\n`;
    const consumer = validateBundle({ 'nested/concept.md': document });
    assert.equal(consumer.valid, true);
    assert.equal(consumer.diagnostics[0]!.code, 'unsafe-link', target);
    const { path, content } = exportConcept({ ...ticket, body: `[unsafe](<${target}>)` }, options);
    assert.equal(validateBundle({ [path]: content }, { profile: true }).valid, false);
  }
});

test('path-shaped source provenance is diagnosed while scope descriptions are tolerated', () => {
  const result = validateBundle({ 'concept.md': '---\ntype: Future\nsources:\n  - resource: /missing-source.md\n  - resource: all queries in project X\n  - resource: https://example.test/source\n---\n' });
  assert.equal(result.valid, true);
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.diagnostics[0]!.target, '/missing-source.md');
});

test('profile validator detects an identity mismatch without narrowing the generic consumer', () => {
  const { content } = exportConcept(ticket, options);
  assert.equal(validateBundle({ 'renamed.md': content }).valid, true);
  assert.equal(validateBundle({ 'renamed.md': content }, { profile: true }).valid, false);
});

test('producer timestamps reject missing offsets and calendar rollover', () => {
  for (const at of ['2026-10-07', '2026-10-07T12:00:00', '2026-02-30T12:00:00Z', '2026-13-01T00:00:00Z', '2026-10-07T24:00:00Z', '2026-10-07T12:00:00+24:00']) assert.throws(() => exportConcept(ticket, { at }), /ISO 8601/);
  assert.doesNotThrow(() => exportConcept(ticket, { at: '2024-02-29T12:00:00+05:30' }));
});

test('producer rejects duplicate source keys, non-JSON metadata and mismatched semantic details', () => {
  assert.throws(() => exportConcept({ ...ticket, sources: [{ id: 'origin', resource: 'https://example.test' }] }, options), /Source IDs/);
  assert.throws(() => exportConcept({ ...ticket, vendorMetadata: { invalid: NaN } }, options), /JSON-compatible/);
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  assert.throws(() => exportConcept({ ...ticket, vendorMetadata: cycle }, options), /JSON-compatible/);
  assert.throws(() => exportConcept({ ...ticket, conflict: records.find(record => record.kind === 'conflict')!.conflict! }, options), /record kind/);
});

test('YAML alias expansion is bounded instead of consuming unbounded resources', () => {
  const bomb = '---\ntype: Ticket\na: &a [x,x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\n---\n';
  assert.throws(() => parseConcept(bomb), /alias count|resource exhaustion/i);
});

test('comment and human decision retain immutable evidence revision, hash and original text', () => {
  const comment = records.find(record => record.kind === 'comment')!;
  const decision = records.find(record => record.kind === 'decision')!;
  const snapshot = comment.vendorMetadata!.snapshot as { sourceVersion: string; originalText: string; contentHash: { algorithm: string; value: string } };
  assert.equal(snapshot.originalText, comment.body);
  assert.match(snapshot.sourceVersion, /revision/);
  assert.equal(snapshot.contentHash.algorithm, 'sha256');
  assert.match(snapshot.contentHash.value, /^[0-9a-f]{64}$/);
  const output = parseConcept(exportConcept(decision, options).content);
  assert.deepEqual((output.metadata.x_contextory as Record<string, unknown>).vendor, decision.vendorMetadata);
});

test('producer and profile reject malformed optional provenance timestamps and duplicate IDs', () => {
  assert.throws(() => exportConcept({ ...ticket, sources: [{ id: 's', resource: 'https://example.test', last_modified: 'not-a-date' }] }, options), /last_modified/);
  const { path, content } = exportConcept(ticket, options);
  for (const extra of [
    { sources: [{ id: 's', resource: 'https://example.test', last_modified: '2026-02-30T00:00:00Z' }] },
    { sources: [{ id: 's', resource: 'https://example.test' }, { id: 's', resource: 'https://example.test/2' }] },
    { stale_after: '2026-01-01' },
    { verified: { by: 'human:reviewer', at: 'invalid' } },
    { usage_window: { from: 'invalid', to: '2026-10-07T00:00:00Z' } },
  ]) {
    const concept = parseConcept(content); Object.assign(concept.metadata, extra);
    const bundle = { [path]: serializeConcept(concept) };
    assert.equal(validateBundle(bundle).valid, true);
    assert.equal(validateBundle(bundle, { profile: true }).valid, false);
  }
});

test('producer rejects an explicitly empty canonical resource', () => {
  assert.throws(() => exportConcept({ ...ticket, resource: '' }, options), /provenance/);
});
