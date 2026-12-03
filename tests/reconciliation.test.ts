import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, unlinkSync, symlinkSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createConfig, initialize } from '../src/config/index.js';
import type { ContextoryConfig } from '../src/config/index.js';
import { RunStateStore } from '../src/state/index.js';
import type { Discovery } from '../src/state/index.js';
import { RecoverableOutputWriter } from '../src/output/index.js';
import { ReconciliationManager, ReconciliationError, possibleMissingCauses, reconciliationScopeKey, readReconciliationSummary } from '../src/reconciliation/index.js';

const at = '2026-10-13T12:00:00Z';
const later = '2026-10-13T13:00:00Z';
const source = { connector: 'storyboard-fixture', instance: 'synthetic-team' };
const one: Discovery = { identity: { ...source, immutableId: '100' }, sourceKey: 'DEMO-1', sourceUpdatedAt: at, contentHash: 'a'.repeat(64) };
const two: Discovery = { ...one, identity: { ...source, immutableId: '200' }, sourceKey: 'DEMO-2', contentHash: 'b'.repeat(64) };
function sandbox(run: (root: string, config: ContextoryConfig) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-reconciliation-')));
  const config = createConfig({ connector: 'storyboard-fixture', output: 'knowledge' }); initialize(config, undefined, root);
  try { run(root, config); } finally { rmSync(root, { recursive: true, force: true }); }
}
function open(root: string, config: ContextoryConfig): RunStateStore { return RunStateStore.open({ root, config, now: () => at }); }
function manager(root: string, config: ContextoryConfig, store: RunStateStore, now = at): ReconciliationManager { return new ReconciliationManager({ root, config, store, now: () => now }); }
const path = (config: ContextoryConfig, item: Discovery) => `${config.output.generated}/tickets/${item.identity.immutableId}.md`;
function exportAll(store: RunStateStore, config: ContextoryConfig, items: readonly Discovery[] = [one, two]): void {
  store.discover(items);
  const writer = new RecoverableOutputWriter({ root: store.root, config, lease: store });
  const records = items.map(item => ({ ...item, contentHash: item.contentHash!, outputPath: path(config, item) }));
  const files = Object.fromEntries(items.map(item => [`tickets/${item.identity.immutableId}.md`, `Source ${item.identity.immutableId}\n`]));
  const result = writer.write({ ...files, 'index.md': 'Generated index\n' }, { records, exportedAt: at });
  assert.ok(result.receipt); store.commitExport(result.receipt);
}
function complete(subject: ReconciliationManager, id: string, items: readonly Discovery[]): void { subject.startScan(id); subject.observe(id, items); subject.finish(id, { complete: true }); }

test('full authoritative enumeration compares all inventories and schedules a configurable next scan', () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); const subject = manager(root, config, store);
  assert.equal(subject.isDue(), true); assert.equal(subject.summary().current, false);
  complete(subject, 'full-1', [one, two]);
  assert.deepEqual(subject.summary(), { coverage: 'complete', current: true, missingCandidates: 0, drifted: 0, conflicts: 0, scopeChanged: false, lastCompletedAt: at });
  assert.equal(subject.isDue(), false); assert.equal(subject.isDue({ force: true }), true);
  const advanced = manager(root, config, store, later);
  assert.equal(advanced.isDue({ intervalSeconds: 3600 }), true); assert.equal(advanced.isDue({ intervalSeconds: 3601 }), false);
  assert.throws(() => subject.isDue({ intervalSeconds: 0 }), ReconciliationError);
  assert.equal(manager(root, config, store, '2026-10-12T12:00:00Z').isDue(), true);
  store.close();
}));

test('bounded scan pages survive reopen and repeated final-page completion is idempotent', () => sandbox((root, config) => {
  let store = open(root, config); exportAll(store, config); let subject = manager(root, config, store);
  subject.startScan('bounded'); subject.observe('bounded', [one]);
  assert.equal(subject.summary().coverage, 'scanning'); assert.equal(subject.candidates().length, 0);
  assert.equal(subject.summary().current, false); store.close();
  store = open(root, config); subject = manager(root, config, store);
  subject.startScan('bounded'); subject.observe('bounded', [one]); subject.observe('bounded', [two]); subject.finish('bounded', { complete: true });
  const bytes = readFileSync(join(root, '.contextory/state/reconciliation.json'), 'utf8');
  subject.startScan('bounded'); subject.observe('bounded', [two]); subject.finish('bounded', { complete: true });
  assert.equal(readFileSync(join(root, '.contextory/state/reconciliation.json'), 'utf8'), bytes);
  assert.equal(subject.summary().current, true); store.close();
}));

test('partial or failed scans never infer absence, advance full-scan time, or claim the pack is current', () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); let subject = manager(root, config, store);
  complete(subject, 'good', [one, two]); subject = manager(root, config, store, later);
  subject.startScan('partial'); subject.observe('partial', [one]); subject.finish('partial', { complete: false });
  assert.equal(subject.candidates().length, 0); assert.equal(subject.summary().coverage, 'partial'); assert.equal(subject.summary().current, false);
  assert.equal(subject.summary().lastCompletedAt, at); assert.equal(subject.isDue(), true);
  assert.ok(store.snapshot().records.every(record => record.status === 'current'));
  subject.startScan('failed'); subject.finish('failed', { complete: false }); assert.equal(subject.candidates().length, 0);
  assert.equal(readFileSync(join(root, path(config, two)), 'utf8'), 'Source 200\n'); store.close();
}));

test('complete absence becomes a conservative candidate and never removes exports or handwritten notes', () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); const subject = manager(root, config, store);
  const note = join(root, config.output.notes, 'decision.md'); writeFileSync(note, 'Keep my decision.\n');
  const oldSuccess = store.snapshot().records[1]!.lastSuccessful;
  complete(subject, 'missing', [one]);
  assert.equal(subject.summary().current, false); assert.equal(subject.summary().missingCandidates, 1);
  assert.equal(subject.candidates()[0]?.evidence, 'not-returned');
  assert.deepEqual(possibleMissingCauses('not-returned'), ['possible-deletion', 'possible-permission-loss', 'possible-out-of-scope']);
  assert.deepEqual(store.snapshot().records[1]?.lastSuccessful, oldSuccess); assert.equal(store.snapshot().records[1]?.status, 'changed');
  assert.equal(readFileSync(join(root, path(config, two)), 'utf8'), 'Source 200\n'); assert.equal(readFileSync(note, 'utf8'), 'Keep my decision.\n');
  subject.recordMissingEvidence(two.identity, 'source-reported-inaccessible');
  assert.deepEqual(possibleMissingCauses(subject.candidates()[0]!.evidence), ['possible-permission-loss']);
  assert.throws(() => subject.recordMissingEvidence(one.identity, 'source-reported-missing'), /existing candidate/u);
  complete(subject, 'still-missing', [one]); assert.equal(subject.candidates()[0]?.observations, 2);
  assert.equal(subject.candidates()[0]?.evidence, 'source-reported-inaccessible'); store.close();
}));

test('reappearance and a moved display key reuse the immutable identity and preserve historical success', () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); const subject = manager(root, config, store);
  complete(subject, 'absent', [one]); const oldSuccess = store.snapshot().records[1]!.lastSuccessful;
  const moved = { ...two, sourceKey: 'MOVED-77', sourceUpdatedAt: later, contentHash: 'c'.repeat(64) };
  subject.startScan('returned'); subject.observe('returned', [one, moved]);
  assert.equal(subject.candidates().length, 0); assert.equal(store.snapshot().records.length, 2);
  assert.equal(store.snapshot().records[1]?.sourceKey, 'MOVED-77'); assert.deepEqual(store.snapshot().records[1]?.lastSuccessful, oldSuccess);
  subject.finish('returned', { complete: true }); assert.equal(subject.summary().current, false);
  exportAll(store, config, [one, moved]); assert.equal(subject.summary().current, true); store.close();
}));

test('scope changes are explicit, do not reuse old completion, and preserve old-scope records', () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); const initial = manager(root, config, store); complete(initial, 'old', [one, two]);
  const next = createConfig({ connector: 'storyboard-fixture', output: 'knowledge', project: 'narrow' });
  const subject = manager(root, next, store);
  assert.notEqual(reconciliationScopeKey(config), reconciliationScopeKey(next)); assert.equal(subject.isDue(), true);
  assert.equal(subject.summary().scopeChanged, true); assert.equal(subject.summary().current, false);
  complete(subject, 'narrow', [one]); assert.equal(subject.candidates()[0]?.evidence, 'scope-changed');
  assert.equal(possibleMissingCauses(subject.candidates()[0]!.evidence)[0], 'possible-out-of-scope');
  assert.equal(store.snapshot().records.length, 2); assert.equal(readFileSync(join(root, path(config, two)), 'utf8'), 'Source 200\n'); store.close();
}));

test('modified, missing, and untracked exported inventory is requeued but never automatically overwritten', () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); const subject = manager(root, config, store);
  const success = store.snapshot().records[0]!.lastSuccessful;
  writeFileSync(join(root, path(config, one)), 'Human edited generated content.\n'); unlinkSync(join(root, path(config, two)));
  complete(subject, 'drift', [one, two]);
  assert.equal(subject.summary().conflicts, 2); assert.equal(subject.summary().current, false);
  assert.deepEqual(subject.findings().map(item => item.reason), ['modified-export', 'missing-export']);
  assert.ok(store.snapshot().records.every(record => record.status === 'changed')); assert.deepEqual(store.snapshot().records[0]!.lastSuccessful, success);
  assert.equal(readFileSync(join(root, path(config, one)), 'utf8'), 'Human edited generated content.\n');
  unlinkSync(join(root, '.contextory/state/output/manifest.json'));
  assert.ok(subject.findings().every(item => item.reason === 'untracked-export')); store.close();
}));

test('modified supporting indexes invalidate the aggregate inventory and requeue ticket checkpoints', () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); const subject = manager(root, config, store);
  writeFileSync(join(root, config.output.generated, 'index.md'), 'Manual index content\n'); complete(subject, 'index-drift', [one, two]);
  assert.equal(subject.summary().conflicts, 1); assert.ok(store.snapshot().records.every(record => record.status === 'changed'));
  assert.equal(readFileSync(join(root, config.output.generated, 'index.md'), 'utf8'), 'Manual index content\n'); store.close();
}));

test('a new source identity is discovered durably and requires export before current status', () => sandbox((root, config) => {
  let store = open(root, config); const subject = manager(root, config, store); complete(subject, 'new-record', [one]);
  assert.equal(subject.summary().current, false); assert.equal(subject.summary().drifted, 1); store.close();
  store = open(root, config); assert.equal(store.snapshot().records[0]?.status, 'pending'); store.close();
}));

test('changing duplicate metadata makes the scan partial and other source instances are rejected', () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); const subject = manager(root, config, store);
  subject.startScan('unstable'); subject.observe('unstable', [one]);
  subject.observe('unstable', [{ ...one, sourceUpdatedAt: later, contentHash: 'd'.repeat(64) }]);
  subject.finish('unstable', { complete: true }); assert.equal(subject.summary().coverage, 'partial'); assert.equal(subject.candidates().length, 0);
  subject.startScan('wrong-instance'); assert.throws(() => subject.observe('wrong-instance', [{ ...two, identity: { ...two.identity, instance: 'other-site' } }]), /another source/u);
  assert.equal(subject.snapshot().active?.observations.length, 0); store.close();
}));

test('fresh scope completion does not mark other source instances missing', () => sandbox((root, config) => {
  const store = open(root, config); const other = { ...two, identity: { ...two.identity, instance: 'other-site' } };
  exportAll(store, config, [one, other]); const subject = manager(root, config, store); complete(subject, 'this-site', [one]);
  assert.equal(subject.candidates().length, 0); assert.equal(subject.summary().current, true); store.close();
}));

test('corrupt or newer reconciliation receipts fail closed with original bytes unchanged', () => sandbox((root, config) => {
  const store = open(root, config); const subject = manager(root, config, store); complete(subject, 'empty', []);
  const file = join(root, '.contextory/state/reconciliation.json');
  for (const original of ['{not valid JSON', '{"schemaVersion":99,"missing":[]}', '{"schemaVersion":1,"missing":[],"secret":"should-not-print"}']) {
    writeFileSync(file, original); assert.throws(() => manager(root, config, store), error => error instanceof ReconciliationError && !error.message.includes('should-not-print'));
    assert.equal(readFileSync(file, 'utf8'), original);
  }
  unlinkSync(file); assert.throws(() => manager(root, config, store), /backup exists/u); store.close();
}));

test('receipt writes require the active lease and persistence failure never acknowledges a completed scan', () => sandbox((root, config) => {
  let store = open(root, config); exportAll(store, config); let fail = false;
  const subject = new ReconciliationManager({ root, config, store, now: () => at, fault: (point, target) => { if (fail && point === 'before-rename' && target === 'checkpoint') throw new Error('secret filesystem error'); } });
  subject.startScan('failed-write'); subject.observe('failed-write', [one]); fail = true;
  assert.throws(() => subject.finish('failed-write', { complete: true }), error => error instanceof ReconciliationError && error.code === 'reconciliation-write-failed' && !error.message.includes('secret'));
  assert.throws(() => subject.summary(), /uncertain/u); store.close();
  store = open(root, config); const reopened = manager(root, config, store); assert.equal(reopened.summary().coverage, 'scanning'); assert.equal(reopened.summary().current, false);
  assert.equal(reopened.candidates().length, 0); store.close(); assert.throws(() => reopened.startScan('closed'), /closed/u);
}));

for (const kind of ['symlink', 'hardlink'] as const) test(`${kind} receipts and managed output paths are refused`, () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); const subject = manager(root, config, store); complete(subject, 'initial', [one, two]);
  const file = join(root, '.contextory/state/reconciliation.json'); const outside = join(root, 'outside.json');
  writeFileSync(outside, readFileSync(file)); unlinkSync(file); (kind === 'symlink' ? symlinkSync : linkSync)(outside, file);
  assert.throws(() => manager(root, config, store));
  const ticket = join(root, path(config, one)); const original = join(root, 'original.md'); writeFileSync(original, readFileSync(ticket)); unlinkSync(ticket); (kind === 'symlink' ? symlinkSync : linkSync)(original, ticket);
  assert.throws(() => subject.summary()); store.close();
}));

test('requeue is idempotent and keeps failures, historical exports, and immutable identity intact', () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); const history = store.snapshot().records[0]!.lastSuccessful;
  store.requeue([one.identity]); const revision = store.snapshot().revision; store.requeue([one.identity]); assert.equal(store.snapshot().revision, revision);
  assert.equal(store.snapshot().records[0]?.status, 'changed'); assert.deepEqual(store.snapshot().records[0]?.lastSuccessful, history);
  store.beginAttempt(one.identity); store.fail(one.identity, { code: 'access-denied', retryable: false }); const failure = store.snapshot().records[0]; store.requeue([one.identity]); assert.deepEqual(store.snapshot().records[0], failure);
  assert.throws(() => store.requeue([two.identity, { ...one.identity, immutableId: 'unknown' }]), /discovery/u); assert.equal(store.snapshot().records[1]?.status, 'current'); store.close();
}));

test('read-only status detects local drift and refuses current claims during active or changed snapshots', () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); const subject = manager(root, config, store); complete(subject, 'complete', [one, two]);
  const state = store.snapshot(); const receipt = readFileSync(join(root, '.contextory/state/reconciliation.json'), 'utf8');
  assert.equal(readReconciliationSummary({ root, config, state }).current, false);
  assert.equal(subject.summary().current, true); store.close();
  assert.equal(readReconciliationSummary({ root, config, state }).current, true);
  writeFileSync(join(root, path(config, one)), 'Human changes\n');
  const changed = readReconciliationSummary({ root, config, state }); assert.equal(changed.current, false); assert.equal(changed.conflicts, 1);
  assert.equal(readFileSync(join(root, '.contextory/state/reconciliation.json'), 'utf8'), receipt);
  writeFileSync(join(root, path(config, one)), 'Source 100\n');
  const stale = { ...state, revision: state.revision - 1 };
  assert.equal(readReconciliationSummary({ root, config, state: stale }).current, false);
  assert.equal(readFileSync(join(root, path(config, one)), 'utf8'), 'Source 100\n');
}));

test('restored membership revives nonretryable missing failures without resetting unrelated failures', () => sandbox((root, config) => {
  const store = open(root, config); exportAll(store, config); const subject = manager(root, config, store);
  complete(subject, 'absent', [one]);
  for (const item of [one, two]) { store.beginAttempt(item.identity); store.fail(item.identity, { code: 'access-denied', retryable: false }); }
  const attempts = store.snapshot().records[1]!.retry.attempts; const success = store.snapshot().records[1]!.lastSuccessful;
  subject.startScan('restored'); const returned = subject.observe('restored', [one, two]);
  assert.deepEqual(returned, [two.identity]); assert.equal(store.snapshot().records[1]?.status, 'changed');
  assert.equal(store.snapshot().records[1]?.retry.failure, undefined); assert.equal(store.snapshot().records[1]?.retry.attempts, attempts);
  assert.deepEqual(store.snapshot().records[1]?.lastSuccessful, success); assert.equal(store.snapshot().records[0]?.status, 'failed');
  assert.deepEqual(subject.observe('restored', [one, two]), []); store.close();
}));
