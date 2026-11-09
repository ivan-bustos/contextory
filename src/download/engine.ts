import { join } from 'node:path';
import { assertSafePath } from '../config/files.js';
import { sourceIdentityKey } from '../core/model.js';
import { safeTicketKey } from '../core/ticket-diagnostic.js';
import { assertSafeOutputContent } from '../output/policy.js';
import { validateDiscovery, StateError } from '../state/schema.js';
import { durableReplace, exists, readPrivateFile, removeAbandonedLock, RunLock, safeDirectory } from '../state/files.js';
import type { SyncSource } from '../sync/source.js';
import { downloadBinding } from './config.js';
import type { DownloadConfig } from './config.js';
import { sanitizeDownloadTicket } from './sanitize.js';
import { digest, downloadDirectory, hasDownloadState, hashTicket, persistDownloadedEnvelope, readDownloadState, readTrackedEnvelope, recoverDownloadWrite, ticketId, withDownloadLock, writeDownloadState } from './store.js';
import type { DownloadScan, DownloadState } from './store.js';

export interface DownloadProgress {
  status: 'running' | 'complete' | 'paused' | 'incomplete';
  downloaded: number;
  unchanged: number;
  pending: number;
  failed: number;
  discovered: number;
}
interface DownloadOptions {
  root: string;
  config: DownloadConfig;
  source: SyncSource;
  signal?: AbortSignal;
  recoverLocks?: boolean;
}
function verifySource(config: DownloadConfig, source: SyncSource): void {
  if (source.id !== config.provider.name || source.instance !== config.provider.instance) throw new StateError('source-mismatch', 'The provider does not match this download configuration.');
}
/** Start creates only private state and the configured JSON directory. */
function initializeDownload({ root, config, source, signal }: DownloadOptions): void {
  verifySource(config, source);
  if (signal?.aborted) throw new StateError('download-interrupted', 'Download was interrupted before it started.');
  downloadBinding(config);
  const runtime = join(root, '.contextory');
  assertSafePath(runtime, 'directory');
  assertSafePath(join(root, config.downloadDirectory), 'directory');
  safeDirectory(runtime);
  withDownloadLock(root, () => {
    const ignore = join(runtime, '.gitignore');
    if (exists(ignore) && readPrivateFile(ignore) !== '*\n') throw new StateError('runtime-ignore', 'Private runtime ignore protection differs. Review it before starting.');
    if (!exists(ignore)) durableReplace(ignore, '*\n', 'checkpoint');
    if (hasDownloadState(root)) readDownloadState(root, config);
    safeDirectory(join(root, config.downloadDirectory));
    if (!hasDownloadState(root)) writeDownloadState(root, { schemaVersion: 2, binding: downloadBinding(config), initializedAt: new Date().toISOString(), tickets: {}, scan: newScan() });
  });
}
function pendingCount(root: string, config: DownloadConfig, state: DownloadState, strict: boolean): number {
  let pending = 0;
  for (const [id, record] of Object.entries(state.tickets)) {
    try { if (readTrackedEnvelope(root, config, id, record).conversion.status === 'awaiting-conversion') pending++; }
    catch (error) { if (strict) throw error; pending++; }
  }
  return pending;
}
export function readDownloadStatus(root: string, config: DownloadConfig): DownloadProgress {
  const state = readDownloadState(root, config);
  return { status: state.scan ? 'incomplete' : 'complete', downloaded: 0, unchanged: 0,
    pending: pendingCount(root, config, state, true), failed: 0, discovered: state.scan?.seen.length ?? 0 };
}
const newScan = (): DownloadScan => ({ done: false, coverage: true, pending: [], seen: [], cursors: [] });
/** At-least-once reads; the provider watermark advances only after every durable JSON write. */
export async function runDownload(options: DownloadOptions & {
  mode: 'start' | 'resume';
  onProgress?: (progress: DownloadProgress) => void;
}): Promise<DownloadProgress> {
  const { root, config, source, signal } = options;
  verifySource(config, source);
  if (options.mode === 'start') initializeDownload(options);
  readDownloadState(root, config); // Resume never initializes missing work or resets existing state.
  const lockPath = join(downloadDirectory(root), 'run.lock');
  if (options.recoverLocks !== false) removeAbandonedLock(lockPath);
  const runLock = new RunLock(lockPath);
  let downloaded = 0; let unchanged = 0; let attempts = 0; let failures = 0;
  const tried = new Set<string>(); const began = Date.now();
  const mutate = <T>(change: (state: DownloadState) => T): T => withDownloadLock(root, () => {
    runLock.assertActive(); const state = readDownloadState(root, config);
    if (recoverDownloadWrite(root, config, state)) downloaded++;
    const result = change(state); writeDownloadState(root, state); return result;
  }, options.recoverLocks);
  const report = (status: DownloadProgress['status']): DownloadProgress => {
    const state = readDownloadState(root, config);
    const result = { status, downloaded, unchanged, pending: pendingCount(root, config, state, false),
      failed: failures, discovered: state.scan?.seen.length ?? downloaded + unchanged };
    options.onProgress?.(result); return result;
  };
  const stopped = (): boolean => signal?.aborted === true || Date.now() - began >= config.limits.maxDurationSeconds * 1000 || attempts >= config.limits.maxTickets;
  try {
    mutate(state => { pendingCount(root, config, state, true); }); // Recover first, then verify every tracked file before discovery.
    const initial = readDownloadState(root, config);
    if (!initial.scan && options.mode === 'resume') return report('complete');
    if (!initial.scan || initial.scan.done && !initial.scan.coverage && initial.scan.pending.length === 0) mutate(state => { state.scan = newScan(); });
    while (true) {
      const state = readDownloadState(root, config); const scan = state.scan!;
      if (scan.done && scan.pending.length === 0 && scan.coverage) {
        mutate(current => {
          pendingCount(root, config, current, true);
          if (current.scan!.candidateCheckpoint !== undefined) current.checkpoint = current.scan!.candidateCheckpoint;
          delete current.scan;
        });
        return report('complete');
      }
      if (stopped()) return report('paused');
      const item = scan.pending.find(pending => !tried.has(ticketId(pending.identity)));
      if (item) {
        const id = ticketId(item.identity); tried.add(id); attempts++;
        try {
          const readStartedAt = new Date().toISOString();
          const raw = await source.read(item.identity, signal === undefined ? {} : { signal });
          const downloadedAt = new Date().toISOString();
          if (sourceIdentityKey(raw.identity) !== sourceIdentityKey(item.identity)) throw new StateError('identity-mismatch', 'A provider returned a different ticket identity.');
          const ticket = sanitizeDownloadTicket(raw); const revision = hashTicket(ticket);
          const ticketUpdatedAt = 'value' in ticket.updatedAt ? ticket.updatedAt.value : undefined;
          // Do not checkpoint a stale read that contradicts the discovery version.
          if (item.sourceUpdatedAt !== undefined && ticketUpdatedAt !== undefined && Date.parse(item.sourceUpdatedAt) > Date.parse(ticketUpdatedAt)) {
            throw new StateError('stale-source-read', 'The ticket read is older than discovery. It will be retried without advancing the checkpoint.');
          }
          const sourceUpdatedAt = ticketUpdatedAt ?? item.sourceUpdatedAt;
          mutate(current => {
            const prior = current.tickets[id];
            if (prior) {
              readTrackedEnvelope(root, config, id, prior);
              if (sourceUpdatedAt !== undefined && prior.sourceUpdatedAt !== undefined && Date.parse(sourceUpdatedAt) < Date.parse(prior.sourceUpdatedAt)) {
                throw new StateError('stale-source-read', 'The ticket read is older than the last download. It will be retried without advancing the checkpoint.');
              }
            }
            // A newly observed update during a prior read is significant too. Known future
            // timestamps are remembered rather than causing endless clock-skew rewrites.
            const newerSource = prior && sourceUpdatedAt !== undefined
              && Date.parse(sourceUpdatedAt) > Math.min(Date.parse(prior.downloadedAt), Date.parse(prior.readStartedAt))
              && (prior.sourceUpdatedAt === undefined || Date.parse(sourceUpdatedAt) > Date.parse(prior.sourceUpdatedAt));
            if (prior?.revision === revision && !newerSource) {
              current.scan!.pending = current.scan!.pending.filter(pending => ticketId(pending.identity) !== id);
              unchanged++;
            } else {
              persistDownloadedEnvelope(root, config, current, { schemaVersion: 2, id, revision, downloadedAt,
                conversion: { status: 'awaiting-conversion', reason: prior ? 'updated' : 'new' }, ticket }, readStartedAt, sourceUpdatedAt);
              downloaded++;
            }
          });
        } catch {
          if (signal?.aborted) return report('paused');
          failures++;
        }
        report('running');
        continue;
      }
      if (scan.done) {
        if (scan.pending.length || !scan.coverage) return report('incomplete');
        mutate(current => {
          pendingCount(root, config, current, true);
          if (current.scan!.candidateCheckpoint !== undefined) current.checkpoint = current.scan!.candidateCheckpoint;
          delete current.scan;
        });
        return report('complete');
      }
      try {
        const page = await source.discover({ pageSize: config.limits.pageSize,
          ...(state.checkpoint === undefined ? {} : { checkpoint: state.checkpoint }),
          ...(scan.cursor === undefined ? {} : { pageCursor: scan.cursor }), ...(signal === undefined ? {} : { signal }) });
        mutate(current => {
          const active = current.scan!;
          const validToken = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 3_000_000 && !/[\u0000-\u001f\u007f]/u.test(value);
          if (page.nextCursor !== null && (!validToken(page.nextCursor) || active.cursors.includes(digest(page.nextCursor)))
            || page.checkpoint !== undefined && !validToken(page.checkpoint)) throw new StateError('cursor-loop', 'Provider pagination returned an invalid or repeated cursor. The checkpoint was not advanced.');
          for (const raw of page.items) {
            // Persist no provider display values except an allowlisted ticket key.
            const item = validateDiscovery({ identity: raw.identity, ...(raw.sourceUpdatedAt === undefined ? {} : { sourceUpdatedAt: raw.sourceUpdatedAt }) });
            assertSafeOutputContent(sourceIdentityKey(item.identity));
            if (item.identity.connector !== source.id || item.identity.instance !== source.instance) throw new StateError('source-mismatch', 'Provider discovery returned a foreign identity.');
            const id = ticketId(item.identity);
            if (active.seen.includes(id)) {
              const waiting = active.pending.find(entry => ticketId(entry.identity) === id);
              const known = waiting?.sourceUpdatedAt ?? current.tickets[id]?.sourceUpdatedAt;
              if (item.sourceUpdatedAt === undefined || known !== undefined && Date.parse(item.sourceUpdatedAt) <= Date.parse(known)) continue;
              if (waiting) active.pending = active.pending.filter(entry => ticketId(entry.identity) !== id);
            } else active.seen.push(id);
            const key = safeTicketKey(raw.sourceKey);
            active.pending.push({ ...item, ...(key === undefined ? {} : { sourceKey: key }) });
            // A later discovery version may retry the same identity within this scan.
            tried.delete(id);
          }
          active.coverage = active.coverage && page.complete !== false;
          if (page.checkpoint !== undefined) active.candidateCheckpoint = page.checkpoint;
          active.done = page.nextCursor === null;
          if (page.nextCursor !== null) { active.cursor = page.nextCursor; active.cursors.push(digest(page.nextCursor)); }
          else delete active.cursor;
        });
      } catch {
        if (signal?.aborted) return report('paused');
        failures++; return report('incomplete');
      }
      report('running');
    }
  } finally { runLock.close(); }
}
