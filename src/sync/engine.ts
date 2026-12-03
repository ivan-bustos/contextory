import { posix } from 'node:path';
import { validateConfig } from '../config/schema.js';
import type { ContextoryConfig } from '../config/index.js';
import { contentHash, isTimestamp } from '../core/evidence.js';
import { sourceIdentityKey } from '../core/model.js';
import { safeTicketKey, ticketForError, withTicketContext } from '../core/ticket-diagnostic.js';
import type { NormalizedTicket } from '../core/model.js';
import { assertNormalizedTicket } from '../core/validation.js';
import { normalizedRelevantContentHash } from '../core/relevant-content.js';
import { commentIdentity, renderNormalizedBundle } from '../export/normalized.js';
import { conceptPath, validateBundle } from '../export/okf.js';
import type { KnowledgeBundle } from '../export/okf.js';
import { addPortableArchive } from '../retrieval/archive.js';
import { RecoverableOutputWriter, OutputError } from '../output/index.js';
import type { OutputWriterOptions } from '../output/index.js';
import { RunStateStore, recoverAbandonedRunLocks, StateError } from '../state/index.js';
import type { Discovery, OpenStateOptions, StateRecord } from '../state/index.js';
import { ReconciliationManager } from '../reconciliation/index.js';
import { SyncSourceError } from './source.js';
import type { SyncSource } from './source.js';
import { clearPause, digest, newControl, pauseRequested, readControl, saveControl, SnapshotCache, sourceBinding } from './storage.js';
import type { RunControl } from './storage.js';
import { progress } from './status.js';
import type { SyncProgress, SyncReason } from './status.js';
import type { SyncActivity, SyncActivityFailureCode, SyncActivityPhase } from './activity.js';

export interface SyncOptions {
  readonly root: string;
  readonly config: ContextoryConfig;
  readonly source: SyncSource;
  readonly mode?: 'sync' | 'resume';
  readonly limits?: Partial<ContextoryConfig['limits']>;
  readonly retry?: { readonly maxAttempts?: number; readonly delaySeconds?: number };
  readonly retryFailed?: boolean;
  readonly reconcile?: boolean;
  readonly recoverLocks?: boolean;
  readonly recovery?: OpenStateOptions['recovery'];
  readonly signal?: AbortSignal;
  readonly now?: () => string;
  readonly onProgress?: (progress: SyncProgress) => void;
  readonly onActivity?: (activity: SyncActivity) => void;
  readonly outputFault?: OutputWriterOptions['fault'];
}
function discovery(ticket: NormalizedTicket): Discovery {
  return { identity: ticket.identity, ...('value' in ticket.displayKey && ticket.displayKey.value.trim() ? { sourceKey: ticket.displayKey.value } : {}), ...('value' in ticket.updatedAt ? { sourceUpdatedAt: ticket.updatedAt.value } : {}), contentHash: normalizedRelevantContentHash(ticket) };
}
function retryVersion(record: Discovery): string {
  return contentHash({ sourceKey: record.sourceKey ?? null, sourceUpdatedAt: record.sourceUpdatedAt ?? null, contentHash: record.contentHash ?? null }).value;
}
async function bounded<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort: (() => void) | undefined;
  const stop = new Promise<never>((_resolve, reject) => { abort = () => reject(new SyncSourceError('retrieval-failed')); signal.addEventListener('abort', abort, { once: true }); });
  try { return await Promise.race([operation(), stop]); }
  finally { if (abort) signal.removeEventListener('abort', abort); }
}
/** Only exporter-owned, typed safety policy rejections may become warnings. */
function safetyFailure(error: unknown): Pick<SyncActivity, 'reason' | 'field'> | undefined {
  if (!(error instanceof OutputError)) return undefined;
  const own = (key: string): unknown => Object.getOwnPropertyDescriptor(error, key)?.value;
  if (own('code') !== 'unsafe-content') return undefined;
  const reason = own('reason'); const field = own('field');
  if (reason !== 'invalid-text' && reason !== 'credential-shaped-text' && reason !== 'unsafe-link') return undefined;
  if (field !== 'generated-document' && field !== 'description' && field !== 'acceptance-criteria' && field !== 'comment') return undefined;
  return { reason, field };
}
/** Sequential, bounded work with a durable queue and verified per-item output receipts. */
export async function runSync(options: SyncOptions): Promise<SyncProgress> {
  const activity = (phase: SyncActivityPhase, key?: unknown, failureCode?: SyncActivityFailureCode, safety?: Pick<SyncActivity, 'reason' | 'field'>): void => {
    const ticket = safeTicketKey(key);
    const code = failureCode !== undefined && ['retrieval-failed', 'rate-limited', 'access-denied', 'export-failed', 'interrupted'].includes(failureCode) ? failureCode : undefined;
    options.onActivity?.({ phase, ...(ticket === undefined ? {} : { ticket }), ...(code === undefined ? {} : { failureCode: code }), ...safety });
  };
  activity('recovering');
  const config = validateConfig({ ...options.config, limits: { ...options.config.limits, ...options.limits } });
  if (options.source.id !== config.source.connector || options.source.instance !== config.source.instance) throw new StateError('source-mismatch', 'The injected source does not match the configured source identity.');
  let maxAttempts = options.retry?.maxAttempts ?? 3; let delay = options.retry?.delaySeconds ?? 30;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100 || !Number.isSafeInteger(delay) || delay < 0 || delay > 86400) throw new StateError('invalid-retry-policy', 'Retry limits require 1..100 attempts and 0..86400 delay seconds.');
  const now = options.now ?? (() => new Date().toISOString()); const initialNow = now();
  if (!isTimestamp(initialNow)) throw new StateError('invalid-clock', 'Sync requires valid ISO timestamps.');
  const open = { root: options.root, config, now, ...(options.recovery ? { recovery: options.recovery } : {}) };
  if (options.recoverLocks) recoverAbandonedRunLocks(open);
  const store = RunStateStore.open(open);
  const started = performance.now();
  const deadline = new AbortController();
  const expired = (): boolean => {
    if (performance.now() - started >= config.limits.maxDurationSeconds * 1000 && !deadline.signal.aborted) deadline.abort();
    return deadline.signal.aborted;
  };
  const timer = setTimeout(() => deadline.abort(), config.limits.maxDurationSeconds * 1000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  let cache: SnapshotCache;
  let control: RunControl; let processed = 0; let batches = 0; let reason: SyncReason = 'limits';
  const attempted = new Set<string>();
  try {
    cache = new SnapshotCache(store.root);
    const previous = readControl(store.root);
    const bindingChanged = previous !== undefined && previous.binding !== sourceBinding(config);
    if (bindingChanged && options.mode === 'resume') throw new StateError('scope-changed', 'The source configuration changed. Use sync to begin a new scoped discovery; previous output is preserved.');
    control = previous === undefined || bindingChanged || options.reconcile || options.mode !== 'resume' && previous.discoveryComplete && !previous.paused && !pauseRequested(store.root)
      ? newControl(config, initialNow, bindingChanged ? undefined : previous) : previous;
    if (bindingChanged && previous) control = { ...control, snapshotAt: previous.snapshotAt };
    maxAttempts = options.retry?.maxAttempts ?? control.retryPolicy.maxAttempts; delay = options.retry?.delaySeconds ?? control.retryPolicy.delaySeconds;
    control = { ...control, retryPolicy: { maxAttempts, delaySeconds: delay } };
    if (options.reconcile) control = { ...control, forceFull: true };
    if (options.mode === 'resume') { clearPause(store.root); control = { ...control, paused: false }; }
    if (options.retryFailed) control = { ...control, retries: {} };
    saveControl(store.root, control);
    const update = (next: RunControl): void => { store.assertActive(); saveControl(store.root, next); control = next; };
    let reconciliation: ReconciliationManager | undefined;
    const emit = (why: SyncReason): SyncProgress => {
      const summary = reconciliation?.summary();
      const value = progress(store.snapshot(), control, why, processed, batches, summary, config.source); options.onProgress?.(value); return value;
    };
    const paused = (): boolean => control.paused || pauseRequested(store.root) || options.signal?.aborted === true;
    const writer = new RecoverableOutputWriter({ root: store.root, config, lease: store, ...(options.outputFault ? { fault: options.outputFault } : {}) });
    // Never rediscover over the metadata needed to finish an interrupted transaction.
    const recovered = writer.recover();
    if (recovered?.status === 'conflict') { update({ ...control, conflicts: recovered.conflicts.length }); return emit('conflicts'); }
    if (recovered?.receipt) { store.commitExport(recovered.receipt); activity('committed'); }
    update({ ...control, conflicts: 0 });
    if (options.retryFailed) store.requeue(store.snapshot().records.filter(record => record.status === 'failed').map(record => record.identity));
    reconciliation = new ReconciliationManager({ root: store.root, config, store, now });
    if (!control.cursor && !control.discoveryComplete && reconciliation.isDue()) update({ ...control, forceFull: true });
    // Older snapshot exports have durable output but no normalized cache. Hydrate
    // every missing baseline before replacing anything, across bounded invocations.
    store.requeue(store.snapshot().records.filter(record => record.identity.connector === config.source.connector && record.identity.instance === config.source.instance && record.lastSuccessful && !cache.has(record.identity, record.lastSuccessful.contentHash)).map(record => record.identity));
    const stagedFor = (record: StateRecord) => {
      const staged = control.staged[digest(sourceIdentityKey(record.identity))];
      return staged?.version === retryVersion(record) ? staged : undefined;
    };
    const pinned = new Map<string, KnowledgeBundle>();
    const pinBlocked = (record: StateRecord): KnowledgeBundle => {
      const key = sourceIdentityKey(record.identity);
      if (pinned.has(key)) return pinned.get(key)!;
      if (!record.lastSuccessful || !cache.has(record.identity, record.lastSuccessful.contentHash)) return {};
      const previous = cache.get(record.identity, record.lastSuccessful.contentHash);
      const comments = 'items' in previous.comments ? previous.comments.items : [];
      try {
        const files = writer.captureVerified([conceptPath(previous.identity), ...comments.map(comment => conceptPath(commentIdentity(comment)))]);
        pinned.set(key, files); return files;
      } catch (error) { throw withTicketContext(error, record.sourceKey); }
    };
    const flushStaged = (): boolean => {
      const records = store.snapshot().records; const stagedRecords = records.filter(record => stagedFor(record));
      if (!stagedRecords.length) return true;
      if (records.some(record => record.identity.connector === config.source.connector && record.identity.instance === config.source.instance && record.lastSuccessful && !stagedFor(record) && !cache.has(record.identity, record.lastSuccessful.contentHash))) return true;
      activity('validating');
      const inventory = records.filter(record => stagedFor(record) || record.lastSuccessful && cache.has(record.identity, record.lastSuccessful.contentHash))
        .map(record => cache.get(record.identity, stagedFor(record)?.contentHash ?? record.lastSuccessful!.contentHash));
      const rendered = renderNormalizedBundle(inventory, { snapshotAt: control.snapshotAt });
      const preserved = Object.assign({}, ...records.filter(record => record.retry.failure?.code === 'safety-blocked' && !stagedFor(record)).map(pinBlocked)) as KnowledgeBundle;
      let files = rendered.files;
      if (Object.keys(preserved).length) {
        const markdown = Object.fromEntries(Object.entries(files).filter(([path]) => path.endsWith('.md')));
        Object.assign(markdown, preserved);
        const validation = validateBundle(markdown, { profile: true });
        if (!validation.valid || validation.diagnostics.length) throw new OutputError('invalid-export', 'Preserved output could not be included in a valid portable bundle.');
        files = addPortableArchive(markdown);
      }
      const paths = new Map(rendered.tickets.map(record => [sourceIdentityKey(record.identity), record.outputPath]));
      activity('exporting');
      const result = writer.write(files, { records: stagedRecords.map(record => ({ identity: record.identity, ...(record.sourceKey === undefined ? {} : { sourceKey: record.sourceKey }), ...(record.sourceUpdatedAt === undefined ? {} : { sourceUpdatedAt: record.sourceUpdatedAt }), contentHash: stagedFor(record)!.contentHash, outputPath: posix.join(config.output.generated, paths.get(sourceIdentityKey(record.identity))!) })), exportedAt: now() });
      if (result.status === 'conflict') {
        for (const record of stagedRecords) if (record.processing === 'in-progress') store.fail(record.identity, { code: 'export-failed', retryable: true });
        update({ ...control, conflicts: result.conflicts.length }); return false;
      }
      if (!result.receipt) throw new StateError('missing-receipt', 'Output did not provide a verified completion receipt.');
      store.commitExport(result.receipt);
      const staged = { ...control.staged }; const retries = { ...control.retries };
      for (const record of stagedRecords) { const key = digest(sourceIdentityKey(record.identity)); delete staged[key]; delete retries[key]; }
      update({ ...control, staged, retries });
      for (const record of stagedRecords) activity('committed', record.sourceKey);
      return true;
    };
    if (paused()) { update({ ...control, paused: true }); return emit('paused'); }
    if (expired()) return emit('time-limit');
    if (!flushStaged()) return emit('conflicts');
    const retryCount = (record: StateRecord): number => {
      const retry = control.retries[digest(sourceIdentityKey(record.identity))];
      return retry?.attempts ?? 0;
    };
    const candidates = (): readonly StateRecord[] => store.unfinished().filter(record => {
      if (record.identity.connector !== options.source.id || record.identity.instance !== options.source.instance || attempted.has(sourceIdentityKey(record.identity)) || stagedFor(record)) return false;
      if (record.status !== 'failed') return true;
      const retry = record.retry.failure;
      // A changed source revision is new work; exhausted unchanged revisions require explicit retry.
      if (retryCount(record) === 0) return true;
      return retry?.retryable === true && retryCount(record) < maxAttempts && (!retry.nextRetryAt || Date.parse(retry.nextRetryAt) <= Date.parse(now()));
    });
    emit('ready');
    for (; batches < config.limits.repetitions && processed < config.limits.maxTickets; batches++) {
      if (paused()) { reason = 'paused'; break; }
      if (expired()) { reason = 'time-limit'; break; }
      const batchSize = Math.min(config.limits.batchSize, config.limits.maxTickets - processed);
      let queue = candidates().slice(0, batchSize);
      if (!queue.length && !control.discoveryComplete) {
        let page;
        try {
          activity('discovering');
          page = await bounded(() => options.source.discover({ pageSize: batchSize, ...(control.cursor ? { pageCursor: control.cursor } : {}), ...(control.checkpoint === undefined ? {} : { checkpoint: control.checkpoint }), forceFull: control.forceFull, signal }), signal);
          if (!Array.isArray(page.items) || page.items.length > batchSize || (page.nextCursor !== null && (typeof page.nextCursor !== 'string' || !page.nextCursor || page.nextCursor.length > 3000000))
            || page.items.some(item => item.identity.connector !== options.source.id || item.identity.instance !== options.source.instance)
            || page.complete !== undefined && typeof page.complete !== 'boolean' || page.checkpoint !== undefined && (typeof page.checkpoint !== 'string' || !page.checkpoint || page.checkpoint.length > 65536)
            || page.discoveryMode !== undefined && !['full', 'incremental'].includes(page.discoveryMode)) throw new SyncSourceError('retrieval-failed', false);
          if (page.nextCursor && control.cursorHashes.includes(digest(page.nextCursor))) throw new SyncSourceError('retrieval-failed', false);
        } catch (error) {
          const code = signal.aborted ? 'interrupted' : error instanceof SyncSourceError ? error.code : 'retrieval-failed';
          activity('failed', undefined, code);
          reason = paused() ? 'paused' : expired() ? 'time-limit' : 'source-unavailable'; break;
        }
        const mode = page.discoveryMode ?? options.source.discoveryMode ?? 'full';
        const prior = new Map(store.snapshot().records.map(record => [sourceIdentityKey(record.identity), record]));
        const retries = { ...control.retries };
        for (const item of page.items) {
          const old = prior.get(sourceIdentityKey(item.identity));
          if (old && (item.sourceUpdatedAt !== undefined && (old.sourceUpdatedAt === undefined || Date.parse(item.sourceUpdatedAt) > Date.parse(old.sourceUpdatedAt)) || item.contentHash !== undefined && item.contentHash !== old.contentHash && (item.sourceUpdatedAt === undefined || old.sourceUpdatedAt === undefined || Date.parse(item.sourceUpdatedAt) >= Date.parse(old.sourceUpdatedAt)))) delete retries[digest(sourceIdentityKey(item.identity))];
        }
        store.discover(page.items);
        // Full membership and incremental upserts both require refresh; timestamps alone
        // cannot certify unchanged comments or relationships.
        store.requeue(page.items.map(item => item.identity));
        if (mode === 'full') {
          reconciliation.startScan(control.scanId);
          const reappeared = reconciliation.observe(control.scanId, page.items);
          for (const identity of reappeared) delete retries[digest(sourceIdentityKey(identity))];
        }
        const coverageComplete = control.coverageComplete && page.complete !== false;
        if (page.nextCursor === null && mode === 'full') reconciliation.finish(control.scanId, { complete: coverageComplete });
        update({ ...control, retries, cursor: page.nextCursor, discoveryComplete: page.nextCursor === null, coverageComplete,
          cursorHashes: page.nextCursor ? [...control.cursorHashes, digest(page.nextCursor)] : control.cursorHashes,
          ...(page.nextCursor === null && coverageComplete && page.checkpoint !== undefined ? { checkpoint: page.checkpoint } : {}) });
        queue = candidates().slice(0, batchSize);
      }
      for (const queued of queue) {
        if (paused()) { reason = 'paused'; break; }
        if (expired()) { reason = 'time-limit'; break; }
        const key = sourceIdentityKey(queued.identity); const retryKey = digest(key); const attempts = retryCount(queued) + 1;
        update({ ...control, retries: { ...control.retries, [retryKey]: { version: retryVersion(queued), attempts } } });
        store.beginAttempt(queued.identity); attempted.add(key); processed++;
        let stage: 'retrieval-failed' | 'export-failed' = 'retrieval-failed';
        let ticketKey = safeTicketKey(queued.sourceKey);
        let attributeFailure = true;
        try {
          activity('reading-ticket', ticketKey);
          let reading = true;
          let ticket: NormalizedTicket;
          try {
            ticket = await bounded(() => options.source.read(queued.identity, { signal, onActivity: value => {
              if (!reading || signal.aborted || !['reading-ticket', 'reading-comments', 'reading-relationships'].includes(value.phase)) return;
              ticketKey = safeTicketKey(value.ticket) ?? ticketKey;
              activity(value.phase, ticketKey);
            } }), signal);
          } finally { reading = false; }
          activity('validating', ticketKey);
          assertNormalizedTicket(ticket);
          const detailKey = safeTicketKey('value' in ticket.displayKey ? ticket.displayKey.value : undefined);
          if (detailKey !== undefined && detailKey !== ticketKey) { ticketKey = detailKey; activity('validating', ticketKey); }
          if (sourceIdentityKey(ticket.identity) !== key) throw new SyncSourceError('retrieval-failed', false);
          signal.throwIfAborted();
          const observed = discovery(ticket); store.discover([observed]);
          update({ ...control, retries: { ...control.retries, [retryKey]: { version: retryVersion(observed), attempts } } });
          stage = 'export-failed';
          // Validate a candidate in isolation before writing its private cache. A
          // legacy baseline hydration can defer the full transaction across runs.
          attributeFailure = false;
          try { renderNormalizedBundle([ticket], { snapshotAt: control.snapshotAt }); }
          catch (error) {
            const safety = safetyFailure(error);
            if (!safety) throw error;
            // Reject only this isolated candidate before cache or output changes.
            // An older verified snapshot remains available to subsequent siblings.
            pinBlocked(queued);
            store.fail(queued.identity, { code: 'safety-blocked', retryable: false });
            activity('safety-blocked', ticketForError(error) ?? ticketKey, undefined, safety);
            emit('ready');
            continue;
          }
          attributeFailure = true;
          cache.put(ticket);
          update({ ...control, staged: { ...control.staged, [retryKey]: { contentHash: observed.contentHash!, version: retryVersion(observed) } } });
          attributeFailure = false;
          if (!flushStaged()) { reason = 'conflicts'; break; }
          if (control.staged[retryKey]) activity('staged', ticketKey);
        } catch (error) {
          // Uncertain local writes poison the lease or leave a journal. Stop, preserve,
          // then reopen/recover; do not pretend another item can safely write over it.
          if (attributeFailure) withTicketContext(error, ticketKey);
          if (error instanceof StateError || error instanceof OutputError) throw error;
          if (error instanceof SyncSourceError && error.code === 'access-denied' && reconciliation.candidates().some(candidate => sourceIdentityKey(candidate.identity) === key)) reconciliation.recordMissingEvidence(queued.identity, 'source-reported-inaccessible');
          const interrupted = signal.aborted;
          const retryable = interrupted || !(error instanceof SyncSourceError) || error.retryable;
          const failureCode = interrupted ? 'interrupted' : error instanceof SyncSourceError ? error.code : stage;
          store.fail(queued.identity, { code: failureCode, retryable,
            ...(retryable && !interrupted ? { nextRetryAt: new Date(Date.parse(now()) + delay * 1000).toISOString() } : {}) });
          activity('failed', ticketForError(error) ?? (attributeFailure ? ticketKey : undefined), failureCode);
          if (interrupted) { reason = paused() ? 'paused' : 'time-limit'; break; }
        }
        emit('ready');
      }
      if (reason === 'paused' || reason === 'time-limit' || reason === 'conflicts') break;
      if (expired()) { reason = 'time-limit'; break; }
      if (control.discoveryComplete && !candidates().length) { batches++; break; }
    }
    if (reason === 'paused') update({ ...control, paused: true });
    if (reason === 'limits' && control.discoveryComplete) reason = !control.coverageComplete ? 'partial-discovery' : store.unfinished().some(record => record.identity.connector === config.source.connector && record.identity.instance === config.source.instance) ? 'failures' : 'complete';
    if (reason === 'failures' && control.discoveryComplete && control.coverageComplete && !control.paused && !control.conflicts) {
      const unfinished = store.unfinished().filter(record => record.identity.connector === config.source.connector && record.identity.instance === config.source.instance);
      const blocked = new Set(unfinished.filter(record => record.status === 'failed' && record.retry.failure?.code === 'safety-blocked').map(record => sourceIdentityKey(record.identity)));
      const summary = reconciliation.summary();
      if (blocked.size > 0 && blocked.size === unfinished.length && summary.coverage === 'complete' && !summary.missingCandidates && !summary.conflicts && !summary.scopeChanged
        && reconciliation.findings().every(finding => finding.reason === 'unfinished' && blocked.has(sourceIdentityKey(finding.identity)))) reason = 'safety-blocked';
    }
    return emit(reason);
  } finally { clearTimeout(timer); store.close(); }
}
