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
import { digest, downloadDirectory, hashTicket, inboxPath, readDownloadState, readEnvelope, ticketId, withDownloadLock, writeDownloadState, writeEnvelope } from './store.js';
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
export function initializeDownload({ root, config, source, signal }: DownloadOptions): { status: 'initialized' } {
  verifySource(config, source);
  if (signal?.aborted) throw new StateError('init-interrupted', 'Initialization was interrupted; provider validation did not finish.');
  const runtime = join(root, '.contextory');
  assertSafePath(runtime, 'directory');
  for (const directory of [join(root, config.output, 'generated'), join(root, config.output, 'notes')]) assertSafePath(directory, 'directory');
  safeDirectory(runtime);
  const ignore = join(runtime, '.gitignore');
  if (exists(ignore) && readPrivateFile(ignore) !== '*\n') throw new StateError('runtime-ignore', 'Private runtime ignore protection differs. Review it before initializing.');
  if (!exists(ignore)) durableReplace(ignore, '*\n', 'checkpoint');
  return withDownloadLock(root, () => {
    const path = join(downloadDirectory(root), 'state.json');
    if (exists(path)) readDownloadState(root, config);
    for (const directory of [join(root, config.output, 'generated'), join(root, config.output, 'notes'), join(downloadDirectory(root), 'inbox'), join(downloadDirectory(root), 'receipts')]) safeDirectory(directory);
    if (!exists(path)) writeDownloadState(root, { schemaVersion: 1, binding: downloadBinding(config), initializedAt: new Date().toISOString(), tickets: {}, scan: newScan() });
    return { status: 'initialized' };
  });
}
export function readDownloadStatus(root: string, config: DownloadConfig): DownloadProgress {
  const state = readDownloadState(root, config);
  return { status: state.scan ? 'incomplete' : 'complete', downloaded: 0, unchanged: 0,
    pending: Object.values(state.tickets).filter(item => item.pending).length,
    failed: 0, discovered: state.scan?.seen.length ?? 0 };
}
const newScan = (): DownloadScan => ({ done: false, coverage: true, pending: [], seen: [], cursors: [] });
/** At-least-once reads; the provider watermark advances only after every durable inbox write. */
export async function runDownload(options: DownloadOptions & {
  mode: 'start' | 'resume';
  onProgress?: (progress: DownloadProgress) => void;
}): Promise<DownloadProgress> {
  const { root, config, source, signal } = options;
  verifySource(config, source);
  readDownloadState(root, config); // No implicit initialization or reset.
  const lockPath = join(downloadDirectory(root), 'run.lock');
  if (options.recoverLocks) removeAbandonedLock(lockPath);
  const runLock = new RunLock(lockPath);
  let downloaded = 0; let unchanged = 0; let attempts = 0; let failures = 0;
  const tried = new Set<string>(); const began = Date.now();
  const mutate = <T>(change: (state: DownloadState) => T): T => withDownloadLock(root, () => {
    runLock.assertActive(); const state = readDownloadState(root, config);
    const result = change(state); writeDownloadState(root, state); return result;
  }, options.recoverLocks);
  const report = (status: DownloadProgress['status']): DownloadProgress => {
    const state = readDownloadState(root, config);
    const result = { status, downloaded, unchanged, pending: Object.values(state.tickets).filter(item => item.pending).length,
      failed: failures, discovered: state.scan?.seen.length ?? downloaded + unchanged };
    options.onProgress?.(result); return result;
  };
  const stopped = (): boolean => signal?.aborted === true || Date.now() - began >= config.limits.maxDurationSeconds * 1000 || attempts >= config.limits.maxTickets;
  try {
    const initial = readDownloadState(root, config);
    if (!initial.scan && options.mode === 'resume') return report('complete');
    if (!initial.scan || initial.scan.done && !initial.scan.coverage && initial.scan.pending.length === 0) mutate(state => { state.scan = newScan(); });
    while (true) {
      const state = readDownloadState(root, config); const scan = state.scan!;
      if (scan.done && scan.pending.length === 0 && scan.coverage) {
        mutate(current => {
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
          const raw = await source.read(item.identity, signal === undefined ? {} : { signal });
          if (sourceIdentityKey(raw.identity) !== sourceIdentityKey(item.identity)) throw new StateError('identity-mismatch', 'A provider returned a different ticket identity.');
          const ticket = sanitizeDownloadTicket(raw); const revision = hashTicket(ticket);
          mutate(current => {
            const prior = current.tickets[id];
            if (prior?.revision === revision) {
              // A pending file must still exist and match. Never treat a missing file as converted.
              if (prior.pending) readEnvelope(inboxPath(root, id, revision));
              unchanged++;
            } else {
              writeEnvelope(root, { schemaVersion: 1, id, revision, ticket });
              const superseded = [...new Set([...(prior?.superseded ?? []),
                ...(prior && (prior.pending || exists(inboxPath(root, id, prior.revision))) ? [prior.revision] : [])])].filter(value => value !== revision);
              current.tickets[id] = { identity: ticket.identity, revision, pending: true,
                ...(superseded.length ? { superseded } : {}) }; downloaded++;
            }
            current.scan!.pending = current.scan!.pending.filter(pending => ticketId(pending.identity) !== id);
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
            const item = validateDiscovery({ identity: raw.identity });
            assertSafeOutputContent(sourceIdentityKey(item.identity));
            if (item.identity.connector !== source.id || item.identity.instance !== source.instance) throw new StateError('source-mismatch', 'Provider discovery returned a foreign identity.');
            const id = ticketId(item.identity);
            if (active.seen.includes(id)) continue;
            const key = safeTicketKey(raw.sourceKey);
            active.pending.push({ identity: item.identity, ...(key === undefined ? {} : { sourceKey: key }) }); active.seen.push(id);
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
