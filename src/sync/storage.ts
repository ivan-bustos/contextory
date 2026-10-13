import { createHash, randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { assertSafePath } from '../config/files.js';
import type { ContextoryConfig } from '../config/index.js';
import { contentHash, isTimestamp } from '../core/evidence.js';
import { sourceIdentityKey } from '../core/model.js';
import type { NormalizedTicket, SourceIdentity } from '../core/model.js';
import { assertNormalizedTicket } from '../core/validation.js';
import { normalizedRelevantContentHash } from '../core/relevant-content.js';
import { durableReplace, exists, readPrivateFile, safeDirectory, syncDirectory } from '../state/files.js';
import { StateError } from '../state/index.js';

export const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
export interface RunControl {
  readonly schemaVersion: 1;
  readonly binding: string;
  readonly scanId: string;
  readonly snapshotAt: string;
  readonly cursor: string | null;
  readonly checkpoint?: string;
  readonly forceFull: boolean;
  readonly discoveryComplete: boolean;
  readonly coverageComplete: boolean;
  readonly cursorHashes: readonly string[];
  readonly paused: boolean;
  readonly conflicts: number;
  readonly retryPolicy: { readonly maxAttempts: number; readonly delaySeconds: number };
  readonly staged: Readonly<Record<string, { readonly contentHash: string; readonly version: string }>>;
  readonly retries: Readonly<Record<string, { readonly version: string; readonly attempts: number }>>;
}
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (): never => { throw new StateError('sync-cache-invalid', 'Private sync data is invalid or unavailable. It was preserved; restore it before continuing. No source values were displayed.'); };
function parse(path: string): unknown { try { return JSON.parse(readPrivateFile(path)); } catch { return fail(); } }
export function controlPath(root: string): string { return join(root, '.contextory/state/sync-control.json'); }
export function pausePath(root: string): string { return join(root, '.contextory/state/pause-request.json'); }
export function sourceBinding(config: ContextoryConfig): string { return contentHash({ source: config.source, fields: config.fields }).value; }
export function newControl(config: ContextoryConfig, now: string, previous?: RunControl): RunControl {
  return { schemaVersion: 1, binding: sourceBinding(config), scanId: randomUUID(), snapshotAt: previous?.snapshotAt ?? now, cursor: null, ...(previous?.checkpoint === undefined ? {} : { checkpoint: previous.checkpoint }), forceFull: false, discoveryComplete: false, coverageComplete: true, cursorHashes: [], paused: false, conflicts: 0, retryPolicy: previous?.retryPolicy ?? { maxAttempts: 3, delaySeconds: 30 }, staged: previous?.staged ?? {}, retries: previous?.retries ?? {} };
}
export function readControl(root: string): RunControl | undefined {
  const path = controlPath(root); assertSafePath(path, 'file'); if (!exists(path)) return undefined;
  const value = parse(path);
  if (!object(value) || Object.keys(value).some(key => !['schemaVersion', 'binding', 'scanId', 'snapshotAt', 'cursor', 'checkpoint', 'forceFull', 'discoveryComplete', 'coverageComplete', 'cursorHashes', 'paused', 'conflicts', 'retryPolicy', 'staged', 'retries'].includes(key))
    || value.schemaVersion !== 1 || !hash(value.binding) || typeof value.scanId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/u.test(value.scanId) || !isTimestamp(value.snapshotAt)
    || (value.cursor !== null && (typeof value.cursor !== 'string' || !value.cursor || value.cursor.length > 3000000))
    || (value.checkpoint !== undefined && (typeof value.checkpoint !== 'string' || !value.checkpoint || value.checkpoint.length > 65536)) || typeof value.forceFull !== 'boolean'
    || typeof value.discoveryComplete !== 'boolean' || typeof value.coverageComplete !== 'boolean' || typeof value.paused !== 'boolean'
    || !Number.isSafeInteger(value.conflicts) || (value.conflicts as number) < 0 || !Array.isArray(value.cursorHashes) || !value.cursorHashes.every(hash) || !object(value.retries) || !object(value.staged) || !object(value.retryPolicy) || Object.keys(value.retryPolicy).length !== 2
    || !Number.isSafeInteger(value.retryPolicy.maxAttempts) || (value.retryPolicy.maxAttempts as number) < 1 || (value.retryPolicy.maxAttempts as number) > 100
    || !Number.isSafeInteger(value.retryPolicy.delaySeconds) || (value.retryPolicy.delaySeconds as number) < 0 || (value.retryPolicy.delaySeconds as number) > 86400) fail();
  for (const [key, retry] of Object.entries((value as Record<string, unknown>).retries as Record<string, unknown>)) {
    if (!hash(key) || !object(retry) || Object.keys(retry).some(name => !['version', 'attempts'].includes(name)) || !hash(retry.version) || !Number.isSafeInteger(retry.attempts) || (retry.attempts as number) < 0) fail();
  }
  for (const [key, staged] of Object.entries((value as Record<string, unknown>).staged as Record<string, unknown>)) {
    if (!hash(key) || !object(staged) || Object.keys(staged).length !== 2 || !hash(staged.contentHash) || !hash(staged.version)) fail();
  }
  return value as unknown as RunControl;
}
export function saveControl(root: string, value: RunControl): void {
  try { durableReplace(controlPath(root), `${JSON.stringify(value)}\n`, 'checkpoint'); }
  catch { throw new StateError('sync-control-write-failed', 'Private sync control could not be durably saved. Stop and reopen this run; no source values were displayed.'); }
}
export function pauseRequested(root: string): boolean {
  const path = pausePath(root); assertSafePath(path, 'file'); if (!exists(path)) return false;
  const value = parse(path); if (!object(value) || value.schemaVersion !== 1 || value.request !== 'pause' || Object.keys(value).length !== 2) fail(); return true;
}
export function writePause(root: string): void { durableReplace(pausePath(root), '{"schemaVersion":1,"request":"pause"}\n', 'checkpoint'); }
export function clearPause(root: string): void {
  if (!pauseRequested(root)) return;
  assertSafePath(pausePath(root), 'file'); unlinkSync(pausePath(root)); syncDirectory(join(root, '.contextory/state'));
}
/** Source bodies never enter the metadata-only checkpoint or progress output. */
export class SnapshotCache {
  private readonly directory: string;
  constructor(root: string) { this.directory = join(root, '.contextory/cache/snapshots'); assertSafePath(this.directory, 'directory'); }
  private path(identity: SourceIdentity, hashValue: string): string {
    if (!hash(hashValue)) fail(); return join(this.directory, `${digest(sourceIdentityKey(identity))}-${hashValue}.json`);
  }
  get(identity: SourceIdentity, hashValue: string): NormalizedTicket {
    const value = parse(this.path(identity, hashValue));
    if (!object(value) || Object.keys(value).length !== 2 || value.schemaVersion !== 1) fail();
    try { assertNormalizedTicket((value as Record<string, unknown>).ticket); } catch { fail(); }
    const ticket = (value as Record<string, unknown>).ticket as NormalizedTicket;
    if (sourceIdentityKey(ticket.identity) !== sourceIdentityKey(identity) || normalizedRelevantContentHash(ticket) !== hashValue) fail();
    return ticket;
  }
  has(identity: SourceIdentity, hashValue: string): boolean { const path = this.path(identity, hashValue); assertSafePath(path, 'file'); return exists(path); }
  put(ticket: NormalizedTicket): NormalizedTicket {
    const value = normalizedRelevantContentHash(ticket); const path = this.path(ticket.identity, value);
    // Reuse the first snapshot's observation timestamps when source-relevant content is equal.
    if (this.has(ticket.identity, value)) return this.get(ticket.identity, value);
    try { safeDirectory(this.directory); durableReplace(path, `${JSON.stringify({ schemaVersion: 1, ticket })}\n`, 'checkpoint'); }
    catch { throw new StateError('sync-cache-write-failed', 'The private source cache could not be durably saved. Stop and reopen this run; successful output was not acknowledged.'); }
    return ticket;
  }
}
