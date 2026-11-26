import { NormalizedDataError } from '../core/validation.js';
import { OutputError } from '../output/policy.js';
import type { OutputSafetyField, OutputSafetyReason } from '../output/policy.js';
import { SchemaValidationError } from '../schema/validation.js';
import { StateError } from '../state/schema.js';
import { syncSourceDiagnostic } from '../sync/source.js';
import type { SourceDiagnosticCode } from '../sync/source.js';

export type DownloadStage = 'recovering' | 'discovering' | 'reading-ticket' | 'reading-comments' | 'reading-relationships' | 'validating' | 'writing';
export interface DownloadEvent {
  readonly phase: Exclude<DownloadStage, 'writing'> | 'downloaded' | 'unchanged' | 'failed';
  /** A SHA-256 source identity, never an untrusted provider identifier. */
  readonly id?: string;
  /** Only a validated source ticket key. */
  readonly ticket?: string;
  readonly diagnostic?: DownloadDiagnostic;
  readonly stage?: DownloadStage;
}
export interface DownloadDiagnostic {
  readonly code: keyof typeof DIAGNOSTICS;
  readonly message: string;
  readonly retryable: boolean;
  readonly reason?: OutputSafetyReason;
  readonly field?: OutputSafetyField;
}

// All rendered messages are authored here. No exception text, source text, URLs,
// account details, cursor values, paths, HTTP bodies or stacks cross this boundary.
const DIAGNOSTICS = {
  'download-failed': ['The download did not complete. Preserve existing data and retry; report this code if it persists.', true],
  'retrieval-failed': ['The source read did not complete. Check source access and retry.', true],
  'rate-limited': ['The source rate limit was reached. Wait before retrying.', true],
  'access-denied': ['The source denied access. Check the configured credentials and permissions.', false],
  'jira-authentication': ['Jira authentication failed (HTTP 401). Check or replace the configured API token.', false],
  'jira-permission': ['Jira authentication failed or access was denied (HTTP 403). Check project, issue and comment permissions.', false],
  'jira-not-found-or-inaccessible': ['Jira returned HTTP 404. The ticket may be missing or inaccessible; this does not establish deletion.', false],
  'jira-rate-limit': ['Jira returned HTTP 429. Wait for the rate limit to clear before retrying.', true],
  'jira-network': ['Jira could not be reached. Check the connection and retry.', true],
  'jira-timeout': ['The Jira request timed out. Retry the incomplete operation.', true],
  'jira-unavailable': ['Jira is temporarily unavailable. Retry later.', true],
  'jira-configuration': ['Jira rejected the request (HTTP 400). Check the configured scope and field mapping.', false],
  'jira-http': ['Jira returned an unsupported HTTP response. Check source access and configuration.', false],
  'jira-response': ['Jira returned an invalid, redirected or oversized response. Check the source configuration.', false],
  'jira-comment-pagination': ['Jira returned invalid or incomplete comment pagination. Retry the ticket; no partial replacement was written.', true],
  'jira-changing-results': ['Jira data changed or repeated during pagination. Retry a fresh read; no partial replacement was written.', true],
  'jira-pagination': ['Jira returned invalid or repeated pagination metadata. Retry a fresh scan.', true],
  'invalid-pagination': ['The source returned an empty or repeated pagination cursor. Retry a fresh scan.', true],
  'jira-invalid-issue': ['Jira issue data could not be normalized. Check the configured fields and source data.', false],
  'jira-invalid-comment': ['Jira comment data could not be normalized. No partial replacement was written.', false],
  'jira-identity-mismatch': ['Jira returned a different ticket identity. No replacement was written.', true],
  'jira-relationships-missing': ['Jira did not return the required relationship fields. Check source access and retry.', true],
  'jira-subtasks-missing': ['Jira omitted the subtask list or returned an invalid list. Relationship coverage is incomplete.', false],
  'jira-issuelinks-missing': ['Jira omitted the issue-link list or returned an invalid list. Relationship coverage is incomplete.', false],
  'jira-relationships-truncated': ['Jira relationship data exceeded the supported bound. No partial replacement was written.', false],
  'jira-relationships-duplicate': ['Jira returned duplicate relationship records. No partial replacement was written.', true],
  'jira-parent-invalid': ['Jira returned an invalid parent relationship. No partial replacement was written.', false],
  'jira-subtask-invalid': ['Jira returned an invalid subtask reference. No partial replacement was written.', false],
  'jira-issue-link-invalid': ['Jira returned an invalid issue-link record. No partial replacement was written.', false],
  'jira-issue-link-type-missing': ['A Jira issue link is missing its type name. No partial replacement was written.', false],
  'jira-issue-link-id-repeated': ['Jira repeated an issue-link identity. No partial replacement was written.', true],
  'jira-issue-link-endpoint-missing': ['A Jira issue link has no readable endpoint. No partial replacement was written.', false],
  'jira-issue-link-direction-ambiguous': ['A Jira issue link has ambiguous directions. No partial replacement was written.', false],
  'jira-issue-link-target-invalid': ['A Jira issue link has an invalid target. No partial replacement was written.', false],
  'jira-issue-link-label-missing': ['A Jira issue link is missing its end label. No partial replacement was written.', false],
  'jira-epic-link-missing': ['Jira omitted the configured legacy Epic Link field. Relationship coverage is incomplete.', false],
  'jira-epic-link-invalid': ['Jira returned invalid legacy Epic Link data. No partial replacement was written.', false],
  'jira-cursor': ['The Jira cursor or checkpoint is invalid or belongs to another scope. Preserve state and check configuration.', false],
  'jira-change-checkpoint': ['The Jira checkpoint is invalid or ahead of the scan clock. Check the local clock and preserve state.', false],
  'jira-scan-limit': ['Jira retrieval reached its supported scan limit. Use a narrower scope in a separate configuration.', false],
  'jira-page-size': ['The Jira page size is outside the supported range. Check configuration.', false],
  'jira-scope': ['The requested Jira scope differs from the configured scope. Check configuration.', false],
  'jira-project-response': ['Jira returned invalid project information. Check source access and configuration.', false],
  'jira-source-mismatch': ['The Jira site, instance or ticket identity does not match the configured source.', false],
  'jira-credential-missing': ['No external Jira credential is available for the configured reference.', false],
  'jira-credential-invalid': ['The external Jira credential is invalid. Check the configured email and API token.', false],
  'jira-reference-mismatch': ['The Jira credential reference differs from the configured source.', false],
  'jira-request-denied': ['The Jira transport refused a request outside its supported read-only endpoints.', false],
  'jira-auth-not-configured': ['No authenticated Jira session is configured. Check the credential reference.', false],
  'invalid-normalized-data': ['The source returned invalid normalized ticket data. No replacement was written.', false],
  'schema-validation': ['Data does not match the bundled JSON schema. Check configuration or source data; preserve existing downloads.', false],
  'unsafe-content': ['The content safety policy blocked this download. Review the source locally without bypassing the check.', false],
  'unsafe-path': ['A managed path is unsafe. Review the local layout without following links or removing files.', false],
  'permission-denied': ['Local filesystem permissions prevented the operation. Review access and preserve recovery data.', false],
  'disk-full': ['Local storage is full or over quota. Free space without deleting Contextory state or tracked downloads.', false],
  'filesystem-unavailable': ['Local storage could not be read or written. Check the filesystem and preserve recovery data.', true],
  'identity-mismatch': ['The source returned a different ticket identity. No replacement was written.', true],
  'source-mismatch': ['The provider or discovered identity differs from the configured source. Check configuration.', false],
  'stale-source-read': ['The ticket read is older than an observed revision. Retry; the checkpoint was not advanced.', true],
  'incomplete-discovery': ['The provider reported incomplete discovery. The checkpoint was not advanced; retry a fresh scan.', true],
  'cursor-loop': ['The provider returned invalid or repeated pagination metadata. The checkpoint was not advanced.', true],
  'invalid-download-state': ['Tracked download data is missing, changed or unsafe. Preserve state and files for inspection.', false],
  'invalid-state': ['Private state is invalid or incomplete. Preserve state and files for inspection.', false],
  'unsafe-state-file': ['A private state file is not a bounded, regular, single-link file. Preserve it for inspection.', false],
  'state-capacity': ['Private state exceeds the supported size. Preserve existing files and use a narrower scope separately.', false],
  'runtime-ignore': ['Private runtime ignore protection differs from the expected value. Review it before retrying.', false],
  'run-locked': ['Another run holds the download lock. Let it finish before retrying.', true],
  'lock-write-failed': ['The exclusive run lock could not be saved. Check local storage and permissions.', false],
  'run-closed': ['The exclusive download run is no longer active. Preserve state before retrying.', true],
  'run-lock-lost': ['The exclusive download lock changed or was lost. Stop concurrent writers and inspect local state.', false],
  'lock-recovery-blocked': ['An abandoned lock could not be verified safely. Inspect local state; no lock was removed.', false],
  'download-interrupted': ['The download was interrupted. Resume the incomplete operation.', true],
  'concurrent-change': ['Tracked files changed during the operation. Stop concurrent writers and inspect local files.', false],
  'recovery-required': ['A download write is unfinished. Preserve its recovery data before retrying.', true],
} as const satisfies Record<SourceDiagnosticCode, readonly [string, boolean]> & Record<string, readonly [string, boolean]>;

/** Accept only an own catalog key. No coercion, inherited lookup or input echo. */
export function diagnosticForCode(code: unknown): DownloadDiagnostic {
  const safe = typeof code === 'string' && Object.hasOwn(DIAGNOSTICS, code) ? code as keyof typeof DIAGNOSTICS : 'download-failed';
  const [message, retryable] = DIAGNOSTICS[safe];
  return { code: safe, message, retryable };
}
const own = (error: object, key: string): unknown => Object.getOwnPropertyDescriptor(error, key)?.value;
const reasons: readonly OutputSafetyReason[] = ['invalid-text', 'credential-shaped-text', 'unsafe-link'];
const fields: readonly OutputSafetyField[] = ['generated-document', 'description', 'acceptance-criteria', 'comment'];

/** Errors may be hostile objects. Never read accessor values, messages or stringification. */
export function downloadDiagnostic(error: unknown): DownloadDiagnostic {
  const source = syncSourceDiagnostic(error);
  if (source?.sourceCode !== undefined) return diagnosticForCode(source.sourceCode);
  if (source !== undefined) return { ...diagnosticForCode(source.code), retryable: source.retryable };
  try {
    if (error instanceof NormalizedDataError) return diagnosticForCode('invalid-normalized-data');
    if (error instanceof SchemaValidationError) return diagnosticForCode('schema-validation');
    if (error instanceof OutputError) {
      const diagnostic = diagnosticForCode(own(error, 'code'));
      if (diagnostic.code !== 'unsafe-content') return diagnostic;
      const reason = own(error, 'reason'); const field = own(error, 'field');
      if (typeof reason !== 'string' || !(reasons as readonly string[]).includes(reason)) return diagnostic;
      return { ...diagnostic, reason: reason as OutputSafetyReason,
        ...(typeof field === 'string' && (fields as readonly string[]).includes(field) ? { field: field as OutputSafetyField } : {}) };
    }
    if (error instanceof StateError) return diagnosticForCode(own(error, 'code'));
    if (error instanceof Error) {
      const code = own(error, 'code');
      if (code === 'ENOSPC' || code === 'EDQUOT') return diagnosticForCode('disk-full');
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return diagnosticForCode('permission-denied');
      if (typeof code === 'string' && ['EIO', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EMFILE', 'ENFILE', 'EBUSY'].includes(code)) return diagnosticForCode('filesystem-unavailable');
    }
  } catch { /* Proxies and accessors cannot prevent the fixed fallback. */ }
  return diagnosticForCode(undefined);
}
