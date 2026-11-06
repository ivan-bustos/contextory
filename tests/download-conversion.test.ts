import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { acknowledgeInbox, listInbox } from '../src/download/conversion.js';
import { downloadBinding, validateDownloadConfig } from '../src/download/config.js';
import { digest, hashTicket, inboxPath, readDownloadState, ticketId, withDownloadLock, writeDownloadState, writeEnvelope } from '../src/download/store.js';
import type { DownloadEnvelope } from '../src/download/store.js';
import { exportConcept, parseConcept, serializeConcept } from '../src/export/okf.js';
import { ticket, snapshotAt } from './normalized-fixture.js';

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-conversion-')));
  const config = validateDownloadConfig({ schemaVersion: 2, provider: { name: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', scope: { kind: 'project', value: 'DEMO' } }, output: 'knowledge' });
  mkdirSync(join(root, '.contextory/download/inbox'), { recursive: true });
  mkdirSync(join(root, 'knowledge/generated/concepts'), { recursive: true });
  mkdirSync(join(root, 'knowledge/notes'), { recursive: true });
  writeFileSync(join(root, 'knowledge/notes/human.md'), 'Keep my annotation.');
  const source = ticket();
  const envelope: DownloadEnvelope = { schemaVersion: 1, id: ticketId(source.identity), revision: hashTicket(source), ticket: source };
  withDownloadLock(root, () => {
    writeEnvelope(root, envelope);
    writeDownloadState(root, { schemaVersion: 1, binding: downloadBinding(config), initializedAt: snapshotAt, tickets: { [envelope.id]: { identity: source.identity, revision: envelope.revision, pending: true } } });
  });
  const exported = exportConcept({ identity: source.identity, kind: 'ticket', title: 'Requirement', body: 'Keep the imported requirement.', resource: source.sourceUrls[0]!.url }, { at: snapshotAt });
  const concept = parseConcept(exported.content);
  (concept.metadata.x_contextory as Record<string, unknown>).download_revision = envelope.revision;
  const content = serializeConcept(concept);
  const outputPath = join(root, 'knowledge/generated', exported.path);
  writeFileSync(outputPath, content);
  const index = `---\nokf_version: \"0.2\"\n---\n[Requirement](${exported.path})\n`;
  writeFileSync(join(root, 'knowledge/generated/index.md'), index);
  const receipt = { schemaVersion: 1, items: [{ id: envelope.id, revision: envelope.revision, outputs: [{ path: exported.path, sha256: digest(content) }, { path: 'index.md', sha256: digest(index) }] }] };
  const receiptPath = join(root, 'receipt.json');
  writeFileSync(receiptPath, JSON.stringify(receipt));
  return { root, config, envelope, receipt, receiptPath, outputPath, content, inbox: inboxPath(root, envelope.id, envelope.revision) };
}
function fixture(run: (context: ReturnType<typeof setup>) => void): void {
  const context = setup(); try { run(context); } finally { rmSync(context.root, { recursive: true, force: true }); }
}

test('offline conversion lists bounded work, removes verified revision, preserves notes, and retries idempotently', () => fixture(c => {
  assert.equal(listInbox(c.root, c.config, 1).items.length, 1);
  assert.throws(() => listInbox(c.root, c.config, 0));
  assert.deepEqual(acknowledgeInbox(c.root, c.config, c.receiptPath), { acknowledged: 1, alreadyAcknowledged: 0 });
  assert.equal(existsSync(c.inbox), false);
  assert.equal(readDownloadState(c.root, c.config).tickets[c.envelope.id]!.pending, false);
  assert.equal(listInbox(c.root, c.config).items.length, 0);
  assert.deepEqual(acknowledgeInbox(c.root, c.config, c.receiptPath), { acknowledged: 0, alreadyAcknowledged: 1 });
  assert.equal(readFileSync(join(c.root, 'knowledge/notes/human.md'), 'utf8'), 'Keep my annotation.');
  const saved = readFileSync(join(c.root, '.contextory/download/receipts', `${c.envelope.id}-${c.envelope.revision}.json`), 'utf8');
  assert.equal(saved.includes('Keep the imported requirement.'), false);
}));

test('modified, malformed, unlinked, wrong-provenance, and unsafe outputs never remove inbox', () => {
  for (const change of [
    (c: ReturnType<typeof setup>) => writeFileSync(c.outputPath, `${c.content}\nchanged`),
    (c: ReturnType<typeof setup>) => { const body = 'not OKF'; writeFileSync(c.outputPath, body); c.receipt.items[0]!.outputs[0]!.sha256 = digest(body); },
    (c: ReturnType<typeof setup>) => { const body = `${c.content}\n[missing](missing.md)`; writeFileSync(c.outputPath, body); c.receipt.items[0]!.outputs[0]!.sha256 = digest(body); },
    (c: ReturnType<typeof setup>) => { const body = c.content.replace(c.envelope.revision, '0'.repeat(64)); writeFileSync(c.outputPath, body); c.receipt.items[0]!.outputs[0]!.sha256 = digest(body); },
    (c: ReturnType<typeof setup>) => { c.receipt.items[0]!.outputs[0]!.path = '../notes/human.md'; },
  ]) fixture(c => {
    change(c); writeFileSync(c.receiptPath, JSON.stringify(c.receipt));
    assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath));
    assert.equal(existsSync(c.inbox), true);
    assert.equal(readDownloadState(c.root, c.config).tickets[c.envelope.id]!.pending, true);
  });
});

test('a partially invalid batch never acknowledges earlier valid items', () => fixture(c => {
  c.receipt.items.push({ ...c.receipt.items[0]!, id: 'f'.repeat(64) });
  writeFileSync(c.receiptPath, JSON.stringify(c.receipt));
  assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath));
  assert.equal(existsSync(c.inbox), true);
  assert.equal(readDownloadState(c.root, c.config).tickets[c.envelope.id]!.pending, true);
}));

test('receipt extensions cannot retain arbitrary ticket bodies or secrets after conversion', () => fixture(c => {
  const receipt = { ...c.receipt, items: [{ ...c.receipt.items[0]!, ticketBody: 'private-body-sentinel' }] };
  writeFileSync(c.receiptPath, JSON.stringify(receipt));
  assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath));
  assert.equal(existsSync(c.inbox), true);
  assert.equal(existsSync(join(c.root, '.contextory/download/receipts', `${c.envelope.id}-${c.envelope.revision}.json`)), false);
}));

test('missing navigation index cannot acknowledge a lone concept', () => fixture(c => {
  c.receipt.items[0]!.outputs.pop();
  writeFileSync(c.receiptPath, JSON.stringify(c.receipt));
  assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath), /navigation index/u);
  assert.equal(existsSync(c.inbox), true);
}));

test('a newer incoming revision cannot be deleted by a stale conversion', () => fixture(c => {
  const newer = { ...c.envelope.ticket, title: { state: 'available' as const, value: 'Updated title' } };
  const revision = hashTicket(newer);
  withDownloadLock(c.root, () => {
    writeEnvelope(c.root, { ...c.envelope, revision, ticket: newer });
    const state = readDownloadState(c.root, c.config); state.tickets[c.envelope.id]!.revision = revision; writeDownloadState(c.root, state);
  });
  assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath), /no longer current/u);
  assert.equal(existsSync(c.inbox), true);
  assert.equal(existsSync(inboxPath(c.root, c.envelope.id, revision)), true);
  assert.equal(listInbox(c.root, c.config).items[0]!.revision, revision);
}));

test('durable receipt precedes deletion and interrupted acknowledgment can recover', () => {
  for (const failure of ['after-receipt', 'after-state', 'after-primary-delete', 'after-delete'] as const) fixture(c => {
    assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath, { fault: point => { if (point === failure) throw new Error('simulated interruption'); } }), /simulated/u);
    assert.equal(existsSync(join(c.root, '.contextory/download/receipts', `${c.envelope.id}-${c.envelope.revision}.json`)), true);
    if (failure === 'after-receipt') assert.equal(existsSync(c.inbox), true);
    acknowledgeInbox(c.root, c.config, c.receiptPath);
    assert.equal(existsSync(c.inbox), false);
    assert.equal(readDownloadState(c.root, c.config).tickets[c.envelope.id]!.pending, false);
  });
});

test('symlinked output is rejected without changing pending source', { skip: process.platform === 'win32' }, () => fixture(c => {
  rmSync(c.outputPath); symlinkSync(join(c.root, 'knowledge/notes/human.md'), c.outputPath);
  assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath)); assert.equal(existsSync(c.inbox), true);
}));

test('offline conversion module graph never imports a provider or connector', () => {
  const seen = new Set<string>();
  const visit = (path: string): void => {
    if (seen.has(path)) return; seen.add(path);
    assert.doesNotMatch(path, /\/(?:connectors|provider\.ts|engine\.ts)(?:\/|$)/u);
    const source = readFileSync(path, 'utf8');
    for (const match of source.matchAll(/(?:from\s+|import\s*)['"](\.[^'"]+)['"]/gu)) visit(resolve(path, '..', match[1]!.replace(/\.js$/u, '.ts')));
  };
  visit(resolve('src/download/conversion.ts'));
});

test('successful current conversion removes only its recorded superseded inbox revisions', () => {
  for (const interrupt of [false, true]) fixture(c => {
    const previousRevision = c.envelope.revision;
    const newer = { ...c.envelope.ticket, title: { state: 'available' as const, value: 'Latest title' } };
    const revision = hashTicket(newer);
    withDownloadLock(c.root, () => {
      writeEnvelope(c.root, { ...c.envelope, revision, ticket: newer });
      const state = readDownloadState(c.root, c.config);
      state.tickets[c.envelope.id] = { identity: newer.identity, revision, pending: true, superseded: [previousRevision] };
      writeDownloadState(c.root, state);
    });
    const currentContent = c.content.replace(previousRevision, revision);
    writeFileSync(c.outputPath, currentContent);
    c.receipt.items[0]!.revision = revision;
    c.receipt.items[0]!.outputs[0]!.sha256 = digest(currentContent);
    writeFileSync(c.receiptPath, JSON.stringify(c.receipt));
    // An unrelated immutable revision is not in the cleanup ledger and must remain.
    const unrelatedTicket = { ...newer, title: { state: 'available' as const, value: 'Untracked intermediate' } };
    const unrelatedRevision = hashTicket(unrelatedTicket);
    withDownloadLock(c.root, () => writeEnvelope(c.root, { ...c.envelope, revision: unrelatedRevision, ticket: unrelatedTicket }));
    if (interrupt) {
      assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath, { fault: point => { if (point === 'after-state') throw new Error('interrupted state'); } }), /interrupted state/u);
      assert.equal(existsSync(c.inbox), true);
      assert.equal(existsSync(inboxPath(c.root, c.envelope.id, revision)), true);
      assert.deepEqual(readDownloadState(c.root, c.config).tickets[c.envelope.id]!.superseded, [previousRevision]);
    }
    acknowledgeInbox(c.root, c.config, c.receiptPath);
    assert.equal(existsSync(c.inbox), false);
    assert.equal(existsSync(inboxPath(c.root, c.envelope.id, revision)), false);
    assert.equal(existsSync(inboxPath(c.root, c.envelope.id, unrelatedRevision)), true);
    assert.deepEqual(acknowledgeInbox(c.root, c.config, c.receiptPath), { acknowledged: 0, alreadyAcknowledged: 1 });
  });
});

test('corrupt superseded envelope blocks acknowledgment before any deletion', () => fixture(c => {
  const revision = 'f'.repeat(64);
  const state = readDownloadState(c.root, c.config); state.tickets[c.envelope.id]!.superseded = [revision];
  withDownloadLock(c.root, () => writeDownloadState(c.root, state));
  writeFileSync(inboxPath(c.root, c.envelope.id, revision), JSON.stringify(c.envelope));
  assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath), /superseded/u);
  assert.equal(existsSync(c.inbox), true);
  assert.equal(readDownloadState(c.root, c.config).tickets[c.envelope.id]!.pending, true);
}));


test('offline lock recovery requires an explicit request and a verifiably dead same-host owner', () => fixture(c => {
  const lock = join(c.root, '.contextory/download/state.lock');
  const metadata = { schemaVersion: 1, pid: 2147483647, hostname: hostname(), nonce: 'test-dead-lock' };
  writeFileSync(lock, JSON.stringify(metadata));
  assert.throws(() => listInbox(c.root, c.config));
  assert.equal(listInbox(c.root, c.config, 10, { recoverLocks: true }).items.length, 1);
  writeFileSync(lock, JSON.stringify({ ...metadata, pid: process.pid }));
  assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath, { recoverLocks: true }), /running/u);
  assert.equal(existsSync(c.inbox), true);
  writeFileSync(lock, JSON.stringify(metadata));
  assert.equal(acknowledgeInbox(c.root, c.config, c.receiptPath, { recoverLocks: true }).acknowledged, 1);
}));

test('interrupted acknowledgment permits fully revalidated replacement receipts after navigation changes', () => fixture(c => {
  assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath, { fault: point => { if (point === 'after-receipt') throw new Error('interrupted'); } }));
  const indexPath = join(c.root, 'knowledge/generated/index.md');
  const updated = `${readFileSync(indexPath, 'utf8')}\nUpdated navigation description.\n`;
  writeFileSync(indexPath, updated);
  assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath), /missing or changed/u);
  assert.equal(existsSync(c.inbox), true);
  const invalid = `${updated}\n[Missing](absent.md)\n`;
  writeFileSync(indexPath, invalid);
  c.receipt.items[0]!.outputs[1]!.sha256 = digest(invalid);
  writeFileSync(c.receiptPath, JSON.stringify(c.receipt));
  assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath), /unresolved local links/u);
  assert.equal(existsSync(c.inbox), true);
  writeFileSync(indexPath, updated);
  c.receipt.items[0]!.outputs[1]!.sha256 = digest(updated);
  writeFileSync(c.receiptPath, JSON.stringify(c.receipt));
  acknowledgeInbox(c.root, c.config, c.receiptPath);
  assert.equal(existsSync(c.inbox), false);
  writeFileSync(indexPath, `${updated}\nLater valid navigation.\n`);
  assert.deepEqual(acknowledgeInbox(c.root, c.config, c.receiptPath), { acknowledged: 0, alreadyAcknowledged: 1 });
}));


test('new download inherits cleanup ledger after interrupted acknowledgment of an intermediate revision', () => {
  for (const failure of ['after-state', 'after-primary-delete'] as const) fixture(c => {
    const revisionA = c.envelope.revision;
    const sourceB = { ...c.envelope.ticket, title: { state: 'available' as const, value: 'Revision B' } };
    const revisionB = hashTicket(sourceB);
    withDownloadLock(c.root, () => {
      writeEnvelope(c.root, { ...c.envelope, revision: revisionB, ticket: sourceB });
      const state = readDownloadState(c.root, c.config);
      state.tickets[c.envelope.id] = { identity: sourceB.identity, revision: revisionB, pending: true, superseded: [revisionA] };
      writeDownloadState(c.root, state);
    });
    const outputB = c.content.replace(revisionA, revisionB);
    writeFileSync(c.outputPath, outputB);
    c.receipt.items[0]!.revision = revisionB;
    c.receipt.items[0]!.outputs[0]!.sha256 = digest(outputB);
    writeFileSync(c.receiptPath, JSON.stringify(c.receipt));
    assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath, { fault: point => { if (point === failure) throw new Error('interrupted B'); } }), /interrupted B/u);
    assert.deepEqual(readDownloadState(c.root, c.config).tickets[c.envelope.id]!.superseded, [revisionA]);
    const sourceC = { ...c.envelope.ticket, title: { state: 'available' as const, value: 'Revision C' } };
    const revisionC = hashTicket(sourceC);
    withDownloadLock(c.root, () => {
      writeEnvelope(c.root, { ...c.envelope, revision: revisionC, ticket: sourceC });
      const state = readDownloadState(c.root, c.config);
      const prior = state.tickets[c.envelope.id]!;
      // Mirror downloader inheritance of the durable cleanup ledger and residual primary.
      const superseded = [...new Set([...(prior.superseded ?? []), ...(prior.pending || existsSync(inboxPath(c.root, c.envelope.id, prior.revision)) ? [prior.revision] : [])])];
      state.tickets[c.envelope.id] = { identity: sourceC.identity, revision: revisionC, pending: true, superseded };
      writeDownloadState(c.root, state);
    });
    assert.throws(() => acknowledgeInbox(c.root, c.config, c.receiptPath), /no longer current/u);
    const outputC = c.content.replace(revisionA, revisionC);
    writeFileSync(c.outputPath, outputC);
    c.receipt.items[0]!.revision = revisionC;
    c.receipt.items[0]!.outputs[0]!.sha256 = digest(outputC);
    writeFileSync(c.receiptPath, JSON.stringify(c.receipt));
    acknowledgeInbox(c.root, c.config, c.receiptPath);
    for (const revision of [revisionA, revisionB, revisionC]) assert.equal(existsSync(inboxPath(c.root, c.envelope.id, revision)), false);
    assert.equal(readDownloadState(c.root, c.config).tickets[c.envelope.id]!.superseded, undefined);
  });
});
