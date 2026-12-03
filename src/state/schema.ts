import { sourceIdentityKey } from '../core/model.js';
import { isTimestamp } from '../core/evidence.js';
import type { SourceIdentity } from '../core/model.js';

export const STATE_SCHEMA_VERSION = 1;
export type ProcessingState = 'pending' | 'current' | 'changed' | 'failed';
export type FailureCode = 'retrieval-failed' | 'export-failed' | 'interrupted' | 'rate-limited' | 'access-denied' | 'safety-blocked' | 'unknown';
/** No source bodies, raw errors, API cursors, headers, or credentials are accepted. */
export interface Discovery {
  readonly identity: SourceIdentity;
  readonly sourceKey?: string;
  readonly sourceUpdatedAt?: string;
  readonly contentHash?: string;
}
export interface SuccessfulExport {
  readonly exportedAt: string;
  readonly sourceUpdatedAt?: string;
  readonly contentHash: string;
  readonly outputPath: string;
  readonly transactionId: string;
}
export interface RetryMetadata {
  readonly attempts: number;
  readonly lastAttemptAt?: string;
  readonly failure?: { readonly code: FailureCode; readonly retryable: boolean; readonly nextRetryAt?: string };
}
export interface StateRecord extends Discovery {
  readonly status: ProcessingState;
  readonly processing: 'ready' | 'in-progress';
  readonly discoveredAt: string;
  readonly lastSuccessful?: SuccessfulExport;
  readonly retry: RetryMetadata;
}
export interface SyncState {
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly records: readonly StateRecord[];
}
export class StateError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'StateError'; }
}
const fail = (): never => { throw new StateError('invalid-state', 'Sync state contains invalid or unsupported metadata. No source values were displayed.'); };
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) fail();
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some(key => !keys.includes(key))) fail();
  return result;
}
function text(value: unknown, max = 1024): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) fail();
  return value as string;
}
export function timestamp(value: unknown): string {
  const result = text(value, 64);
  if (!isTimestamp(result)) fail();
  return result;
}
export function hash(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) fail();
  return value as string;
}
export function outputPath(value: unknown): string {
  const result = text(value, 2048);
  if (result.includes('\\') || result.startsWith('/') || result.split('/').some(part => !part || part === '.' || part === '..' || /[<>:"|?*]/u.test(part) || /[. ]$/u.test(part) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(part) || ['.git', '.contextory'].includes(part.toLowerCase()))) fail();
  return result;
}
export function validateDiscovery(value: unknown): Discovery {
  const item = object(value, ['identity', 'sourceKey', 'sourceUpdatedAt', 'contentHash']);
  const identity = object(item.identity, ['connector', 'instance', 'immutableId']);
  return {
    identity: { connector: text(identity.connector, 255), instance: text(identity.instance, 1024), immutableId: text(identity.immutableId, 1024) },
    ...(item.sourceKey === undefined ? {} : { sourceKey: text(item.sourceKey, 255) }),
    ...(item.sourceUpdatedAt === undefined ? {} : { sourceUpdatedAt: timestamp(item.sourceUpdatedAt) }),
    ...(item.contentHash === undefined ? {} : { contentHash: hash(item.contentHash) }),
  };
}
export function validateFailure(value: unknown): NonNullable<RetryMetadata['failure']> {
  const item = object(value, ['code', 'retryable', 'nextRetryAt']);
  if (!['retrieval-failed', 'export-failed', 'interrupted', 'rate-limited', 'access-denied', 'safety-blocked', 'unknown'].includes(item.code as string) || typeof item.retryable !== 'boolean') fail();
  if (item.code === 'safety-blocked' && (item.retryable !== false || item.nextRetryAt !== undefined)) fail();
  return { code: item.code as FailureCode, retryable: item.retryable as boolean, ...(item.nextRetryAt === undefined ? {} : { nextRetryAt: timestamp(item.nextRetryAt) }) };
}
function successful(value: unknown): SuccessfulExport {
  const item = object(value, ['exportedAt', 'sourceUpdatedAt', 'contentHash', 'outputPath', 'transactionId']);
  const transactionId = text(item.transactionId, 128);
  if (!/^[A-Za-z0-9_-]+$/u.test(transactionId)) fail();
  return { exportedAt: timestamp(item.exportedAt), ...(item.sourceUpdatedAt === undefined ? {} : { sourceUpdatedAt: timestamp(item.sourceUpdatedAt) }), contentHash: hash(item.contentHash), outputPath: outputPath(item.outputPath), transactionId };
}
export function validateState(value: unknown): SyncState {
  const root = object(value, ['schemaVersion', 'revision', 'records']);
  if (root.schemaVersion !== STATE_SCHEMA_VERSION) throw new StateError('unsupported-schema', 'Unsupported sync-state schema. No reset or downgrade was performed.');
  if (!Number.isSafeInteger(root.revision) || (root.revision as number) < 0 || !Array.isArray(root.records)) fail();
  const seen = new Set<string>();
  const records = (root.records as unknown[]).map(raw => {
    const item = object(raw, ['identity', 'sourceKey', 'sourceUpdatedAt', 'contentHash', 'status', 'processing', 'discoveredAt', 'lastSuccessful', 'retry']);
    const discovery = validateDiscovery({ identity: item.identity, ...(item.sourceKey === undefined ? {} : { sourceKey: item.sourceKey }), ...(item.sourceUpdatedAt === undefined ? {} : { sourceUpdatedAt: item.sourceUpdatedAt }), ...(item.contentHash === undefined ? {} : { contentHash: item.contentHash }) });
    const key = sourceIdentityKey(discovery.identity);
    if (seen.has(key)) fail();
    seen.add(key);
    if (!['pending', 'current', 'changed', 'failed'].includes(item.status as string) || !['ready', 'in-progress'].includes(item.processing as string)) fail();
    const retry = object(item.retry, ['attempts', 'lastAttemptAt', 'failure']);
    if (!Number.isSafeInteger(retry.attempts) || (retry.attempts as number) < 0) fail();
    const lastSuccessful = item.lastSuccessful === undefined ? undefined : successful(item.lastSuccessful);
    if ((item.status === 'current' || item.status === 'changed') && !lastSuccessful) fail();
    if (item.status === 'pending' && lastSuccessful) fail();
    if (item.status === 'current' && (item.processing !== 'ready' || (discovery.contentHash !== undefined && discovery.contentHash !== lastSuccessful?.contentHash) || (discovery.sourceUpdatedAt !== undefined && discovery.sourceUpdatedAt !== lastSuccessful?.sourceUpdatedAt))) fail();
    if (item.status === 'failed' && retry.failure === undefined) fail();
    return {
      ...discovery, status: item.status as ProcessingState, processing: item.processing as StateRecord['processing'], discoveredAt: timestamp(item.discoveredAt),
      ...(lastSuccessful === undefined ? {} : { lastSuccessful }),
      retry: { attempts: retry.attempts as number, ...(retry.lastAttemptAt === undefined ? {} : { lastAttemptAt: timestamp(retry.lastAttemptAt) }), ...(retry.failure === undefined ? {} : { failure: validateFailure(retry.failure) }) },
    };
  });
  return { schemaVersion: STATE_SCHEMA_VERSION, revision: root.revision as number, records };
}
/** Version 0 is the documented early metadata-only fixture: rename entries to records. */
export function migrateState(value: unknown): SyncState {
  if (value !== null && typeof value === 'object' && (value as Record<string, unknown>).schemaVersion === 0) {
    const root = object(value, ['schemaVersion', 'revision', 'entries']);
    return validateState({ schemaVersion: 1, revision: root.revision, records: root.entries });
  }
  return validateState(value);
}
