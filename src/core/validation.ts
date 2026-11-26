import { canonicalJson, isTimestamp } from './evidence.js';
import { assertSourceIdentity, sourceIdentityKey } from './model.js';
import type { EvidenceSubject, NormalizedTicket, SourceIdentity } from './model.js';

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class NormalizedDataError extends Error {
  constructor(path?: string) { super(`Invalid normalized source data${path === undefined ? '' : ` at ${path}`}.`); this.name = 'NormalizedDataError'; }
}

function require(condition: boolean, path: string): asserts condition {
  if (!condition) throw new NormalizedDataError(path);
}

const text = (value: unknown): value is string => typeof value === 'string';
const nonempty = (value: unknown): value is string => text(value) && value.trim().length > 0;
type Check = (value: unknown) => boolean;

function diagnostic(value: unknown): boolean {
  return object(value) && nonempty(value.code) && nonempty(value.message) && (value.retryable === undefined || typeof value.retryable === 'boolean');
}

function diagnostics(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(diagnostic);
}

function field(value: unknown, check: Check): boolean {
  if (!object(value)) return false;
  if (value.state === 'available') return check(value.value) && !('diagnostic' in value);
  if (value.state === 'partial') return check(value.value) && diagnostics(value.diagnostics);
  return ['missing', 'unconfigured', 'inaccessible', 'unsupported'].includes(String(value.state)) && diagnostic(value.diagnostic) && !('value' in value);
}

function collection(value: unknown, check: Check): boolean {
  if (!object(value)) return false;
  if (value.state === 'complete') return Array.isArray(value.items) && value.items.every(check) && !('diagnostics' in value);
  if (value.state === 'partial') return Array.isArray(value.items) && value.items.every(check) && diagnostics(value.diagnostics);
  return ['unsupported', 'inaccessible', 'unavailable', 'not-requested'].includes(String(value.state)) && diagnostic(value.diagnostic) && !('items' in value);
}

function urls(value: unknown): boolean {
  return Array.isArray(value) && value.every(entry => {
    if (!object(entry) || !nonempty(entry.url) || (entry.label !== undefined && !text(entry.label))) return false;
    try {
      const parsed = new URL(entry.url);
      return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
    } catch { return false; }
  });
}

function identityMatches(value: unknown, expected: SourceIdentity): boolean {
  try { assertSourceIdentity(value); return sourceIdentityKey(value) === sourceIdentityKey(expected); } catch { return false; }
}

function evidence(value: unknown, expected: EvidenceSubject): boolean {
  if (!object(value) || !object(value.subject) || value.subject.kind !== expected.kind || !identityMatches(value.subject.identity, expected.identity)) return false;
  if (expected.kind !== 'ticket' && value.subject.immutableId !== expected.immutableId) return false;
  return field(value.sourceVersion, nonempty) && isTimestamp(value.observedAt) && urls(value.sourceUrls) && object(value.contentHash)
    && value.contentHash.algorithm === 'sha256' && value.contentHash.normalization === 'canonical-json-v1'
    && typeof value.contentHash.value === 'string' && /^[0-9a-f]{64}$/.test(value.contentHash.value);
}

const content: Check = value => object(value) && ['plain', 'markdown'].includes(String(value.format)) && text(value.text);
const status: Check = value => object(value) && nonempty(value.id) && text(value.label)
  && (value.category === undefined || ['planned', 'active', 'done', 'cancelled', 'unknown'].includes(String(value.category)));

function validateNormalizedTicket(value: unknown): asserts value is NormalizedTicket {
  // Runtime boundary validation rejects nonportable metadata rather than coercing it.
  canonicalJson(value);
  require(object(value), 'ticket');
  assertSourceIdentity(value.identity);
  const identity = value.identity;
  for (const key of ['title', 'displayKey']) require(field(value[key], text), key);
  for (const key of ['description', 'acceptanceCriteria']) require(field(value[key], content), key);
  require(field(value.status, status), 'status');
  for (const key of ['createdAt', 'updatedAt']) require(field(value[key], isTimestamp), key);
  require(urls(value.sourceUrls), 'sourceUrls');
  require(object(value.vendorMetadata), 'vendorMetadata');
  require(evidence(value.evidence, { kind: 'ticket', identity }), 'evidence');
  const commentIds = new Set<string>();
  require(collection(value.comments, comment => {
    if (!object(comment) || !nonempty(comment.immutableId) || commentIds.has(comment.immutableId)) return false;
    commentIds.add(comment.immutableId);
    return identityMatches(comment.ticket, identity) && field(comment.body, content)
      && field(comment.author, author => object(author) && nonempty(author.id) && text(author.displayName))
      && field(comment.createdAt, isTimestamp) && field(comment.updatedAt, isTimestamp)
      && urls(comment.sourceUrls) && object(comment.vendorMetadata)
      && evidence(comment.evidence, { kind: 'comment', identity, immutableId: comment.immutableId });
  }), 'comments');
  require(collection(value.relationships, relation => {
    if (!object(relation) || !identityMatches(relation.source, identity)) return false;
    if (object(relation.target) && relation.target.state === 'unresolved') {
      if ('immutableId' in relation.target || !nonempty(relation.target.connector) || !nonempty(relation.target.instance)
        || (relation.target.displayKey !== undefined && !nonempty(relation.target.displayKey)) || !diagnostic(relation.target.diagnostic)) return false;
    } else {
      if (object(relation.target) && 'state' in relation.target) return false;
      try { assertSourceIdentity(relation.target); } catch { return false; }
    }
    return nonempty(relation.kind) && nonempty(relation.sourceType) && ['outbound', 'inbound', 'undirected'].includes(String(relation.direction))
      && (relation.label === undefined || text(relation.label))
      && (relation.immutableId === undefined || nonempty(relation.immutableId)) && urls(relation.sourceUrls) && object(relation.vendorMetadata);
  }), 'relationships');
  const attachmentIds = new Set<string>();
  require(collection(value.attachments, attachment => {
    if (!object(attachment) || !nonempty(attachment.immutableId) || attachmentIds.has(attachment.immutableId)) return false;
    attachmentIds.add(attachment.immutableId);
    return field(attachment.filename, text) && field(attachment.mediaType, text)
      && field(attachment.sizeBytes, size => typeof size === 'number' && Number.isSafeInteger(size) && size >= 0)
      && urls(attachment.sourceUrls) && object(attachment.vendorMetadata);
  }), 'attachments');
}

/** A content-free class marks validation failures without depending on error text. */
export function assertNormalizedTicket(value: unknown): asserts value is NormalizedTicket {
  try { validateNormalizedTicket(value); }
  catch (error) {
    if (error instanceof NormalizedDataError) throw error;
    throw new NormalizedDataError();
  }
}
