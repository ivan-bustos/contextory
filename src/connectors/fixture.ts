import { createEvidence } from '../core/evidence.js';
import { available, missing, sourceIdentityKey } from '../core/model.js';
import { assertNormalizedTicket } from '../core/validation.js';
import type { Attachment, Collection, Diagnostic, Field, JsonValue, NormalizedTicket, Relationship, RetrievalGap, SourceComment, SourceIdentity, SourceStatus, TextContent, VendorMetadata } from '../core/model.js';
import type { Authentication, ChangePage, Connector, ConnectorCapabilities, Page, PageRequest, SourceScope } from './contract.js';

export const FIXTURE_CONNECTOR_ID = 'storyboard-fixture';
const OBSERVED_AT = '2026-10-07T12:00:00Z';

export interface FixtureComment {
  readonly id: string;
  readonly body?: string | null;
  readonly author?: { readonly id: string; readonly displayName: string };
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly revision?: string;
  readonly metadata?: VendorMetadata;
}

export interface FixtureTicket {
  readonly id: string;
  readonly scopeId: string;
  readonly key?: string;
  readonly title?: string;
  readonly description?: string | null;
  readonly fields?: { readonly [key: string]: JsonValue };
  readonly status?: SourceStatus;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly revision?: string;
  readonly comments?: readonly FixtureComment[];
  readonly relationships?: readonly {
    readonly targetId: string;
    readonly targetInstance?: string;
    readonly targetConnector?: string;
    readonly type: string;
    readonly direction?: 'outbound' | 'inbound' | 'undirected';
    readonly metadata?: VendorMetadata;
  }[];
  readonly attachments?: readonly Attachment[];
  readonly metadata?: VendorMetadata;
}

type Family = 'scopes' | 'tickets' | 'comments' | 'relationships';
export interface FixtureOptions {
  readonly instance?: string;
  readonly tickets?: readonly FixtureTicket[];
  /** Explicit source field ID. Display names are never guessed. */
  readonly acceptanceCriteriaField?: string;
  readonly observedAt?: string;
  readonly gaps?: Partial<Record<Family, RetrievalGap>>;
  readonly partial?: Partial<Record<Family, Diagnostic>>;
}

/** Entirely synthetic, non-Jira source. Never performs network or filesystem IO. */
export const fixtureTickets: readonly FixtureTicket[] = [
  {
    id: 'work-1', scopeId: 'demo', key: 'DEMO-1', title: 'Preserve source provenance',
    description: 'Keep source facts separate from decisions.', fields: { criteria_v1: 'Source versions remain available.' },
    status: { id: 'doing', label: 'In progress', category: 'active' }, revision: '7',
    createdAt: '2026-10-01T09:00:00Z', updatedAt: '2026-10-07T11:00:00Z',
    comments: [{ id: 'comment-1', body: 'Use immutable IDs.', revision: '2', createdAt: '2026-10-06T10:00:00Z', author: { id: 'person-1', displayName: 'Example Person' } }],
    relationships: [{ targetId: 'work-2', type: 'illustrates-a-future-type', metadata: { sourceTypeId: 'future-42' } }],
    attachments: [{ immutableId: 'attachment-1', filename: available('requirements.pdf'), mediaType: available('application/pdf'), sizeBytes: available(1234), sourceUrls: [{ url: 'https://fixture.example/attachments/attachment-1' }], vendorMetadata: { synthetic: true } }],
    metadata: { sourceKind: 'story', arbitrary: { enabled: true, values: [0, false, null] } },
  },
  { id: 'work-2', scopeId: 'demo', key: 'DEMO-2', title: 'Known-empty content', description: null, fields: { criteria_v1: '' }, comments: [], relationships: [], attachments: [] },
  { id: 'work-3', scopeId: 'demo', key: 'DEMO-3', title: 'Missing source fields' },
];

const optionalText = (value: string | undefined, label: string): Field<string> => value === undefined ? missing(`${label} was not present in the source.`) : available(value);
const body = (value: string | null | undefined, label: string): Field<TextContent> => value === undefined ? missing(`${label} was not present in the source.`) : available({ format: 'plain', text: value ?? '' });
const deferred = <T>(family: string): Collection<T> => ({ state: 'not-requested', diagnostic: { code: 'separate-pagination', message: `${family} must be retrieved using its paged connector method.` } });

export class FixtureConnector implements Connector {
  readonly id = FIXTURE_CONNECTOR_ID;
  readonly instance: string;
  readonly capabilities: ConnectorCapabilities;
  private readonly options: FixtureOptions;
  private readonly records: readonly FixtureTicket[];

  constructor(options: FixtureOptions = {}) {
    this.options = structuredClone(options);
    this.instance = options.instance ?? 'synthetic-team';
    if (!this.instance.trim()) throw new Error('Fixture source instance must be nonempty.');
    this.records = structuredClone(options.tickets ?? fixtureTickets);
    const ids = new Set<string>();
    for (const record of this.records) {
      const key = sourceIdentityKey(this.identity(record.id));
      if (!record.scopeId.trim() || ids.has(key)) throw new Error('Fixture tickets require a scope and unique immutable IDs.');
      ids.add(key);
      assertNormalizedTicket(this.normalize(record));
    }
    const capability = (family: Family) => {
      const gap = this.options.gaps?.[family];
      if (gap?.state === 'unsupported') return { state: 'unsupported' as const, diagnostic: gap.diagnostic };
      const partial = this.options.partial?.[family];
      return partial ? { state: 'partial' as const, diagnostic: partial } : { state: 'supported' as const };
    };
    this.capabilities = {
      authentication: 'none', scopeDiscovery: capability('scopes'), tickets: capability('tickets'),
      comments: capability('comments'), relationships: capability('relationships'),
      changes: { state: 'unsupported', modes: [], diagnostic: { code: 'changes-unsupported', message: 'This fixture provides snapshots, not a change feed or resumable change cursor.' } },
    };
  }

  private identity(immutableId: string): SourceIdentity { return { connector: this.id, instance: this.instance, immutableId }; }

  private sourceUrls(id: string) { return [{ url: `https://fixture.example/${encodeURIComponent(this.instance)}/tickets/${encodeURIComponent(id)}` }]; }

  private normalize(record: FixtureTicket): NormalizedTicket {
    const identity = this.identity(record.id);
    const fieldId = this.options.acceptanceCriteriaField;
    const criteria = fieldId === undefined ? undefined : record.fields?.[fieldId];
    let acceptanceCriteria: Field<TextContent>;
    if (fieldId === undefined) acceptanceCriteria = { state: 'unconfigured', diagnostic: { code: 'criteria-unconfigured', message: 'No acceptance-criteria source field ID was configured.' } };
    else if (criteria === undefined) acceptanceCriteria = missing('The configured acceptance-criteria field was absent.');
    else if (criteria === null || typeof criteria === 'string') acceptanceCriteria = body(criteria, 'Acceptance criteria');
    else acceptanceCriteria = { state: 'unsupported', diagnostic: { code: 'criteria-format-unsupported', message: 'The configured acceptance-criteria field is not text.' } };
    const data = {
      identity, displayKey: optionalText(record.key, 'Display key'), title: optionalText(record.title, 'Title'),
      description: body(record.description, 'Description'), acceptanceCriteria,
      status: record.status === undefined ? missing('Source status was absent.') : available(record.status),
      createdAt: optionalText(record.createdAt, 'Created timestamp'), updatedAt: optionalText(record.updatedAt, 'Updated timestamp'),
      sourceUrls: this.sourceUrls(record.id), comments: deferred<SourceComment>('Comments'), relationships: deferred<Relationship>('Relationships'),
      attachments: record.attachments === undefined ? { state: 'unavailable' as const, diagnostic: { code: 'attachments-not-provided', message: 'Attachment metadata was not provided by this source snapshot.' } } : { state: 'complete' as const, items: record.attachments },
      vendorMetadata: { metadata: record.metadata ?? {}, fields: record.fields ?? {} },
    };
    return { ...data, evidence: createEvidence({ subject: { kind: 'ticket', identity }, sourceVersion: optionalText(record.revision, 'Source revision'), content: data, observedAt: this.options.observedAt ?? OBSERVED_AT, sourceUrls: data.sourceUrls }) };
  }

  private page<T>(family: Family, items: readonly T[], request: PageRequest, scope: string): Page<T> {
    request.signal?.throwIfAborted();
    const gap = this.options.gaps?.[family];
    if (gap) return structuredClone(gap);
    const pageSize = request.pageSize ?? 2;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error('Fixture pageSize must be an integer from 1 to 100.');
    let offset = 0;
    if (request.pageCursor !== undefined) {
      try {
        const cursor: unknown = JSON.parse(Buffer.from(request.pageCursor, 'base64url').toString('utf8'));
        if (!Array.isArray(cursor) || cursor.length !== 5 || cursor[0] !== this.id || cursor[1] !== this.instance || cursor[2] !== family || cursor[3] !== scope || !Number.isSafeInteger(cursor[4]) || cursor[4] < 1 || cursor[4] >= items.length) throw new Error();
        offset = cursor[4] as number;
      } catch { return { state: 'unavailable', diagnostic: { code: 'invalid-page-cursor', message: 'The page cursor is invalid for this fixture source and request.' } }; }
    }
    const end = Math.min(offset + pageSize, items.length);
    const nextCursor = end < items.length ? Buffer.from(JSON.stringify([this.id, this.instance, family, scope, end]), 'utf8').toString('base64url') : null;
    const diagnostic = this.options.partial?.[family];
    return structuredClone({ state: 'page', items: items.slice(offset, end), nextCursor, ...(diagnostic ? { coverage: 'partial', diagnostics: [diagnostic] } : { coverage: 'complete' }) }) as Page<T>;
  }

  private find(identity: SourceIdentity): FixtureTicket | undefined {
    if (identity.connector !== this.id || identity.instance !== this.instance) return undefined;
    return this.records.find(record => record.id === identity.immutableId);
  }

  private absent(): RetrievalGap { return { state: 'unavailable', diagnostic: { code: 'source-not-found', message: 'The requested source is not present in this fixture instance.' } }; }

  async authenticate(request?: { readonly credentialReference?: string; readonly signal?: AbortSignal }): Promise<Authentication> {
    request?.signal?.throwIfAborted();
    if (request?.credentialReference !== undefined) return { state: 'unsupported', diagnostic: { code: 'auth-not-required', message: 'The fixture does not accept or use credentials.' } };
    return { state: 'authenticated', mode: 'not-required' };
  }

  async discoverScopes(request: PageRequest = {}): Promise<Page<SourceScope>> {
    const scopes = [...new Set(this.records.map(record => record.scopeId))].map(id => ({ id, name: id, sourceUrls: [], vendorMetadata: {} }));
    return this.page('scopes', scopes, request, 'all');
  }

  async listTickets(request: PageRequest & { readonly scopeId: string }): Promise<Page<NormalizedTicket>> {
    request.signal?.throwIfAborted();
    if (!this.records.some(record => record.scopeId === request.scopeId)) return this.absent();
    return this.page('tickets', this.records.filter(record => record.scopeId === request.scopeId).map(record => this.normalize(record)), request, request.scopeId);
  }

  async listComments(request: PageRequest & { readonly ticket: SourceIdentity }): Promise<Page<SourceComment>> {
    request.signal?.throwIfAborted();
    const record = this.find(request.ticket);
    if (!record) return this.absent();
    if (this.options.gaps?.comments) return structuredClone(this.options.gaps.comments);
    if (record.comments === undefined) return { state: 'unavailable', diagnostic: { code: 'comments-not-provided', message: 'Comments were not provided by this source snapshot.' } };
    const comments = record.comments.map(comment => {
      const data = {
        immutableId: comment.id, ticket: this.identity(record.id), body: body(comment.body, 'Comment body'),
        author: comment.author === undefined ? missing('Comment author was absent.') : available(comment.author),
        createdAt: optionalText(comment.createdAt, 'Comment created timestamp'), updatedAt: optionalText(comment.updatedAt, 'Comment updated timestamp'),
        sourceUrls: [{ url: `${this.sourceUrls(record.id)[0]!.url}#comment-${encodeURIComponent(comment.id)}` }], vendorMetadata: comment.metadata ?? {},
      };
      return { ...data, evidence: createEvidence({ subject: { kind: 'comment', identity: data.ticket, immutableId: comment.id }, sourceVersion: optionalText(comment.revision, 'Comment revision'), content: data, observedAt: this.options.observedAt ?? OBSERVED_AT, sourceUrls: data.sourceUrls }) };
    });
    return this.page('comments', comments, request, record.id);
  }

  async listRelationships(request: PageRequest & { readonly ticket: SourceIdentity }): Promise<Page<Relationship>> {
    request.signal?.throwIfAborted();
    const record = this.find(request.ticket);
    if (!record) return this.absent();
    if (this.options.gaps?.relationships) return structuredClone(this.options.gaps.relationships);
    if (record.relationships === undefined) return { state: 'unavailable', diagnostic: { code: 'relationships-not-provided', message: 'Relationships were not provided by this source snapshot.' } };
    const relations = record.relationships.map(relation => ({
      source: this.identity(record.id), target: { connector: relation.targetConnector ?? this.id, instance: relation.targetInstance ?? this.instance, immutableId: relation.targetId },
      kind: relation.type, sourceType: relation.type, direction: relation.direction ?? 'outbound' as const, sourceUrls: [], vendorMetadata: relation.metadata ?? {},
    }));
    return this.page('relationships', relations, request, record.id);
  }

  async discoverChanges(request: Parameters<Connector['discoverChanges']>[0]): Promise<ChangePage> {
    request.signal?.throwIfAborted();
    return { state: 'unsupported', diagnostic: { code: request.since?.kind === 'cursor' ? 'change-cursor-unsupported' : 'changes-unsupported', message: 'This fixture has no change feed. Use explicit snapshot retrieval; never interpret this result as no changes.' } };
  }
}
