/** Offline boundary: never import providers, connector factories, or credentials here. */
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError } from '../config/schema.js';
import type { DownloadConfig } from './config.js';
import { assertSafePath } from '../config/files.js';
import { canonicalJson } from '../core/evidence.js';
import { sourceIdentityKey } from '../core/model.js';
import { conceptPath, parseConcept, validateBundle } from '../export/okf.js';
import { assertOutputPath, assertSafeOutputContent } from '../output/policy.js';
import { durableReplace, exists, readPrivateFile, safeDirectory, syncDirectory } from '../state/files.js';
import { digest, inboxPath, readEnvelope, withDownloadLock, readDownloadState, writeDownloadState } from './store.js';
import type { DownloadEnvelope } from './store.js';

export interface ConversionOutput { readonly path: string; readonly sha256: string }
export interface ConversionItem { readonly id: string; readonly revision: string; readonly outputs: readonly ConversionOutput[] }
export interface ConversionReceipt { readonly schemaVersion: 1; readonly items: readonly ConversionItem[] }
export interface InboxListing { readonly schemaVersion: 1; readonly items: readonly DownloadEnvelope[]; readonly remaining: number }
export interface AcknowledgmentResult { readonly acknowledged: number; readonly alreadyAcknowledged: number }
export interface AcknowledgmentOptions { readonly recoverLocks?: boolean; readonly fault?: (point: 'after-receipt' | 'after-state' | 'after-primary-delete' | 'after-delete') => void }
const hashPattern = /^[a-f0-9]{64}$/u;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
function fail(message: string): never { throw new ConfigError(`Conversion acknowledgment: ${message}`); }
function parseReceipt(value: unknown): ConversionReceipt {
  if (!record(value) || Object.keys(value).some(key => !['schemaVersion', 'items'].includes(key)) || value.schemaVersion !== 1 || !Array.isArray(value.items) || !value.items.length || value.items.length > 10000) fail('expected a nonempty bounded version 1 receipt.');
  const seen = new Set<string>();
  for (const item of value.items) {
    if (!record(item) || Object.keys(item).some(key => !['id', 'revision', 'outputs'].includes(key)) || typeof item.id !== 'string' || !hashPattern.test(item.id) || typeof item.revision !== 'string' || !hashPattern.test(item.revision)
      || !Array.isArray(item.outputs) || !item.outputs.length) fail('invalid ticket identity, revision, or outputs.');
    const key = `${item.id}-${item.revision}`;
    if (seen.has(key)) fail('duplicate ticket revision.'); seen.add(key);
    const paths = new Set<string>();
    for (const output of item.outputs) {
      if (!record(output) || Object.keys(output).some(key => !['path', 'sha256'].includes(key)) || typeof output.path !== 'string' || !output.path.endsWith('.md') || typeof output.sha256 !== 'string' || !hashPattern.test(output.sha256)) fail('invalid output receipt.');
      assertOutputPath(output.path);
      if (paths.has(output.path)) fail('duplicate output path.'); paths.add(output.path);
    }
  }
  return value as unknown as ConversionReceipt;
}
const receiptPathFor = (root: string, item: ConversionItem): string => join(root, '.contextory/download/receipts', `${item.id}-${item.revision}.json`);

/** Limits are ticket counts, never source requests. Listing requires no credentials. */
export function listInbox(root: string, _config: DownloadConfig, limit = 10, options: { readonly recoverLocks?: boolean } = {}): InboxListing {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) fail('limit must be an integer from 1 to 10000.');
  return withDownloadLock(root, () => {
    const state = readDownloadState(root, _config);
    const entries = Object.entries(state.tickets).filter(([, ticket]) => ticket.pending).sort(([a], [b]) => a.localeCompare(b));
    const items = entries.slice(0, limit).map(([id, ticket]) => {
      const envelope = readEnvelope(inboxPath(root, id, ticket.revision));
      if (envelope.id !== id || envelope.revision !== ticket.revision) fail('inbox identity or revision does not match state.');
      return envelope;
    });
    return { schemaVersion: 1, items, remaining: Math.max(0, entries.length - limit) };
  }, options.recoverLocks);
}

function readBundle(directory: string): Record<string, string> {
  const bundle: Record<string, string> = {};
  const visit = (prefix: string): void => {
    const path = join(directory, prefix); assertSafePath(path, 'directory');
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      assertOutputPath(name);
      if (entry.isDirectory()) visit(name);
      else if (entry.name.endsWith('.md') && entry.name !== 'README.md') bundle[name] = readPrivateFile(join(directory, name));
      else assertSafePath(join(directory, name), 'file');
    }
  };
  visit(''); return bundle;
}

/** Persist verified receipt metadata before unlinking only the acknowledged revision. */
export function acknowledgeInbox(root: string, config: DownloadConfig, receiptPath: string, options: AcknowledgmentOptions = {}): AcknowledgmentResult {
  const receipt = parseReceipt(JSON.parse(readPrivateFile(resolve(root, receiptPath))) as unknown);
  return withDownloadLock(root, () => {
    const state = readDownloadState(root, config);
    const bundle = readBundle(join(root, config.output, 'generated'));
    const validation = validateBundle(bundle, { profile: true });
    let alreadyAcknowledged = 0;
    const work: Array<{ item: ConversionItem; pending: boolean; archived: boolean; superseded: string[] }> = [];
    for (const item of receipt.items) {
      const pendingPath = inboxPath(root, item.id, item.revision);
      const archivePath = receiptPathFor(root, item);
      const pending = exists(pendingPath); const archived = exists(archivePath);
      const ticketState = state.tickets[item.id];
      if (!ticketState || ticketState.revision !== item.revision) fail('ticket revision is no longer current; inbox retained.');
      const envelope = pending ? readEnvelope(pendingPath) : undefined;
      if (envelope && (envelope.id !== item.id || envelope.revision !== item.revision)) fail('inbox identity or revision does not match receipt.');
      let superseded = [...(ticketState.superseded ?? [])];
      if (archived) {
        const saved = JSON.parse(readPrivateFile(archivePath)) as { schemaVersion?: number; item?: ConversionItem; superseded?: unknown };
        if (saved.schemaVersion !== 1 || (saved.superseded !== undefined && (!Array.isArray(saved.superseded) || !saved.superseded.every(revision => typeof revision === 'string' && hashPattern.test(revision))))) fail('invalid saved superseded revision list.');
        const savedItem = parseReceipt({ schemaVersion: 1, items: [saved.item] }).items[0]!;
        if (savedItem.id !== item.id || savedItem.revision !== item.revision) fail('saved acknowledgment identity differs.');
        superseded = [...new Set([...superseded, ...((saved.superseded ?? []) as string[])])];
        if (!pending && canonicalJson(saved.item) !== canonicalJson(item)) fail('receipt differs from the saved acknowledgment.');
      } else if (!pending) fail('ticket revision is not in the inbox or receipt archive.');
      if (superseded.includes(item.revision)) fail('current revision cannot also be superseded.');
      for (const revision of superseded) {
        const path = inboxPath(root, item.id, revision);
        if (!exists(path)) continue;
        const previous = readEnvelope(path);
        if (previous.id !== item.id || previous.revision !== revision) fail('superseded inbox identity or revision does not match.');
      }
      if (!pending && !ticketState.pending && archived && superseded.every(revision => !exists(inboxPath(root, item.id, revision)))) {
        alreadyAcknowledged++;
        continue;
      }
      const requiredPath = conceptPath(ticketState.identity);
      if (!item.outputs.some(output => output.path === 'index.md')) fail('receipt must include the bundle navigation index.');
      if (!item.outputs.some(output => output.path === requiredPath)) fail('receipt must include the source ticket concept.');
      for (const output of item.outputs) {
        const content = bundle[output.path];
        if (content === undefined || digest(content) !== output.sha256) fail('output is missing or changed; inbox retained.');
        assertSafeOutputContent(content, output.path);
        if (validation.diagnostics.some(diagnostic => diagnostic.path === output.path)) fail('output has invalid OKF metadata or unresolved local links; inbox retained.');
      }
      const concept = parseConcept(bundle[requiredPath]!);
      const extension = concept.metadata.x_contextory as Record<string, unknown>;
      if (!record(extension) || !record(extension.identity) || sourceIdentityKey(extension.identity as unknown as DownloadEnvelope['ticket']['identity']) !== sourceIdentityKey(ticketState.identity)
        || extension.download_revision !== item.revision) fail('source identity or download revision does not match.');
      const sources = concept.metadata.sources as Array<{ resource: string }>;
      if (envelope && envelope.ticket.sourceUrls.length && !sources.some(source => envelope.ticket.sourceUrls.some(url => url.url === source.resource))) fail('source URL provenance is missing.');
      work.push({ item, pending, archived, superseded });
    }
    // Flush the exact verified output bytes before committing any acknowledgment.
    // A harness may have saved files without syncing them to durable storage.
    for (const output of work.flatMap(entry => entry.item.outputs)) {
      const path = join(root, config.output, 'generated', output.path);
      assertSafePath(path, 'file');
      // Windows FlushFileBuffers requires a write-capable handle even though
      // acknowledgment only reads and flushes these already-saved bytes.
      const descriptor = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = fstatSync(descriptor);
        if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024 * 1024 || digest(readFileSync(descriptor, 'utf8')) !== output.sha256) fail('output changed during validation.');
        fsyncSync(descriptor);
      } finally { closeSync(descriptor); }
      let directory = dirname(path);
      const generated = resolve(root, config.output, 'generated');
      while (true) {
        syncDirectory(directory);
        if (resolve(directory) === generated) break;
        directory = dirname(directory);
      }
    }
    // Validate the complete batch before changing any inbox file.
    let acknowledged = 0;
    for (const { item, pending, superseded } of work) {
      const archivePath = receiptPathFor(root, item);
      safeDirectory(join(root, '.contextory/download/receipts'));
      durableReplace(archivePath, `${JSON.stringify({ schemaVersion: 1, item, superseded }, null, 2)}\n`, 'backup');
      options.fault?.('after-receipt');
      // Keep the cleanup ledger durable until every unlink has succeeded.
      // A newer download must inherit it even after this revision is complete.
      state.tickets[item.id] = { ...state.tickets[item.id]!, pending: false, superseded };
      writeDownloadState(root, state);
      options.fault?.('after-state');
      if (pending) {
        const path = inboxPath(root, item.id, item.revision);
        // Re-read under the shared lock; never substitute a newer revision.
        const current = readEnvelope(path);
        if (current.id !== item.id || current.revision !== item.revision) fail('inbox revision changed.');
        unlinkSync(path); syncDirectory(join(root, '.contextory/download/inbox')); acknowledged++;
      } else alreadyAcknowledged++;
      options.fault?.('after-primary-delete');
      for (const revision of superseded) {
        const path = inboxPath(root, item.id, revision);
        if (!exists(path)) continue;
        const previous = readEnvelope(path);
        if (previous.id !== item.id || previous.revision !== revision) fail('superseded inbox revision changed.');
        unlinkSync(path); syncDirectory(join(root, '.contextory/download/inbox'));
      }
      options.fault?.('after-delete');
      delete state.tickets[item.id]!.superseded;
      writeDownloadState(root, state);
    }
    return { acknowledged, alreadyAcknowledged };
  }, options.recoverLocks);
}
