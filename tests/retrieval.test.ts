import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { buildEvidenceIndex, parsePortablePack, addPortableArchive, retrieveEvidence, resolveEvidence } from '../src/retrieval/index.js';
import { renderNormalizedBundle } from '../src/export/normalized.js';
import { exportNormalizedSnapshot } from '../src/export/snapshot.js';
import { conceptPath, exportBundle } from '../src/export/okf.js';
import { available } from '../src/core/model.js';
import { createConfig, initialize } from '../src/config/index.js';
import { loadPortablePack } from '../src/retrieval/files.js';
const executable = resolve('dist/cli/main.js');
const run = (args: string[], cwd: string) => { const result = spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8' }); return { code: result.status, stdout: result.stdout, stderr: result.stderr }; };
import { edge, fixture, snapshotAt, ticket } from './normalized-fixture.js';

const render = (items = fixture()) => renderNormalizedBundle(items, { snapshotAt }).files;
const indexOf = (files: Record<string, string>) => buildEvidenceIndex(parsePortablePack(files));

test('local lexical retrieval is deterministic, bounded, source-linked and never verification', () => {
  const index = indexOf(render());
  const query = { text: 'imported requirement', limit: 1 };
  const result = retrieveEvidence(index, query);
  assert.deepEqual(retrieveEvidence(indexOf(render()), query), result);
  assert.equal(result.matches.length, 1); assert.equal(result.candidateCount, 2); assert.equal(result.truncated, true);
  const passage = result.matches[0]!;
  assert.equal(passage.membership, 'current'); assert.equal(passage.localFreshness, 'current-snapshot');
  assert.equal(passage.verification, 'not-assessed'); assert.equal(passage.remoteFreshness, 'unknown'); assert.equal(passage.permissions, 'unknown');
  assert.equal(result.interpretation, 'retrieval-only-not-verification'); assert.equal(result.remoteScope, 'unknown');
  assert.ok(passage.sourceUrls.length); assert.ok(passage.sourceVersion); assert.ok(passage.sourceContentHash); assert.ok(passage.exportVersion);
  assert.equal(passage.profile, 'contextory/1'); assert.equal(passage.context.release, null);
  assert.equal(retrieveEvidence(index, { text: 'flamingo unrelatedword' }).matches.length, 0);
});

test('graph navigation reaches cross-project requirements, honors depth and reports visitation bounds', () => {
  const first = ticket('1', '100'); const second = ticket('2', '200'); const third = ticket('3', '300');
  const files = render([
    { ...first, relationships: { state: 'complete', items: [edge(first.identity, second.identity)] } },
    { ...second, relationships: { state: 'complete', items: [edge(second.identity, third.identity)] } }, third,
  ]);
  const index = indexOf(files);
  const zero = retrieveEvidence(index, { from: first.identity, maxDepth: 0 });
  assert.ok(zero.matches.every(item => item.identity.immutableId === '1'));
  const one = retrieveEvidence(index, { from: first.identity, maxDepth: 1 });
  assert.deepEqual(new Set(one.matches.map(item => item.identity.immutableId)), new Set(['1', '2']));
  const two = retrieveEvidence(index, { from: first.identity, maxDepth: 2 });
  assert.ok(two.matches.some(item => item.identity.immutableId === '3' && item.graphDistance === 2));
  const bounded = retrieveEvidence(index, { from: first.identity, maxDepth: 3, maxVisited: 1 });
  assert.equal(bounded.graphTruncated, true); assert.ok(bounded.matches.every(item => item.identity.immutableId === '1'));
  const filtered = retrieveEvidence(index, { from: first.identity, maxDepth: 2, projectId: '200' });
  assert.ok(filtered.matches.length); assert.ok(filtered.matches.every(item => item.identity.immutableId === '2'));
});

test('cross-batch archive retains exact edited and removed comments after current source changes', () => {
  const initial = fixture(); const files = render(initial); const first = indexOf(files);
  const original = retrieveEvidence(first, { text: 'original comment' }).matches[0]!;
  assert.equal(original.commentId, '900'); assert.equal(original.text, 'Preserve this original comment.');
  const ticketRecord = initial[0]!; assert.ok('items' in ticketRecord.comments);
  const oldComment = ticketRecord.comments.items[0]!;
  const edited = { ...ticketRecord, comments: { state: 'complete' as const, items: [{ ...oldComment, body: available({ format: 'plain' as const, text: 'A changed comment with different wording.' }) }] } };
  const updatedFiles = { ...files, ...render([edited, initial[1]!]) };
  const updated = indexOf(updatedFiles);
  const resolved = resolveEvidence(updated, original.reference); assert.equal(resolved.state, 'resolved');
  if (resolved.state === 'resolved') { assert.equal(resolved.passage.text, original.text); assert.equal(resolved.passage.localFreshness, 'stale-version'); }
  assert.equal(retrieveEvidence(updated, { text: 'original' }).matches.length, 0);
  assert.ok(retrieveEvidence(updated, { text: 'original', includeHistory: true }).matches.some(item => item.reference.passageId === original.reference.passageId));
  const removed = indexOf({ ...updatedFiles, ...render([{ ...edited, comments: { state: 'complete', items: [] } }, initial[1]!]) });
  const absent = resolveEvidence(removed, original.reference); assert.equal(absent.state, 'resolved');
  if (absent.state === 'resolved') assert.equal(absent.passage.localFreshness, 'historical-scope-unknown');
  assert.deepEqual(buildEvidenceIndex(parsePortablePack(updatedFiles)), updated);
});

test('exact UTF-8 byte spans survive escaping, Unicode, CRLF and index rebuild', () => {
  const record = { ...ticket(), description: available({ format: 'markdown' as const, text: 'Café 👩🏽‍💻 requires βeta.\r\n\r\nA **separate** paragraph.' }) };
  const files = render([record]); const index = indexOf(files);
  const match = retrieveEvidence(index, { text: 'café' }).matches[0]!;
  const bytes = Buffer.from(files[conceptPath(record.identity)]!, 'utf8');
  assert.equal(bytes.subarray(match.reference.startByte, match.reference.endByte).toString('utf8'), match.text);
  assert.equal(match.text, 'Café 👩🏽‍💻 requires βeta.');
  const later = retrieveEvidence(index, { text: 'separate' }).matches[0]!;
  assert.equal(bytes.subarray(later.reference.startByte, later.reference.endByte).toString('utf8'), 'A **separate** paragraph.');
  const resolved = resolveEvidence(indexOf(files), match.reference); assert.equal(resolved.state, 'resolved');
  if (resolved.state === 'resolved') { assert.equal(resolved.passage.text, match.text); assert.deepEqual(resolved.passage.reference, match.reference); }
});

test('forged or missing citations never resolve to latest text', () => {
  const index = indexOf(render()); const reference = index.passages[0]!.reference;
  assert.equal(resolveEvidence(index, { ...reference, endByte: reference.endByte + 1 }).state, 'invalid');
  assert.equal(resolveEvidence(index, { ...reference, passageId: 'a'.repeat(64) }).state, 'missing');
  assert.equal(resolveEvidence(index, { ...reference, passageDigest: 'b'.repeat(64) }).state, 'invalid');
  assert.equal(resolveEvidence(index, { ...reference, documentPath: '../secret' }).state, 'invalid');
});

test('source instance filters and source/permission gaps remain visible', () => {
  const items = [ticket('same', '100', 'one'), { ...ticket('same', '100', 'two'), comments: { state: 'inaccessible' as const, diagnostic: { code: 'restricted', message: 'Source unavailable.' } } }];
  const index = indexOf(render(items));
  const result = retrieveEvidence(index, { text: 'imported', instance: 'two' });
  assert.equal(result.matches.length, 1); assert.equal(result.matches[0]!.identity.instance, 'two');
  assert.match(JSON.stringify(result.matches[0]!.coverage), /inaccessible/);
  assert.equal(new Set(index.passages.map(item => item.reference.documentPath)).size, 2);
  const noSeed = retrieveEvidence(index, { from: { ...items[0]!.identity, immutableId: 'absent' } });
  assert.equal(noSeed.matches.length, 0); assert.ok(noSeed.diagnostics.some(item => item.code === 'seed-not-current'));
});

test('bounds reject invalid/oversized inputs rather than partial indexes or unrestricted queries', () => {
  const pack = parsePortablePack(render()); const index = buildEvidenceIndex(pack);
  for (const query of [{ text: '' }, { text: 'x', limit: 0 }, { text: 'x', limit: 1001 }, { text: 'x', maxDepth: 4 }, { text: 'x', maxVisited: 1001 }, { text: 'x'.repeat(2049) }, { text: 'x', instance: '' }]) assert.throws(() => retrieveEvidence(index, query));
  assert.throws(() => buildEvidenceIndex(pack, { maxPassages: 1 }), /passage count/);
  assert.throws(() => buildEvidenceIndex(pack, { maxPassageBytes: 1 }), /byte bound/);
});

test('actual export retains archived citation across edits; CLI needs no private runtime or credentials', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-retrieval-')));
  try {
    const config = createConfig({ connector: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', project: 'DEMO', output: 'knowledge' });
    initialize(config, undefined, root); const records = fixture();
    exportNormalizedSnapshot(records, { root, config, snapshotAt, exportedAt: snapshotAt });
    const packPath = join(root, config.output.generated); const index = buildEvidenceIndex(loadPortablePack(packPath));
    const original = retrieveEvidence(index, { text: 'original comment' }).matches[0]!;
    const next = [{ ...records[0]!, description: available({ format: 'plain' as const, text: 'A changed requirement.' }), comments: { state: 'complete' as const, items: [] } }, records[1]!];
    exportNormalizedSnapshot(next, { root, config, snapshotAt, exportedAt: '2026-10-10T14:00:00Z' });
    const later = buildEvidenceIndex(loadPortablePack(packPath)); assert.equal(resolveEvidence(later, original.reference).state, 'resolved');
    rmSync(join(root, '.contextory'), { recursive: true });
    const result = await run(['retrieve', '--pack', config.output.generated, '--query', 'original comment', '--include-history', '--json'], root);
    assert.equal(result.code, 0, result.stderr); assert.ok(JSON.parse(result.stdout).matches.length);
    const exact = await run(['evidence', '--pack', config.output.generated, '--passage', original.reference.passageId, '--json'], root);
    assert.equal(exact.code, 0, exact.stderr); assert.equal(JSON.parse(exact.stdout).passage.text, original.text);
    const missing = await run(['evidence', '--pack', config.output.generated, '--passage', 'a'.repeat(64)], root); assert.equal(missing.code, 3);
    assert.equal((await run(['retrieve', '--pack', config.output.generated, '--query', 'x', '--from-id', '1'], root)).code, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('portable copied pack search preserves input bytes and human notes', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-readonly-')));
  try {
    const files = render();
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); }
    const notes = join(root, 'human-notes.txt'); writeFileSync(notes, 'Human decision remains unchanged.');
    const result = await run(['retrieve', '--pack', '.', '--query', 'requirement', '--json'], root); assert.equal(result.code, 0, result.stderr);
    for (const [path, content] of Object.entries(files)) assert.equal(readFileSync(join(root, path), 'utf8'), content);
    assert.equal(readFileSync(notes, 'utf8'), 'Human decision remains unchanged.');
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('export-owned spans preserve arbitrary source headings, generated-looking labels and fenced headings', () => {
  const record = { ...ticket(), description: available({ format: 'markdown' as const, text: 'Before heading.\n\n## Policy rules\n\nAll records require uniqueidentifier.\n\n## Provenance\n\nSource-body provenanceword stays evidence.\n\n```text\n## fencedheading\n```' }) };
  const index = indexOf(render([record]));
  for (const query of ['uniqueidentifier', 'provenanceword', 'fencedheading', 'Policy']) {
    const results = retrieveEvidence(index, { text: query });
    assert.ok(results.matches.length, query);
    assert.ok(results.matches.every(item => item.section === 'Description' && item.sectionBoundaries === 'explicit-export-spans'));
  }
});

test('declared newer version remains stale even when its archive is missing', () => {
  const original = ticket(); const oldFiles = render([original]); const oldIndex = indexOf(oldFiles);
  const oldPassage = retrieveEvidence(oldIndex, { text: 'imported' }).matches[0]!;
  const newer = { ...original, description: available({ format: 'plain' as const, text: 'Replacement requirement.' }) };
  const files = { ...oldFiles, ...render([newer]) };
  const pack = parsePortablePack(files);
  const newest = pack.manifest.current.find(item => item.path === conceptPath(original.identity))!;
  delete files[newest.archivePath!];
  const index = indexOf(files); const resolved = resolveEvidence(index, oldPassage.reference);
  assert.equal(resolved.state, 'resolved');
  if (resolved.state === 'resolved') assert.equal(resolved.passage.localFreshness, 'stale-version');
  assert.ok(index.diagnostics.some(item => item.code === 'missing-archive'));
  assert.equal(retrieveEvidence(index, { text: 'Replacement' }).matches.length, 0, 'Mutable concept bytes must not substitute missing archive');
});

test('changed relationships do not let historical edges create current neighbors', () => {
  const first = ticket('1'); const second = ticket('2');
  const related = { ...first, relationships: { state: 'complete' as const, items: [edge(first.identity, second.identity)] } };
  const files = { ...render([related, second]), ...render([first, second]) };
  const result = retrieveEvidence(indexOf(files), { from: first.identity, includeHistory: true, maxDepth: 3 });
  assert.ok(result.matches.length);
  assert.ok(result.matches.every(item => item.identity.immutableId === '1'));
  assert.ok(result.matches.some(item => item.membership === 'historical' && JSON.stringify(item.relationships).includes('Blocks')));
});


test('valid root-relative OKF relationship targets navigate without provider-specific identities', () => {
  const first = ticket('root-one').identity; const second = ticket('root-two').identity;
  const files = exportBundle([
    { identity: first, kind: 'ticket', title: 'First', body: 'First requirement.', relations: [{ kind: 'blocks', target: second }] },
    { identity: second, kind: 'ticket', title: 'Second', body: 'Second requirement.' },
  ], { at: snapshotAt });
  const result = retrieveEvidence(indexOf(addPortableArchive(files)), { from: first, maxDepth: 1 });
  assert.ok(result.matches.some(item => item.identity.immutableId === second.immutableId && item.graphDistance === 1));
  assert.ok(result.matches.every(item => item.sectionBoundaries === 'unknown'));
});


test('retrieval and exact evidence commands perform no network or subprocess operations', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-offline-retrieve-')));
  try {
    const files = render(); const pack = join(root, 'pack');
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(pack, path)), { recursive: true }); writeFileSync(join(pack, path), content); }
    const guard = join(root, 'guard.mjs');
    writeFileSync(guard, `import net from 'node:net'; import tls from 'node:tls'; import http from 'node:http'; import https from 'node:https'; import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
const blocked = () => { throw new Error('Retrieval attempted network/process access.'); }; globalThis.fetch = blocked;
for (const [module, names] of [[net,['connect','createConnection','createServer']],[tls,['connect','createServer']],[http,['request','get','createServer']],[https,['request','get','createServer']],[cp,['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']]]) for (const name of names) module[name] = blocked;
net.Socket.prototype.connect = blocked; syncBuiltinESMExports();`);
    const cli = (args: string[]) => spawnSync(process.execPath, ['--import', pathToFileURL(guard).href, executable, ...args], { cwd: root, encoding: 'utf8' });
    const result = cli(['retrieve', '--pack', 'pack', '--query', 'requirement', '--json']); assert.equal(result.status, 0, result.stderr);
    const id = JSON.parse(result.stdout).matches[0].reference.passageId as string;
    const exact = cli(['evidence', '--pack', 'pack', '--passage', id, '--json']); assert.equal(exact.status, 0, exact.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('many passages share immutable document provenance instead of duplicating large metadata', () => {
  const record = { ...ticket(), description: available({ format: 'markdown' as const, text: Array.from({ length: 80 }, (_, i) => `Paragraph ${i} has evidence.`).join('\n\n') }), vendorMetadata: { project: { id: '100' }, largeContext: 'x'.repeat(100000) } };
  const pack = parsePortablePack(render([record])); const index = buildEvidenceIndex(pack); const first = index.passages[0]!; const second = index.passages[1]!;
  assert.equal(first.sourceEvidence, second.sourceEvidence); assert.equal(first.context, second.context); assert.equal(first.fieldStates, second.fieldStates);
  assert.ok(Object.isFrozen(first.sourceEvidence)); assert.ok(Object.isFrozen(first.context)); assert.ok(Object.isFrozen(first.context.vendor));
  assert.ok(index.passages.length > 80);
  assert.throws(() => { (first.context.vendor as Record<string, unknown>).largeContext = 'mutated'; });
  assert.equal((second.context.vendor as Record<string, unknown>).largeContext, 'x'.repeat(100000));
  assert.equal(((pack.concepts[0]!.concept.metadata.x_contextory as Record<string, unknown>).vendor as Record<string, unknown>).largeContext, 'x'.repeat(100000));
});


test('serialized match byte budget bounds repeated metadata and reports truncation explicitly', () => {
  const record = { ...ticket(), vendorMetadata: { largeContext: 'x'.repeat(50000) } };
  const index = indexOf(render([record]));
  const bounded = retrieveEvidence(index, { text: 'imported', maxResultBytes: 1024 });
  assert.equal(bounded.matches.length, 0); assert.equal(bounded.candidateCount, 1); assert.equal(bounded.truncated, true); assert.equal(bounded.resultByteLimitReached, true);
  const larger = retrieveEvidence(index, { text: 'imported', maxResultBytes: 1024 * 1024 });
  assert.equal(larger.matches.length, 1); assert.equal(larger.resultByteLimitReached, false);
  assert.equal(larger.matchBytes, Buffer.byteLength(JSON.stringify(larger.matches), 'utf8'));
  assert.throws(() => retrieveEvidence(index, { text: 'x', maxResultBytes: 1023 }));
  assert.throws(() => retrieveEvidence(index, { text: 'x', maxResultBytes: 32 * 1024 * 1024 + 1 }));
});
