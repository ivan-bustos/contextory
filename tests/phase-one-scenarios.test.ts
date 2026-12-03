import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createConfig, initialize } from '../src/config/index.js';
import type { FixtureTicket } from '../src/connectors/fixture.js';
import { conceptPath, validateBundle } from '../src/export/okf.js';
import { FixtureSyncSource } from '../src/sync/fixture-source.js';
import { runSync } from '../src/sync/index.js';

function markdown(root: string, prefix = ''): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(result, markdown(root, name));
    else if (name.endsWith('.md') && name !== 'README.md') result[name] = readFileSync(join(root, name), 'utf8');
  }
  return result;
}
const at = '2026-10-13T14:00:00Z';
function records(): FixtureTicket[] {
  return [
    { id: 'one', scopeId: 'demo', key: 'DEMO-1', title: 'Primary requirement', description: 'Original requirement', fields: { criteria: 'Keep the evidence.' }, createdAt: '2026-10-01T12:00:00Z', updatedAt: at, comments: [{ id: 'c1', body: 'Original comment', createdAt: at }], relationships: [{ targetId: 'two', type: 'blocks' }], attachments: [] },
    { id: 'two', scopeId: 'demo', key: 'DEMO-2', title: 'Related requirement', description: 'Keep stable identity', fields: { criteria: '' }, createdAt: at, updatedAt: at, comments: [], relationships: [{ targetId: 'one', type: 'blocked-by' }], attachments: [] },
  ];
}

test('sanitized Phase 1 scenario covers resume, idempotence, independent changes, missing and reappearance', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-release-scenario-')));
  const config = createConfig({ connector: 'storyboard-fixture', output: 'knowledge', batchSize: 1, acceptanceCriteriaField: 'criteria' });
  initialize(config, undefined, root);
  const note = join(root, config.output.notes, 'review.md'); const noteText = 'Human review: retain original evidence.\n'; writeFileSync(note, noteText);
  let tickets = records();
  const execute = (mode: 'sync' | 'resume' = 'sync', repetitions = 10) => runSync({ root, config, source: new FixtureSyncSource(config, { tickets }), mode, limits: { repetitions }, now: () => at });
  const firstPath = conceptPath({ connector: config.source.connector, instance: config.source.instance, immutableId: 'one' });
  const secondPath = conceptPath({ connector: config.source.connector, instance: config.source.instance, immutableId: 'two' });
  const generated = join(root, config.output.generated);
  try {
    const limited = await execute('sync', 1); assert.equal(limited.status, 'incomplete'); assert.equal(limited.counts.current, 1);
    const resumed = await execute('resume'); assert.equal(resumed.status, 'complete'); assert.equal(resumed.counts.current, 2);
    const baseline = markdown(generated); assert.equal(validateBundle(baseline, { profile: true }).valid, true);
    const mtime = statSync(join(generated, firstPath)).mtimeMs;
    assert.equal((await execute()).status, 'complete'); assert.deepEqual(markdown(generated), baseline); assert.equal(statSync(join(generated, firstPath)).mtimeMs, mtime);
    tickets = tickets.map(ticket => ({ ...ticket, updatedAt: '2026-10-14T14:00:00Z' }));
    assert.equal((await execute()).status, 'complete'); assert.deepEqual(markdown(generated), baseline); assert.equal(statSync(join(generated, firstPath)).mtimeMs, mtime);
    // Comment edits and relationship changes can be independent of issue.updated.
    tickets = tickets.map(ticket => ticket.id === 'one' ? { ...ticket, description: 'Changed requirement', fields: { criteria: 'Changed acceptance criteria' }, status: { id: 'done', label: 'Done' }, comments: [{ id: 'c1', body: 'Edited comment without issue timestamp change', createdAt: at }], relationships: [] } : ticket);
    assert.equal((await execute()).status, 'complete'); const changed = markdown(generated);
    assert.match(changed[firstPath]!, /Changed requirement|Changed acceptance criteria/);
    assert.ok(Object.values(changed).some(content => content.includes('Edited comment without issue timestamp change')));
    assert.equal(validateBundle(changed, { profile: true }).valid, true); assert.equal(readFileSync(note, 'utf8'), noteText);
    const retained = changed[secondPath]; tickets = tickets.filter(ticket => ticket.id !== 'two');
    const missing = await execute(); assert.equal(missing.status, 'incomplete'); assert.equal(readFileSync(join(generated, secondPath), 'utf8'), retained);
    tickets = [...tickets, { ...records()[1]!, key: 'MOVED-200', title: 'Renamed source item', updatedAt: '2026-10-14T14:00:00Z' }];
    const restored = await execute(); assert.equal(restored.status, 'complete'); assert.match(readFileSync(join(generated, secondPath), 'utf8'), /MOVED-200/);
    assert.equal(readFileSync(note, 'utf8'), noteText); assert.equal(validateBundle(markdown(generated), { profile: true }).valid, true);
    assert.equal(readdirSync(join(generated, 'concepts')).filter(name => name.endsWith('.md')).length, 3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
