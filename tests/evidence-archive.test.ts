import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalJson } from '../src/core/evidence.js';
import { available } from '../src/core/model.js';
import { createConfig, initialize } from '../src/config/index.js';
import { commentIdentity, renderNormalizedBundle } from '../src/export/normalized.js';
import { exportNormalizedSnapshot } from '../src/export/snapshot.js';
import { conceptPath, parseConcept, serializeConcept } from '../src/export/okf.js';
import { PackError, PACK_MANIFEST_PATH, addPortableArchive, archivePath, parsePortablePack, sha256 } from '../src/retrieval/archive.js';
import { loadPortablePack, readPortableFiles } from '../src/retrieval/files.js';
import { RunStateStore } from '../src/state/index.js';
import { exportOptions, fixture, ticket } from './normalized-fixture.js';

function directory(run: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-archive-')));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); }
}
const code = (expected: string) => (error: unknown): boolean => error instanceof PackError && error.code === expected;

test('portable archive preserves exact concept bytes, original identities, and a deterministic declared inventory', () => {
  const records = fixture(); const bundle = renderNormalizedBundle(records, exportOptions);
  const pack = parsePortablePack(bundle.files);
  assert.equal(pack.concepts.length, 3); assert.deepEqual(pack.diagnostics, []);
  assert.deepEqual(pack.manifest.current.map(item => item.path), Object.keys(bundle.files).filter(path => path.endsWith('.md')));
  assert.equal(pack.manifest.snapshotId, sha256(canonicalJson(pack.manifest.current)));
  for (const concept of pack.concepts) {
    assert.equal(concept.content, bundle.files[concept.path]); assert.equal(concept.digest, sha256(concept.content));
    assert.equal(concept.archivePath, archivePath(concept.digest)); assert.equal(concept.membership, 'current');
    assert.deepEqual(concept.concept, parseConcept(concept.content)); assert.equal(conceptPath(concept.identity), concept.path);
  }
  assert.equal(pack.manifest.remoteFreshness, 'unknown'); assert.equal(pack.manifest.scope, 'unknown'); assert.equal(pack.manifest.permissions, 'unknown');
  assert.deepEqual(renderNormalizedBundle([...records].reverse(), { snapshotAt: '2030-01-01T00:00:00Z' }), bundle);
  assert.notEqual(pack.concepts.find(item => item.path === conceptPath(records[0]!.identity))!.digest, records[0]!.evidence.contentHash.value);
});

test('the writer archives changed and removed comments before a successful receipt and a copied pack survives without runtime state', () => directory(root => {
  const config = createConfig({ connector: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', project: 'DEMO', output: 'knowledge' });
  initialize(config, undefined, root);
  const options = { root, config, ...exportOptions, exportedAt: exportOptions.snapshotAt };
  const records = fixture(); const first = records[0]!; assert.ok('items' in first.comments);
  const commentPath = conceptPath(commentIdentity(first.comments.items[0]!));
  exportNormalizedSnapshot(records, options);
  const before = loadPortablePack(join(root, config.output.generated));
  const original = before.concepts.find(item => item.path === conceptPath(first.identity))!;
  const originalComment = before.concepts.find(item => item.path === commentPath)!;
  const changed = [{ ...first, description: available({ format: 'plain' as const, text: 'An edited requirement with a new conclusion.' }), comments: { state: 'complete' as const, items: [] } }, records[1]!];
  const result = exportNormalizedSnapshot(changed, options); assert.equal(result.status, 'written');
  const after = loadPortablePack(join(root, config.output.generated));
  assert.equal(after.concepts.find(item => item.digest === original.digest)!.membership, 'historical');
  assert.equal(after.concepts.find(item => item.digest === originalComment.digest)!.membership, 'historical');
  assert.equal(after.concepts.find(item => item.path === original.path && item.membership === 'current')!.content.includes('An edited requirement'), true);
  assert.ok(!after.manifest.current.some(item => item.path === commentPath));
  assert.deepEqual(after.diagnostics, []);
  const moved = join(root, 'copied-pack'); cpSync(join(root, config.output.generated), moved, { recursive: true });
  rmSync(join(root, '.contextory'), { recursive: true });
  const portable = loadPortablePack(moved);
  assert.equal(portable.concepts.find(item => item.digest === original.digest)!.content, original.content);
  assert.equal(portable.concepts.find(item => item.digest === originalComment.digest)!.content, originalComment.content);
  assert.equal(existsSync(join(moved, '.contextory')), false);
}));

test('an interrupted archive write cannot advance current checkpoints and recovery restores exact evidence', () => directory(root => {
  const config = createConfig({ connector: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', project: 'DEMO', output: 'knowledge' }); initialize(config, undefined, root);
  const options = { root, config, ...exportOptions, exportedAt: exportOptions.snapshotAt };
  let interrupted = false;
  assert.throws(() => exportNormalizedSnapshot(fixture(), { ...options, outputFault: (point, path) => {
    if (!interrupted && point === 'before-replace' && path?.startsWith('evidence/')) { interrupted = true; throw new Error('simulated archive interruption'); }
  } }));
  assert.equal(interrupted, true);
  const store = RunStateStore.open(options);
  try { assert.ok(store.snapshot().records.every(record => record.status !== 'current')); } finally { store.close(); }
  const recovered = exportNormalizedSnapshot(fixture(), options); assert.equal(recovered.recovered, true);
  assert.equal(loadPortablePack(join(root, config.output.generated)).concepts.length, 3);
}));

test('missing and corrupt archives expose gaps and never substitute mutable current Markdown', () => {
  const bundle = renderNormalizedBundle([ticket()], exportOptions); const original = parsePortablePack(bundle.files).concepts[0]!;
  const missing = { ...bundle.files }; delete missing[original.archivePath];
  const missingPack = parsePortablePack(missing); assert.equal(missingPack.concepts.length, 0); assert.equal(missingPack.diagnostics[0]!.code, 'missing-archive');
  for (const bad of ['{not json', `${bundle.files[original.archivePath]!.replace('contextory-evidence', 'incompatible-evidence')}`, JSON.stringify({ ...JSON.parse(bundle.files[original.archivePath]!), content: Buffer.from('newer substitute').toString('base64') })]) {
    const pack = parsePortablePack({ ...bundle.files, [original.archivePath]: bad });
    assert.equal(pack.concepts.length, 0); assert.equal(pack.diagnostics[0]!.code, 'invalid-archive');
  }
});

test('historical corrupt bytes are not hidden by a newer active version with the same identity', () => {
  const old = renderNormalizedBundle([ticket()], exportOptions); const original = parsePortablePack(old.files).concepts[0]!;
  const next = renderNormalizedBundle([{ ...ticket(), description: available({ format: 'plain', text: 'Entirely changed current text.' }) }], exportOptions);
  const pack = parsePortablePack({ ...old.files, ...next.files, [original.archivePath]: 'corrupt' });
  assert.equal(pack.concepts.length, 1); assert.equal(pack.concepts[0]!.membership, 'current');
  assert.notEqual(pack.concepts[0]!.digest, original.digest); assert.equal(pack.diagnostics[0]!.path, original.archivePath);
});

test('archive validation uses its original profile and path, independently of neighboring historical files', () => {
  const old = renderNormalizedBundle(fixture(), exportOptions); const original = parsePortablePack(old.files).concepts[0]!;
  const empty = renderNormalizedBundle([], exportOptions);
  assert.equal(parsePortablePack({ ...empty.files, [original.archivePath]: old.files[original.archivePath]! }).concepts[0]!.membership, 'historical');
  const parsed = parseConcept(original.content); delete parsed.metadata.generated;
  const invalid = serializeConcept(parsed); const digest = sha256(invalid);
  const envelope = JSON.parse(old.files[original.archivePath]!) as Record<string, unknown>;
  const pack = parsePortablePack({ ...empty.files, [archivePath(digest)]: JSON.stringify({ ...envelope, digest, content: Buffer.from(invalid).toString('base64') }) });
  assert.equal(pack.concepts.length, 0); assert.equal(pack.diagnostics[0]!.code, 'invalid-archive');
});

test('legacy exports explain supported format and cannot claim retroactively preserved history', () => {
  const bundle = renderNormalizedBundle([ticket()], exportOptions); delete bundle.files[PACK_MANIFEST_PATH];
  assert.throws(() => parsePortablePack(bundle.files), error => code('unsupported-pack')(error) && /retroactively/.test((error as Error).message));
});

test('manifest and current-byte tampering fail closed before current indexing', () => {
  const bundle = renderNormalizedBundle([ticket()], exportOptions); const item = parsePortablePack(bundle.files).concepts[0]!;
  assert.throws(() => parsePortablePack({ ...bundle.files, [item.path]: `${item.content}\nChanged` }), code('current-content-stale'));
  const missing = { ...bundle.files }; delete missing[item.path]; assert.throws(() => parsePortablePack(missing), code('current-content-missing'));
  const manifest = JSON.parse(bundle.files[PACK_MANIFEST_PATH]!) as Record<string, unknown>;
  assert.throws(() => parsePortablePack({ ...bundle.files, [PACK_MANIFEST_PATH]: JSON.stringify({ ...manifest, snapshotId: '0'.repeat(64) }) }), code('invalid-manifest'));
  assert.throws(() => parsePortablePack({ ...bundle.files, [PACK_MANIFEST_PATH]: JSON.stringify({ ...manifest, remoteFreshness: 'current' }) }), code('unsupported-pack'));
});

test('exact UTF-8 including BOM and Unicode survives archive serialization and loading', () => directory(root => {
  const bundle = renderNormalizedBundle([ticket()], exportOptions); const item = parsePortablePack(bundle.files).concepts[0]!;
  const markdown = Object.fromEntries(Object.entries(bundle.files).filter(([path]) => path.endsWith('.md')));
  markdown[item.path] = `\uFEFF${item.content}\nUnicode: café 漢字 🐈\n`;
  const archived = addPortableArchive(markdown); writeTree(root, archived);
  const loaded = loadPortablePack(root).concepts[0]!;
  assert.equal(loaded.content, markdown[item.path]); assert.equal(loaded.digest, sha256(markdown[item.path]!));
}));

test('exporter-owned UTF-8 source ranges include arbitrary imported headings without swallowing neighboring sections', () => {
  const records = fixture(); const first = records[0]!; assert.ok('items' in first.comments);
  const description = 'Café 🐈 requires exact ranges.\r\n\r\n## Provenance\r\n\r\nStill source description.\n\n## Other source heading\n\nKeep this too.';
  const comment = 'An original comment.\n\n## Acceptance criteria\n\nThis heading remains comment content.';
  const record = { ...first, description: available({ format: 'markdown' as const, text: description }), comments: { ...first.comments, items: [{ ...first.comments.items[0]!, body: available({ format: 'markdown' as const, text: comment }) }] } };
  const pack = parsePortablePack(renderNormalizedBundle([record, records[1]!], exportOptions).files);
  const contentFor = (path: string, section: string): string => {
    const concept = pack.concepts.find(item => item.path === path)!.concept;
    const ranges = (concept.metadata.x_contextory as { passage_sections: Array<{ section: string; startByte: number; endByte: number }> }).passage_sections;
    const range = ranges.find(item => item.section === section)!;
    return Buffer.from(concept.body, 'utf8').subarray(range.startByte, range.endByte).toString('utf8');
  };
  assert.equal(contentFor(conceptPath(first.identity), 'Description'), description);
  assert.equal(contentFor(conceptPath(first.identity), 'Acceptance criteria'), 'All source links survive.');
  assert.equal(contentFor(conceptPath(commentIdentity(first.comments.items[0]!)), 'Comment'), comment);
});

test('safe loader refuses symlink files, symlink directories, and symlink ancestors', t => directory(root => {
  const pack = join(root, 'pack'); writeTree(pack, renderNormalizedBundle([ticket()], exportOptions).files);
  const outside = join(root, 'outside.txt'); writeFileSync(outside, 'private outside bytes');
  try {
    symlinkSync(outside, join(pack, 'link.txt'), 'file'); assert.throws(() => loadPortablePack(pack), code('unsafe-path')); rmSync(join(pack, 'link.txt'));
    symlinkSync(root, join(pack, 'directory-link'), 'dir'); assert.throws(() => loadPortablePack(pack), code('unsafe-path')); rmSync(join(pack, 'directory-link'));
    const ancestor = join(root, 'alias'); symlinkSync(pack, ancestor, 'dir'); assert.throws(() => loadPortablePack(ancestor), code('unsafe-path'));
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) { t.skip('Creating symbolic links requires privileges unavailable on this Windows runner.'); return; }
    throw error;
  }
}));

test('safe loader refuses hardlinks independently of symbolic link privileges', () => directory(root => {
  const pack = join(root, 'pack'); writeTree(pack, renderNormalizedBundle([ticket()], exportOptions).files);
  const outside = join(root, 'outside.txt'); writeFileSync(outside, 'private outside bytes');
  linkSync(outside, join(pack, 'hardlink.txt')); assert.throws(() => loadPortablePack(pack), code('unsafe-path'));
}));

test('safe loader refuses portable path collisions, private runtime trees, and invalid UTF-8', () => directory(root => {
  assert.throws(() => parsePortablePack({ 'Alpha.md': 'a', 'alpha.md': 'b' }), code('path-collision'));
  assert.throws(() => parsePortablePack({ 'Mixed/first.md': 'a', 'mixed/second.md': 'b' }), code('path-collision'));
  writeFileSync(join(root, 'Alpha.md'), 'a'); writeFileSync(join(root, 'alpha.md'), 'b');
  const names = readdirSync(root);
  if (names.includes('Alpha.md') && names.includes('alpha.md')) assert.throws(() => readPortableFiles(root), code('path-collision'));
  rmSync(join(root, 'Alpha.md'), { force: true }); rmSync(join(root, 'alpha.md'), { force: true });
  mkdirSync(join(root, '.contextory')); assert.throws(() => readPortableFiles(root), code('unsafe-path')); rmSync(join(root, '.contextory'), { recursive: true });
  writeFileSync(join(root, 'bytes.txt'), Buffer.from([0xff, 0xfe])); assert.throws(() => readPortableFiles(root), code('invalid-encoding'));
}));

test('file, byte, aggregate, entry, directory depth and metadata depth limits are enforced', () => directory(root => {
  writeTree(root, { 'one.txt': 'first', 'nested/two.txt': 'second', 'nested/deeper/three.txt': 'third' });
  for (const limits of [{ maxFiles: 1 }, { maxFileBytes: 4 }, { maxTotalBytes: 5 }, { maxEntries: 2 }, { maxDepth: 1 }]) assert.throws(() => readPortableFiles(root, limits), code('pack-limit'));
  assert.throws(() => readPortableFiles(root, { maxFiles: 0 }), code('invalid-limit'));
  assert.throws(() => parsePortablePack({ [PACK_MANIFEST_PATH]: `${'['.repeat(70)}0${']'.repeat(70)}` }), code('pack-limit'));
}));

test('the loader detects same-size concurrent mutation even if the original mtime is restored', t => directory(root => {
  const path = join(root, 'one.txt'); writeFileSync(path, 'first'); const before = statSync(path); const original = fs.readSync;
  let changed = false;
  t.mock.method(fs, 'readSync', (...args: Parameters<typeof fs.readSync>): ReturnType<typeof fs.readSync> => {
    const count = original(...args);
    if (!changed) { changed = true; writeFileSync(path, 'other'); utimesSync(path, before.atime, before.mtime); }
    return count;
  });
  syncBuiltinESMExports();
  try { assert.throws(() => readPortableFiles(root), code('concurrent-change')); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
}));

test('captured pack bytes remain independent of later mutable file changes', () => directory(root => {
  const bundle = renderNormalizedBundle([ticket()], exportOptions); writeTree(root, bundle.files);
  const captured = readPortableFiles(root); const path = conceptPath(ticket().identity);
  writeFileSync(join(root, path), 'later mutable bytes');
  assert.equal(parsePortablePack(captured).concepts[0]!.content, bundle.files[path]); assert.ok(Object.isFrozen(captured));
}));
