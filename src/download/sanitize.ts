import { canonicalJson, contentHash } from '../core/evidence.js';
import type { NormalizedTicket, SourceIdentity } from '../core/model.js';
import { assertNormalizedTicket } from '../core/validation.js';
import { renderNormalizedBundle } from '../export/normalized.js';
import { assertSafeOutputContent, OutputError } from '../output/policy.js';

import { MAX_REDACTION_TEXT, redactAdditional, REDACTED as redacted } from './additional-redaction.js';
const diagnostic = { code: 'download-redacted', message: 'Known sensitive fields or credential patterns were removed before download.' };
const email = /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9.-]*[A-Z0-9])?\.[A-Z]{2,}/giu;
const sensitiveParameter = /(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|passwd|authorization|cookie|signature|sig|secret|email|phone|address|account[_-]?id|x-amz-signature)\s*=/iu;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
function fail(): never {
  throw new OutputError('unsafe-content', 'Download contains unsafe identity or content; no source values are displayed.', 'credential-shaped-text', 'generated-document');
}

function additional(text: string): string {
  // Detector failures or scan limits must not leave partially scanned source on disk.
  try { return redactAdditional(text); } catch { fail(); }
}

function filterText(text: string): string {
  if (text.length > MAX_REDACTION_TEXT) fail();
  // Do not reinterpret Markdown escapes in safe links. The exporter owns the
  // final syntax-aware check; decoded suspicious URLs are removed in full.
  let result = text.replace(/\bhttps?:\/\/[^\s<>"')\]]+/giu, url => {
    let decoded = url;
    for (let i = 0; i < 3; i++) { try { const next = decodeURIComponent(decoded); if (next === decoded) break; decoded = next; } catch { break; } }
    const containsEmailOrUserinfo = decoded.includes('@')
      && (/https?:\/\/[^/]*@/iu.test(decoded) || new RegExp(email.source, 'iu').test(decoded));
    return sensitiveParameter.test(decoded) || containsEmailOrUserinfo || additional(decoded) !== decoded ? redacted : url;
  });
  result = result.replace(/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z ]+ )?PRIVATE KEY-----|$)/giu, redacted)
    .replace(/\bAuthorization\s*[:=]\s*["']?\s*(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.\-]+/giu, redacted)
    .replace(/\bBearer\s+[A-Za-z0-9+/_=.\-]{8,}/giu, redacted)
    .replace(/\bBasic\s+([A-Za-z0-9+/_=-]{8,})/giu, (match, token: string) => Buffer.from(token, 'base64').includes(0x3a) || !/^[A-Za-z]+(?:-[A-Za-z]+)*$/u.test(token) ? redacted : match)
    .replace(/(?:["']?(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|passwd|authorization|cookie|set[_-]?cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s`,;}]+)/giu, redacted)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/gu, redacted);
  return additional(result.includes('@') ? result.replace(email, redacted) : result);
}

/** Only non-personal adapter metadata needed for navigation/classification. */
function metadata(value: unknown): Record<string, unknown> {
  if (!object(value)) return {};
  const result: Record<string, unknown> = { downloadSanitization: 'known-patterns-v2' };
  for (const group of ['project', 'issueType', 'statusCategory']) {
    const source = value[group];
    if (!object(source)) continue;
    const selected: Record<string, unknown> = {};
    for (const key of ['id', 'key', 'name', ...(group === 'issueType' ? ['subtask', 'hierarchyLevel'] : [])]) {
      const item = source[key];
      if (typeof item === 'string') selected[key] = filterText(item);
      else if (typeof item === 'boolean' || typeof item === 'number') selected[key] = item;
    }
    result[group] = selected;
  }
  return result;
}

// Strict projection also removes unknown extension properties which the model's
// permissive validator accepts. Metadata has its own smaller nested allowlist.
const keys = new Set(['identity', 'connector', 'instance', 'immutableId', 'displayKey', 'title', 'description', 'acceptanceCriteria', 'status', 'createdAt', 'updatedAt', 'sourceUrls', 'comments', 'relationships', 'attachments', 'vendorMetadata', 'evidence', 'state', 'value', 'diagnostic', 'diagnostics', 'code', 'message', 'retryable', 'format', 'text', 'id', 'label', 'category', 'items', 'ticket', 'body', 'author', 'source', 'target', 'kind', 'sourceType', 'direction', 'filename', 'mediaType', 'sizeBytes', 'subject', 'sourceVersion', 'contentHash', 'algorithm', 'normalization', 'observedAt', 'url']);
function project(value: unknown): unknown {
  if (typeof value === 'string') return filterText(value);
  if (Array.isArray(value)) return value.map(project);
  if (!object(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (!keys.has(key)) continue;
    if (key === 'vendorMetadata') result[key] = metadata(child);
    else if (key === 'author') result[key] = { state: 'missing', diagnostic };
    else if (key === 'sourceUrls' && Array.isArray(child)) result[key] = child.flatMap(source => {
      if (!object(source) || typeof source.url !== 'string') return [];
      if (filterText(source.url) !== source.url) return [];
      return [project(source)];
    });
    else result[key] = project(child);
  }
  if (('value' in value || 'items' in value) && canonicalJson(result) !== canonicalJson(value)) {
    if (value.state === 'available' || value.state === 'complete' || value.state === 'partial') {
      result.state = 'partial';
      const existing = Array.isArray(result.diagnostics) ? result.diagnostics : [];
      result.diagnostics = [...existing.filter(item => !object(item) || item.code !== diagnostic.code), diagnostic];
    }
  }
  return result;
}

function identity(identity: SourceIdentity): void {
  for (const value of Object.values(identity)) {
    if (filterText(value) !== value || /\b(?:Basic|Bearer)\s+[A-Za-z0-9+/_=-]{8,}/iu.test(value)) fail();
    assertSafeOutputContent(value);
  }
}
function immutableId(value: string): void { identity({ connector: 'source', instance: 'source', immutableId: value }); }

/**
 * Pure, deterministic pre-persistence filter. Known patterns, not arbitrary PII
 * detection: names/addresses in prose cannot reliably be inferred. Credentials
 * in structural identities fail closed; identities are never silently rewritten.
 */
export function sanitizeDownloadTicket(ticket: NormalizedTicket): NormalizedTicket {
  assertNormalizedTicket(ticket);
  identity(ticket.identity);
  if ('items' in ticket.comments) for (const comment of ticket.comments.items) { identity(comment.ticket); immutableId(comment.immutableId); }
  if ('items' in ticket.attachments) for (const attachment of ticket.attachments.items) immutableId(attachment.immutableId);
  if ('items' in ticket.relationships) for (const relation of ticket.relationships.items) {
    identity(relation.source);
    if ('immutableId' in relation.target) identity(relation.target);
    else identity({ connector: relation.target.connector, instance: relation.target.instance, immutableId: 'unresolved' });
    if (relation.immutableId !== undefined) immutableId(relation.immutableId);
  }
  let clean = project(ticket) as NormalizedTicket;
  // The hash describes exactly the retained facts, not the pre-redaction input.
  if ('items' in clean.comments) clean = { ...clean, comments: { ...clean.comments, items: clean.comments.items.map(comment => {
    const { evidence, ...facts } = comment;
    return { ...facts, evidence: { ...evidence, contentHash: contentHash(facts) } };
  }) } };
  const { evidence, ...facts } = clean;
  clean = { ...facts, evidence: { ...evidence, contentHash: contentHash(facts) } };
  assertNormalizedTicket(clean);
  // Reuse the complete syntax-aware safety gate, including Basic prose and
  // smart-link regressions. Rendering is in memory only; nothing is persisted.
  renderNormalizedBundle([clean], { snapshotAt: clean.evidence.observedAt });
  return clean;
}
