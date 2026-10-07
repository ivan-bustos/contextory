import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { parseDocument, stringify } from 'yaml';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

/** Pinned upstream contract, not a moving branch. */
export const OKF_SPEC = 'https://github.com/GoogleCloudPlatform/open-knowledge-format/blob/ad30107c31c06aec8a7d5636e0d1058118604e6f/SPEC.md';
export const OKF_VERSION = '0.2';
export const CONTEXTORY_PROFILE = 'contextory/1';

export interface SourceIdentity {
  connector: string;
  instance: string;
  immutableId: string;
}

export type RecordKind = 'ticket' | 'epic' | 'subtask' | 'comment' | 'evidence' | 'conflict' | 'decision' | 'inference';

export const CONCEPT_TYPES: Record<RecordKind, string> = {
  ticket: 'Ticket', epic: 'Epic', subtask: 'Subtask', comment: 'Comment',
  evidence: 'Evidence', conflict: 'Conflict', decision: 'Human Decision', inference: 'Inference',
};

export interface SourceReference {
  id: string;
  resource: string;
  title?: string;
  author?: string;
  last_modified?: string;
  [key: string]: unknown;
}

export interface Relation {
  kind: string;
  target: SourceIdentity;
  label?: string;
}

export interface ConflictDetail {
  state: 'unresolved' | 'resolved';
  alternatives: Array<{ label: string; value: unknown; evidence: SourceIdentity[] }>;
  resolutionDecision?: SourceIdentity;
}

export interface DecisionDetail {
  actor: string;
  at: string;
  outcome: string;
  rationale: string;
  evidence: SourceIdentity[];
}

export interface InferenceDetail {
  actor: string;
  inputs: SourceIdentity[];
  method: string;
}

/** A projection input, intentionally independent of Contextory's storage model. */
export interface ExportRecord {
  identity: SourceIdentity;
  kind: RecordKind;
  title: string;
  body: string;
  description?: string;
  resource?: string;
  project?: string;
  sourceStatus?: string;
  tags?: string[];
  vendorMetadata?: Record<string, unknown>;
  sources?: SourceReference[];
  relations?: Relation[];
  conflict?: ConflictDetail;
  decision?: DecisionDetail;
  inference?: InferenceDetail;
}

export interface ExportOptions {
  /** A deterministic snapshot/content-change timestamp, with an explicit offset. */
  at: string;
  by?: string;
}

export interface Concept {
  metadata: Record<string, unknown> & { type: string };
  /** Preserved byte-for-byte through parse/serialize; frontmatter presentation may change. */
  body: string;
}

export type KnowledgeBundle = Record<string, string>;
export interface Diagnostic {
  severity: 'error' | 'warning';
  code: string;
  path: string;
  message: string;
  target?: string;
}

export interface BundleValidation {
  valid: boolean;
  diagnostics: Diagnostic[];
}

export class OkfParseError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'OkfParseError';
  }
}

function mapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function timestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!parts || Number(parts[2]) > 23 || Number(parts[3]) > 59 || Number(parts[4]) > 59 || Number(parts[5] ?? 0) > 23 || Number(parts[6] ?? 0) > 59) return false;
  const date = new Date(`${parts[1]}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === parts[1] && Number.isFinite(Date.parse(value));
}

function assertIdentity(identity: SourceIdentity): void {
  if (!mapping(identity) || !nonempty(identity.connector) || !nonempty(identity.instance) || !nonempty(identity.immutableId)) {
    throw new Error('Identity requires nonempty connector, instance, and immutableId strings.');
  }
}

/** No lossy slugs, delimiters, mutable display keys, or OS-reserved filenames. */
export function conceptPath(identity: SourceIdentity): string {
  assertIdentity(identity);
  const canonical = JSON.stringify([identity.connector, identity.instance, identity.immutableId]);
  const hash = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return `concepts/c-${hash}.md`;
}

function splitFrontmatter(markdown: string): { yaml: string; body: string } {
  const opening = /^(?:\uFEFF)?---\r?\n/.exec(markdown);
  if (!opening) throw new OkfParseError('malformed-frontmatter', 'A concept must start with YAML frontmatter.');
  const rest = markdown.slice(opening[0].length);
  const closing = /^---[\t ]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) throw new OkfParseError('malformed-frontmatter', 'The closing frontmatter delimiter is missing.');
  return { yaml: rest.slice(0, closing.index), body: rest.slice(closing.index + closing[0].length) };
}

function readMetadata(yaml: string): Record<string, unknown> {
  try {
    const parsed = parseDocument(yaml, { uniqueKeys: true, schema: 'core' });
    if (parsed.errors.length > 0) throw new Error(parsed.errors.map(error => error.message).join('; '));
    // Alias expansion is bounded. Unknown ordinary keys and types are preserved.
    const value: unknown = parsed.toJS({ maxAliasCount: 50 });
    if (!mapping(value)) throw new Error('Frontmatter must be a YAML mapping.');
    return value;
  } catch (error) {
    throw new OkfParseError('malformed-frontmatter', error instanceof Error ? error.message : String(error));
  }
}

export function parseConcept(markdown: string): Concept {
  const { yaml, body } = splitFrontmatter(markdown);
  const metadata = readMetadata(yaml);
  if (!nonempty(metadata.type)) throw new OkfParseError('missing-type', 'Concept type must be a nonempty string.');
  return { metadata: metadata as Concept['metadata'], body };
}

export function serializeConcept(concept: Concept): string {
  if (!nonempty(concept.metadata.type)) throw new OkfParseError('missing-type', 'Concept type must be a nonempty string.');
  return `---\n${stringify(concept.metadata, { lineWidth: 0 })}---\n${concept.body}`;
}

export function verificationEvents(metadata: Record<string, unknown>): Record<string, unknown>[] {
  const raw = metadata.verified;
  return (Array.isArray(raw) ? raw : mapping(raw) ? [raw] : []).filter(mapping);
}

export function trustTier(metadata: Record<string, unknown>): 'unverified' | 'machine-confirmed' | 'human-reviewed' {
  const events = verificationEvents(metadata).filter(event => nonempty(event.by));
  if (events.some(event => (event.by as string).startsWith('human:'))) return 'human-reviewed';
  return events.length > 0 ? 'machine-confirmed' : 'unverified';
}

function escapeMarkdown(value: string): string {
  return value.replace(/[\\`*_{}[\]()<>#!|]/g, '\\$&').replace(/[\r\n]+/g, ' ');
}

function plainData(value: unknown, seen = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || value === null || seen.has(value)) throw new Error('Producer metadata must be finite, acyclic JSON-compatible data.');
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error('Producer metadata must contain only plain objects and arrays.');
  seen.add(value);
  for (const item of Object.values(value)) plainData(item, seen);
  seen.delete(value);
}

function assertRecord(record: ExportRecord, options: ExportOptions): void {
  assertIdentity(record.identity);
  if (!Object.hasOwn(CONCEPT_TYPES, record.kind) || !nonempty(record.title) || typeof record.body !== 'string') throw new Error('A known record kind, title, and Markdown body are required.');
  if (!timestamp(options.at)) throw new Error('Export at must be an ISO 8601 datetime with an explicit offset.');
  if (options.by !== undefined && !nonempty(options.by)) throw new Error('Export by must identify the producer.');
  if ((record.conflict && record.kind !== 'conflict') || (record.decision && record.kind !== 'decision') || (record.inference && record.kind !== 'inference')) throw new Error('Conflict, decision, and inference details must match the record kind.');
  if (record.kind === 'conflict' && (!record.conflict || !['unresolved', 'resolved'].includes(record.conflict.state) || record.conflict.alternatives.length < 2)) throw new Error('A conflict requires its state and at least two alternatives.');
  if (record.conflict?.state === 'unresolved' && record.conflict.resolutionDecision) throw new Error('An unresolved conflict cannot claim a resolution decision.');
  if (record.conflict?.state === 'resolved' && !record.conflict.resolutionDecision) throw new Error('A resolved conflict must reference its human decision.');
  if (record.kind === 'decision' && (!record.decision || !/^human:.+/.test(record.decision.actor) || !timestamp(record.decision.at) || !nonempty(record.decision.outcome) || !nonempty(record.decision.rationale))) throw new Error('A human decision requires a human actor, timestamp, outcome, and rationale.');
  if (record.kind === 'inference' && (!record.inference || !nonempty(record.inference.actor) || !nonempty(record.inference.method) || record.inference.inputs.length === 0)) throw new Error('An inference requires its generating actor, method, and source inputs.');
  const sourceIds = new Set(['origin']);
  for (const source of record.sources ?? []) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(source.id) || sourceIds.has(source.id) || !nonempty(source.resource)) throw new Error('Source IDs must be unique footnote-safe strings; each source needs a resource.');
    sourceIds.add(source.id);
    if (source.last_modified !== undefined && !timestamp(source.last_modified)) throw new Error('Source last_modified must be an ISO 8601 datetime with an explicit offset.');
  }
  for (const relation of record.relations ?? []) {
    assertIdentity(relation.target);
    if (!nonempty(relation.kind)) throw new Error('Each relation needs a kind.');
  }
  // Never drop or reinterpret vendor keys. Reject nonportable input rather than coerce it.
  plainData(record.vendorMetadata ?? {});
}

/** Projects a record without conflating source status, inference, decisions, or verification. */
export function exportConcept(record: ExportRecord, options: ExportOptions): { path: string; content: string } {
  assertRecord(record, options);
  const relations = [...(record.relations ?? [])];
  if (record.conflict) {
    for (const alternative of record.conflict.alternatives) for (const target of alternative.evidence) relations.push({ kind: `Evidence for ${alternative.label}`, target });
    if (record.conflict.resolutionDecision) relations.push({ kind: 'Resolved by human decision', target: record.conflict.resolutionDecision });
  }
  if (record.decision) for (const target of record.decision.evidence) relations.push({ kind: 'Decision evidence', target });
  if (record.inference) for (const target of record.inference.inputs) relations.push({ kind: 'Inferred from', target });
  const extension: Record<string, unknown> = {
    profile: CONTEXTORY_PROFILE,
    identity: { ...record.identity },
    kind: record.kind,
    vendor: record.vendorMetadata ?? {},
  };
  if (record.project !== undefined) extension.project = record.project;
  if (record.sourceStatus !== undefined) extension.source_status = record.sourceStatus;
  if (record.conflict) extension.conflict = record.conflict;
  if (record.decision) extension.decision = record.decision;
  if (record.inference) extension.inference = record.inference;
  if (relations.length) extension.relations = relations.map(relation => ({ kind: relation.kind, target: `/${conceptPath(relation.target)}` }));
  const originResource = record.resource ?? `urn:contextory:${[record.identity.connector, record.identity.instance, record.identity.immutableId].map(encodeURIComponent).join(':')}`;
  const metadata: Concept['metadata'] = {
    type: CONCEPT_TYPES[record.kind], title: record.title,
    generated: { by: options.by ?? 'contextory/0.0.0', at: options.at },
    sources: [{ id: 'origin', resource: originResource }, ...(record.sources ?? [])],
    x_contextory: extension,
  };
  if (record.description !== undefined) metadata.description = record.description;
  if (record.resource !== undefined) metadata.resource = record.resource;
  if (record.tags !== undefined) metadata.tags = record.tags;
  if (record.kind === 'inference' || record.conflict?.state === 'unresolved') metadata.status = 'draft';
  // Human authorship of a decision is not verification of the exported concept.
  const sections = [`# ${escapeMarkdown(record.title)}`, record.body];
  if (record.conflict) sections.push(`## Conflict\n\nState: ${record.conflict.state}.\n\n${record.conflict.alternatives.map(item => `- ${escapeMarkdown(item.label)}: ${escapeMarkdown(JSON.stringify(item.value))}`).join('\n')}`);
  if (record.decision) sections.push(`## Human decision\n\nRecorded by ${escapeMarkdown(record.decision.actor)} at ${record.decision.at}.\n\nOutcome: ${escapeMarkdown(record.decision.outcome)}\n\nRationale: ${escapeMarkdown(record.decision.rationale)}`);
  if (record.inference) sections.push(`## Inferred content\n\nThis content is inferred and is not a source fact or human decision.\n\nProduced by ${escapeMarkdown(record.inference.actor)} using ${escapeMarkdown(record.inference.method)}.`);
  if (relations.length) sections.push(`## Relationships\n\n${relations.map(relation => `- ${escapeMarkdown(relation.kind)}: [${escapeMarkdown(relation.label ?? relation.target.immutableId)}](/${conceptPath(relation.target)})`).join('\n')}`);
  const concept = { metadata, body: `\n${sections.join('\n\n')}\n` };
  plainData(metadata);
  const path = conceptPath(record.identity);
  const diagnostics = profileDiagnostics(concept, path);
  if (diagnostics.length) throw new Error(diagnostics.map(item => item.message).join('; '));
  return { path, content: serializeConcept(concept) };
}

export function exportBundle(records: ExportRecord[], options: ExportOptions): KnowledgeBundle {
  const files: KnowledgeBundle = {};
  const entries = records.map(record => ({ record, document: exportConcept(record, options) })).sort((a, b) => a.document.path.localeCompare(b.document.path));
  for (const { document } of entries) {
    if (Object.hasOwn(files, document.path)) throw new Error(`Duplicate source identity: ${document.path}`);
    files[document.path] = document.content;
  }
  files['index.md'] = `---\nokf_version: "${OKF_VERSION}"\n---\n\n# Contextory knowledge bundle\n\n${entries.map(({ record, document }) => `- [${escapeMarkdown(record.title)}](${document.path})${record.description ? ` - ${escapeMarkdown(record.description)}` : ''}`).join('\n')}\n`;
  return files;
}

interface MarkdownNode { type: string; url?: string; identifier?: string; depth?: number; value?: string; children?: MarkdownNode[] }
const markdownParser = unified().use(remarkParse).use(remarkGfm);

function visit(node: MarkdownNode, visitor: (node: MarkdownNode) => void): void {
  visitor(node);
  for (const child of node.children ?? []) visit(child, visitor);
}

/** Uses Markdown syntax trees, so code examples and escaped pseudo-links are ignored. */
export function markdownLinks(body: string): string[] {
  const tree = markdownParser.parse(body) as MarkdownNode;
  const definitions = new Map<string, string>();
  visit(tree, node => { if (node.type === 'definition' && node.identifier && node.url && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url); });
  const links: string[] = [];
  visit(tree, node => {
    if (node.type === 'link' && node.url) links.push(node.url);
    if (node.type === 'linkReference' && node.identifier && definitions.has(node.identifier)) links.push(definitions.get(node.identifier)!);
  });
  return links;
}

function metadataLinks(metadata: Record<string, unknown>): string[] {
  const paths: unknown[] = [metadata.resource, metadata.computation];
  if (Array.isArray(metadata.sources)) for (const source of metadata.sources) if (mapping(source)) paths.push(source.resource);
  for (const key of ['executor', 'attester']) if (mapping(metadata[key])) paths.push(metadata[key].resource);
  if (mapping(metadata.x_contextory) && Array.isArray(metadata.x_contextory.relations)) {
    for (const relation of metadata.x_contextory.relations) if (mapping(relation)) paths.push(relation.target);
  }
  // Sources may be opaque scope descriptions. Only path/URI-shaped values are resolved.
  return paths.filter((value): value is string => typeof value === 'string' && (/^(?:[a-z][a-z0-9+.-]*:|\/|\.{1,2}\/)/i.test(value) || (!/\s/.test(value) && /(?:\/|\.[a-z0-9]+(?:[#?].*)?$)/i.test(value))));
}

export function safeBundlePath(path: string): boolean {
  return path.length > 0 && !path.startsWith('/') && !/[\\\x00-\x1f\x7f:%?#]/.test(path) && path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

function resolveLink(from: string, target: string): { path?: string; unsafe?: string } {
  if (!target || target.startsWith('#')) return {};
  if (/^[a-z]:[/\\]/i.test(target) || /^(?:javascript|data|file):/i.test(target) || target.startsWith('//')) return { unsafe: 'Unsafe or ambiguous link scheme.' };
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return {};
  const raw = target.split(/[?#]/, 1)[0]!;
  if (/%(?:2f|5c)/i.test(raw)) return { unsafe: 'Encoded path separators are not allowed.' };
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return { unsafe: 'Invalid URL encoding.' }; }
  if (/[\\\x00-\x1f\x7f]/.test(decoded)) return { unsafe: 'Backslashes or control characters are not allowed.' };
  const result = posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : posix.join(posix.dirname(from), decoded));
  if (result === '..' || result.startsWith('../') || result.startsWith('/')) return { unsafe: 'Link escapes the bundle root.' };
  return { path: result.endsWith('/') ? `${result}index.md` : result };
}

function profileDiagnostics(concept: Concept, path: string): Diagnostic[] {
  const errors: string[] = [];
  const { metadata } = concept;
  const extension = metadata.x_contextory;
  const sourceIds = new Set<string>();
  if (Array.isArray(metadata.sources)) for (const source of metadata.sources) {
    if (!mapping(source)) continue;
    if (source.id !== undefined) {
      if (!nonempty(source.id) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(source.id) || sourceIds.has(source.id)) errors.push('Source IDs must be unique footnote-safe strings.');
      else sourceIds.add(source.id);
    }
    if (source.last_modified !== undefined && !timestamp(source.last_modified)) errors.push('Source last_modified must have an explicit offset timestamp.');
    if (source.usage_window !== undefined && (!mapping(source.usage_window) || !timestamp(source.usage_window.from) || !timestamp(source.usage_window.to))) errors.push('Source usage_window requires offset timestamps.');
  }
  if (metadata.stale_after !== undefined && !timestamp(metadata.stale_after)) errors.push('stale_after requires an offset timestamp.');
  if (metadata.usage_window !== undefined && (!mapping(metadata.usage_window) || !timestamp(metadata.usage_window.from) || !timestamp(metadata.usage_window.to))) errors.push('usage_window requires offset timestamps.');
  if (metadata.verified !== undefined) {
    const events = Array.isArray(metadata.verified) ? metadata.verified : [metadata.verified];
    if (events.some(event => !mapping(event) || !nonempty(event.by) || !timestamp(event.at))) errors.push('Verification events require actor and offset timestamp.');
  }
  if (metadata.status !== undefined && !['draft', 'stable', 'deprecated'].includes(String(metadata.status))) errors.push('Unknown OKF lifecycle status.');
  if (!nonempty(metadata.title)) errors.push('Contextory concepts require a title.');
  if (!mapping(metadata.generated) || !nonempty(metadata.generated.by) || !timestamp(metadata.generated.at)) errors.push('Contextory concepts require generated.by and an offset timestamp.');
  if (!Array.isArray(metadata.sources) || metadata.sources.length === 0 || metadata.sources.some(source => !mapping(source) || !nonempty(source.resource))) errors.push('Contextory concepts require source provenance.');
  if (!mapping(extension) || extension.profile !== CONTEXTORY_PROFILE || !mapping(extension.identity)) {
    errors.push('Contextory concepts require the profile and source identity extension.');
  } else {
    try {
      if (conceptPath(extension.identity as unknown as SourceIdentity) !== path) errors.push('Filename does not match the immutable source identity.');
    } catch { errors.push('Invalid source identity.'); }
    if (typeof extension.kind !== 'string' || !Object.hasOwn(CONCEPT_TYPES, extension.kind) || CONCEPT_TYPES[extension.kind as RecordKind] !== metadata.type) errors.push('The profile kind must match its concept type.');
    if (!mapping(extension.vendor)) errors.push('Vendor metadata must be retained as a mapping.');
    if (extension.kind === 'conflict' && (!mapping(extension.conflict) || !['unresolved', 'resolved'].includes(String(extension.conflict.state)) || !Array.isArray(extension.conflict.alternatives) || extension.conflict.alternatives.length < 2)) errors.push('Conflict state and alternatives are required.');
    if (mapping(extension.conflict)) {
      if (extension.conflict.state === 'unresolved' && extension.conflict.resolutionDecision) errors.push('Unresolved conflict cannot contain a resolution decision.');
      if (extension.conflict.state === 'resolved' && !extension.conflict.resolutionDecision) errors.push('Resolved conflict requires a human decision reference.');
      if (extension.conflict.state === 'unresolved' && metadata.status !== 'draft') errors.push('Unresolved conflicts must remain draft.');
    }
    if (extension.kind === 'decision' && (!mapping(extension.decision) || !/^human:.+/.test(String(extension.decision.actor)) || !timestamp(extension.decision.at) || !nonempty(extension.decision.outcome) || !nonempty(extension.decision.rationale))) errors.push('Human decisions require their actor, time, outcome, and rationale.');
    if (extension.kind === 'inference' && (!mapping(extension.inference) || !nonempty(extension.inference.actor) || !nonempty(extension.inference.method) || !Array.isArray(extension.inference.inputs) || extension.inference.inputs.length === 0)) errors.push('Inferred content requires its producer, method, and input identities.');
    if (extension.kind === 'inference' && metadata.status !== 'draft') errors.push('Inferred content must remain draft.');
  }
  try { plainData(metadata); } catch { errors.push('Profile metadata must be finite, acyclic JSON-compatible data.'); }
  return errors.map(message => ({ severity: 'error', code: 'profile-requirement', path, message }));
}

/** Read-only diagnostics. It never follows URLs, reads outside the bundle, or executes content. */
export function validateBundle(bundle: KnowledgeBundle, options: { profile?: boolean } = {}): BundleValidation {
  const diagnostics: Diagnostic[] = [];
  for (const [path, markdown] of Object.entries(bundle)) {
    if (!safeBundlePath(path)) {
      diagnostics.push({ severity: 'error', code: 'unsafe-path', path, message: 'Bundle filenames must be safe, canonical relative paths.' });
      continue;
    }
    if (!path.endsWith('.md')) continue;
    const basename = posix.basename(path);
    let body = markdown;
    let fieldLinks: string[] = [];
    try {
      if (basename === 'index.md') {
        if (/^(?:\uFEFF)?---\r?\n/.test(markdown)) {
          const parts = splitFrontmatter(markdown);
          const metadata = readMetadata(parts.yaml);
          body = parts.body;
          if ('type' in metadata) throw new OkfParseError('reserved-concept', 'index.md is reserved and cannot contain a concept.');
          if (path !== 'index.md' || Object.keys(metadata).some(key => key !== 'okf_version')) throw new OkfParseError('invalid-index', 'Only a root index may have frontmatter, containing okf_version.');
        }
      } else if (basename === 'log.md') {
        if (/^(?:\uFEFF)?---\r?\n/.test(markdown)) throw new OkfParseError('reserved-concept', 'log.md is reserved for update history and has no concept frontmatter.');
        const tree = markdownParser.parse(markdown) as MarkdownNode;
        visit(tree, node => {
          if (node.type !== 'heading' || node.depth !== 2) return;
          const date = (node.children ?? []).map(child => child.value ?? '').join('');
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) throw new OkfParseError('invalid-log-date', 'Log date headings must be ISO 8601 calendar dates.');
        });
      } else {
        const concept = parseConcept(markdown);
        body = concept.body;
        fieldLinks = metadataLinks(concept.metadata);
        if (options.profile) diagnostics.push(...profileDiagnostics(concept, path));
      }
      for (const target of new Set([...markdownLinks(body), ...fieldLinks])) {
        const resolved = resolveLink(path, target);
        if (resolved.unsafe) diagnostics.push({ severity: options.profile ? 'error' : 'warning', code: 'unsafe-link', path, target, message: resolved.unsafe });
        else if (resolved.path && !Object.hasOwn(bundle, resolved.path)) diagnostics.push({ severity: 'warning', code: 'broken-link', path, target, message: `Target is not present in the bundle: ${resolved.path}` });
      }
    } catch (error) {
      diagnostics.push({ severity: 'error', code: error instanceof OkfParseError ? error.code : 'malformed-document', path, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { valid: diagnostics.every(item => item.severity !== 'error'), diagnostics };
}
