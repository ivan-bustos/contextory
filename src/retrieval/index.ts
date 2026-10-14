import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { canonicalJson } from '../core/evidence.js';
import { assertSourceIdentity } from '../core/model.js';
import type { SourceIdentity } from '../core/model.js';
import { conceptPath } from '../export/okf.js';
import type { PortablePack } from './archive.js';

export { loadPortablePack } from './files.js';
export { parsePortablePack, addPortableArchive } from './archive.js';
export type { PortablePack } from './archive.js';

export class RetrievalError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'RetrievalError'; }
}
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const hash = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const clone = (value: unknown): unknown => {
  const result: unknown = value === undefined ? null : JSON.parse(canonicalJson(value));
  const pending = [result];
  while (pending.length) { const item = pending.pop(); if (typeof item !== 'object' || item === null) continue; for (const child of Object.values(item)) pending.push(child); Object.freeze(item); }
  return result;
};
const tokens = (value: string): string[] => [...new Set(value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
function bound(value: number | undefined, fallback: number, max: number, name: string, min = 1): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) throw new RetrievalError('invalid-limit', `${name} requires an integer from ${min} to ${max}.`);
  return result;
}
interface Node { type: string; depth?: number; value?: string; children?: Node[]; position?: { start: { offset?: number }; end: { offset?: number } } }
const parser = unified().use(remarkParse).use(remarkGfm);

export interface EvidenceReference {
  readonly schemaVersion: 1;
  readonly documentPath: string;
  readonly documentDigest: string;
  readonly passageId: string;
  readonly passageDigest: string;
  /** UTF-8 byte offsets into the exact archived exported Markdown, end-exclusive. */
  readonly startByte: number;
  readonly endByte: number;
}
export interface EvidencePassage {
  readonly reference: EvidenceReference;
  readonly text: string;
  readonly section: string;
  readonly sectionBoundaries: 'explicit-export-spans' | 'unknown';
  readonly identity: SourceIdentity;
  readonly sourceUrls: readonly string[];
  readonly sourceEvidence: unknown;
  readonly relationships: unknown;
  readonly sourceVersion: unknown;
  readonly sourceContentHash: unknown;
  readonly commentId: string | null;
  readonly context: { readonly project: unknown; readonly release: unknown; readonly vendor: unknown };
  readonly exportVersion: unknown;
  readonly profile: string;
  readonly coverage: unknown;
  readonly fieldStates: unknown;
  readonly membership: 'current' | 'historical';
  readonly localFreshness: 'current-snapshot' | 'stale-version' | 'historical-scope-unknown';
  readonly remoteFreshness: 'unknown';
  readonly remoteScope: 'unknown';
  readonly permissions: 'unknown';
  readonly verification: 'not-assessed';
}
export interface EvidenceIndex {
  readonly schemaVersion: 1;
  readonly snapshotId: string;
  readonly passages: readonly EvidencePassage[];
  readonly currentPaths: readonly string[];
  readonly graph: Readonly<Record<string, readonly string[]>>;
  readonly diagnostics: PortablePack['diagnostics'];
}
/** Derived entirely from validated portable bytes. Deleting an index never deletes evidence. */
export function buildEvidenceIndex(pack: PortablePack, limits: { maxPassages?: number; maxPassageBytes?: number } = {}): EvidenceIndex {
  const maxPassages = bound(limits.maxPassages, 100000, 100000, 'maxPassages');
  const maxPassageBytes = bound(limits.maxPassageBytes, 65536, 1024 * 1024, 'maxPassageBytes');
  const declared = new Map(pack.manifest.current.filter(item => item.archivePath !== undefined).map(item => [item.path, item.digest]));
  const current = new Map(pack.concepts.filter(item => item.membership === 'current').map(item => [item.path, item.digest]));
  const graph = new Map<string, Set<string>>([...current.keys()].map(path => [path, new Set<string>()]));
  const passages: EvidencePassage[] = [];
  for (const document of [...pack.concepts].sort((a, b) => compare(`${a.path}:${a.digest}`, `${b.path}:${b.digest}`))) {
    const extension = document.concept.metadata.x_contextory as Record<string, unknown>;
    const evidence = object(extension.evidence) ? extension.evidence : {};
    const vendor = object(extension.vendor) ? extension.vendor : {};
    const sourceUrls = Array.isArray(evidence.sourceUrls) ? evidence.sourceUrls.flatMap(item => object(item) && typeof item.url === 'string' ? [item.url] : []) : [];
    if (typeof document.concept.metadata.resource === 'string') sourceUrls.push(document.concept.metadata.resource);
    const relations = Array.isArray(extension.relations) ? extension.relations : [];
    // Metadata is immutable and shared once per archived document, not copied once
    // per paragraph. Otherwise a bounded file could cause quadratic index memory.
    const provenance = {
      identity: Object.freeze({ ...document.identity }), sourceUrls: Object.freeze([...new Set(sourceUrls)].sort(compare)), sourceEvidence: clone(extension.evidence), relationships: clone(extension.relations),
      sourceVersion: clone(evidence.sourceVersion), sourceContentHash: clone(evidence.contentHash), commentId: typeof extension.source_comment_id === 'string' ? extension.source_comment_id : null,
      context: Object.freeze({ project: clone(vendor.project), release: clone(vendor.fixVersions ?? vendor.release ?? vendor.releases), vendor: clone(extension.vendor) }),
      exportVersion: clone(document.concept.metadata.generated), profile: String(extension.profile), coverage: clone(extension.coverage),
      fieldStates: clone(extension.fields ?? { body_state: extension.body_state ?? 'unknown' }),
    };

    if (document.membership === 'current') for (const relation of relations) {
      if (!object(relation) || (relation.resolution !== undefined && relation.resolution !== 'local')) continue;
      let target: string | undefined;
      if (object(relation.target_identity)) {
        try { assertSourceIdentity(relation.target_identity); target = conceptPath(relation.target_identity); } catch { /* Key-only references never become identities. */ }
      }
      if (target === undefined && typeof relation.target === 'string') {
        const path = relation.target.split(/[?#]/u, 1)[0]!;
        target = posix.normalize(path.startsWith('/') ? path.slice(1) : posix.join(posix.dirname(document.path), path));
      }
      if (target && current.has(target)) { graph.get(document.path)!.add(target); graph.get(target)!.add(document.path); }
    }
    const body = document.concept.body; const bodyBytes = Buffer.from(body, 'utf8');
    const bodyOffset = Buffer.byteLength(document.content.slice(0, document.content.length - body.length));
    const explicit = extension.passage_sections !== undefined;
    const supplied = extension.passage_sections ?? [{ section: 'Exported content', startByte: 0, endByte: bodyBytes.length }];
    if (!Array.isArray(supplied) || supplied.length > 1000) throw new RetrievalError('invalid-sections', 'Exported passage section boundaries are malformed or exceed their bound.');
    let previousEnd = 0;
    for (const range of supplied) {
      if (!object(range) || typeof range.section !== 'string' || !range.section || range.section.length > 256
        || !Number.isSafeInteger(range.startByte) || !Number.isSafeInteger(range.endByte)
        || (range.startByte as number) < previousEnd || (range.endByte as number) < (range.startByte as number) || (range.endByte as number) > bodyBytes.length)
        throw new RetrievalError('invalid-sections', 'Exported passage section boundaries are invalid or overlap.');
      const section = range.section; const startRange = range.startByte as number; const endRange = range.endByte as number;
      previousEnd = endRange; const sectionBytes = bodyBytes.subarray(startRange, endRange); const sectionBody = sectionBytes.toString('utf8');
      if (!Buffer.from(sectionBody, 'utf8').equals(sectionBytes)) throw new RetrievalError('invalid-sections', 'A passage section does not follow valid UTF-8 byte boundaries.');
      const tree = parser.parse(sectionBody) as Node;
      let previousOffset = 0; let consumedBytes = 0;
      for (const node of tree.children ?? []) {
        const start = node.position?.start.offset; const end = node.position?.end.offset;
        if (start === undefined || end === undefined || end <= start) continue;
        const content = sectionBody.slice(start, end);
        if (Buffer.byteLength(content) > maxPassageBytes) throw new RetrievalError('passage-capacity', 'An evidence passage exceeds the selected byte bound; no partial index was accepted.');
        if (passages.length >= maxPassages) throw new RetrievalError('passage-capacity', 'The evidence pack exceeds the selected passage count; no partial index was accepted.');
        if (start < previousOffset) throw new RetrievalError('invalid-sections', 'Parsed source passages overlap unexpectedly.');
        consumedBytes += Buffer.byteLength(sectionBody.slice(previousOffset, start));
        const startByte = bodyOffset + startRange + consumedBytes;
        const contentBytes = Buffer.byteLength(content); const endByte = startByte + contentBytes; const passageDigest = hash(content);
        consumedBytes += contentBytes; previousOffset = end;
        const passageId = hash(canonicalJson([document.path, document.digest, startByte, endByte, passageDigest]));
        const activeDigest = declared.get(document.path);
        passages.push({ reference: { schemaVersion: 1, documentPath: document.path, documentDigest: document.digest, passageId, passageDigest, startByte, endByte }, text: content, section, sectionBoundaries: explicit ? 'explicit-export-spans' : 'unknown',
          ...provenance, membership: document.membership,
          localFreshness: document.membership === 'current' ? 'current-snapshot' : activeDigest !== undefined ? 'stale-version' : 'historical-scope-unknown',
          remoteFreshness: 'unknown', remoteScope: 'unknown', permissions: 'unknown', verification: 'not-assessed' });
      }
    }
  }
  return { schemaVersion: 1, snapshotId: pack.manifest.snapshotId, passages,
    currentPaths: [...current.keys()].sort(compare), graph: Object.fromEntries([...graph.entries()].sort(([a], [b]) => compare(a, b)).map(([path, targets]) => [path, [...targets].sort(compare)])), diagnostics: pack.diagnostics };
}
export interface RetrievalQuery {
  readonly text?: string;
  readonly from?: SourceIdentity;
  readonly includeHistory?: boolean;
  readonly connector?: string;
  readonly instance?: string;
  readonly projectId?: string;
  readonly limit?: number;
  readonly maxDepth?: number;
  readonly maxVisited?: number;
  readonly maxResultBytes?: number;
}
export interface RetrievalResult {
  readonly snapshotId: string;
  readonly matches: readonly (EvidencePassage & { readonly score: number; readonly matchedTerms: readonly string[]; readonly graphDistance: number | null })[];
  readonly candidateCount: number;
  readonly truncated: boolean;
  readonly graphTruncated: boolean;
  readonly resultByteLimitReached: boolean;
  readonly matchBytes: number;
  readonly diagnostics: readonly { readonly code: string; readonly path?: string; readonly message: string }[];
  readonly scope: 'declared-local-pack-only';
  readonly remoteFreshness: 'unknown';
  readonly remoteScope: 'unknown';
  readonly permissions: 'unknown';
  readonly interpretation: 'retrieval-only-not-verification';
}
/** Lexical terms plus bounded, undirected navigation of preserved source edges. No inference or network. */
export function retrieveEvidence(index: EvidenceIndex, query: RetrievalQuery): RetrievalResult {
  const limit = bound(query.limit, 20, 1000, 'limit'); const maxDepth = bound(query.maxDepth, 1, 3, 'maxDepth', 0); const maxVisited = bound(query.maxVisited, 100, 1000, 'maxVisited');
  const maxResultBytes = bound(query.maxResultBytes, 8 * 1024 * 1024, 32 * 1024 * 1024, 'maxResultBytes', 1024);
  if (query.text !== undefined && (typeof query.text !== 'string' || query.text.length > 2048)) throw new RetrievalError('invalid-query', 'Search text must be at most 2048 characters.');
  const terms = tokens(query.text ?? '');
  if (terms.length > 64 || (terms.length === 0 && query.from === undefined)) throw new RetrievalError('invalid-query', 'Supply 1–64 lexical terms, an immutable source identity, or both.');
  for (const value of [query.connector, query.instance, query.projectId]) if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 1024)) throw new RetrievalError('invalid-query', 'Source and project filters must be bounded nonempty strings.');
  const diagnostics = [...index.diagnostics];
  const distances = new Map<string, number>(); let graphTruncated = false;
  if (query.from) {
    assertSourceIdentity(query.from); const seed = conceptPath(query.from);
    if (!index.currentPaths.includes(seed)) diagnostics.push({ code: 'seed-not-current', path: seed, message: 'The seed has no validated current evidence in this pack. No relationship neighborhood was inferred.' });
    else {
      distances.set(seed, 0); const queue = [seed];
      for (let i = 0; i < queue.length; i++) {
        const path = queue[i]!; const distance = distances.get(path)!; if (distance >= maxDepth) continue;
        for (const target of index.graph[path] ?? []) {
          if (distances.has(target)) continue;
          if (distances.size >= maxVisited) { graphTruncated = true; continue; }
          distances.set(target, distance + 1); queue.push(target);
        }
      }
    }
  }
  const matches: RetrievalResult['matches'][number][] = [];
  for (const passage of index.passages) {
    if (!query.includeHistory && passage.membership !== 'current') continue;
    if (query.connector !== undefined && passage.identity.connector !== query.connector) continue;
    if (query.instance !== undefined && passage.identity.instance !== query.instance) continue;
    if (query.projectId !== undefined && (!object(passage.context.project) || passage.context.project.id !== query.projectId)) continue;
    const haystack = new Set(tokens(passage.text)); const matchedTerms = terms.filter(term => haystack.has(term));
    const distance = distances.get(passage.reference.documentPath);
    if (matchedTerms.length === 0 && distance === undefined) continue;
    // A graph connection contributes relevance, never truth or authority. Newer versions get no bonus.
    const score = matchedTerms.length * 100 + (distance === undefined ? 0 : 10 - distance);
    matches.push({ ...passage, score, matchedTerms, graphDistance: distance ?? null });
  }
  matches.sort((a, b) => b.score - a.score || compare(a.reference.passageId, b.reference.passageId));
  const selected: RetrievalResult['matches'][number][] = []; let matchBytes = 2; let resultByteLimitReached = false;
  for (const match of matches.slice(0, limit)) {
    const size = Buffer.byteLength(JSON.stringify(match), 'utf8') + (selected.length ? 1 : 0);
    if (matchBytes + size > maxResultBytes) { resultByteLimitReached = true; break; }
    selected.push(match); matchBytes += size;
  }
  return { snapshotId: index.snapshotId, matches: selected, candidateCount: matches.length, truncated: matches.length > selected.length, graphTruncated, resultByteLimitReached, matchBytes, diagnostics,
    scope: 'declared-local-pack-only', remoteFreshness: 'unknown', remoteScope: 'unknown', permissions: 'unknown', interpretation: 'retrieval-only-not-verification' };
}
/** Exact identity lookup, never a redirect to newer content. Malformed or missing citations remain explicit. */
export function resolveEvidence(index: EvidenceIndex, reference: EvidenceReference): { state: 'resolved'; passage: EvidencePassage } | { state: 'missing' | 'invalid'; reason: string } {
  if (!object(reference) || reference.schemaVersion !== 1 || typeof reference.documentPath !== 'string' || !/^[0-9a-f]{64}$/u.test(reference.documentDigest)
    || !/^[0-9a-f]{64}$/u.test(reference.passageDigest) || !/^[0-9a-f]{64}$/u.test(reference.passageId)
    || !Number.isSafeInteger(reference.startByte) || !Number.isSafeInteger(reference.endByte) || reference.startByte < 0 || reference.endByte <= reference.startByte)
    return { state: 'invalid', reason: 'The citation is not a versioned passage reference.' };
  const passage = index.passages.find(item => item.reference.passageId === reference.passageId);
  if (!passage) return { state: 'missing', reason: 'The exact archived passage/version is absent or invalid. Current text was not substituted.' };
  if (canonicalJson(passage.reference) !== canonicalJson(reference) || hash(passage.text) !== reference.passageDigest) return { state: 'invalid', reason: 'The citation does not match the exact archived passage and byte span.' };
  return { state: 'resolved', passage };
}
