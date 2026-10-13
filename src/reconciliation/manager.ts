import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validateConfig } from '../config/index.js';
import type { ContextoryConfig } from '../config/index.js';
import { sourceIdentityKey } from '../core/model.js';
import type { SourceIdentity } from '../core/model.js';
import { RecoverableOutputWriter, readOutputInventory } from '../output/index.js';
import type { OutputInventory } from '../output/index.js';
import { RunStateStore, validateState } from '../state/index.js';
import type { Discovery, StateFault, SyncState } from '../state/index.js';
import { durableReplace, exists, readPrivateFile } from '../state/files.js';
import { timestamp, validateDiscovery } from '../state/schema.js';
import { ReconciliationError, scanIdentifier, validateReconciliation } from './schema.js';
import type { MissingCandidate, MissingEvidence, ReconciliationState, Scan } from './schema.js';

export const DEFAULT_RECONCILIATION_INTERVAL_SECONDS = 86400;
export interface ReconciliationOptions {
  readonly root: string;
  readonly config: ContextoryConfig;
  readonly store: RunStateStore;
  readonly now?: () => string;
  /** Metadata-only fault injection. A failed persistence outcome ends this manager's lifetime. */
  readonly fault?: StateFault;
}
export interface ReconciliationPolicy { readonly intervalSeconds?: number; readonly force?: boolean }
export interface ReconciliationFinding {
  readonly identity: SourceIdentity;
  readonly reason: 'unfinished' | 'untracked-export' | 'missing-export' | 'modified-export';
}
export interface ReconciliationSummary {
  readonly coverage: 'never' | 'scanning' | 'partial' | 'complete';
  /** Complete authoritative membership, verified local inventory, and no outstanding source work. */
  readonly current: boolean;
  readonly missingCandidates: number;
  readonly drifted: number;
  readonly conflicts: number;
  readonly scopeChanged: boolean;
  readonly lastCompletedAt?: string;
}
export function reconciliationScopeKey(config: ContextoryConfig): string {
  const checked = validateConfig(config);
  return createHash('sha256').update(JSON.stringify([checked.source.connector, checked.source.instance, checked.source.scope.kind, checked.source.scope.value])).digest('hex');
}
/** Search absence and HTTP-style missing responses cannot establish deletion. */
export function possibleMissingCauses(evidence: MissingEvidence): readonly ('possible-deletion' | 'possible-permission-loss' | 'possible-out-of-scope')[] {
  if (evidence === 'source-reported-inaccessible') return ['possible-permission-loss'];
  return evidence === 'scope-changed'
    ? ['possible-out-of-scope', 'possible-permission-loss', 'possible-deletion']
    : ['possible-deletion', 'possible-permission-loss', 'possible-out-of-scope'];
}

function sameSource(config: ContextoryConfig, identity: SourceIdentity): boolean { return identity.connector === config.source.connector && identity.instance === config.source.instance; }
function inspectRecords(state: SyncState, config: ContextoryConfig, inventory: OutputInventory): ReconciliationFinding[] {
  const files = new Map(inventory.files.map(file => [file.outputPath, file]));
  const findings: ReconciliationFinding[] = [];
  for (const record of state.records.filter(record => sameSource(config, record.identity))) {
    const exported = record.lastSuccessful;
    if (!exported) { findings.push({ identity: record.identity, reason: 'unfinished' }); continue; }
    const file = files.get(exported.outputPath);
    if (!file) findings.push({ identity: record.identity, reason: 'untracked-export' });
    else if (file.status !== 'verified') findings.push({ identity: record.identity, reason: file.status === 'missing' ? 'missing-export' : 'modified-export' });
    else if (record.status !== 'current') findings.push({ identity: record.identity, reason: 'unfinished' });
  }
  return findings;
}
function summarize(value: ReconciliationState, scopeKey: string, config: ContextoryConfig, state: SyncState, inventory: OutputInventory): ReconciliationSummary {
  const findings = inspectRecords(state, config, inventory);
  const active = value.active?.scopeKey === scopeKey;
  const attempt = value.lastAttempt?.scopeKey === scopeKey ? value.lastAttempt : undefined;
  const coverage = active ? 'scanning' : attempt ? attempt.complete ? 'complete' : 'partial' : 'never';
  const candidates = value.missing.filter(item => sameSource(config, item.identity));
  const conflicts = inventory.files.filter(file => file.status !== 'verified').length;
  const scopeChanged = (value.lastComplete !== undefined && value.lastComplete.scopeKey !== scopeKey) || candidates.some(item => item.evidence === 'scope-changed');
  return { coverage, current: inventory.state !== 'in-progress' && coverage === 'complete' && findings.length === 0 && candidates.length === 0 && conflicts === 0,
    missingCandidates: candidates.length, drifted: findings.length, conflicts, scopeChanged,
    ...(value.lastComplete?.scopeKey === scopeKey ? { lastCompletedAt: value.lastComplete.at } : {}) };
}
/** Read-only concurrent status. Active runs and changed snapshots can never be reported current. */
export function readReconciliationSummary(options: { readonly root: string; readonly config: ContextoryConfig; readonly state: SyncState }): ReconciliationSummary {
  try {
    const config = validateConfig(options.config); const state = validateState(options.state);
    const file = join(resolve(options.root), config.runtime.directory, 'state/reconciliation.json');
    const backup = join(resolve(options.root), config.runtime.directory, 'state/reconciliation.last-good.json');
    let value: ReconciliationState = { schemaVersion: 1, missing: [] };
    const original = exists(file) ? readPrivateFile(file) : undefined;
    if (original === undefined && exists(backup)) throw new ReconciliationError('reconciliation-missing', 'Reconciliation metadata is missing but a backup exists. Preserve it for inspection.');
    if (original !== undefined) value = validateReconciliation(JSON.parse(original));
    const inventory = readOutputInventory({ root: options.root, config });
    const result = summarize(value, reconciliationScopeKey(config), config, state, inventory);
    // The caller's checkpoint and this receipt must still be the snapshots we inspected.
    const checkpoint = join(resolve(options.root), config.runtime.directory, 'state/checkpoint.json');
    const unchanged = (exists(file) ? readPrivateFile(file) : undefined) === original
      && exists(checkpoint) && isDeepStrictEqual(validateState(JSON.parse(readPrivateFile(checkpoint))), state);
    return unchanged ? result : { ...result, current: false };
  } catch (error) {
    if (error instanceof ReconciliationError) throw error;
    throw new ReconciliationError('reconciliation-status-unavailable', 'Unable to read a consistent reconciliation status safely. No source values were displayed.');
  }
}

/** Durable full-enumeration accounting. The caller owns network bounds and opaque pagination. */
export class ReconciliationManager {
  readonly scopeKey: string;
  private readonly config: ContextoryConfig;
  private readonly store: RunStateStore;
  private readonly writer: RecoverableOutputWriter;
  private readonly file: string;
  private readonly backup: string;
  private readonly now: () => string;
  private readonly fault: StateFault | undefined;
  private value: ReconciliationState = { schemaVersion: 1, missing: [] };
  private persisted: string | undefined;
  private failed = false;
  constructor(options: ReconciliationOptions) {
    this.config = validateConfig(options.config); this.store = options.store;
    this.scopeKey = reconciliationScopeKey(this.config); this.now = options.now ?? (() => new Date().toISOString()); this.fault = options.fault;
    if (resolve(options.root) !== this.store.root || this.config.output.generated !== this.store.generated) throw new ReconciliationError('invalid-lease', 'Reconciliation requires the active state lease for this configuration.');
    this.writer = new RecoverableOutputWriter({ root: this.store.root, config: this.config, lease: this.store });
    this.file = join(this.store.root, this.config.runtime.directory, 'state/reconciliation.json');
    this.backup = join(this.store.root, this.config.runtime.directory, 'state/reconciliation.last-good.json');
    this.guard();
    try {
      if (!exists(this.file)) {
        if (exists(this.backup)) throw new ReconciliationError('reconciliation-missing', 'Reconciliation metadata is missing but a backup exists. Preserve the backup and inspect before continuing; nothing was reset.');
        return;
      }
      this.persisted = readPrivateFile(this.file); this.value = validateReconciliation(JSON.parse(this.persisted));
    } catch (error) {
      if (error instanceof ReconciliationError) throw error;
      throw new ReconciliationError('invalid-reconciliation', 'Unable to read valid reconciliation metadata safely. Preserve private recovery files; no source values were displayed and nothing was reset.');
    }
  }
  private guard(): void {
    this.store.assertActive();
    if (this.failed) throw new ReconciliationError('reconciliation-unavailable', 'Reopen the run after an uncertain reconciliation write.');
  }
  private save(candidate: ReconciliationState): void {
    this.guard(); const checked = validateReconciliation(candidate); const serialized = `${JSON.stringify(checked, null, 2)}\n`;
    if (serialized === this.persisted) return;
    try {
      if (this.persisted !== undefined) durableReplace(this.backup, this.persisted, 'backup', this.fault);
      durableReplace(this.file, serialized, 'checkpoint', this.fault);
    } catch {
      this.failed = true;
      throw new ReconciliationError('reconciliation-write-failed', 'Reconciliation metadata could not be durably saved. Stop and reopen this run; complete scope coverage was not acknowledged.');
    }
    this.value = checked; this.persisted = serialized;
  }
  private sameSource(identity: SourceIdentity): boolean { return identity.connector === this.config.source.connector && identity.instance === this.config.source.instance; }
  private active(scanId: string): Scan {
    this.guard(); scanIdentifier(scanId);
    const active = this.value.active;
    if (!active || active.scanId !== scanId || active.scopeKey !== this.scopeKey) throw new ReconciliationError('scan-not-active', 'Start the selected authoritative scope scan before observing or completing it.');
    return active;
  }
  private completed(scanId: string): boolean {
    return this.value.lastAttempt?.scanId === scanId && this.value.lastAttempt.scopeKey === this.scopeKey;
  }
  isDue(policy: ReconciliationPolicy = {}): boolean {
    this.guard(); const interval = policy.intervalSeconds ?? DEFAULT_RECONCILIATION_INTERVAL_SECONDS;
    if (!Number.isSafeInteger(interval) || interval < 1 || interval > 31536000) throw new ReconciliationError('invalid-policy', 'Reconciliation interval must be an integer from 1 to 31536000 seconds.');
    if (policy.force === true || this.value.active || this.value.lastAttempt?.complete === false || this.value.lastComplete?.scopeKey !== this.scopeKey) return true;
    const elapsed = Date.parse(timestamp(this.now())) - Date.parse(this.value.lastComplete.at);
    return elapsed < 0 || elapsed >= interval * 1000;
  }
  startScan(scanId: string): void {
    this.guard(); scanIdentifier(scanId);
    if (this.completed(scanId)) return;
    if (this.value.active?.scanId === scanId) { this.active(scanId); return; }
    // Replacing a bounded/interrupted attempt is safe: no old partial membership is merged in.
    this.save({ ...this.value, active: { scanId, scopeKey: this.scopeKey, startedAt: timestamp(this.now()), observations: [], consistent: true } });
  }
  observe(scanId: string, discoveries: readonly Discovery[]): readonly SourceIdentity[] {
    this.guard(); if (this.completed(scanId)) return [];
    const active = this.active(scanId); const checked = discoveries.map(validateDiscovery);
    if (checked.some(item => !this.sameSource(item.identity))) throw new ReconciliationError('wrong-source', 'An authoritative scan returned an identity from another source instance. No observations were accepted.');
    const observations = new Map(active.observations.map(item => [sourceIdentityKey(item.identity), item]));
    let consistent = active.consistent;
    for (const item of checked) {
      const key = sourceIdentityKey(item.identity); const previous = observations.get(key);
      // A changing duplicate means the scan was not a stable authoritative enumeration.
      if (previous && !isDeepStrictEqual(previous, item)) consistent = false;
      observations.set(key, item);
    }
    this.store.discover(checked);
    const seen = new Set(checked.map(item => sourceIdentityKey(item.identity)));
    const reappeared = this.value.missing.filter(item => seen.has(sourceIdentityKey(item.identity))).map(item => item.identity);
    // Positive membership is new retry evidence even when timestamps and keys did not change.
    // Revive only candidates, so unchanged persistent failures keep their bounded retry policy.
    this.store.requeue(reappeared, { retryFailed: true });
    this.save({ ...this.value, active: { ...active, observations: [...observations.values()], consistent }, missing: this.value.missing.filter(item => !seen.has(sourceIdentityKey(item.identity))) });
    return structuredClone(reappeared);
  }
  /** Call only at the authoritative final page. A bounded pause leaves the scan active. */
  finish(scanId: string, options: { readonly complete: boolean }): ReconciliationSummary {
    this.guard(); if (this.completed(scanId)) return this.summary();
    const active = this.active(scanId); const finishedAt = timestamp(this.now());
    const complete = options.complete === true && active.consistent;
    const inventory = this.writer.inventory(); this.requeueOutputDrift(inventory);
    let missing = [...this.value.missing];
    if (complete) {
      const seen = new Set(active.observations.map(item => sourceIdentityKey(item.identity)));
      const previous = new Map(missing.map(item => [sourceIdentityKey(item.identity), item]));
      const scopeChanged = this.value.lastComplete !== undefined && this.value.lastComplete.scopeKey !== this.scopeKey;
      const absent = this.store.snapshot().records.filter(record => this.sameSource(record.identity) && !seen.has(sourceIdentityKey(record.identity)));
      missing = [...missing.filter(item => !this.sameSource(item.identity)), ...absent.map(record => {
        const prior = previous.get(sourceIdentityKey(record.identity));
        return { identity: record.identity, scopeKey: this.scopeKey, firstMissingAt: prior?.firstMissingAt ?? finishedAt, lastMissingAt: finishedAt,
          observations: (prior?.observations ?? 0) + 1, evidence: scopeChanged ? 'scope-changed' as const : prior?.evidence ?? 'not-returned' as const };
      })];
      this.store.requeue(absent.map(record => record.identity));
    }
    const { active: _active, ...retained } = this.value;
    this.save({ ...retained, missing, lastAttempt: { scanId, scopeKey: this.scopeKey, startedAt: active.startedAt, finishedAt, complete }, ...(complete ? { lastComplete: { scanId, scopeKey: this.scopeKey, at: finishedAt } } : {}) });
    return this.summary();
  }
  private inspect(inventory: OutputInventory): ReconciliationFinding[] {
    return inspectRecords(this.store.snapshot(), this.config, inventory);
  }
  private requeueOutputDrift(inventory: OutputInventory): void {
    const findings = this.inspect(inventory);
    // A modified supporting/index file invalidates the aggregate receipt, too.
    const identities = inventory.state === 'conflict'
      ? this.store.snapshot().records.filter(record => this.sameSource(record.identity)).map(record => record.identity)
      : findings.filter(item => item.reason !== 'unfinished').map(item => item.identity);
    this.store.requeue(identities);
  }
  findings(): readonly ReconciliationFinding[] { this.guard(); return this.inspect(this.writer.inventory()); }
  candidates(): readonly MissingCandidate[] { this.guard(); return structuredClone(this.value.missing.filter(item => this.sameSource(item.identity))); }
  /** Optional direct retrieval evidence narrows the reason; it never authorizes cleanup. */
  recordMissingEvidence(identity: SourceIdentity, evidence: MissingEvidence): void {
    this.guard(); const key = sourceIdentityKey(identity);
    if (!this.value.missing.some(item => sourceIdentityKey(item.identity) === key) || !this.sameSource(identity)) throw new ReconciliationError('missing-candidate-required', 'Only an existing candidate from this source can receive absence evidence.');
    this.save({ ...this.value, missing: this.value.missing.map(item => sourceIdentityKey(item.identity) === key ? { ...item, evidence } : item) });
  }
  snapshot(): ReconciliationState { this.guard(); return structuredClone(this.value); }
  summary(): ReconciliationSummary {
    this.guard();
    return summarize(this.value, this.scopeKey, this.config, this.store.snapshot(), this.writer.inventory());
  }
}
