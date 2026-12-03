import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertSafePath } from '../config/files.js';
import { validateConfig } from '../config/schema.js';
import type { ContextoryConfig } from '../config/schema.js';
import { sourceIdentityKey } from '../core/model.js';
import type { SourceIdentity } from '../core/model.js';
import { verifyDurableExportReceipt } from '../output/index.js';
import type { DurableExportReceipt } from '../output/index.js';
import { durableBackup, durableReplace, exists, readPrivateFile, removeAbandonedLock, RunLock } from './files.js';
import type { StateFault } from './files.js';
import { hash, migrateState, outputPath, StateError, timestamp, validateDiscovery, validateFailure, validateState } from './schema.js';
import type { Discovery, RetryMetadata, StateRecord, SyncState } from './schema.js';

export interface ExportRecord extends Discovery { readonly contentHash: string; readonly outputPath: string }
export interface OpenStateOptions {
  readonly root: string;
  readonly config: ContextoryConfig;
  /** Explicit recovery preserves corrupt bytes and restores a validated prior checkpoint. */
  readonly recovery?: 'last-good';
  readonly now?: () => string;
  /** Deterministic filesystem fault injection; no callbacks receive source data. */
  readonly fault?: StateFault;
}
function clone<T>(value: T): T { return structuredClone(value); }
function discoveryOf(value: Discovery): Discovery {
  return validateDiscovery({ identity: value.identity, ...(value.sourceKey === undefined ? {} : { sourceKey: value.sourceKey }), ...(value.sourceUpdatedAt === undefined ? {} : { sourceUpdatedAt: value.sourceUpdatedAt }), ...(value.contentHash === undefined ? {} : { contentHash: value.contentHash }) });
}
function withDiscovery(record: StateRecord, discovery: Discovery): StateRecord {
  // Descriptors are complete observations: absence clears current metadata, never historical success.
  const { identity: _identity, sourceKey: _sourceKey, sourceUpdatedAt: _updatedAt, contentHash: _hash, ...retained } = record;
  return { ...retained, ...discovery };
}
function changed(record: StateRecord, value: Discovery): boolean {
  return value.contentHash !== record.contentHash || value.sourceUpdatedAt !== record.sourceUpdatedAt || value.sourceKey !== record.sourceKey;
}
function paths(options: OpenStateOptions): { root: string; config: ContextoryConfig; directory: string; generated: string; locks: string[] } {
  const config = validateConfig(options.config);
  // Canonicalize a trusted cwd alias, but reject a symbolic link explicitly supplied as root.
  assertSafePath(options.root, 'directory');
  const root = realpathSync(options.root);
  const directory = join(root, config.runtime.directory, 'state');
  const generated = join(root, config.output.generated);
  assertSafePath(directory, 'directory'); assertSafePath(generated, 'directory');
  if (!exists(directory) || !exists(generated)) throw new StateError('layout-missing', 'Initialize the configured state and generated directories before opening a sync run.');
  if (readPrivateFile(join(root, config.runtime.directory, '.gitignore')) !== '*\n') throw new StateError('runtime-not-private', 'Private runtime ignore protection is missing or changed. Restore it before starting sync.');
  return { root, config, directory, generated, locks: [join(directory, 'run.lock'), join(generated, '.contextory-run.lock')] };
}

/** One lifetime lease serializes state and output; close it in finally. No network or Git operations. */
export class RunStateStore {
  readonly root: string;
  readonly generated: string;
  readonly diagnostics: string[] = [];
  private readonly locks: RunLock[] = [];
  private readonly checkpoint: string;
  private readonly backup: string;
  private readonly directory: string;
  private readonly now: () => string;
  private readonly fault: StateFault | undefined;
  private state: SyncState = { schemaVersion: 1, revision: 0, records: [] };
  private persisted: string | undefined;
  private failed = false;
  private closed = false;
  static open(options: OpenStateOptions): RunStateStore {
    try { return new RunStateStore(options); }
    catch (error) {
      if (error instanceof StateError) throw error;
      throw new StateError('state-open-failed', 'Unable to open sync state safely. Check the configured layout and local access; no source values were displayed.');
    }
  }
  private constructor(options: OpenStateOptions) {
    const location = paths(options);
    this.root = location.root; this.generated = location.config.output.generated;
    this.directory = location.directory; this.checkpoint = join(this.directory, 'checkpoint.json'); this.backup = join(this.directory, 'checkpoint.last-good.json');
    this.now = options.now ?? (() => new Date().toISOString()); this.fault = options.fault;
    try {
      for (const path of location.locks) this.locks.push(new RunLock(path));
      this.load(options.recovery);
      if (this.state.records.some(record => record.status === 'current' && !record.lastSuccessful?.outputPath.startsWith(`${this.generated}/`))) {
        this.save({ ...this.state, records: this.state.records.map(record => record.status === 'current' && !record.lastSuccessful?.outputPath.startsWith(`${this.generated}/`) ? { ...record, status: 'changed' } : record) });
        this.diagnostics.push('output-location-changed');
      }
      if (this.state.records.some(record => record.processing === 'in-progress')) {
        this.save({ ...this.state, records: this.state.records.map(record => record.processing !== 'in-progress' ? record : {
          ...record, processing: 'ready', status: 'failed', retry: { ...record.retry, failure: { code: 'interrupted', retryable: true } },
        }) });
        this.diagnostics.push('interrupted-work-restored');
      }
    } catch (error) {
      this.close();
      if (error instanceof StateError) throw error;
      throw new StateError('state-open-failed', 'Unable to open sync state safely. No source values were displayed.');
    }
  }
  private load(recovery: OpenStateOptions['recovery']): void {
    if (!exists(this.checkpoint)) {
      if (exists(this.backup)) {
        if (recovery !== 'last-good') throw new StateError('state-missing', 'The checkpoint is missing but a last-good backup exists. Request explicit last-good recovery; no empty state was created.');
        this.restoreBackup(); return;
      }
      this.save(this.state); return;
    }
    const original = readPrivateFile(this.checkpoint);
    let parsed: unknown;
    try { parsed = JSON.parse(original); }
    catch { this.corrupt(original, recovery); return; }
    const version = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>).schemaVersion : undefined;
    if (typeof version === 'number' && Number.isSafeInteger(version) && version > 1) throw new StateError('unsupported-schema', 'Unsupported sync-state schema. No reset, downgrade, or backup replacement was performed.');
    if (version !== 0 && version !== 1) { this.corrupt(original, recovery); return; }
    if (version === 0) {
      durableBackup(join(this.directory, `checkpoint.v0-${randomUUID()}.json`), original);
      let migrated: SyncState;
      try { migrated = migrateState(parsed); } catch { throw new StateError('migration-invalid', 'The legacy checkpoint was backed up but could not be migrated. The original remains unchanged.'); }
      this.state = migrated;
      durableReplace(this.checkpoint, this.serialize(migrated), 'checkpoint', this.fault);
      this.persisted = this.serialize(migrated); this.diagnostics.push('state-migrated-v0-to-v1'); return;
    }
    try { this.state = validateState(parsed); this.persisted = original; }
    catch { this.corrupt(original, recovery); }
  }
  private corrupt(original: string, recovery: OpenStateOptions['recovery']): void {
    durableBackup(join(this.directory, `checkpoint.corrupt-${randomUUID()}.json`), original);
    if (recovery !== 'last-good') throw new StateError('state-corrupt', 'The checkpoint is invalid. Its original bytes were preserved in a private corruption backup. Request explicit last-good recovery; no state was reset.');
    this.restoreBackup();
  }
  private restoreBackup(): void {
    let state: SyncState;
    try { state = validateState(JSON.parse(readPrivateFile(this.backup))); }
    catch { throw new StateError('recovery-unavailable', 'A valid last-good checkpoint is unavailable. Nothing was reset; preserve the private backups for manual recovery.'); }
    // A last-good checkpoint may predate an output replacement or source discovery.
    // Keep historical success, but require a fresh verified export for current status.
    state = validateState({ ...state, revision: state.revision + 1, records: state.records.map(record => record.status === 'current' ? { ...record, status: 'changed' } : record) });
    const serialized = this.serialize(state);
    durableReplace(this.checkpoint, serialized, 'checkpoint', this.fault);
    this.state = state; this.persisted = serialized; this.diagnostics.push('last-good-recovered');
  }
  private serialize(state: SyncState): string { return `${JSON.stringify(state, null, 2)}\n`; }
  private save(candidate: SyncState): void {
    this.assertActive();
    const next = validateState({ ...candidate, revision: this.state.revision + 1 });
    const serialized = this.serialize(next);
    try {
      if (this.persisted !== undefined) durableReplace(this.backup, this.persisted, 'backup', this.fault);
      durableReplace(this.checkpoint, serialized, 'checkpoint', this.fault);
    } catch {
      this.failed = true;
      throw new StateError('checkpoint-write-failed', 'The checkpoint could not be durably committed. Stop this run and reopen it to inspect recovery; output success was not acknowledged.');
    }
    this.state = next; this.persisted = serialized;
  }
  assertActive(): void {
    if (this.closed || this.failed) throw new StateError('run-unavailable', 'This sync run is closed or has an uncertain persistence outcome. Reopen before continuing.');
    for (const lock of this.locks) lock.assertActive();
  }
  snapshot(): SyncState { this.assertActive(); return clone(this.state); }
  unfinished(): readonly StateRecord[] { return this.snapshot().records.filter(record => record.status !== 'current'); }
  /** One discovery page becomes durable before its caller is allowed to start processing. */
  discover(input: readonly Discovery[]): void {
    this.assertActive();
    const entries = new Map<string, Discovery>();
    for (const raw of input) {
      const item = validateDiscovery(raw); const key = sourceIdentityKey(item.identity); const duplicate = entries.get(key);
      if (duplicate && !isDeepStrictEqual(duplicate, item)) throw new StateError('conflicting-discovery', 'One discovery page contains conflicting metadata for the same immutable identity. No records were changed.');
      entries.set(key, item);
    }
    const records = new Map(this.state.records.map(record => [sourceIdentityKey(record.identity), record]));
    let modified = false;
    for (const [key, item] of entries) {
      const previous = records.get(key);
      if (!previous) { records.set(key, { ...item, status: 'pending', processing: 'ready', discoveredAt: timestamp(this.now()), retry: { attempts: 0 } }); modified = true; continue; }
      if (previous.sourceUpdatedAt && item.sourceUpdatedAt && Date.parse(item.sourceUpdatedAt) < Date.parse(previous.sourceUpdatedAt)) continue;
      const next: StateRecord = { ...withDiscovery(previous, item), status: previous.status === 'current' && changed(previous, item) ? 'changed' : previous.status };
      if (!isDeepStrictEqual(next, previous)) { records.set(key, next); modified = true; }
    }
    if (modified) this.save({ ...this.state, records: [...records.values()] });
  }
  /** Reconciliation can invalidate completion without erasing prior exports or fabricating a failure. */
  requeue(identities: readonly SourceIdentity[], options: { readonly retryFailed?: boolean } = {}): void {
    this.assertActive();
    const requested = new Set(identities.map(sourceIdentityKey));
    const known = new Set(this.state.records.map(record => sourceIdentityKey(record.identity)));
    if ([...requested].some(key => !known.has(key))) throw new StateError('undiscovered-record', 'Persist discovery before requeuing source work.');
    let modified = false;
    const records = this.state.records.map(record => {
      if (!requested.has(sourceIdentityKey(record.identity))) return record;
      if (record.status === 'failed' && options.retryFailed === true) {
        modified = true;
        const { failure: _failure, ...retry } = record.retry;
        return { ...record, status: record.lastSuccessful ? 'changed' as const : 'pending' as const, retry };
      }
      if (record.status !== 'current') return record;
      modified = true;
      return { ...record, status: 'changed' as const };
    });
    if (modified) this.save({ ...this.state, records });
  }
  beginAttempt(identity: SourceIdentity): void {
    this.assertActive(); const key = sourceIdentityKey(identity); let found = false;
    const records = this.state.records.map(record => {
      if (sourceIdentityKey(record.identity) !== key) return record;
      found = true;
      if (record.processing === 'in-progress') throw new StateError('attempt-active', 'This discovered record already has an active attempt.');
      return { ...record, status: record.lastSuccessful ? 'changed' as const : 'pending' as const, processing: 'in-progress' as const, retry: { attempts: record.retry.attempts + 1, lastAttemptAt: timestamp(this.now()) } };
    });
    if (!found) throw new StateError('undiscovered-record', 'Persist discovery before processing a source record.');
    this.save({ ...this.state, records });
  }
  fail(identity: SourceIdentity, failure: NonNullable<RetryMetadata['failure']>): void {
    this.assertActive(); const checked = validateFailure(failure); const key = sourceIdentityKey(identity); let found = false;
    const records = this.state.records.map(record => {
      if (sourceIdentityKey(record.identity) !== key) return record;
      found = true;
      if (record.processing !== 'in-progress') throw new StateError('attempt-required', 'Begin a durable attempt before recording failure.');
      return { ...record, status: 'failed' as const, processing: 'ready' as const, retry: { ...record.retry, failure: checked } };
    });
    if (!found) throw new StateError('undiscovered-record', 'Persist discovery before recording failure.');
    this.save({ ...this.state, records });
  }
  /** Called by the output writer after staging and before replacements; safe to repeat during recovery. */
  prepareExport(input: readonly ExportRecord[]): void {
    this.assertActive(); const entries = this.checkExportRecords(input); let modified = false;
    const records = this.state.records.map(record => {
      const item = entries.get(sourceIdentityKey(record.identity));
      if (!item) return record;
      const prepared: StateRecord = { ...withDiscovery(record, discoveryOf(item)), status: record.lastSuccessful ? 'changed' : 'pending', processing: 'in-progress', retry: record.processing === 'in-progress' ? record.retry : { attempts: record.retry.attempts + 1, lastAttemptAt: timestamp(this.now()) } };
      if (!isDeepStrictEqual(prepared, record)) modified = true;
      return prepared;
    });
    if (modified) this.save({ ...this.state, records });
  }
  private checkExportRecords(input: readonly ExportRecord[]): Map<string, ExportRecord> {
    if (!Array.isArray(input)) throw new StateError('invalid-export', 'Export metadata must be a record list.');
    const entries = new Map<string, ExportRecord>();
    for (const raw of input) {
      const item = { ...discoveryOf(raw), contentHash: hash(raw.contentHash), outputPath: outputPath(raw.outputPath) };
      if (!item.outputPath.startsWith(`${this.generated}/`)) throw new StateError('invalid-export', 'Export paths must remain inside this run’s configured generated directory.');
      const key = sourceIdentityKey(item.identity);
      if (entries.has(key)) throw new StateError('invalid-export', 'Export metadata contains a duplicate immutable identity.');
      const record = this.state.records.find(candidate => sourceIdentityKey(candidate.identity) === key);
      if (!record) throw new StateError('undiscovered-record', 'Persist discovery before exporting a source record.');
      if (record.contentHash !== undefined && record.contentHash !== item.contentHash || record.sourceUpdatedAt !== undefined && record.sourceUpdatedAt !== item.sourceUpdatedAt || record.sourceKey !== undefined && record.sourceKey !== item.sourceKey) throw new StateError('stale-export', 'Export metadata is older than or differs from the latest durable discovery. Rediscover and retry.');
      entries.set(key, item);
    }
    return entries;
  }
  /** The only successful-checkpoint API accepts an opaque output-writer receipt, verified against disk. */
  commitExport(receipt: DurableExportReceipt): void {
    this.assertActive();
    if (!verifyDurableExportReceipt(receipt, { root: this.root, generated: this.generated })) throw new StateError('unverified-export', 'Only a verified durable output transaction can advance successful checkpoints.');
    const entries = this.checkExportRecords(receipt.records); const exportedAt = timestamp(receipt.exportedAt);
    const records = this.state.records.map(record => {
      const item = entries.get(sourceIdentityKey(record.identity));
      if (!item) return record;
      if (record.status === 'current' && record.lastSuccessful?.transactionId === receipt.transactionId) return record;
      if (record.processing !== 'in-progress') throw new StateError('export-not-prepared', 'Prepare the durable export before committing its checkpoint.');
      return { ...withDiscovery(record, discoveryOf(item)), status: 'current' as const, processing: 'ready' as const, retry: { attempts: record.retry.attempts, ...(record.retry.lastAttemptAt === undefined ? {} : { lastAttemptAt: record.retry.lastAttemptAt }) }, lastSuccessful: { exportedAt, ...(item.sourceUpdatedAt === undefined ? {} : { sourceUpdatedAt: item.sourceUpdatedAt }), contentHash: item.contentHash, outputPath: item.outputPath, transactionId: receipt.transactionId } };
    });
    if (!isDeepStrictEqual(records, this.state.records)) this.save({ ...this.state, records });
  }
  close(): void {
    if (this.closed) return;
    for (const lock of [...this.locks].reverse()) { try { lock.close(); } catch { /* Preserve uncertain locks for explicit operator recovery. */ } }
    this.closed = true;
  }
}
/** Run only after a process crash, with no other recovery process; a live/uncertain owner always blocks. */
export function recoverAbandonedRunLocks(options: OpenStateOptions): void {
  try {
    const location = paths(options);
    // Output is released before state, matching normal lock-release order.
    for (const path of [...location.locks].reverse()) removeAbandonedLock(path);
  } catch (error) {
    if (error instanceof StateError) throw error;
    throw new StateError('lock-recovery-blocked', 'Unable to recover abandoned locks safely. Inspect the local layout and access before retrying.');
  }
}
