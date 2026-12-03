import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createConfig, initialize } from '../src/config/index.js';
import { exportNormalizedSnapshot } from '../src/export/snapshot.js';
import { conceptPath, parseConcept } from '../src/export/okf.js';
import { RunStateStore } from '../src/state/index.js';
import { fixture, exportOptions } from './normalized-fixture.js';

function workspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-export-')));
  const config = createConfig({ connector: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', project: 'DEMO', output: 'portable-knowledge' });
  initialize(config, undefined, root);
  return { root, config, ...exportOptions, exportedAt: '2026-10-09T14:00:00Z' };
}

test('normalized snapshot export coordinates durable discovery, output and successful checkpoints', () => {
  const options = workspace();
  try {
    const result = exportNormalizedSnapshot(fixture(), options);
    assert.equal(result.status, 'written'); assert.equal(result.ticketCount, 2); assert.equal(result.fileCount, 11);
    const store = RunStateStore.open(options);
    try { for (const record of store.snapshot().records) { assert.equal(record.status, 'current'); assert.equal(record.processing, 'ready'); assert.equal(record.lastSuccessful?.exportedAt, options.exportedAt); assert.ok(record.lastSuccessful?.outputPath.startsWith(`${options.config.output.generated}/concepts/`)); } } finally { store.close(); }
    assert.equal(parseConcept(readFileSync(join(options.root, options.config.output.generated, conceptPath(fixture()[0]!.identity)), 'utf8')).metadata.type, 'Ticket');
  } finally { rmSync(options.root, { recursive: true, force: true }); }
});

test('identical export leaves managed bytes and mtimes unchanged while preserving human and unrelated files', () => {
  const options = workspace();
  try {
    const note = join(options.root, options.config.output.notes, 'decision.md'); writeFileSync(note, 'Human decision: keep both alternatives.\n');
    const unrelated = join(options.root, options.config.output.generated, 'local.txt'); writeFileSync(unrelated, 'Unrelated file.');
    exportNormalizedSnapshot(fixture(), options);
    const target = join(options.root, options.config.output.generated, conceptPath(fixture()[0]!.identity));
    const prior = { text: readFileSync(target, 'utf8'), mtime: statSync(target).mtimeMs };
    const repeated = exportNormalizedSnapshot(fixture(), { ...options, exportedAt: '2026-10-10T12:00:00Z' });
    assert.equal(repeated.status, 'unchanged'); assert.equal(readFileSync(target, 'utf8'), prior.text); assert.equal(statSync(target).mtimeMs, prior.mtime);
    assert.equal(readFileSync(note, 'utf8'), 'Human decision: keep both alternatives.\n'); assert.equal(readFileSync(unrelated, 'utf8'), 'Unrelated file.');
  } finally { rmSync(options.root, { recursive: true, force: true }); }
});

test('human edits to managed output block replacement and preserve old successful checkpoint', () => {
  const options = workspace();
  try {
    const records = fixture(); exportNormalizedSnapshot(records, options);
    const path = join(options.root, options.config.output.generated, conceptPath(records[0]!.identity));
    const edited = `${readFileSync(path, 'utf8')}\nHuman edit that must survive.\n`; writeFileSync(path, edited);
    const changed = records.map(record => ({ ...record, title: { state: 'available' as const, value: 'Changed source title' } }));
    const result = exportNormalizedSnapshot(changed, { ...options, exportedAt: '2026-10-10T12:00:00Z' });
    assert.equal(result.status, 'conflict'); assert.ok(result.conflicts.length); assert.equal(readFileSync(path, 'utf8'), edited);
    const store = RunStateStore.open(options);
    try { const record = store.snapshot().records.find(record => record.identity.immutableId === '10001')!; assert.notEqual(record.status, 'current'); assert.equal(record.lastSuccessful?.exportedAt, options.exportedAt); } finally { store.close(); }
  } finally { rmSync(options.root, { recursive: true, force: true }); }
});

for (const boundary of ['after-journal', 'after-prepare', 'after-replace', 'after-manifest'] as const) test(`snapshot resumes interrupted output at ${boundary} without false current records`, () => {
  const options = workspace();
  try {
    let crashed = false;
    assert.throws(() => exportNormalizedSnapshot(fixture(), { ...options, outputFault: point => { if (point === boundary && !crashed) { crashed = true; throw new Error('Simulated process failure.'); } } }));
    const store = RunStateStore.open(options);
    try { assert.ok(store.snapshot().records.every(record => record.status !== 'current')); } finally { store.close(); }
    const resumed = exportNormalizedSnapshot(fixture(), options);
    assert.notEqual(resumed.status, 'conflict'); assert.equal(resumed.recovered, true);
    const reopened = RunStateStore.open(options);
    try { assert.ok(reopened.snapshot().records.every(record => record.status === 'current')); } finally { reopened.close(); }
  } finally { rmSync(options.root, { recursive: true, force: true }); }
});

test('an omitted ticket is retained as source history rather than silently treated as deleted', () => {
  const options = workspace();
  try {
    const records = fixture(); exportNormalizedSnapshot(records, options);
    const oldPath = join(options.root, options.config.output.generated, conceptPath(records[1]!.identity));
    const oldBytes = readFileSync(oldPath, 'utf8');
    exportNormalizedSnapshot([records[0]!], options);
    assert.equal(readFileSync(oldPath, 'utf8'), oldBytes);
  } finally { rmSync(options.root, { recursive: true, force: true }); }
});

test('rejecting an older source snapshot cannot strand a pending journal or block a later valid export', () => {
  const options = workspace();
  try {
    const at = (timestamp: string) => fixture().map(record => ({ ...record, updatedAt: { state: 'available' as const, value: timestamp } }));
    exportNormalizedSnapshot(at('2026-10-10T10:00:00Z'), options);
    assert.throws(() => exportNormalizedSnapshot(at('2026-10-09T10:00:00Z'), options));
    const next = exportNormalizedSnapshot(at('2026-10-11T10:00:00Z'), options);
    assert.equal(next.status, 'written');
  } finally { rmSync(options.root, { recursive: true, force: true }); }
});

test('empty source display keys are omitted from durable descriptors instead of breaking export', () => {
  const options = workspace();
  try {
    const records = fixture().map(record => ({ ...record, displayKey: { state: 'available' as const, value: '' } }));
    assert.equal(exportNormalizedSnapshot(records, options).status, 'written');
  } finally { rmSync(options.root, { recursive: true, force: true }); }
});

test('previously known keys and source timestamps may become explicitly unavailable without trapping export', () => {
  for (const field of ['displayKey', 'updatedAt'] as const) {
    const options = workspace();
    try {
      const records = fixture(); exportNormalizedSnapshot(records, options);
      const changed = records.map(record => ({ ...record, [field]: { state: 'inaccessible' as const, diagnostic: { code: 'field-restricted', message: 'Source field is no longer accessible.' } } }));
      assert.equal(exportNormalizedSnapshot(changed, options).status, 'written');
      const store = RunStateStore.open(options);
      try {
        assert.ok(store.snapshot().records.every(record => record.status === 'current'));
        assert.ok(store.snapshot().records.every(record => field === 'displayKey' ? record.sourceKey === undefined : record.sourceUpdatedAt === undefined));
      } finally { store.close(); }
    } finally { rmSync(options.root, { recursive: true, force: true }); }
  }
});
