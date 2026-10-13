import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { assertSafePath } from '../config/files.js';
import { validateConfig } from '../config/schema.js';
import { readReconciliationSummary } from '../reconciliation/index.js';
import type { ReconciliationSummary } from '../reconciliation/index.js';
import type { ContextoryConfig } from '../config/index.js';
import { exists, readPrivateFile } from '../state/files.js';
import { StateError, validateState } from '../state/schema.js';
import { sourceIdentityKey } from '../core/model.js';
import type { FailureCode } from '../state/index.js';
import type { SyncState } from '../state/index.js';
import { digest, pauseRequested, readControl, sourceBinding, writePause } from './storage.js';
import type { RunControl } from './storage.js';

export type SyncReason = 'complete' | 'ready' | 'limits' | 'time-limit' | 'paused' | 'failures' | 'conflicts' | 'source-unavailable' | 'partial-discovery' | 'reconciliation';
export interface SyncProgress {
  readonly schemaVersion: 1;
  readonly status: 'complete' | 'incomplete' | 'paused';
  readonly reason: SyncReason;
  readonly counts: { readonly pending: number; readonly current: number; readonly changed: number; readonly failed: number; readonly conflicts: number };
  readonly discovery: { readonly complete: boolean; readonly coverageComplete: boolean };
  readonly processed: number;
  readonly batches: number;
  readonly inProgress: number;
  readonly retainedFromOtherSources: number;
  readonly failures: readonly { readonly reference: string; readonly code: FailureCode; readonly attempts: number; readonly maxAttempts: number; readonly retryable: boolean; readonly exhausted: boolean; readonly nextRetryAt?: string }[];
  readonly reconciliation?: ReconciliationSummary;
}
export function progress(state: SyncState, control: RunControl | undefined, reason: SyncReason, processed = 0, batches = 0, reconciliation?: ReconciliationSummary, source?: { readonly connector: string; readonly instance: string }): SyncProgress {
  const counts = { pending: 0, current: 0, changed: 0, failed: 0, conflicts: Math.max(control?.conflicts ?? 0, reconciliation?.conflicts ?? 0) };
  const records = state.records.filter(record => !source || record.identity.connector === source.connector && record.identity.instance === source.instance);
  for (const record of records) counts[record.status]++;
  const failures = records.filter(record => record.status === 'failed').map(record => {
    const reference = digest(sourceIdentityKey(record.identity)); const failure = record.retry.failure!;
    const attempts = control?.retries[reference]?.attempts ?? record.retry.attempts; const maxAttempts = control?.retryPolicy.maxAttempts ?? 3;
    return { reference, code: failure.code, attempts, maxAttempts, retryable: failure.retryable, exhausted: attempts >= maxAttempts, ...(failure.nextRetryAt ? { nextRetryAt: failure.nextRetryAt } : {}) };
  });
  const complete = reason !== 'paused' && control?.discoveryComplete === true && control.coverageComplete && !control.paused && !counts.pending && !counts.changed && !counts.failed && !counts.conflicts && (reconciliation === undefined || reconciliation.current);
  return { schemaVersion: 1, status: reason === 'paused' ? 'paused' : complete ? 'complete' : 'incomplete', reason: complete ? 'complete' : reason === 'complete' && reconciliation && !reconciliation.current ? 'reconciliation' : reason, counts, failures,
    discovery: { complete: control?.discoveryComplete ?? false, coverageComplete: control?.coverageComplete ?? false }, processed, batches, ...(reconciliation ? { reconciliation } : {}), retainedFromOtherSources: state.records.length - records.length, inProgress: records.filter(record => record.processing === 'in-progress').length };
}
function location(input: { readonly root: string; readonly config: ContextoryConfig }): string {
  const config = validateConfig(input.config); assertSafePath(input.root, 'directory'); const root = realpathSync(input.root);
  assertSafePath(join(root, config.runtime.directory, 'state'), 'directory');
  if (readPrivateFile(join(root, config.runtime.directory, '.gitignore')) !== '*\n') throw new StateError('runtime-not-private', 'Private runtime ignore protection is missing or changed.');
  return root;
}
/** Atomic checkpoints can be inspected during a live run without taking or stealing its lease. */
export function readSyncStatus(options: { readonly root: string; readonly config: ContextoryConfig }): SyncProgress {
  const root = location(options); const path = join(root, '.contextory/state/checkpoint.json');
  let state: SyncState = { schemaVersion: 1, revision: 0, records: [] };
  if (exists(path)) {
    try { state = validateState(JSON.parse(readPrivateFile(path))); }
    catch { throw new StateError('state-corrupt', 'The checkpoint cannot be read safely. No data was reset and no source values were displayed.'); }
  }
  const control = readControl(root);
  if (control && control.binding !== sourceBinding(options.config)) throw new StateError('scope-changed', 'Source configuration changed. Use sync to begin a new scoped discovery; previous output is preserved.');
  const paused = pauseRequested(root) || control?.paused;
  const reason = paused ? 'paused' : control?.conflicts ? 'conflicts' : state.records.some(record => record.status === 'failed' && record.identity.connector === options.config.source.connector && record.identity.instance === options.config.source.instance) ? 'failures' : control?.discoveryComplete && !control.coverageComplete ? 'partial-discovery' : 'ready';
  const reconciliation = readReconciliationSummary({ root, config: options.config, state });
  return progress(state, control, reason, 0, 0, reconciliation, options.config.source);
}
/** A separate durable request lets an operator pause the owner without touching its lock. */
export function requestPause(options: { readonly root: string; readonly config: ContextoryConfig }): SyncProgress {
  const root = location(options); writePause(root); return readSyncStatus(options);
}
export function formatProgress(value: SyncProgress, json = false): string {
  if (json) return `${JSON.stringify(value)}\n`;
  const { counts } = value;
  const reconciliation = value.reconciliation && !value.reconciliation.current ? `Reconciliation: ${value.reconciliation.coverage}; missing candidates: ${value.reconciliation.missingCandidates}; drifted: ${value.reconciliation.drifted}; scope changed: ${value.reconciliation.scopeChanged ? 'yes' : 'no'}. Previous output is retained; inspect source access/scope and protected output before retrying.\n` : '';
  return `Sync ${value.status} (${value.reason}). Pending: ${counts.pending}; current: ${counts.current}; changed: ${counts.changed}; failed: ${counts.failed}; conflicts: ${counts.conflicts}.\nDiscovery: ${value.discovery.complete ? 'finished' : 'unfinished'}; coverage: ${value.discovery.coverageComplete ? 'complete so far' : 'unknown or partial'}. Processed this invocation: ${value.processed}.\n${reconciliation}${value.failures.length ? `Failures: ${[...new Set(value.failures.map(failure => failure.code))].join(', ')}. ${value.failures.some(failure => failure.exhausted || !failure.retryable) ? 'Some items require --retry-failed after the underlying issue is resolved.' : 'Use resume when the retry delay has elapsed.'}\n` : ''}`;
}
