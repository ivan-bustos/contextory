import type { NormalizedTicket, SourceIdentity } from '../core/model.js';
import type { Discovery } from '../state/index.js';
import type { SyncReadActivity } from './activity.js';

/** Adapter-owned cursors are private and opaque to the scheduler. */
export interface SyncDiscoveryPage {
  readonly items: readonly Discovery[];
  readonly nextCursor: string | null;
  /** False means source coverage is incomplete even at the end of pagination. */
  readonly complete?: boolean;
  /** Ephemeral safe reason for incomplete coverage; never persist the Error object. */
  readonly failure?: SyncSourceError;
  readonly checkpoint?: string;
  readonly discoveryMode?: 'full' | 'incremental';
}
export interface SyncSource {
  readonly id: string;
  readonly instance: string;
  readonly discoveryMode?: 'full' | 'incremental';
  discover(request: { readonly pageCursor?: string; readonly pageSize: number; readonly checkpoint?: string; readonly forceFull?: boolean; readonly signal?: AbortSignal }): Promise<SyncDiscoveryPage>;
  read(identity: SourceIdentity, request: { readonly signal?: AbortSignal; readonly onActivity?: (activity: SyncReadActivity) => void }): Promise<NormalizedTicket>;
}
export class SyncSourceError extends Error {
  constructor(readonly code: 'retrieval-failed' | 'rate-limited' | 'access-denied', readonly retryable = true, sourceCode?: string) {
    super('Source retrieval did not complete. No source values were displayed.'); this.name = 'SyncSourceError';
    const safe = safeSourceCode(sourceCode);
    const stableCode = ['retrieval-failed', 'rate-limited', 'access-denied'].includes(code) ? code : 'retrieval-failed';
    sourceFailures.set(this, Object.freeze({ code: stableCode, retryable: retryable === true, ...(safe === undefined ? {} : { sourceCode: safe }) }));
  }
}

/** Only connector-owned codes survive the source boundary; never source messages. */
const sourceCodes = [
  'jira-authentication', 'jira-permission', 'jira-not-found-or-inaccessible', 'jira-rate-limit',
  'jira-network', 'jira-timeout', 'jira-unavailable', 'jira-configuration', 'jira-http', 'jira-response',
  'jira-comment-pagination', 'jira-changing-results', 'jira-pagination', 'invalid-pagination',
  'jira-invalid-issue', 'jira-invalid-comment', 'jira-identity-mismatch', 'jira-relationships-missing',
  'jira-cursor', 'jira-change-checkpoint', 'jira-scan-limit', 'jira-page-size', 'jira-scope',
  'jira-project-response', 'jira-source-mismatch', 'jira-credential-missing', 'jira-credential-invalid',
  'jira-reference-mismatch', 'jira-request-denied', 'jira-auth-not-configured',
  'jira-subtasks-missing', 'jira-issuelinks-missing', 'jira-relationships-truncated', 'jira-relationships-duplicate',
  'jira-parent-invalid', 'jira-subtask-invalid', 'jira-issue-link-invalid', 'jira-issue-link-type-missing',
  'jira-issue-link-id-repeated', 'jira-issue-link-endpoint-missing', 'jira-issue-link-direction-ambiguous',
  'jira-issue-link-target-invalid', 'jira-issue-link-label-missing', 'jira-epic-link-missing', 'jira-epic-link-invalid',
] as const;
export type SourceDiagnosticCode = typeof sourceCodes[number];
interface SourceFailureContext {
  readonly code: 'retrieval-failed' | 'rate-limited' | 'access-denied';
  readonly retryable: boolean;
  readonly sourceCode?: SourceDiagnosticCode;
}
const sourceFailures = new WeakMap<object, SourceFailureContext>();
function safeSourceCode(code: unknown): SourceDiagnosticCode | undefined {
  return typeof code === 'string' && (sourceCodes as readonly string[]).includes(code) ? code as SourceDiagnosticCode : undefined;
}
/** Private captured metadata cannot be forged by changing public error properties. */
export function syncSourceDiagnostic(error: unknown): SourceFailureContext | undefined {
  return error !== null && typeof error === 'object' ? sourceFailures.get(error) : undefined;
}
export function preserveSyncSourceDiagnostic<T extends Error>(target: T, source: unknown): T {
  const context = syncSourceDiagnostic(source);
  if (context !== undefined) sourceFailures.set(target, context);
  return target;
}
/** Project a connector diagnostic without evaluating getters or arbitrary text. */
export function sourceFailure(diagnostic: unknown): SyncSourceError {
  let sourceCode: SourceDiagnosticCode | undefined; let retryable = true;
  try {
    if (diagnostic !== null && typeof diagnostic === 'object') {
      sourceCode = safeSourceCode(Object.getOwnPropertyDescriptor(diagnostic, 'code')?.value);
      const retry = Object.getOwnPropertyDescriptor(diagnostic, 'retryable')?.value;
      if (typeof retry === 'boolean') retryable = retry;
    }
  } catch { /* Untrusted diagnostic metadata is never required to report a failure. */ }
  return new SyncSourceError(sourceCode === 'jira-rate-limit' ? 'rate-limited'
    : sourceCode !== undefined && ['jira-permission', 'jira-authentication', 'jira-not-found-or-inaccessible'].includes(sourceCode) ? 'access-denied'
      : 'retrieval-failed', retryable, sourceCode);
}
