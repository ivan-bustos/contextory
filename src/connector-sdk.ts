/** Version 1 of the trusted, locally installed connector boundary. */
export { ConfigError, DEFAULT_JIRA_CREDENTIAL_REFERENCE, jiraCredentialReference, validateConfig } from './config/schema.js';
export type { ContextoryConfig } from './config/schema.js';
export { collectPages } from './connectors/contract.js';
export type { Authentication, ChangeCheckpoint, ChangePage, Connector, ConnectorCapabilities, Page, PageRequest, SourceScope } from './connectors/contract.js';
export { canonicalJson, createEvidence, isTimestamp } from './core/evidence.js';
export { assertSourceIdentity, available, missing } from './core/model.js';
export type { Attachment, Collection, Diagnostic, Diagnostics, Field, JsonValue, NormalizedTicket, Relationship, RelationshipTarget, RetrievalGap, SourceComment, SourceIdentity, SourceStatus, TextContent, VendorMetadata } from './core/model.js';
export { safeTicketKey, withTicketContext, ticketForError } from './core/ticket-diagnostic.js';
export { assertNormalizedTicket } from './core/validation.js';
export { preserveSyncSourceDiagnostic, sourceFailure, SyncSourceError } from './sync/source.js';
export type { SyncSource } from './sync/source.js';

export interface ConnectorOptions<T> {
  readonly config: T;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly fetch: typeof fetch;
  readonly signal?: AbortSignal;
}
export interface GitHubConnectorConfig {
  readonly instance: string;
  readonly repository: string;
  readonly credentialReference?: string;
}
