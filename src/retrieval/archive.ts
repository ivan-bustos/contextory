import { createHash } from 'node:crypto';
import { canonicalJson } from '../core/evidence.js';
import { assertSourceIdentity } from '../core/model.js';
import type { SourceIdentity } from '../core/model.js';
import { CONTEXTORY_PROFILE, conceptPath, parseConcept, validateBundle } from '../export/okf.js';
import type { Concept, KnowledgeBundle } from '../export/okf.js';
import { assertOutputPath, assertSafeOutputContent, portablePathKey } from '../output/policy.js';

export const PACK_MANIFEST_PATH = 'contextory-pack.json';
export const ARCHIVE_DIRECTORY = 'evidence';
export const PACK_FORMAT = 'contextory-pack';
const HASH = /^[0-9a-f]{64}$/u;
const ARCHIVE_FILE = /^evidence\/sha256-([0-9a-f]{64})\.json$/u;
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const keys = (value: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(value).every(key => allowed.includes(key));

export class PackError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'PackError'; }
}
export interface CurrentPackFile {
  readonly path: string;
  /** SHA-256 of the exact exported UTF-8 bytes, never Evidence.contentHash. */
  readonly digest: string;
  readonly archivePath?: string;
}
export interface PortablePackManifest {
  readonly format: 'contextory-pack';
  readonly schemaVersion: 1;
  readonly profile: typeof CONTEXTORY_PROFILE;
  readonly digestAlgorithm: 'sha256-utf8';
  /** Content identity, not a timestamp or a claim of remote completeness. */
  readonly snapshotId: string;
  readonly current: readonly CurrentPackFile[];
  readonly remoteFreshness: 'unknown';
  readonly scope: 'unknown';
  readonly permissions: 'unknown';
}
export interface ArchivedConcept {
  /** Original concept path. Relative Markdown links keep this interpretation. */
  readonly path: string;
  readonly digest: string;
  readonly archivePath: string;
  readonly content: string;
  readonly concept: Concept;
  readonly identity: SourceIdentity;
  readonly membership: 'current' | 'historical';
}
export interface PackDiagnostic {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}
export interface PortablePack {
  readonly manifest: PortablePackManifest;
  readonly concepts: readonly ArchivedConcept[];
  readonly diagnostics: readonly PackDiagnostic[];
  /** Captured bytes; consumers must not reopen mutable input files. */
  readonly files: Readonly<KnowledgeBundle>;
}
export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export function archivePath(digest: string): string {
  if (!HASH.test(digest)) throw new PackError('invalid-digest', 'An exact SHA-256 document digest is required.');
  return `${ARCHIVE_DIRECTORY}/sha256-${digest}.json`;
}

/** Iterative bounds also reject deeply nested JSON/YAML metadata before recursive use. */
export function assertBoundedData(value: unknown, maxDepth = 64, maxNodes = 200_000): void {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  const seen = new Set<object>(); let count = 0;
  while (pending.length) {
    const entry = pending.pop()!;
    if (++count > maxNodes || entry.depth > maxDepth) throw new PackError('pack-limit', 'Pack metadata exceeds the supported structural limits.');
    if (typeof entry.value !== 'object' || entry.value === null) continue;
    if (seen.has(entry.value)) throw new PackError('invalid-pack', 'Pack metadata must be acyclic JSON data.');
    seen.add(entry.value);
    for (const child of Object.values(entry.value)) pending.push({ value: child, depth: entry.depth + 1 });
  }
}
function parseJson(text: string): unknown {
  let result: unknown;
  try { result = JSON.parse(text); } catch { throw new PackError('invalid-pack', 'Portable pack metadata is not valid JSON. No source excerpts are displayed.'); }
  assertBoundedData(result); return result;
}
function validateConcept(content: string, path: string): { concept: Concept; identity: SourceIdentity } {
  try {
    assertOutputPath(path);
    if (!/^concepts\/c-[0-9a-f]{64}\.md$/u.test(path) || Buffer.from(content, 'utf8').toString('utf8') !== content) throw new Error();
    assertSafeOutputContent(content, path);
    const concept = parseConcept(content); assertBoundedData(concept.metadata);
    const extension = concept.metadata.x_contextory;
    if (!object(extension)) throw new Error();
    assertSourceIdentity(extension.identity);
    if (conceptPath(extension.identity) !== path) throw new Error();
    // Historical neighbors may no longer be available. Validate the original profile
    // and link safety, but do not reinterpret a missing neighbor as corrupt evidence.
    const validation = validateBundle({ [path]: content }, { profile: true });
    if (!validation.valid || validation.diagnostics.some(item => item.code !== 'broken-link')) throw new Error();
    return { concept, identity: { ...extension.identity } };
  } catch (error) {
    if (error instanceof PackError && error.code === 'pack-limit') throw error;
    throw new PackError('invalid-concept', 'A portable concept fails its original identity, safety, or Contextory profile validation.');
  }
}
function validateFilePaths(files: Readonly<KnowledgeBundle>): void {
  const seen = new Set<string>(); const spellings = new Map<string, string>();
  for (const [path, content] of Object.entries(files)) {
    try { assertOutputPath(path); } catch { throw new PackError('unsafe-path', 'Portable pack filenames must be safe canonical relative paths.'); }
    if (typeof content !== 'string') throw new PackError('invalid-pack', 'Portable pack files must be captured UTF-8 text.');
    const key = portablePathKey(path);
    if (seen.has(key)) throw new PackError('path-collision', 'Portable pack paths collide after case or Unicode normalization.');
    seen.add(key);
    const parts = path.split('/');
    for (let length = 1; length <= parts.length; length++) {
      const spelling = parts.slice(0, length).join('/'); const normalized = portablePathKey(spelling);
      const previous = spellings.get(normalized);
      if (previous !== undefined && previous !== spelling) throw new PackError('path-collision', 'Portable pack directory names collide after case or Unicode normalization.');
      spellings.set(normalized, spelling);
    }
  }
  for (const key of seen) {
    const parts = key.split('/'); parts.pop();
    while (parts.length) {
      if (seen.has(parts.join('/'))) throw new PackError('path-collision', 'Portable pack has a file/directory collision.');
      parts.pop();
    }
  }
}
function manifestFromCurrent(current: readonly CurrentPackFile[]): PortablePackManifest {
  return { format: PACK_FORMAT, schemaVersion: 1, profile: CONTEXTORY_PROFILE, digestAlgorithm: 'sha256-utf8', snapshotId: sha256(canonicalJson(current)), current, remoteFreshness: 'unknown', scope: 'unknown', permissions: 'unknown' };
}

/** Pure rendering: archives participate in the same recoverable output transaction. */
export function addPortableArchive(input: KnowledgeBundle): KnowledgeBundle {
  validateFilePaths(input);
  const result: KnowledgeBundle = { ...input }; const current: CurrentPackFile[] = [];
  for (const [path, content] of Object.entries(input).sort(([a], [b]) => compare(a, b))) {
    if (!path.endsWith('.md') || path.startsWith(`${ARCHIVE_DIRECTORY}/`) || path === PACK_MANIFEST_PATH) throw new PackError('invalid-pack', 'Archive rendering accepts only the current Markdown bundle.');
    const digest = sha256(content);
    if (path.startsWith('concepts/')) {
      validateConcept(content, path);
      const destination = archivePath(digest);
      result[destination] = `${canonicalJson({ format: 'contextory-evidence', schemaVersion: 1, digestAlgorithm: 'sha256-utf8', path, digest, encoding: 'base64', content: Buffer.from(content, 'utf8').toString('base64') })}\n`;
      current.push({ path, digest, archivePath: destination });
    } else current.push({ path, digest });
  }
  result[PACK_MANIFEST_PATH] = `${canonicalJson(manifestFromCurrent(current))}\n`;
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => compare(a, b)));
}
function readManifest(text: string): PortablePackManifest {
  const value = parseJson(text);
  if (!object(value) || !keys(value, ['format', 'schemaVersion', 'profile', 'digestAlgorithm', 'snapshotId', 'current', 'remoteFreshness', 'scope', 'permissions'])
    || value.format !== PACK_FORMAT || value.schemaVersion !== 1 || value.profile !== CONTEXTORY_PROFILE || value.digestAlgorithm !== 'sha256-utf8'
    || value.remoteFreshness !== 'unknown' || value.scope !== 'unknown' || value.permissions !== 'unknown' || !Array.isArray(value.current))
    throw new PackError('unsupported-pack', 'Use a Contextory portable pack with manifest format contextory-pack version 1. Legacy exports cannot retroactively recover historical evidence.');
  const current: CurrentPackFile[] = []; let previous = '';
  for (const item of value.current) {
    if (!object(item) || !keys(item, ['path', 'digest', 'archivePath']) || typeof item.path !== 'string' || !item.path.endsWith('.md') || typeof item.digest !== 'string' || !HASH.test(item.digest) || compare(previous, item.path) >= 0)
      throw new PackError('invalid-manifest', 'The portable current inventory is invalid, duplicated, or unsorted.');
    try { assertOutputPath(item.path); } catch { throw new PackError('unsafe-path', 'The current inventory contains an unsafe path.'); }
    if (item.path.startsWith(`${ARCHIVE_DIRECTORY}/`) || (item.path.startsWith('concepts/') ? item.archivePath !== archivePath(item.digest) : item.archivePath !== undefined))
      throw new PackError('invalid-manifest', 'Concept inventory entries must reference their exact content-addressed archive.');
    current.push({ path: item.path, digest: item.digest, ...(item.archivePath === undefined ? {} : { archivePath: item.archivePath as string }) });
    previous = item.path;
  }
  validateFilePaths(Object.fromEntries(current.map(item => [item.path, ''])));
  if (!current.some(item => item.path === 'index.md')) throw new PackError('invalid-manifest', 'The current portable inventory requires its root Markdown index.');
  const expected = manifestFromCurrent(current);
  if (value.snapshotId !== expected.snapshotId) throw new PackError('invalid-manifest', 'The portable snapshot identity does not match its current inventory.');
  return expected;
}
function readArchive(text: string, location: string): Omit<ArchivedConcept, 'membership'> {
  const value = parseJson(text); const match = ARCHIVE_FILE.exec(location);
  if (!match || !object(value) || !keys(value, ['format', 'schemaVersion', 'digestAlgorithm', 'path', 'digest', 'encoding', 'content'])
    || value.format !== 'contextory-evidence' || value.schemaVersion !== 1 || value.digestAlgorithm !== 'sha256-utf8' || value.encoding !== 'base64'
    || typeof value.path !== 'string' || typeof value.content !== 'string' || value.digest !== match[1]) throw new PackError('invalid-archive', 'Historical evidence has an invalid archive envelope.');
  const bytes = Buffer.from(value.content, 'base64');
  if (bytes.toString('base64') !== value.content) throw new PackError('invalid-archive', 'Historical evidence is not canonical encoded UTF-8.');
  let content: string;
  try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw new PackError('invalid-archive', 'Historical evidence is not valid UTF-8.'); }
  if (sha256(content) !== value.digest) throw new PackError('invalid-archive', 'Historical evidence does not match its exact exported-byte digest.');
  const validated = validateConcept(content, value.path);
  return { path: value.path, digest: value.digest as string, archivePath: location, content, ...validated };
}

/** Validate the portable inventory and history without using .contextory or remote data. */
export function parsePortablePack(input: Readonly<KnowledgeBundle>): PortablePack {
  const files = Object.freeze({ ...input }); validateFilePaths(files);
  const rawManifest = files[PACK_MANIFEST_PATH];
  if (rawManifest === undefined) throw new PackError('unsupported-pack', 'Use a Contextory portable pack with contextory-pack.json (version 1). Legacy exports cannot retroactively recover historical evidence. Re-export available source data to begin preserving it.');
  const manifest = readManifest(rawManifest);
  const current = new Map(manifest.current.map(item => [item.path, item]));
  const activeFiles: KnowledgeBundle = {};
  for (const item of manifest.current) {
    const content = files[item.path];
    if (content === undefined) throw new PackError('current-content-missing', 'A file declared in the current portable snapshot is missing; restore the complete pack.');
    if (sha256(content) !== item.digest) throw new PackError('current-content-stale', 'Current portable content differs from its declared snapshot; it cannot be indexed as current.');
    try { assertSafeOutputContent(content, item.path); } catch { throw new PackError('invalid-pack', 'Current portable content fails the safe output policy.'); }
    if (item.archivePath !== undefined) validateConcept(content, item.path);
    activeFiles[item.path] = content;
  }
  const validation = validateBundle(activeFiles, { profile: true });
  if (!validation.valid || validation.diagnostics.length) throw new PackError('invalid-pack', 'The current portable snapshot fails profile or complete-link validation.');
  const concepts: ArchivedConcept[] = []; const diagnostics: PackDiagnostic[] = [];
  const archived = new Set<string>();
  for (const [path, content] of Object.entries(files).sort(([a], [b]) => compare(a, b))) {
    if (path.startsWith(`${ARCHIVE_DIRECTORY}/`)) {
      try {
        const record = readArchive(content, path);
        const active = current.get(record.path);
        concepts.push({ ...record, membership: active?.digest === record.digest && active.archivePath === path ? 'current' : 'historical' }); archived.add(path);
      } catch (error) {
        if (error instanceof PackError && error.code === 'pack-limit') throw error;
        diagnostics.push({ code: 'invalid-archive', path, message: 'Historical evidence is corrupt or unsupported; its exact bytes are unavailable. No newer concept was substituted.' });
      }
    }
  }
  const validatedVersions = new Set(concepts.map(item => `${item.path}:${item.digest}`));
  for (const [path, content] of Object.entries(files)) if (path.startsWith('concepts/') && !current.has(path) && !validatedVersions.has(`${path}:${sha256(content)}`))
    diagnostics.push({ code: 'undeclared-concept', path, message: 'Retained Markdown is outside the current manifest and has no matching validated archive. Its historical evidence is unavailable; source scope and availability are unknown.' });
  for (const item of manifest.current) if (item.archivePath !== undefined && !archived.has(item.archivePath) && !Object.hasOwn(files, item.archivePath))
    diagnostics.push({ code: 'missing-archive', path: item.archivePath, message: 'The declared exact evidence archive is missing. Mutable current Markdown was not substituted; re-export cannot recover older missing versions.' });
  return { manifest, concepts, diagnostics, files };
}
