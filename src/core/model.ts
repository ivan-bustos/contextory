/** Vendor-neutral data only. Credentials and HTTP responses never belong here. */
export interface SourceIdentity {
  readonly connector: string;
  readonly instance: string;
  readonly immutableId: string;
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type VendorMetadata = { readonly [key: string]: JsonValue };

export interface Diagnostic {
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
}

export type Diagnostics = readonly [Diagnostic, ...Diagnostic[]];
export type Field<T> =
  | { readonly state: 'available'; readonly value: T }
  | { readonly state: 'partial'; readonly value: T; readonly diagnostics: Diagnostics }
  | { readonly state: 'missing' | 'unconfigured' | 'inaccessible' | 'unsupported'; readonly diagnostic: Diagnostic };

export type RetrievalGap = {
  readonly state: 'unsupported' | 'inaccessible' | 'unavailable';
  readonly diagnostic: Diagnostic;
};

/** Empty is known-empty only when state is complete. */
export type Collection<T> =
  | { readonly state: 'complete'; readonly items: readonly T[] }
  | { readonly state: 'partial'; readonly items: readonly T[]; readonly diagnostics: Diagnostics }
  | RetrievalGap
  | { readonly state: 'not-requested'; readonly diagnostic: Diagnostic };

export interface TextContent {
  readonly format: 'plain' | 'markdown';
  readonly text: string;
}

export interface SourceUrl {
  readonly url: string;
  readonly label?: string;
}

export interface ContentHash {
  readonly algorithm: 'sha256';
  readonly normalization: 'canonical-json-v1';
  readonly value: string;
}

/** A comment ID is scoped to its ticket, so it cannot collide with a ticket ID. */
export type EvidenceSubject =
  | { readonly kind: 'ticket'; readonly identity: SourceIdentity }
  | { readonly kind: 'comment' | 'attachment'; readonly identity: SourceIdentity; readonly immutableId: string };

export interface Evidence {
  readonly subject: EvidenceSubject;
  readonly sourceVersion: Field<string>;
  readonly contentHash: ContentHash;
  readonly observedAt: string;
  readonly sourceUrls: readonly SourceUrl[];
}

export interface SourceStatus {
  readonly id: string;
  readonly label: string;
  /** A source status is not a review, verification, or truth assessment. */
  readonly category?: 'planned' | 'active' | 'done' | 'cancelled' | 'unknown';
}

export interface SourceComment {
  readonly immutableId: string;
  readonly ticket: SourceIdentity;
  readonly body: Field<TextContent>;
  readonly author: Field<{ readonly id: string; readonly displayName: string }>;
  readonly createdAt: Field<string>;
  readonly updatedAt: Field<string>;
  readonly sourceUrls: readonly SourceUrl[];
  readonly vendorMetadata: VendorMetadata;
  readonly evidence: Evidence;
}

/** Source references without an immutable ID must never be promoted to identities. */
export interface UnresolvedRelationshipTarget {
  readonly state: 'unresolved';
  readonly connector: string;
  readonly instance: string;
  readonly displayKey?: string;
  readonly diagnostic: Diagnostic;
}

export type RelationshipTarget = SourceIdentity | UnresolvedRelationshipTarget;

export interface Relationship {
  readonly source: SourceIdentity;
  readonly target: RelationshipTarget;
  /** Open vocabulary: adapters preserve unfamiliar source relationship types. */
  readonly kind: string;
  readonly sourceType: string;
  readonly direction: 'outbound' | 'inbound' | 'undirected';
  /** Original source wording for this end of the relationship, when available. */
  readonly label?: string;
  readonly immutableId?: string;
  readonly sourceUrls: readonly SourceUrl[];
  readonly vendorMetadata: VendorMetadata;
}

/** Metadata and links only. No downloaded content or binary decoding. */
export interface Attachment {
  readonly immutableId: string;
  readonly filename: Field<string>;
  readonly mediaType: Field<string>;
  readonly sizeBytes: Field<number>;
  readonly sourceUrls: readonly SourceUrl[];
  readonly vendorMetadata: VendorMetadata;
}

export interface NormalizedTicket {
  readonly identity: SourceIdentity;
  readonly displayKey: Field<string>;
  readonly title: Field<string>;
  readonly description: Field<TextContent>;
  readonly acceptanceCriteria: Field<TextContent>;
  readonly status: Field<SourceStatus>;
  readonly createdAt: Field<string>;
  readonly updatedAt: Field<string>;
  readonly sourceUrls: readonly SourceUrl[];
  readonly comments: Collection<SourceComment>;
  readonly relationships: Collection<Relationship>;
  readonly attachments: Collection<Attachment>;
  readonly vendorMetadata: VendorMetadata;
  readonly evidence: Evidence;
}

export function available<T>(value: T): Field<T> {
  return { state: 'available', value };
}

export function missing(message: string): Field<never> {
  return { state: 'missing', diagnostic: { code: 'missing-field', message } };
}

export function sourceIdentityKey(identity: SourceIdentity): string {
  assertSourceIdentity(identity);
  // This is the same tuple consumed by the OKF projection, with no display key.
  return JSON.stringify([identity.connector, identity.instance, identity.immutableId]);
}

export function assertSourceIdentity(value: unknown): asserts value is SourceIdentity {
  if (!value || typeof value !== 'object' || !['connector', 'instance', 'immutableId'].every(key => {
    const entry = (value as Record<string, unknown>)[key];
    return typeof entry === 'string' && entry.trim().length > 0;
  })) throw new Error('Identity requires nonempty connector, instance, and immutableId strings.');
}
