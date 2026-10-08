import { createEvidence, isTimestamp } from '../../core/evidence.js';
import { assertSourceIdentity, available, missing } from '../../core/model.js';
import { assertNormalizedTicket } from '../../core/validation.js';
import type { Attachment, Collection, Diagnostic, Field, JsonValue, NormalizedTicket, Relationship, SourceComment, SourceIdentity, SourceStatus, VendorMetadata } from '../../core/model.js';
import { normalizeJiraRichText } from './rich-text.js';

export const JIRA_CONNECTOR_ID = 'jira-cloud';

export interface JiraNormalizationOptions {
  /** The exact stable cloudId, never a mutable hostname, project name, or display key. */
  readonly instance: string;
  /** Canonical HTTPS Jira site origin, independent of the REST transport origin. */
  readonly siteUrl: string;
  readonly observedAt: string;
  /** Explicit custom field ID. Names such as "Acceptance Criteria" are never guessed. */
  readonly acceptanceCriteriaField?: string;
}

export interface JiraCommentNormalizationOptions extends JiraNormalizationOptions {
  readonly ticket: SourceIdentity;
  readonly displayKey?: string;
}

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const absent = (value: unknown): boolean => value === undefined || value === null;
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const diagnostic = (code: string, message: string): Diagnostic => ({ code, message });
const unsupported = (message: string): Field<never> => ({ state: 'unsupported', diagnostic: diagnostic('jira-field-format-unsupported', message) });
const deferred = <T>(family: string): Collection<T> => ({ state: 'not-requested', diagnostic: diagnostic('separate-pagination', `${family} require the connector's separate retrieval operation.`) });

/** Jira IDs are source strings; numeric attachment IDs are allowed only losslessly. */
function sourceId(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined;
  if (!nonempty(value) || value === '.' || value === '..' || value !== value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  try { encodeURIComponent(value); return value; } catch { return undefined; }
}

function siteOrigin(options: JiraNormalizationOptions): string {
  if (!nonempty(options.instance) || options.instance !== options.instance.trim() || /[\u0000-\u001f\u007f]/u.test(options.instance)) throw new Error('Jira normalization requires an explicit stable instance ID.');
  if (!isTimestamp(options.observedAt)) throw new Error('Jira normalization requires an ISO observation timestamp with an explicit offset.');
  if (options.acceptanceCriteriaField !== undefined && !/^customfield_\d+$/.test(options.acceptanceCriteriaField)) throw new Error('Jira acceptance criteria require an explicit customfield ID.');
  try {
    const url = new URL(options.siteUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || options.siteUrl !== options.siteUrl.trim() || /[\u0000-\u0020\u007f\\]/u.test(options.siteUrl)) throw new Error();
    return url.origin;
  } catch { throw new Error('Jira siteUrl must be a credential-free HTTPS site origin without a path, query, or fragment.'); }
}

function textField(value: unknown, label: string): Field<string> {
  if (absent(value)) return missing(`The Jira ${label} was absent from the source response.`);
  return typeof value === 'string' ? available(value) : unsupported(`The Jira ${label} was not text.`);
}

/** Jira examples use +0000; the core requires +00:00. Preserve explicit source offset. */
export function normalizeJiraTimestamp(value: unknown): Field<string> {
  if (absent(value)) return missing('The Jira timestamp was absent from the source response.');
  if (typeof value !== 'string') return unsupported('The Jira timestamp was not a supported ISO datetime.');
  const timestamp = value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  return isTimestamp(timestamp) ? available(timestamp) : unsupported('The Jira timestamp was not a valid ISO datetime with an explicit offset.');
}

function statusField(value: unknown): Field<SourceStatus> {
  if (absent(value)) return missing('The Jira status was absent from the source response.');
  if (!object(value) || !sourceId(value.id) || typeof value.name !== 'string') return unsupported('The Jira status did not contain an ID and text label.');
  const key = object(value.statusCategory) ? value.statusCategory.key : undefined;
  const categories: Record<string, SourceStatus['category']> = { new: 'planned', indeterminate: 'active', done: 'done' };
  const category = typeof key === 'string' && Object.hasOwn(categories, key) ? categories[key]! : 'unknown';
  return available({ id: sourceId(value.id)!, label: value.name, category });
}

function namedMetadata(value: unknown, extra: readonly string[] = []): JsonValue | undefined {
  if (!object(value)) return undefined;
  const result: Record<string, JsonValue> = {};
  const id = sourceId(value.id);
  if (id !== undefined) result.id = id;
  for (const key of ['name', ...extra]) if (typeof value[key] === 'string') result[key] = value[key];
  return Object.keys(result).length ? result : undefined;
}

function person(value: unknown): Field<{ readonly id: string; readonly displayName: string }> {
  if (absent(value)) return missing('The Jira comment author was absent from the source response.');
  if (!object(value) || !nonempty(value.accountId)) return unsupported('The Jira author did not provide an account ID.');
  if (typeof value.displayName !== 'string') return { state: 'partial', value: { id: value.accountId, displayName: '' }, diagnostics: [diagnostic('jira-author-name-missing', 'The Jira author account ID was available, but its display name was missing.')] };
  return available({ id: value.accountId, displayName: value.displayName });
}

function attachments(value: unknown, origin: string): Collection<Attachment> {
  if (absent(value)) return { state: 'unavailable', diagnostic: diagnostic('jira-attachments-missing', 'Attachment metadata was not provided by this Jira response.') };
  if (!Array.isArray(value)) return { state: 'unavailable', diagnostic: diagnostic('jira-attachments-invalid', 'The Jira attachment collection had an unsupported shape.') };
  const items: Attachment[] = [];
  const seen = new Set<string>();
  const problems: Diagnostic[] = [];
  for (const entry of value) {
    const id = object(entry) ? sourceId(entry.id) : undefined;
    if (!object(entry) || id === undefined || seen.has(id)) {
      if (problems.length === 0) problems.push(diagnostic('jira-attachments-partial', 'Malformed or duplicate attachment records were omitted.'));
      continue;
    }
    seen.add(id);
    const metadata: Record<string, JsonValue> = {};
    const created = normalizeJiraTimestamp(entry.created);
    if (created.state === 'available') metadata.createdAt = created.value;
    const sizeBytes = absent(entry.size) ? missing('The Jira attachment size was absent.') : typeof entry.size === 'number' && Number.isSafeInteger(entry.size) && entry.size >= 0 ? available(entry.size) : unsupported('The Jira attachment size was not a nonnegative safe integer.');
    items.push({
      immutableId: id, filename: textField(entry.filename, 'attachment filename'), mediaType: textField(entry.mimeType, 'attachment media type'), sizeBytes,
      sourceUrls: [{ url: `${origin}/rest/api/3/attachment/${encodeURIComponent(id)}`, label: 'Attachment metadata' }, { url: `${origin}/rest/api/3/attachment/content/${encodeURIComponent(id)}`, label: 'Attachment content (not downloaded)' }],
      vendorMetadata: metadata,
    });
  }
  return problems.length ? { state: 'partial', items, diagnostics: [problems[0]!, ...problems.slice(1)] } : { state: 'complete', items };
}

function issueMetadata(fields: Record<string, unknown>, options: JiraNormalizationOptions): VendorMetadata {
  const metadata: Record<string, JsonValue> = {};
  const project = namedMetadata(fields.project, ['key']);
  if (project !== undefined) metadata.project = project;
  const issueType = namedMetadata(fields.issuetype);
  if (issueType !== undefined && typeof issueType === 'object' && !Array.isArray(issueType) && issueType !== null) {
    if (object(fields.issuetype) && typeof fields.issuetype.subtask === 'boolean') issueType.subtask = fields.issuetype.subtask;
    metadata.issueType = issueType;
  }
  if (object(fields.status) && object(fields.status.statusCategory)) {
    const category = namedMetadata(fields.status.statusCategory, ['key']);
    if (category !== undefined) metadata.statusCategory = category;
  }
  if (options.acceptanceCriteriaField !== undefined) metadata.acceptanceCriteriaField = options.acceptanceCriteriaField;
  return metadata;
}

/** Pure normalization of one response; embedded comment pages never prove completeness. */
export function normalizeJiraIssue(raw: unknown, options: JiraNormalizationOptions): NormalizedTicket {
  const origin = siteOrigin(options);
  const id = object(raw) ? sourceId(raw.id) : undefined;
  if (!object(raw) || id === undefined) throw new Error('Jira issue normalization requires an immutable issue ID.');
  if (raw.fields !== undefined && !object(raw.fields)) throw new Error('Jira issue normalization requires an object-shaped fields payload.');
  const fields = object(raw.fields) ? raw.fields : {};
  const identity: SourceIdentity = { connector: JIRA_CONNECTOR_ID, instance: options.instance, immutableId: id };
  const sourceUrls = [{ url: `${origin}/rest/api/3/issue/${encodeURIComponent(id)}`, label: 'Jira issue source' }];
  const acceptanceCriteria = options.acceptanceCriteriaField === undefined
    ? { state: 'unconfigured' as const, diagnostic: diagnostic('criteria-unconfigured', 'No acceptance-criteria custom field ID was configured.') }
    : normalizeJiraRichText(Object.hasOwn(fields, options.acceptanceCriteriaField) ? fields[options.acceptanceCriteriaField] : undefined);
  const updatedAt = normalizeJiraTimestamp(fields.updated);
  const data = {
    identity, displayKey: textField(raw.key, 'display key'), title: textField(fields.summary, 'summary'),
    description: normalizeJiraRichText(fields.description), acceptanceCriteria, status: statusField(fields.status),
    createdAt: normalizeJiraTimestamp(fields.created), updatedAt, sourceUrls,
    comments: deferred<SourceComment>('Comments'), relationships: deferred<Relationship>('Relationships'),
    attachments: attachments(fields.attachment, origin), vendorMetadata: issueMetadata(fields, options),
  };
  const result = { ...data, evidence: createEvidence({ subject: { kind: 'ticket', identity }, sourceVersion: updatedAt, content: data, observedAt: options.observedAt, sourceUrls }) };
  assertNormalizedTicket(result);
  return result;
}

/** REST snapshots contain extant comments, not deletion tombstones. Absence is not deletion. */
export function normalizeJiraComment(raw: unknown, options: JiraCommentNormalizationOptions): SourceComment {
  const origin = siteOrigin(options);
  assertSourceIdentity(options.ticket);
  if (options.ticket.connector !== JIRA_CONNECTOR_ID || options.ticket.instance !== options.instance || sourceId(options.ticket.immutableId) === undefined) throw new Error('The Jira comment ticket must belong to the configured connector and instance.');
  const id = object(raw) ? sourceId(raw.id) : undefined;
  if (!object(raw) || id === undefined) throw new Error('Jira comment normalization requires an immutable comment ID.');
  const ticket = { connector: JIRA_CONNECTOR_ID, instance: options.instance, immutableId: options.ticket.immutableId };
  const createdAt = normalizeJiraTimestamp(raw.created);
  const updatedAt = normalizeJiraTimestamp(raw.updated);
  const sourceUrls = [{ url: `${origin}/rest/api/3/issue/${encodeURIComponent(ticket.immutableId)}/comment/${encodeURIComponent(id)}`, label: 'Jira comment source' }];
  const vendorMetadata: Record<string, JsonValue> = {};
  const updateAuthor = person(raw.updateAuthor);
  if (updateAuthor.state === 'available' || updateAuthor.state === 'partial') vendorMetadata.updateAuthor = { accountId: updateAuthor.value.id, displayName: updateAuthor.value.displayName };
  if (object(raw.author) && typeof raw.author.active === 'boolean') vendorMetadata.authorActive = raw.author.active;
  if (createdAt.state === 'available' && updatedAt.state === 'available') vendorMetadata.edited = Date.parse(updatedAt.value) > Date.parse(createdAt.value);
  const data = { immutableId: id, ticket, body: normalizeJiraRichText(raw.body), author: person(raw.author), createdAt, updatedAt, sourceUrls, vendorMetadata };
  return { ...data, evidence: createEvidence({ subject: { kind: 'comment', identity: ticket, immutableId: id }, sourceVersion: updatedAt, content: data, observedAt: options.observedAt, sourceUrls }) };
}
