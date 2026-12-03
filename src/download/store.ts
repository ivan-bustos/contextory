import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { assertSafePath } from '../config/files.js';
import { assertNormalizedTicket } from '../core/validation.js';
import { canonicalJson, isTimestamp } from '../core/evidence.js';
import { sourceIdentityKey } from '../core/model.js';
import type { NormalizedTicket, SourceIdentity } from '../core/model.js';
import { StateError, validateDiscovery } from '../state/schema.js';
import type { Discovery } from '../state/schema.js';
import { durableReplace, exists, readPrivateFile, removeAbandonedLock, RunLock, safeDirectory, syncDirectory } from '../state/files.js';
import { downloadBinding } from './config.js';
import type { DownloadConfig } from './config.js';
import { assertDownloadSchema } from '../schema/validation.js';

export interface DownloadEnvelope {
  schemaVersion: 2;
  id: string;
  revision: string;
  downloadedAt: string;
  conversion: { status: 'awaiting-conversion' | 'converted'; reason: 'new' | 'updated' };
  ticket: NormalizedTicket;
}
export interface DownloadRecord {
  identity: SourceIdentity;
  revision: string;
  downloadedAt: string;
  readStartedAt: string;
  sourceUpdatedAt?: string;
  fingerprint: string;
}
export interface DownloadScan {
  /** Kept across start resets until fresh discovery finds them or reaches its end. */
  previousPending?: Discovery[];
  cursor?: string;
  candidateCheckpoint?: string;
  done: boolean;
  coverage: boolean;
  pending: Discovery[];
  seen: string[];
  cursors: string[];
}
export interface DownloadState {
  schemaVersion: 2;
  binding: string;
  initializedAt: string;
  checkpoint?: string;
  scan?: DownloadScan;
  tickets: Record<string, DownloadRecord>;
  /** Durable intent disambiguates an interrupted replace from a user-edited file. */
  write?: { id: string; record: DownloadRecord };
}
export const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export const ticketId = (identity: SourceIdentity): string => digest(sourceIdentityKey(identity));
/** Separate private namespace: previous files are never migrated, removed, or adopted. */
export const downloadDirectory = (root: string): string => join(root, '.contextory', 'download-v2');
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const utc = (value: unknown): value is string => isTimestamp(value) && new Date(value).toISOString() === value;
const fail = (): never => { throw new StateError('invalid-download-state', 'Download state or JSON is missing, changed, unsafe, or differs from this configuration. No files were reset.'); };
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
export function ticketPath(root: string, config: DownloadConfig, id: string): string {
  if (!hash(id)) return fail();
  return join(root, config.downloadDirectory, `${id}.json`);
}
export function hasDownloadState(root: string): boolean {
  const path = join(downloadDirectory(root), 'state.json');
  assertSafePath(path, 'file');
  return exists(path);
}
export function readEnvelope(path: string): DownloadEnvelope {
  try {
    const item = object(JSON.parse(readPrivateFile(path)), ['schemaVersion', 'id', 'revision', 'downloadedAt', 'conversion', 'ticket']);
    assertDownloadSchema(item);
    const conversion = object(item.conversion, ['status', 'reason']);
    if (item.schemaVersion !== 2 || !hash(item.id) || !hash(item.revision) || !utc(item.downloadedAt)
      || !['awaiting-conversion', 'converted'].includes(String(conversion.status)) || !['new', 'updated'].includes(String(conversion.reason))) return fail();
    assertNormalizedTicket(item.ticket);
    if (ticketId(item.ticket.identity) !== item.id || hashTicket(item.ticket) !== item.revision) return fail();
    return item as unknown as DownloadEnvelope;
  } catch { return fail(); }
}
/** Only conversion.status may be changed by the external conversion consumer. */
export function envelopeFingerprint(envelope: DownloadEnvelope): string {
  return digest(canonicalJson({ ...envelope, conversion: { reason: envelope.conversion.reason } }));
}
/** Exact retained conversion source, private and revision-addressed; never a queue item. */
export function convertedSourcePath(root: string, id: string, fingerprint: string): string {
  if (!hash(id) || !hash(fingerprint)) return fail();
  return join(downloadDirectory(root), 'converted', `${id}-${fingerprint}.json`);
}
export function readTrackedEnvelope(root: string, config: DownloadConfig, id: string, record: DownloadRecord): DownloadEnvelope {
  const path = ticketPath(root, config, id);
  const archived = !exists(path);
  const envelope = readEnvelope(archived ? convertedSourcePath(root, id, record.fingerprint) : path);
  if (archived && envelope.conversion.status !== 'converted') return fail();
  if (envelope.id !== id || envelope.revision !== record.revision || envelope.downloadedAt !== record.downloadedAt
    || envelopeFingerprint(envelope) !== record.fingerprint) return fail();
  return envelope;
}
export function readDownloadState(root: string, config: DownloadConfig): DownloadState {
  try {
    const value = object(JSON.parse(readPrivateFile(join(downloadDirectory(root), 'state.json'))), ['schemaVersion', 'binding', 'initializedAt', 'checkpoint', 'scan', 'tickets', 'write']);
    if (value.schemaVersion !== 2 || value.binding !== downloadBinding(config) || !utc(value.initializedAt)
      || (value.checkpoint !== undefined && !token(value.checkpoint))) return fail();
    const validateRecord = (id: string, raw: unknown): void => {
      const entry = object(raw, ['identity', 'revision', 'downloadedAt', 'readStartedAt', 'sourceUpdatedAt', 'fingerprint']);
      const identity = validateDiscovery({ identity: entry.identity }).identity;
      if (!hash(id) || ticketId(identity) !== id || !hash(entry.revision) || !hash(entry.fingerprint)
        || !utc(entry.downloadedAt) || !utc(entry.readStartedAt) || entry.sourceUpdatedAt !== undefined && !isTimestamp(entry.sourceUpdatedAt)
        || identity.connector !== config.provider.name || identity.instance !== config.provider.instance) return fail();
    };
    for (const [id, raw] of Object.entries(object(value.tickets))) validateRecord(id, raw);
    if (value.scan !== undefined) {
      const scan = object(value.scan, ['previousPending', 'cursor', 'candidateCheckpoint', 'done', 'coverage', 'pending', 'seen', 'cursors']);
      if (typeof scan.done !== 'boolean' || typeof scan.coverage !== 'boolean' || !Array.isArray(scan.pending)
        || !Array.isArray(scan.seen) || !scan.seen.every(hash) || !Array.isArray(scan.cursors) || !scan.cursors.every(hash)
        || scan.previousPending !== undefined && (!Array.isArray(scan.previousPending) || scan.done)
        || (scan.cursor !== undefined && !token(scan.cursor)) || (scan.candidateCheckpoint !== undefined && !token(scan.candidateCheckpoint))) return fail();
      if (new Set(scan.seen).size !== scan.seen.length || new Set(scan.cursors).size !== scan.cursors.length) return fail();
      const pendingIds = new Set<string>();
      for (const pending of scan.pending) {
        const item = validateDiscovery(pending); const id = ticketId(item.identity);
        if (item.identity.connector !== config.provider.name || item.identity.instance !== config.provider.instance || pendingIds.has(id) || !scan.seen.includes(id)) return fail();
        pendingIds.add(id);
      }
      for (const previous of (scan.previousPending ?? []) as unknown[]) {
        const item = validateDiscovery(previous); const id = ticketId(item.identity);
        if (item.identity.connector !== config.provider.name || item.identity.instance !== config.provider.instance || pendingIds.has(id) || scan.seen.includes(id)) return fail();
        pendingIds.add(id);
      }
    }
    if (value.write !== undefined) {
      const write = object(value.write, ['id', 'record']);
      if (!hash(write.id)) return fail();
      validateRecord(write.id, write.record);
      const state = value as unknown as DownloadState;
      if (!state.scan?.pending.some(item => ticketId(item.identity) === write.id)) return fail();
    }
    return value as unknown as DownloadState;
  } catch { return fail(); }
}
export function writeDownloadState(root: string, state: DownloadState): void {
  durableReplace(join(downloadDirectory(root), 'state.json'), `${canonicalJson(state)}\n`, 'checkpoint');
}
function finishWrite(state: DownloadState): void {
  const write = state.write!;
  state.tickets[write.id] = write.record;
  state.scan!.pending = state.scan!.pending.filter(item => ticketId(item.identity) !== write.id);
  delete state.write;
}
/** Replay only the exact journaled file, or retry a replace that never happened. Must hold the state lock. */
export function recoverDownloadWrite(root: string, config: DownloadConfig, state: DownloadState): boolean {
  if (!state.write) return false;
  const { id, record } = state.write; const prior = state.tickets[id];
  const path = ticketPath(root, config, id);
  if (exists(path)) {
    const envelope = readEnvelope(path);
    if (envelopeFingerprint(envelope) === record.fingerprint) {
      // A prior rename may have succeeded while its directory fsync failed.
      syncDirectory(dirname(path));
      finishWrite(state); writeDownloadState(root, state); return true;
    }
    if (!prior) return fail();
    readTrackedEnvelope(root, config, id, prior);
  } else if (prior) readTrackedEnvelope(root, config, id, prior);
  delete state.write; writeDownloadState(root, state);
  return false;
}
/** Journal, durable replace, then checkpoint. Never overwrite an untracked or edited file. Must hold the state lock. */
export function persistDownloadedEnvelope(root: string, config: DownloadConfig, state: DownloadState, envelope: DownloadEnvelope,
  readStartedAt: string, sourceUpdatedAt?: string): void {
  // Reject the exact envelope before creating a journal or touching an existing file.
  assertDownloadSchema(envelope);
  if (state.write || !state.scan?.pending.some(item => ticketId(item.identity) === envelope.id)) return fail();
  const prior = state.tickets[envelope.id]; const path = ticketPath(root, config, envelope.id);
  const verifyPrior = (): void => {
    if (prior) readTrackedEnvelope(root, config, envelope.id, prior);
    else if (exists(path)) fail();
  };
  verifyPrior();
  state.write = { id: envelope.id, record: { identity: envelope.ticket.identity, revision: envelope.revision,
    downloadedAt: envelope.downloadedAt, readStartedAt, fingerprint: envelopeFingerprint(envelope),
    ...(sourceUpdatedAt === undefined ? {} : { sourceUpdatedAt }) } };
  writeDownloadState(root, state);
  durableReplace(path, `${canonicalJson(envelope)}\n`, 'checkpoint', point => { if (point === 'before-rename') verifyPrior(); });
  finishWrite(state); writeDownloadState(root, state);
}
/** Short cross-process transaction lock. Offline conversion must not overlap a download run. */
export function withDownloadLock<T>(root: string, action: () => T, recoverLocks = true): T {
  const directory = downloadDirectory(root); safeDirectory(directory);
  const path = join(directory, 'state.lock');
  if (recoverLocks) removeAbandonedLock(path);
  const lock = new RunLock(path);
  try { return action(); } finally { lock.close(); }
}
