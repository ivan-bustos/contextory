import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createConfig, initialize } from '../src/config/index.js';
import { recoverAbandonedRunLocks, RunStateStore } from '../src/state/index.js';
import { assertSafeOutputContent, OutputError, RecoverableOutputWriter, verifyDurableExportReceipt } from '../src/output/index.js';
import type { ExportedRecord, OutputFaultPoint, OutputLease } from '../src/output/index.js';

const at = '2026-10-09T12:00:00Z';
const identity = { connector: 'storyboard-fixture', instance: 'synthetic-team', immutableId: '1' };
function fixture(run: (context: ReturnType<typeof setup>) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-output-')));
  try { run(setup(root)); } finally { rmSync(root, { recursive: true, force: true }); }
}
function setup(root: string) {
  const config = createConfig({ connector: 'storyboard-fixture', output: 'knowledge' }); initialize(config, undefined, root);
  let current = false; let active = true; let prepares = 0;
  const lease: OutputLease = { root, generated: config.output.generated, assertActive() { if (!active) throw new Error('closed'); }, prepareExport() { current = false; prepares++; } };
  const record = (hash = 'a'.repeat(64)): ExportedRecord => ({ identity, contentHash: hash, outputPath: `${config.output.generated}/one.md` });
  return { root, config, lease, record, output: join(root, config.output.generated), runtime: join(root, '.contextory/state/output'),
    writer: (fault?: (point: OutputFaultPoint, path?: string) => void) => new RecoverableOutputWriter({ root, config, lease, ...(fault ? { fault } : {}) }),
    markCurrent() { current = true; }, isCurrent: () => current, prepares: () => prepares, close() { active = false; } };
}
const options = (record: ExportedRecord) => ({ records: [record], exportedAt: at });

test('durable writes are stable, preserve notes/unrelated files and retain omitted managed output', () => fixture(context => {
  const { root, config, output, writer, record } = context;
  writeFileSync(join(root, config.output.notes, 'decision.md'), 'human decision');
  writeFileSync(join(output, 'unrelated.md'), 'user content');
  const bundle = { 'one.md': 'old one\n', 'nested/two.md': 'old two\n' };
  const first = writer().write(bundle, options(record())); assert.equal(first.status, 'written'); assert.ok(first.receipt);
  assert.ok(verifyDurableExportReceipt(first.receipt, { root, generated: config.output.generated }));
  const inode = lstatSync(join(output, 'one.md')).ino;
  const rerun = writer().write(bundle, options(record())); assert.equal(rerun.status, 'unchanged');
  assert.equal(lstatSync(join(output, 'one.md')).ino, inode);
  const update = writer().write({ 'one.md': 'new one\n' }, options(record('b'.repeat(64)))); assert.equal(update.status, 'written');
  assert.equal(readFileSync(join(output, 'nested/two.md'), 'utf8'), 'old two\n');
  assert.equal(readFileSync(join(output, 'unrelated.md'), 'utf8'), 'user content');
  assert.equal(readFileSync(join(root, config.output.notes, 'decision.md'), 'utf8'), 'human decision');
  assert.ok(!verifyDurableExportReceipt(first.receipt, { root, generated: config.output.generated }));
  assert.deepEqual(readdirSync(context.runtime).filter(name => name.startsWith('transaction-')), []);
}));

test('managed edits and deletions are preserved as explicit conflicts; identical unowned files are not adopted', () => fixture(context => {
  const { writer, record, output } = context;
  writer().write({ 'one.md': 'generated', 'two.md': 'original' }, options(record()));
  writeFileSync(join(output, 'one.md'), 'human edit');
  const conflict = writer().write({ 'one.md': 'replacement', 'two.md': 'changed' }, options(record()));
  assert.deepEqual(conflict, { status: 'conflict', conflicts: ['one.md'] });
  assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), 'human edit');
  assert.equal(readFileSync(join(output, 'two.md'), 'utf8'), 'original');
  rmSync(join(output, 'one.md'));
  assert.equal(writer().write({ 'one.md': 'replacement' }, options(record())).status, 'conflict');
  writeFileSync(join(output, 'one.md'), 'generated'); writeFileSync(join(output, 'new.md'), 'same');
  assert.equal(writer().write({ 'one.md': 'generated', 'new.md': 'same' }, options(record())).status, 'conflict');
}));

for (const point of ['before-stage', 'after-stage', 'before-journal', 'after-journal', 'before-prepare', 'after-prepare', 'before-replace', 'after-replace', 'before-manifest', 'after-manifest', 'before-cleanup', 'after-cleanup'] as const) {
  test(`interruption at ${point} preserves complete file bytes and restart converges`, () => fixture(context => {
    const { writer, record, output, root, config } = context;
    writer().write({ 'one.md': 'old one', 'two.md': 'old two' }, options(record())); context.markCurrent();
    let failed = false;
    assert.throws(() => writer(stage => { if (!failed && stage === point) { failed = true; throw new Error('simulated private path must not leak'); } })
      .write({ 'one.md': 'new one', 'two.md': 'new two' }, options(record('b'.repeat(64)))), error => error instanceof OutputError && !error.message.includes('private path'));
    assert.ok(failed);
    assert.ok(['old one', 'new one'].includes(readFileSync(join(output, 'one.md'), 'utf8')));
    assert.ok(['old two', 'new two'].includes(readFileSync(join(output, 'two.md'), 'utf8')));
    if (readFileSync(join(output, 'one.md'), 'utf8') === 'new one') assert.equal(context.isCurrent(), false);
    let result = writer().recover();
    if (!result) result = writer().write({ 'one.md': 'new one', 'two.md': 'new two' }, options(record('b'.repeat(64))));
    assert.ok(result.receipt); assert.ok(verifyDurableExportReceipt(result.receipt, { root, generated: config.output.generated }));
    assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), 'new one'); assert.equal(readFileSync(join(output, 'two.md'), 'utf8'), 'new two');
    assert.equal(writer().write({ 'one.md': 'new one', 'two.md': 'new two' }, options(record('b'.repeat(64)))).status, 'unchanged');
  }));
}

test('an edit during an interrupted transaction blocks recovery without clobbering it', () => fixture(context => {
  const { writer, record, output } = context;
  writer().write({ 'one.md': 'old one', 'two.md': 'old two' }, options(record()));
  assert.throws(() => writer(point => { if (point === 'after-replace') throw new Error(); }).write({ 'one.md': 'new one', 'two.md': 'new two' }, options(record('b'.repeat(64)))));
  writeFileSync(join(output, 'two.md'), 'human edit while stopped');
  assert.deepEqual(writer().recover(), { status: 'conflict', conflicts: ['two.md'] });
  assert.equal(readFileSync(join(output, 'two.md'), 'utf8'), 'human edit while stopped');
  assert.throws(() => writer().write({ 'one.md': 'third' }, options(record())), error => error instanceof OutputError && error.code === 'recovery-required');
}));

test('disk-full and access failures leave output recoverable and sanitize diagnostics', () => fixture(context => {
  const { writer, record, output } = context;
  for (const code of ['ENOSPC', 'EACCES']) {
    assert.throws(() => writer(point => { if (point === 'before-replace') throw Object.assign(new Error('/private/user/token'), { code }); })
      .write({ 'one.md': code }, options(record())), error => error instanceof OutputError && error.code === (code === 'ENOSPC' ? 'disk-full' : 'permission-denied') && !error.message.includes('/private'));
    assert.ok(writer().recover()?.receipt); assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), code);
  }
}));

test('actual filesystem permission denial preserves old bytes and recovery data', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => fixture(context => {
  const { writer, record, output } = context;
  writer().write({ 'one.md': 'old' }, options(record()));
  chmodSync(output, 0o500);
  try { assert.throws(() => writer().write({ 'one.md': 'new' }, options(record())), error => error instanceof OutputError && error.code === 'permission-denied'); }
  finally { chmodSync(output, 0o700); }
  assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), 'old'); assert.ok(writer().recover()?.receipt);
  assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), 'new');
}));

test('malformed, incompatible and tampered recovery metadata is not reset', () => fixture(context => {
  const { writer, record, runtime, output } = context;
  writer().write({ 'one.md': 'old' }, options(record()));
  assert.throws(() => writer(point => { if (point === 'after-journal') throw new Error(); }).write({ 'one.md': 'new' }, options(record())));
  writeFileSync(join(runtime, 'pending.json'), '{"private-source": broken');
  assert.throws(() => writer().recover(), error => error instanceof OutputError && error.code === 'invalid-state' && !error.message.includes('private-source'));
  assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), 'old');
  assert.equal(readFileSync(join(runtime, 'pending.json'), 'utf8'), '{"private-source": broken');
}));

test('missing or corrupt staged bytes cannot advance the manifest or output', () => fixture(context => {
  const { writer, record, runtime, output } = context;
  writer().write({ 'one.md': 'old' }, options(record()));
  assert.throws(() => writer(point => { if (point === 'after-journal') throw new Error(); }).write({ 'one.md': 'new' }, { ...options(record()), transactionId: 'recover-me' }));
  const directory = join(runtime, 'transaction-recover-me'); writeFileSync(join(directory, readdirSync(directory)[0]!), 'corrupt');
  assert.throws(() => writer().recover(), error => error instanceof OutputError && error.code === 'invalid-state');
  assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), 'old');
}));

test('portable traversal, reserved paths, case/Unicode and file/directory collisions fail before writes', () => fixture(context => {
  const { writer, record, output } = context;
  for (const path of ['../escaped.md', '/absolute.md', 'a/../b.md', 'C:/local.md', 'a\\local.md', 'NUL.md', '.git/data', '.contextory-run.lock', 'a%2fsecret.md', 'cafe\u0301.md']) {
    assert.throws(() => writer().write({ [path]: 'untrusted' }, { records: [], exportedAt: at }), OutputError, path);
  }
  for (const bundle of [{ 'one.md': 'x', 'ONE.md': 'y' }, { 'a': 'x', 'a/b.md': 'y' }, { 'K.md': 'x', '\u212a.md': 'y' }, { 'ss.md': 'x', 'ß.md': 'y' }]) {
    assert.throws(() => writer().write(bundle as Record<string, string>, { records: [], exportedAt: at }), OutputError);
  }
  writeFileSync(join(output, 'ONE.md'), 'unrelated alias');
  assert.throws(() => writer().write({ 'one.md': 'x' }, options(record())), OutputError);
  assert.equal(readFileSync(join(output, 'ONE.md'), 'utf8'), 'unrelated alias');
  assert.ok(!existsSync(join(context.root, 'escaped.md')));
}));

test('symlinks and hardlinks cannot redirect output, staging, or the runtime manifest', () => fixture(context => {
  const { writer, record, output, runtime, root } = context;
  const outside = join(root, 'outside.md'); writeFileSync(outside, 'outside original');
  symlinkSync(outside, join(output, 'one.md'), 'file');
  assert.throws(() => writer().write({ 'one.md': 'new' }, options(record())), OutputError); rmSync(join(output, 'one.md'));
  linkSync(outside, join(output, 'one.md'));
  assert.throws(() => writer().write({ 'one.md': 'new' }, options(record())), OutputError); rmSync(join(output, 'one.md'));
  mkdirSync(runtime, { recursive: true }); symlinkSync(outside, join(runtime, 'manifest.json'), 'file');
  assert.throws(() => writer().write({ 'one.md': 'new' }, options(record())), OutputError);
  assert.equal(readFileSync(outside, 'utf8'), 'outside original');
}));

test('unsafe content fails before staging while ordinary imported source text is retained', () => fixture(context => {
  const { writer, output } = context;
  for (const content of ['Authorization: Bearer secret-value-123', 'access_token: secret-value-123', '-----BEGIN PRIVATE KEY-----', '[local](file:///tmp/secret)', '![local](file:///tmp/secret)', '[drive](C:/Users/me/key)', '<img src="file:///tmp/key">', '<a href="jav&#x61;script:evil()">click</a>', '<a href="javascript&colon;evil()">click</a>', '<a href="https://example.test/?access&lowbar;token=short">click</a>', '[escape](../../outside)', '[secret](https://user:password@example.com)', 'https://example.com?a=1&%61ccess_token=secret', 'https://example.com#access_token=secret', 'https://example.com/#access%5Ftoken=PRIVATE_TEST_MARKER', 'https://example.com/#/callback?access%5Ftoken=PRIVATE_TEST_MARKER', 'https://example.com?client_secret=short', 'https://example.com#access_token=short', 'https://example.com?sig=short']) {
    assert.throws(() => writer().write({ 'one.md': content }, { records: [], exportedAt: at }), error => error instanceof OutputError && !error.message.includes('secret-value'));
  }
  const source = 'The password reset screen should show an error. Example: `/tmp/cache` and `C:\\work`.\n```sh\ncat /home/example/readme\n```\nUnicode: café 中文\n';
  assert.equal(writer().write({ 'one.md': source }, { records: [], exportedAt: at }).status, 'written');
  assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), source);
  assert.doesNotThrow(() => assertSafeOutputContent('[root](../../index.md)', 'a/b/file.md'));
  assert.doesNotThrow(() => assertSafeOutputContent('```html\n<img src="file:///tmp/example">\n```'));
  assert.doesNotThrow(() => assertSafeOutputContent('Example: `file:///tmp/cache`'));
  assert.throws(() => assertSafeOutputContent('[secret](https://example.com?access%252525255ftoken=x)'), OutputError);
}));

test('receipts cannot be forged, copied, reused after changes, or used outside their root', () => fixture(context => {
  const { writer, record, root, config, output } = context;
  const result = writer().write({ 'one.md': 'content' }, options(record())); const receipt = result.receipt!;
  assert.equal(Object.isFrozen(receipt), true); assert.equal(Object.isFrozen(receipt.records[0]!.identity), true);
  assert.equal(verifyDurableExportReceipt({ ...receipt }, { root, generated: config.output.generated }), false);
  assert.equal(verifyDurableExportReceipt(receipt, { root: join(root, 'other'), generated: config.output.generated }), false);
  writeFileSync(join(output, 'one.md'), 'user edits');
  assert.equal(verifyDurableExportReceipt(receipt, { root, generated: config.output.generated }), false);
}));

test('real state becomes current only after every file and final receipt are durable', () => fixture(context => {
  const { root, config, record, output } = context;
  let store = RunStateStore.open({ root, config, now: () => at });
  try {
    store.discover([{ identity, contentHash: 'a'.repeat(64) }]);
    const writer = new RecoverableOutputWriter({ root, config, lease: store });
    const result = writer.write({ 'one.md': 'original', 'two.md': 'original related' }, options(record()));
    assert.notEqual(store.snapshot().records[0]?.status, 'current'); store.commitExport(result.receipt!);
    assert.equal(store.snapshot().records[0]?.status, 'current');
    store.discover([{ identity, contentHash: 'b'.repeat(64) }]);
    const failing = new RecoverableOutputWriter({ root, config, lease: store, fault(point) { if (point === 'after-replace') throw new Error(); } });
    assert.throws(() => failing.write({ 'one.md': 'updated', 'two.md': 'updated related' }, options(record('b'.repeat(64)))));
    assert.notEqual(store.snapshot().records[0]?.status, 'current'); store.close();
    store = RunStateStore.open({ root, config, now: () => at });
    const recovered = new RecoverableOutputWriter({ root, config, lease: store }).recover();
    assert.ok(recovered?.receipt); store.commitExport(recovered.receipt);
    assert.equal(store.snapshot().records[0]?.status, 'current');
    assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), 'updated'); assert.equal(readFileSync(join(output, 'two.md'), 'utf8'), 'updated related');
  } finally { store.close(); }
}));


test('stale or undiscovered metadata never leaves a recovery journal blocking newer exports', () => fixture(context => {
  const { root, config, runtime, record } = context;
  const store = RunStateStore.open({ root, config, now: () => at });
  try {
    const writer = new RecoverableOutputWriter({ root, config, lease: store });
    const newer = { ...record('b'.repeat(64)), sourceUpdatedAt: '2026-10-09T12:00:00Z' };
    store.discover([{ identity, contentHash: newer.contentHash, sourceUpdatedAt: newer.sourceUpdatedAt }]);
    const first = writer.write({ 'one.md': 'newer' }, options(newer)); store.commitExport(first.receipt!);
    const stale = { ...record(), sourceUpdatedAt: '2026-10-08T12:00:00Z' };
    store.discover([{ identity, contentHash: stale.contentHash, sourceUpdatedAt: stale.sourceUpdatedAt }]);
    assert.throws(() => writer.write({ 'one.md': 'stale' }, options(stale)), OutputError);
    assert.ok(!existsSync(join(runtime, 'pending.json')));
    const latest = { ...record('c'.repeat(64)), sourceUpdatedAt: '2026-10-10T12:00:00Z' };
    store.discover([{ identity, contentHash: latest.contentHash, sourceUpdatedAt: latest.sourceUpdatedAt }]);
    const next = writer.write({ 'one.md': 'latest' }, options(latest)); store.commitExport(next.receipt!);
    assert.equal(store.snapshot().records[0]?.status, 'current');
    assert.throws(() => writer.write({ 'one.md': 'unknown' }, options({ ...latest, identity: { ...identity, immutableId: 'unknown' } })), OutputError);
    assert.ok(!existsSync(join(runtime, 'pending.json')));
  } finally { store.close(); }
}));


test('abrupt process exit after replacement resumes from disk without a completion claim', () => fixture(context => {
  const { root, config, record, output } = context;
  const stateModule = new URL('../src/state/index.js', import.meta.url).href;
  const outputModule = new URL('../src/output/index.js', import.meta.url).href;
  const script = `
    import { RunStateStore } from ${JSON.stringify(stateModule)};
    import { RecoverableOutputWriter } from ${JSON.stringify(outputModule)};
    const root = ${JSON.stringify(root)}; const config = ${JSON.stringify(config)};
    const store = RunStateStore.open({ root, config });
    store.discover([{ identity: ${JSON.stringify(identity)}, contentHash: ${JSON.stringify('a'.repeat(64))} }]);
    const writer = new RecoverableOutputWriter({ root, config, lease: store, fault(point) { if (point === 'after-replace') process.exit(77); } });
    writer.write({ 'one.md': 'new one', 'two.md': 'new two' }, ${JSON.stringify(options(record()))});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8' });
  assert.equal(child.status, 77, child.stderr);
  recoverAbandonedRunLocks({ root, config });
  const store = RunStateStore.open({ root, config, now: () => at });
  try {
    assert.notEqual(store.snapshot().records[0]?.status, 'current');
    const result = new RecoverableOutputWriter({ root, config, lease: store }).recover();
    assert.ok(result?.receipt); store.commitExport(result.receipt);
    assert.equal(store.snapshot().records[0]?.status, 'current');
    assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), 'new one');
    assert.equal(readFileSync(join(output, 'two.md'), 'utf8'), 'new two');
  } finally { store.close(); }
}));


test('object-prototype filename spellings are written as ordinary distinct files', () => fixture(context => {
  const { writer, output } = context;
  const bundle = JSON.parse('{"__proto__":"first","constructor":"second","toString":"third"}') as Record<string, string>;
  assert.equal(writer().write(bundle, { records: [], exportedAt: at }).status, 'written');
  for (const [path, content] of Object.entries(bundle)) assert.equal(readFileSync(join(output, path), 'utf8'), content);
  assert.equal(writer().write(bundle, { records: [], exportedAt: at }).status, 'unchanged');
  assert.deepEqual(writer().captureVerified(Object.keys(bundle)), bundle);
}));

test('verified capture returns only requested manifest-owned bytes without changing output', () => fixture(context => {
  const { writer, record, output, runtime } = context;
  writer().write({ 'one.md': 'published one', 'nested/two.md': 'published two' }, options(record()));
  const manifest = readFileSync(join(runtime, 'manifest.json'), 'utf8');
  const captured = writer().captureVerified(['nested/two.md', 'one.md']);
  assert.deepEqual(captured, { 'nested/two.md': 'published two', 'one.md': 'published one' });
  captured['one.md'] = 'local copy only';
  assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), 'published one');
  assert.equal(readFileSync(join(runtime, 'manifest.json'), 'utf8'), manifest);
  assert.deepEqual(writer().captureVerified(['nested/two.md']), { 'nested/two.md': 'published two' });
}));

test('verified capture rejects modified, missing, unowned and unsafe-path content', () => fixture(context => {
  const { writer, record, output } = context;
  writer().write({ 'one.md': 'published' }, options(record()));
  writeFileSync(join(output, 'unowned.md'), 'published');
  assert.throws(() => writer().captureVerified(['unowned.md']), error => error instanceof OutputError && error.code === 'invalid-state');
  writeFileSync(join(output, 'one.md'), 'human edit');
  assert.throws(() => writer().captureVerified(['one.md']), error => error instanceof OutputError && error.code === 'concurrent-change');
  assert.equal(readFileSync(join(output, 'one.md'), 'utf8'), 'human edit');
  rmSync(join(output, 'one.md'));
  assert.throws(() => writer().captureVerified(['one.md']), error => error instanceof OutputError && error.code === 'concurrent-change');
  assert.throws(() => writer().captureVerified(['../private']), error => error instanceof OutputError && error.code === 'unsafe-path');
  assert.equal(readFileSync(join(output, 'unowned.md'), 'utf8'), 'published');
}));

test('verified capture requires a live lease, owned manifest and recovered transaction', () => fixture(context => {
  const { writer, record } = context;
  assert.throws(() => writer().captureVerified(['one.md']), error => error instanceof OutputError && error.code === 'invalid-state');
  writer().write({ 'one.md': 'published' }, options(record()));
  assert.throws(() => writer(point => { if (point === 'after-journal') throw new Error('synthetic interruption'); }).write({ 'one.md': 'changed' }, options(record('b'.repeat(64)))));
  assert.throws(() => writer().captureVerified(['one.md']), error => error instanceof OutputError && error.code === 'recovery-required');
  writer().recover();
  const active = writer(); context.close();
  assert.throws(() => active.captureVerified(['one.md']));
}));
