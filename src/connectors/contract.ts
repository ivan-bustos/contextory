import type { Collection, Diagnostic, Diagnostics, NormalizedTicket, Relationship, RetrievalGap, SourceComment, SourceIdentity, SourceUrl, VendorMetadata } from '../core/model.js';

export type Capability =
  | { readonly state: 'supported' }
  | { readonly state: 'partial'; readonly diagnostic: Diagnostic }
  | { readonly state: 'unsupported'; readonly diagnostic: Diagnostic };

export interface ConnectorCapabilities {
  readonly authentication: 'none' | 'credential-reference';
  readonly scopeDiscovery: Capability;
  readonly tickets: Capability;
  readonly comments: Capability;
  readonly relationships: Capability;
  readonly changes: Capability & { readonly modes: readonly ('cursor' | 'updated-since')[] };
}

export interface SourceScope {
  readonly id: string;
  readonly name: string;
  readonly sourceUrls: readonly SourceUrl[];
  readonly vendorMetadata: VendorMetadata;
}

export interface PageRequest {
  /** Opaque and adapter-owned; never interpret a vendor offset in core code. */
  readonly pageCursor?: string;
  readonly pageSize?: number;
  readonly signal?: AbortSignal;
}

/** Coverage describes this response. Only nextCursor:null ends pagination. */
export type DataPage<T> = {
  readonly state: 'page';
  readonly items: readonly T[];
  readonly nextCursor: string | null;
} & (
  | { readonly coverage: 'complete' }
  | { readonly coverage: 'partial'; readonly diagnostics: Diagnostics }
);

export type Page<T> = DataPage<T> | RetrievalGap;
export type Authentication =
  | { readonly state: 'authenticated'; readonly mode: 'not-required' | 'external' }
  | { readonly state: 'unauthenticated' | 'unsupported'; readonly diagnostic: Diagnostic };

export type ChangeCheckpoint =
  | { readonly kind: 'cursor'; readonly value: string }
  | { readonly kind: 'updated-since'; readonly value: string };

export interface SourceChange {
  readonly identity: SourceIdentity;
  readonly kind: 'upsert' | 'delete' | 'inaccessible';
  /** Optional display key; callers must validate before showing it in diagnostics. */
  readonly sourceKey?: string;
  /** Optional revision hint for retry scheduling, never proof of unchanged content. */
  readonly sourceUpdatedAt?: string;
}

export type ChangePage =
  | (DataPage<SourceChange> & { readonly checkpoint: ChangeCheckpoint | null })
  | RetrievalGap;

/** Read-only adapter boundary. API endpoints, retries, rate limits and auth stay inside adapters. */
export interface Connector {
  readonly id: string;
  readonly instance: string;
  readonly capabilities: ConnectorCapabilities;
  authenticate(request?: { readonly credentialReference?: string; readonly signal?: AbortSignal }): Promise<Authentication>;
  discoverScopes(request?: PageRequest): Promise<Page<SourceScope>>;
  listTickets(request: PageRequest & { readonly scopeId: string }): Promise<Page<NormalizedTicket>>;
  listComments(request: PageRequest & { readonly ticket: SourceIdentity }): Promise<Page<SourceComment>>;
  listRelationships(request: PageRequest & { readonly ticket: SourceIdentity }): Promise<Page<Relationship>>;
  discoverChanges(request: PageRequest & { readonly scopeId: string; readonly since?: ChangeCheckpoint }): Promise<ChangePage>;
}

/** A gap on a later page retains everything already received without claiming completion. */
export async function collectPages<T>(fetchPage: (request: PageRequest) => Promise<Page<T>>, options: Omit<PageRequest, 'pageCursor'> = {}): Promise<Collection<T>> {
  const items: T[] = [];
  const diagnostics: Diagnostic[] = [];
  const cursors = new Set<string>();
  let pageCursor: string | undefined;
  let receivedPage = false;
  while (true) {
    options.signal?.throwIfAborted();
    const page = await fetchPage({ ...options, ...(pageCursor === undefined ? {} : { pageCursor }) });
    if (page.state !== 'page') {
      if (!receivedPage) return page;
      return { state: 'partial', items, diagnostics: [...diagnostics, page.diagnostic] as unknown as Diagnostics };
    }
    receivedPage = true;
    items.push(...page.items);
    if (page.coverage === 'partial') {
      if (!page.diagnostics.length) throw new Error('Partial retrieval requires a diagnostic.');
      diagnostics.push(...page.diagnostics);
    }
    if (page.nextCursor === null) return diagnostics.length
      ? { state: 'partial', items, diagnostics: diagnostics as unknown as Diagnostics }
      : { state: 'complete', items };
    if (typeof page.nextCursor !== 'string' || !page.nextCursor.trim() || cursors.has(page.nextCursor)) {
      return { state: 'partial', items, diagnostics: [...diagnostics, { code: 'invalid-pagination', message: 'Connector returned an empty or repeated pagination cursor.' }] as unknown as Diagnostics };
    }
    cursors.add(page.nextCursor);
    pageCursor = page.nextCursor;
  }
}
