import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { assertNormalizedTicket } from '../core/validation.js';
import { canonicalJson, isTimestamp } from '../core/evidence.js';
import { sourceIdentityKey } from '../core/model.js';
import type { NormalizedTicket, SourceIdentity } from '../core/model.js';
import { StateError, validateDiscovery } from '../state/schema.js';
import type { Discovery } from '../state/schema.js';
import { durableReplace, exists, readPrivateFile, removeAbandonedLock, RunLock, safeDirectory } from '../state/files.js';
import { downloadBinding } from './config.js';
import type { DownloadConfig } from './config.js';

export interface DownloadEnvelope { schemaVersion: 1; id: string; revision: string; ticket: NormalizedTicket }
export interface DownloadRecord { identity: SourceIdentity; revision: string; pending: boolean; superseded?: string[] }
export interface DownloadScan {
  cursor?: string;
  candidateCheckpoint?: string;
  done: boolean;
  coverage: boolean;
  pending: Discovery[];
  seen: string[];
  cursors: string[];
}
export interface DownloadState {
  schemaVersion: 1;
  binding: string;
  initializedAt: string;
  checkpoint?: string;
  scan?: DownloadScan;
  tickets: Record<string, DownloadRecord>;
}
export const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export const ticketId = (identity: SourceIdentity): string => digest(sourceIdentityKey(identity));
export const downloadDirectory = (root: string): string => join(root, '.contextory', 'download');
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const fail = (): never => { throw new StateError('invalid-download-state', 'Download state is invalid or differs from this configuration. No state was reset.'); };
function object(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return fail();
  if (keys && Object.keys(value).some(key => !keys.includes(key))) return fail();
  return value as Record<string, unknown>;
}
function token(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 3_000_000 && !/[\u0000-\u001f\u007f]/u.test(value); }
/** Observation time is transport metadata; source updates and every source field remain significant. */
export function hashTicket(ticket: NormalizedTicket): string {
  assertNormalizedTicket(ticket);
  const omitObservation = (value: unknown): unknown => Array.isArray(value) ? value.map(omitObservation)
    : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => !['observedAt', 'contentHash'].includes(key)).map(([key, child]) => [key, omitObservation(child)])) : value;
  return digest(canonicalJson(omitObservation(ticket)));
}
export function inboxPath(root: string, id: string, revision: string): string {
  if (!hash(id) || !hash(revision)) return fail();
  return join(downloadDirectory(root), 'inbox', `${id}-${revision}.json`);
}
export function readEnvelope(path: string): DownloadEnvelope {
  try {
    const item = object(JSON.parse(readPrivateFile(path)), ['schemaVersion', 'id', 'revision', 'ticket']);
    if (item.schemaVersion !== 1 || !hash(item.id) || !hash(item.revision)) return fail();
    assertNormalizedTicket(item.ticket);
    if (ticketId(item.ticket.identity) !== item.id || hashTicket(item.ticket) !== item.revision) return fail();
    return item as unknown as DownloadEnvelope;
  } catch { return fail(); }
}
export function writeEnvelope(root: string, envelope: DownloadEnvelope): void {
  const path = inboxPath(root, envelope.id, envelope.revision);
  if (exists(path)) {
    const existing = readEnvelope(path);
    if (existing.id !== envelope.id || existing.revision !== envelope.revision) return fail();
    return;
  }
  durableReplace(path, `${canonicalJson(envelope)}\n`, 'checkpoint');
}
export function readDownloadState(root: string, config: DownloadConfig): DownloadState {
  try {
    const value = object(JSON.parse(readPrivateFile(join(downloadDirectory(root), 'state.json'))), ['schemaVersion', 'binding', 'initializedAt', 'checkpoint', 'scan', 'tickets']);
    if (value.schemaVersion !== 1 || value.binding !== downloadBinding(config) || !isTimestamp(value.initializedAt)
      || (value.checkpoint !== undefined && !token(value.checkpoint))) return fail();
    const tickets = object(value.tickets);
    for (const [id, raw] of Object.entries(tickets)) {
      const entry = object(raw, ['identity', 'revision', 'pending', 'superseded']);
      const identity = validateDiscovery({ identity: entry.identity }).identity;
      if (!hash(id) || ticketId(identity) !== id || !hash(entry.revision) || typeof entry.pending !== 'boolean'
        || identity.connector !== config.provider.name || identity.instance !== config.provider.instance
        || entry.superseded !== undefined && (!Array.isArray(entry.superseded) || !entry.superseded.every(hash)
          || new Set(entry.superseded).size !== entry.superseded.length || entry.superseded.includes(entry.revision))) return fail();
    }
    if (value.scan !== undefined) {
      const scan = object(value.scan, ['cursor', 'candidateCheckpoint', 'done', 'coverage', 'pending', 'seen', 'cursors']);
      if (typeof scan.done !== 'boolean' || typeof scan.coverage !== 'boolean' || !Array.isArray(scan.pending)
        || !Array.isArray(scan.seen) || !scan.seen.every(hash) || !Array.isArray(scan.cursors) || !scan.cursors.every(hash)
        || (scan.cursor !== undefined && !token(scan.cursor)) || (scan.candidateCheckpoint !== undefined && !token(scan.candidateCheckpoint))) return fail();
      if (new Set(scan.seen).size !== scan.seen.length || new Set(scan.cursors).size !== scan.cursors.length) return fail();
      const pendingIds = new Set<string>();
      for (const pending of scan.pending) {
        const item = validateDiscovery(pending); const id = ticketId(item.identity);
        if (item.identity.connector !== config.provider.name || item.identity.instance !== config.provider.instance || pendingIds.has(id) || !scan.seen.includes(id)) return fail();
        pendingIds.add(id);
      }
    }
    return value as unknown as DownloadState;
  } catch { return fail(); }
}
export function writeDownloadState(root: string, state: DownloadState): void {
  durableReplace(join(downloadDirectory(root), 'state.json'), `${canonicalJson(state)}\n`, 'checkpoint');
}
/** Short cross-process transaction lock shared by downloads and offline acknowledgment. */
export function withDownloadLock<T>(root: string, action: () => T, recoverLocks = false): T {
  const directory = downloadDirectory(root); safeDirectory(directory);
  const path = join(directory, 'state.lock');
  if (recoverLocks) removeAbandonedLock(path);
  const lock = new RunLock(path);
  try { return action(); } finally { lock.close(); }
}
