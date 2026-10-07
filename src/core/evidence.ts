import { createHash } from 'node:crypto';
import { assertSourceIdentity } from './model.js';
import type { ContentHash, Evidence, EvidenceSubject, Field, SourceUrl } from './model.js';

/** Deterministic JSON: sorted object keys; array order and all text are significant. */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(item: unknown): string {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item);
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item);
    if (typeof item !== 'object' || item === null || ancestors.has(item)) throw new Error('Evidence must be finite, acyclic JSON data.');
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) throw new Error('Evidence must use plain JSON objects.');
    if (Object.getOwnPropertySymbols(item).length) throw new Error('Evidence cannot contain symbol keys.');
    ancestors.add(item);
    let result: string;
    if (Array.isArray(item)) {
      if (Object.keys(item).length !== item.length) throw new Error('Evidence arrays must not be sparse or have additional properties.');
      result = `[${Array.from(item, encode).join(',')}]`;
    } else {
      result = `{${Object.keys(item).sort().map(key => `${JSON.stringify(key)}:${encode((item as Record<string, unknown>)[key])}`).join(',')}}`;
    }
    ancestors.delete(item);
    return result;
  }
  return encode(value);
}

export function contentHash(value: unknown): ContentHash {
  return { algorithm: 'sha256', normalization: 'canonical-json-v1', value: createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex') };
}

export function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!parts || Number(parts[2]) > 23 || Number(parts[3]) > 59 || Number(parts[4]) > 59 || Number(parts[5] ?? 0) > 23 || Number(parts[6] ?? 0) > 59) return false;
  const date = new Date(`${parts[1]}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === parts[1] && Number.isFinite(Date.parse(value));
}

export function createEvidence(input: {
  readonly subject: EvidenceSubject;
  readonly sourceVersion: Field<string>;
  readonly content: unknown;
  readonly observedAt: string;
  readonly sourceUrls: readonly SourceUrl[];
}): Evidence {
  assertSourceIdentity(input.subject.identity);
  if (input.subject.kind !== 'ticket' && !input.subject.immutableId.trim()) throw new Error('Evidence component requires its immutable source ID.');
  if (!isTimestamp(input.observedAt)) throw new Error('Evidence observedAt must be an ISO 8601 datetime with an explicit offset.');
  // Clone the reference so future adapter mutations cannot rewrite old decisions.
  return structuredClone({
    subject: input.subject, sourceVersion: input.sourceVersion,
    contentHash: contentHash(input.content), observedAt: input.observedAt, sourceUrls: input.sourceUrls,
  });
}
