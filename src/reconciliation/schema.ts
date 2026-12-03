import { sourceIdentityKey } from '../core/model.js';
import type { SourceIdentity } from '../core/model.js';
import { hash, timestamp, validateDiscovery } from '../state/schema.js';
import type { Discovery } from '../state/index.js';

export class ReconciliationError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'ReconciliationError'; }
}
export type MissingEvidence = 'not-returned' | 'source-reported-missing' | 'source-reported-inaccessible' | 'scope-changed';
export interface MissingCandidate {
  readonly identity: SourceIdentity;
  readonly scopeKey: string;
  readonly firstMissingAt: string;
  readonly lastMissingAt: string;
  readonly observations: number;
  /** A missing candidate is never a deletion decision. */
  readonly evidence: MissingEvidence;
}
export interface Scan {
  readonly scanId: string;
  readonly scopeKey: string;
  readonly startedAt: string;
  readonly observations: readonly Discovery[];
  readonly consistent: boolean;
}
export interface ReconciliationState {
  readonly schemaVersion: 1;
  readonly active?: Scan;
  readonly lastAttempt?: { readonly scanId: string; readonly scopeKey: string; readonly startedAt: string; readonly finishedAt: string; readonly complete: boolean };
  readonly lastComplete?: { readonly scanId: string; readonly scopeKey: string; readonly at: string };
  readonly missing: readonly MissingCandidate[];
}
function fail(): never { throw new ReconciliationError('invalid-reconciliation', 'Reconciliation metadata is invalid or unsupported. Preserve the private file for inspection; nothing was reset.'); }
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) fail();
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some(key => !keys.includes(key))) fail();
  return result;
}
export function scanIdentifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(value)) fail();
  return value;
}
export function validateReconciliation(value: unknown): ReconciliationState {
  try {
    const root = object(value, ['schemaVersion', 'active', 'lastAttempt', 'lastComplete', 'missing']);
    if (root.schemaVersion !== 1 || !Array.isArray(root.missing)) fail();
    let active: Scan | undefined;
    if (root.active !== undefined) {
      const item = object(root.active, ['scanId', 'scopeKey', 'startedAt', 'observations', 'consistent']);
      if (!Array.isArray(item.observations) || typeof item.consistent !== 'boolean') fail();
      const observations = item.observations.map(validateDiscovery); const seen = new Set<string>();
      for (const observation of observations) { const key = sourceIdentityKey(observation.identity); if (seen.has(key)) fail(); seen.add(key); }
      active = { scanId: scanIdentifier(item.scanId), scopeKey: hash(item.scopeKey), startedAt: timestamp(item.startedAt), observations, consistent: item.consistent };
    }
    let lastAttempt: ReconciliationState['lastAttempt'];
    if (root.lastAttempt !== undefined) {
      const item = object(root.lastAttempt, ['scanId', 'scopeKey', 'startedAt', 'finishedAt', 'complete']);
      if (typeof item.complete !== 'boolean') fail();
      lastAttempt = { scanId: scanIdentifier(item.scanId), scopeKey: hash(item.scopeKey), startedAt: timestamp(item.startedAt), finishedAt: timestamp(item.finishedAt), complete: item.complete };
      if (Date.parse(lastAttempt.finishedAt) < Date.parse(lastAttempt.startedAt)) fail();
    }
    let lastComplete: ReconciliationState['lastComplete'];
    if (root.lastComplete !== undefined) {
      const item = object(root.lastComplete, ['scanId', 'scopeKey', 'at']);
      lastComplete = { scanId: scanIdentifier(item.scanId), scopeKey: hash(item.scopeKey), at: timestamp(item.at) };
    }
    const seen = new Set<string>();
    const missing = root.missing.map(raw => {
      const item = object(raw, ['identity', 'scopeKey', 'firstMissingAt', 'lastMissingAt', 'observations', 'evidence']);
      const identity = validateDiscovery({ identity: item.identity }).identity;
      const key = sourceIdentityKey(identity); if (seen.has(key)) fail(); seen.add(key);
      if (!Number.isSafeInteger(item.observations) || (item.observations as number) < 1 || !['not-returned', 'source-reported-missing', 'source-reported-inaccessible', 'scope-changed'].includes(item.evidence as string)) fail();
      const firstMissingAt = timestamp(item.firstMissingAt); const lastMissingAt = timestamp(item.lastMissingAt);
      if (Date.parse(lastMissingAt) < Date.parse(firstMissingAt)) fail();
      return { identity, scopeKey: hash(item.scopeKey), firstMissingAt, lastMissingAt, observations: item.observations as number, evidence: item.evidence as MissingEvidence };
    });
    return { schemaVersion: 1, ...(active ? { active } : {}), ...(lastAttempt ? { lastAttempt } : {}), ...(lastComplete ? { lastComplete } : {}), missing };
  } catch (error) { if (error instanceof ReconciliationError) throw error; return fail(); }
}
