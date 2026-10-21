import { createHash } from 'node:crypto';
import type { Connector, ConnectorCapabilities, Page, PageRequest, ChangePage, ChangeCheckpoint, Authentication, SourceScope } from '../contract.js';
import type { Diagnostic, Diagnostics, NormalizedTicket, Relationship, RetrievalGap, SourceComment, SourceIdentity } from '../../core/model.js';
import { normalizeJiraIssue, normalizeJiraComment, normalizeJiraRelationships, normalizeJiraTimestamp } from './normalize.js';
import { cancelled, createJiraRequester, fail, JiraFailure } from './transport.js';
import type { JiraTransport, RetryPolicy } from './transport.js';
import { isTimestamp } from '../../core/evidence.js';
import { safeTicketKey } from '../../core/ticket-diagnostic.js';
import { DEFAULT_JIRA_OVERLAP_MS, jiraUpdatedSinceJql } from './incremental.js';

export interface JiraConnectorOptions {
  readonly instance: string;
  readonly siteUrl: string;
  readonly scope: { readonly kind: 'project' | 'jql'; readonly value: string };
  readonly transport: JiraTransport;
  readonly authentication?: (request?: { readonly credentialReference?: string; readonly signal?: AbortSignal }) => Promise<Authentication>;
  readonly acceptanceCriteriaField?: string;
  readonly epicLinkField?: string;
  readonly retry?: RetryPolicy;
  readonly now?: () => string;
  /** Inclusive discovery overlap; complete periodic reads still remain required. */
  readonly changeOverlapMs?: number;
}
interface Cursor {
  version: 1;
  binding: string;
  resource: string;
  createdAt: number;
  seen: string[];
  tokens: string[];
  position: string;
  total?: number;
  uncertain: boolean;
  checkpoint?: string;
}
interface DiscoveryIdentity {
  readonly identity: SourceIdentity;
  readonly sourceKey?: string;
  readonly sourceUpdatedAt?: string;
}
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function id(value: unknown): value is string { return typeof value === 'string' && /^\d+$/.test(value) && value.length <= 64; }
function diagnostic(code: string, message: string): Diagnostic { return { code, message }; }
function gap(error: unknown): RetrievalGap {
  if (!(error instanceof JiraFailure)) throw error;
  return { state: error.inaccessible ? 'inaccessible' : 'unavailable', diagnostic: error.diagnostic };
}
function page<T>(items: readonly T[], nextCursor: string | null, diagnostics: Diagnostic[]): Page<T> {
  return diagnostics.length
    ? { state: 'page', items, nextCursor, coverage: 'partial', diagnostics: diagnostics as unknown as Diagnostics }
    : { state: 'page', items, nextCursor, coverage: 'complete' };
}
const moving = () => diagnostic('jira-changing-results', 'Jira results changed or repeated during pagination. The scan is partial; restart before reconciliation.');

/** Fixture-tested Jira adapter. Raw injected transports require explicit authentication; use the API token factory for authenticated source reads. */
export class JiraConnector implements Connector {
  readonly id = 'jira-cloud';
  readonly instance: string;
  readonly scopeId = 'configured';
  readonly capabilities: ConnectorCapabilities = {
    authentication: 'credential-reference',
    scopeDiscovery: { state: 'partial', diagnostic: diagnostic('configured-scope-only', 'Only the explicitly configured scope is listed; account-wide project discovery is not implemented.') },
    tickets: { state: 'supported' }, comments: { state: 'supported' },
    relationships: { state: 'supported' },
    changes: { state: 'partial', diagnostic: diagnostic('jira-periodic-full-read-required', 'Timestamp discovery requires periodic full issue, comment and relationship reads. Jira search is eventually consistent and timestamp coverage is not guaranteed for every change.'), modes: ['updated-since'] },
  };
  private readonly options: JiraConnectorOptions;
  private readonly request: ReturnType<typeof createJiraRequester>;
  private readonly binding: string;
  /** Opaque source/configuration binding for adapter-owned durable checkpoints. */
  get checkpointBinding(): string { return this.binding; }
  constructor(options: JiraConnectorOptions) {
    if (!options.instance.trim() || options.instance !== options.instance.trim() || /[\u0000-\u001f\u007f]/u.test(options.instance) || options.instance.length > 255 || !['project', 'jql'].includes(options.scope.kind)
      || !options.scope.value.trim() || options.scope.value.length > 100_000 || /\x00/.test(options.scope.value)
      || (options.scope.kind === 'project' && !/^[A-Za-z][A-Za-z0-9_]*$/.test(options.scope.value))) throw new Error('Invalid Jira instance or project/JQL configuration.');
    let site: URL;
    try { site = new URL(options.siteUrl); } catch { throw new Error('Jira site URL must be an HTTPS origin without credentials.'); }
    if (site.protocol !== 'https:' || site.username || site.password || site.search || site.hash || site.pathname !== '/' || site.port || options.siteUrl !== options.siteUrl.trim() || /[\u0000-\u0020\u007f\\]/u.test(options.siteUrl)) throw new Error('Jira site URL must be an HTTPS origin without credentials.');
    if (options.acceptanceCriteriaField !== undefined && !/^customfield_\d+$/.test(options.acceptanceCriteriaField)) throw new Error('Acceptance criteria require an explicit Jira customfield ID.');
    if (options.epicLinkField !== undefined && !/^customfield_\d+$/.test(options.epicLinkField)) throw new Error('Epic links require an explicit Jira customfield ID.');
    if (options.changeOverlapMs !== undefined && (!Number.isSafeInteger(options.changeOverlapMs) || options.changeOverlapMs < 60_000 || options.changeOverlapMs > 86_400_000)) throw new Error('Jira change overlap must be from one minute to twenty-four hours.');
    this.options = { ...options, scope: { ...options.scope }, siteUrl: site.origin };
    this.instance = options.instance;
    this.request = createJiraRequester(options.transport, options.retry);
    this.binding = createHash('sha256').update(JSON.stringify([this.id, this.instance, site.origin, options.scope.kind, options.scope.value, options.acceptanceCriteriaField ?? null, options.epicLinkField ?? null, options.changeOverlapMs ?? DEFAULT_JIRA_OVERLAP_MS])).digest('hex');
  }
  async authenticate(request?: { readonly credentialReference?: string; readonly signal?: AbortSignal }): Promise<Authentication> {
    cancelled(request?.signal);
    if (this.options.authentication) return this.options.authentication(request);
    return { state: 'unsupported', diagnostic: diagnostic('jira-auth-not-configured', 'No API token session was configured. An injected fixture transport alone is not proof of authentication.') };
  }
  async discoverScopes(request: PageRequest = {}): Promise<Page<SourceScope>> {
    cancelled(request.signal);
    if (request.pageCursor !== undefined) return gap(fail('jira-cursor', 'Configured scope discovery has no continuation cursor.'));
    return { state: 'page', coverage: 'complete', nextCursor: null, items: [{ id: this.scopeId, name: this.options.scope.value, sourceUrls: [{ url: this.options.siteUrl }], vendorMetadata: { kind: this.options.scope.kind, configuredOnly: true } }] };
  }
  private cursor(resource: string, encoded?: string): Cursor {
    const search = resource === 'search' || resource.startsWith('changes:');
    if (encoded === undefined) return { version: 1, binding: this.binding, resource, createdAt: Date.now(), seen: [], tokens: [], position: search ? '' : '0', uncertain: false };
    try {
      if (!/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length > 2_000_000) throw new Error();
      const raw: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (!object(raw) || raw.version !== 1 || raw.binding !== this.binding || raw.resource !== resource
        || !Number.isSafeInteger(raw.createdAt) || Number(raw.createdAt) > Date.now() || Date.now() - Number(raw.createdAt) > 86_400_000
        || !Array.isArray(raw.seen) || raw.seen.length > 100_000 || !raw.seen.every(id) || new Set(raw.seen).size !== raw.seen.length
        || !Array.isArray(raw.tokens) || raw.tokens.length > 10_000 || !raw.tokens.every(x => typeof x === 'string' && x.length <= 8192)
        || typeof raw.position !== 'string' || raw.position.length > 8192 || typeof raw.uncertain !== 'boolean'
        || (raw.total !== undefined && (!Number.isSafeInteger(raw.total) || Number(raw.total) < 0))
        || (raw.checkpoint !== undefined && !isTimestamp(raw.checkpoint))) throw new Error();
      if (!search && (!/^\d+$/.test(raw.position) || !Number.isSafeInteger(Number(raw.position)))) throw new Error();
      return raw as unknown as Cursor;
    } catch { throw fail('jira-cursor', 'Invalid, expired or differently scoped Jira checkpoint. Restart the scan.'); }
  }
  private continuation(cursor: Cursor, diagnostics: Diagnostic[]): string | null {
    cursor.uncertain ||= diagnostics.length > 0;
    if (cursor.seen.length > 100_000 || cursor.tokens.length > 10_000) {
      diagnostics.push(diagnostic('jira-scan-limit', 'Jira scan checkpoint limit reached. Narrow the scope; reconciliation is incomplete.'));
      return null;
    }
    const encoded = Buffer.from(JSON.stringify(cursor)).toString('base64url');
    if (encoded.length > 2_000_000) { diagnostics.push(diagnostic('jira-scan-limit', 'Jira checkpoint size limit reached. Narrow the scope.')); return null; }
    return encoded;
  }
  private pageSize(request: PageRequest): number {
    const size = request.pageSize ?? 50;
    if (!Number.isSafeInteger(size) || size < 1 || size > 100) throw fail('jira-page-size', 'Jira page size must be an integer from 1 to 100.');
    return size;
  }
  /** Discovery can be durably queued using immutable IDs and the opaque nextCursor. */
  async discoverTicketIds(request: PageRequest & { readonly scopeId: string }): Promise<Page<SourceIdentity>> {
    const result = await this.discoverIds(request, 'search');
    return result.state === 'page' ? { ...result, items: result.items.map(item => item.identity) } : result;
  }
  private async discoverIds(request: PageRequest & { readonly scopeId: string }, resource: string, jqlOverride?: string, checkpoint?: string): Promise<Page<DiscoveryIdentity>> {
    try {
      cancelled(request.signal);
      if (request.scopeId !== this.scopeId) throw fail('jira-scope', 'Use the explicitly configured Jira scope.');
      const maxResults = this.pageSize(request);
      const cursor = this.cursor(resource, request.pageCursor);
      if (checkpoint !== undefined && request.pageCursor === undefined) cursor.checkpoint = checkpoint;
      if (this.options.scope.kind === 'project' && request.pageCursor === undefined) {
        // Jira can hide restricted projects from search as an empty set. Check it explicitly.
        const project = await this.request({ method: 'GET', path: `/rest/api/3/project/${encodeURIComponent(this.options.scope.value)}` }, request.signal);
        if (!object(project) || !id(project.id)) throw fail('jira-project-response', 'Jira returned an invalid project response.');
      }
      const jql = jqlOverride ?? (this.options.scope.kind === 'jql' ? this.options.scope.value : `project = "${this.options.scope.value}"`);
      const revisions = resource.startsWith('changes:');
      const raw = await this.request({ method: 'POST', path: '/rest/api/3/search/jql', body: { jql, maxResults, fields: revisions ? ['id', 'updated'] : ['id'], ...(cursor.position ? { nextPageToken: cursor.position } : {}) } }, request.signal);
      if (!object(raw) || !Array.isArray(raw.issues) || raw.issues.length > maxResults || typeof raw.isLast !== 'boolean') throw fail('jira-response', 'Jira search returned malformed pagination or issue data.');
      const diagnostics: Diagnostic[] = cursor.uncertain ? [moving()] : [];
      const seen = new Set(cursor.seen);
      const items: DiscoveryIdentity[] = [];
      for (const issue of raw.issues) {
        if (!object(issue) || !id(issue.id)) { diagnostics.push(diagnostic('jira-invalid-issue', 'A discovery result had no valid immutable ID and could not be queued.')); continue; }
        if (seen.has(issue.id)) { diagnostics.push(moving()); continue; }
        seen.add(issue.id);
        const updated = normalizeJiraTimestamp(revisions && object(issue.fields) ? issue.fields.updated : undefined);
        const sourceKey = safeTicketKey(issue.key);
        items.push({ identity: { connector: this.id, instance: this.instance, immutableId: issue.id },
          ...(sourceKey === undefined ? {} : { sourceKey }),
          ...(updated.state === 'available' ? { sourceUpdatedAt: updated.value } : {}) });
      }
      cursor.seen = [...seen];
      if (seen.size > 100_000) diagnostics.push(diagnostic('jira-scan-limit', 'Jira scan identity limit reached. Narrow the scope; reconciliation is incomplete.'));
      let nextCursor: string | null = null;
      if (raw.isLast) {
        if (raw.nextPageToken !== undefined && raw.nextPageToken !== null && raw.nextPageToken !== '') diagnostics.push(diagnostic('jira-pagination', 'Jira returned contradictory final-page metadata.'));
      } else if (typeof raw.nextPageToken !== 'string' || !raw.nextPageToken || raw.nextPageToken.length > 8192 || cursor.tokens.includes(raw.nextPageToken)) {
        diagnostics.push(diagnostic('jira-pagination', 'Jira returned a missing, invalid or repeated next-page token. The scan is incomplete.'));
      } else {
        cursor.position = raw.nextPageToken;
        cursor.tokens.push(raw.nextPageToken);
        nextCursor = this.continuation(cursor, diagnostics);
      }
      return page(items, nextCursor, diagnostics);
    } catch (error) { return gap(error); }
  }
  async listTickets(request: PageRequest & { readonly scopeId: string }): Promise<Page<NormalizedTicket>> {
    const discovered = await this.discoverTicketIds(request);
    if (discovered.state !== 'page') return discovered;
    const diagnostics: Diagnostic[] = discovered.coverage === 'partial' ? [...discovered.diagnostics] : [];
    const items: NormalizedTicket[] = [];
    let detailFailed = false;
    for (const identity of discovered.items) {
      cancelled(request.signal);
      const result = await this.readTicket(identity, request.signal);
      if (result.state === 'ticket') items.push(result.ticket);
      else { detailFailed = true; diagnostics.push({ ...result.diagnostic, message: `Issue ID ${identity.immutableId}: ${result.diagnostic.message}` }); }
    }
    // This convenience cursor must never skip failed detail work on a fresh resume.
    // Durable callers should queue discoverTicketIds results, then call readTicket.
    return page(items, detailFailed ? null : discovered.nextCursor, diagnostics);
  }
  /** Retrieval failures retain the known identity for retry; never infer deletion. */
  async readTicket(identity: SourceIdentity, signal?: AbortSignal): Promise<{ state: 'ticket'; ticket: NormalizedTicket } | RetrievalGap> {
    try {
      cancelled(signal);
      this.checkIdentity(identity);
      const fields = ['summary', 'description', 'status', 'created', 'updated', 'attachment', 'project', 'issuetype'];
      if (this.options.acceptanceCriteriaField) fields.push(this.options.acceptanceCriteriaField);
      const raw = await this.request({ method: 'GET', path: `/rest/api/3/issue/${identity.immutableId}`, query: { fields: fields.join(',') } }, signal);
      if (!object(raw) || raw.id !== identity.immutableId) throw fail('jira-identity-mismatch', 'Jira detail response did not match the requested immutable issue ID.');
      try { return { state: 'ticket', ticket: normalizeJiraIssue(raw, this.normalization()) }; }
      catch { throw fail('jira-invalid-issue', 'Jira issue data could not be normalized. The issue remains pending for retry.'); }
    } catch (error) { return gap(error); }
  }
  private checkIdentity(identity: SourceIdentity): void {
    if (identity.connector !== this.id || identity.instance !== this.instance || !id(identity.immutableId)) throw fail('jira-source-mismatch', 'Ticket identity does not belong to this Jira source.');
  }
  private normalization() {
    return { instance: this.instance, siteUrl: this.options.siteUrl, observedAt: this.options.now?.() ?? new Date().toISOString(), ...(this.options.acceptanceCriteriaField ? { acceptanceCriteriaField: this.options.acceptanceCriteriaField } : {}), ...(this.options.epicLinkField ? { epicLinkField: this.options.epicLinkField } : {}) };
  }
  async listComments(request: PageRequest & { readonly ticket: SourceIdentity }): Promise<Page<SourceComment>> {
    try {
      cancelled(request.signal);
      this.checkIdentity(request.ticket);
      const maxResults = this.pageSize(request);
      const cursor = this.cursor(`comments:${request.ticket.immutableId}`, request.pageCursor);
      const startAt = Number(cursor.position);
      const raw = await this.request({ method: 'GET', path: `/rest/api/3/issue/${request.ticket.immutableId}/comment`, query: { startAt: String(startAt), maxResults: String(maxResults), orderBy: 'created' } }, request.signal);
      if (!object(raw) || !Array.isArray(raw.comments) || raw.comments.length > maxResults || raw.startAt !== startAt || !Number.isSafeInteger(raw.total) || Number(raw.total) < 0) throw fail('jira-comment-pagination', 'Jira returned invalid comment pagination.');
      const diagnostics: Diagnostic[] = cursor.uncertain ? [moving()] : [];
      if (cursor.total !== undefined && cursor.total !== raw.total) diagnostics.push(moving());
      cursor.total = Number(raw.total);
      const items: SourceComment[] = [];
      const seen = new Set(cursor.seen);
      for (const rawComment of raw.comments) {
        if (!object(rawComment) || !id(rawComment.id)) { diagnostics.push(diagnostic('jira-invalid-comment', 'A comment had no valid immutable ID and could not be normalized.')); continue; }
        if (seen.has(rawComment.id)) { diagnostics.push(moving()); continue; }
        seen.add(rawComment.id);
        try { items.push(normalizeJiraComment(rawComment, { ...this.normalization(), ticket: request.ticket })); }
        catch { diagnostics.push(diagnostic('jira-invalid-comment', 'A comment could not be normalized; retrieved comments are partial.')); }
      }
      cursor.seen = [...seen];
      if (seen.size > 100_000) diagnostics.push(diagnostic('jira-scan-limit', 'Jira comment identity limit reached. Retrieval is incomplete.'));
      const next = startAt + raw.comments.length;
      let nextCursor: string | null = null;
      if (next < Number(raw.total)) {
        if (next === startAt) diagnostics.push(diagnostic('jira-comment-pagination', 'Jira returned an empty nonfinal comment page. Retrieval is incomplete.'));
        else { cursor.position = String(next); cursor.tokens.push(cursor.position); nextCursor = this.continuation(cursor, diagnostics); }
      } else if (next !== raw.total || seen.size !== raw.total) diagnostics.push(moving());
      return page(items, nextCursor, diagnostics);
    } catch (error) { return gap(error); }
  }
  async listRelationships(request: PageRequest & { readonly ticket: SourceIdentity }): Promise<Page<Relationship>> {
    try {
      cancelled(request.signal);
      this.checkIdentity(request.ticket);
      this.pageSize(request);
      if (request.pageCursor !== undefined) throw fail('jira-cursor', 'Jira issue relationship fields are a single bounded snapshot with no continuation cursor.');
      const fields = ['parent', 'subtasks', 'issuelinks'];
      if (this.options.epicLinkField !== undefined) fields.push(this.options.epicLinkField);
      const raw = await this.request({ method: 'GET', path: `/rest/api/3/issue/${request.ticket.immutableId}`, query: { fields: fields.join(',') } }, request.signal);
      if (!object(raw) || raw.id !== request.ticket.immutableId) throw fail('jira-identity-mismatch', 'Jira relationship response did not match the requested immutable issue ID.');
      const relationships = normalizeJiraRelationships(raw, this.normalization());
      if (relationships.state === 'complete' || relationships.state === 'partial') return page(relationships.items, null, relationships.state === 'partial' ? [...relationships.diagnostics] : []);
      if (relationships.state === 'not-requested') throw fail('jira-relationships-missing', 'Jira relationship fields were not retrieved.');
      return relationships;
    } catch (error) { return gap(error); }
  }
  async discoverChanges(request: PageRequest & { readonly scopeId: string; readonly since?: ChangeCheckpoint }): Promise<ChangePage> {
    try {
      cancelled(request.signal);
      const scope = this.options.scope.kind === 'jql' ? this.options.scope.value : `project = "${this.options.scope.value}"`;
      const jql = request.since === undefined ? scope : jiraUpdatedSinceJql(scope, request.since, this.options.changeOverlapMs ?? DEFAULT_JIRA_OVERLAP_MS);
      const resource = `changes:${createHash('sha256').update(JSON.stringify([request.since ?? null, jql])).digest('hex')}`;
      const prior = request.pageCursor === undefined ? undefined : this.cursor(resource, request.pageCursor);
      const checkpoint = prior?.checkpoint ?? this.options.now?.() ?? new Date().toISOString();
      if (!isTimestamp(checkpoint) || (prior !== undefined && prior.checkpoint === undefined)
        || (request.since !== undefined && Date.parse(request.since.value) > Date.parse(checkpoint))) throw fail('jira-change-checkpoint', 'Jira change checkpoint is invalid or ahead of the scan clock. Restart with a valid checkpoint.');
      const discovered = await this.discoverIds(request, resource, jql, checkpoint);
      if (discovered.state !== 'page') return discovered;
      return {
        ...discovered, items: discovered.items.map(item => ({ ...item, kind: 'upsert' as const })),
        // A candidate only. Core must durably retain all discoveries before saving it.
        checkpoint: discovered.nextCursor === null && discovered.coverage === 'complete' ? { kind: 'updated-since', value: checkpoint } : null,
      };
    } catch (error) { return gap(error); }
  }
}
