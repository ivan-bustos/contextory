import { isTimestamp } from '../../core/evidence.js';
import { safeTicketKey, withTicketContext } from '../../core/ticket-diagnostic.js';
import type { Diagnostic, NormalizedTicket, SourceIdentity } from '../../core/model.js';
import { collectPages } from '../contract.js';
import type { SyncSource } from '../../sync/source.js';
import { SyncSourceError } from '../../sync/source.js';
import { JiraConnector } from './connector.js';
import { DEFAULT_JIRA_FULL_READ_INTERVAL_MS } from './incremental.js';

export interface JiraSyncSourceOptions {
  readonly now?: () => string;
  /** Cannot disable the complete-read compensation for unguaranteed timestamps. */
  readonly fullReadIntervalMs?: number;
}
interface Checkpoint {
  version: 1;
  binding: string;
  since: string;
  lastFullReadAt: string;
}
interface Cursor {
  version: 1;
  binding: string;
  checkpoint: string | null;
  forceFull: boolean;
  mode: 'full' | 'incremental';
  inner: string;
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const invalid = (): never => { throw new SyncSourceError('retrieval-failed', false); };
function decode(value: string, max: number): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > max) return invalid();
  let result: unknown;
  try { result = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch { return invalid(); }
  return object(result) ? result : invalid();
}
function retrieval(diagnostic: Diagnostic): never {
  throw new SyncSourceError(diagnostic.code === 'jira-rate-limit' ? 'rate-limited'
    : ['jira-permission', 'jira-authentication', 'jira-not-found-or-inaccessible'].includes(diagnostic.code) ? 'access-denied'
      : 'retrieval-failed', diagnostic.retryable ?? true);
}

/** Durable scheduler bridge. All checkpoint interpretation stays in this adapter. */
export class JiraSyncSource implements SyncSource {
  readonly id: string;
  readonly instance: string;
  private readonly interval: number;
  constructor(private readonly connector: JiraConnector, private readonly options: JiraSyncSourceOptions = {}) {
    this.id = connector.id; this.instance = connector.instance;
    this.interval = options.fullReadIntervalMs ?? DEFAULT_JIRA_FULL_READ_INTERVAL_MS;
    if (!Number.isSafeInteger(this.interval) || this.interval < 60_000 || this.interval > DEFAULT_JIRA_FULL_READ_INTERVAL_MS) throw new Error('Jira complete reads must run at least daily; the interval must be one minute to twenty-four hours.');
  }
  async discover(request: Parameters<SyncSource['discover']>[0]) {
    const now = this.options.now?.() ?? new Date().toISOString();
    if (!isTimestamp(now)) return invalid();
    let checkpoint: Checkpoint | undefined;
    if (request.checkpoint !== undefined) {
      const raw = decode(request.checkpoint, 4096);
      if (raw.version !== 1 || raw.binding !== this.connector.checkpointBinding || !isTimestamp(raw.since)
        || !isTimestamp(raw.lastFullReadAt) || Date.parse(raw.lastFullReadAt) > Date.parse(raw.since)
        || Date.parse(raw.since) > Date.parse(now)) return invalid();
      checkpoint = raw as unknown as Checkpoint;
    }
    let mode: 'full' | 'incremental' = request.forceFull || checkpoint === undefined || Date.parse(now) - Date.parse(checkpoint.lastFullReadAt) >= this.interval ? 'full' : 'incremental';
    let inner: string | undefined;
    if (request.pageCursor !== undefined) {
      const raw = decode(request.pageCursor, 3_000_000);
      if (raw.version !== 1 || raw.binding !== this.connector.checkpointBinding || raw.checkpoint !== (request.checkpoint ?? null)
        || raw.forceFull !== (request.forceFull ?? false) || !['full', 'incremental'].includes(String(raw.mode))
        || typeof raw.inner !== 'string' || (raw.mode === 'incremental' && checkpoint === undefined)) return invalid();
      // The mode belongs to the started scan, even if the daily deadline crosses mid-page.
      const cursor = raw as unknown as Cursor;
      mode = cursor.mode; inner = cursor.inner;
    }
    const result = await this.connector.discoverChanges({ scopeId: this.connector.scopeId, pageSize: request.pageSize,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(inner === undefined ? {} : { pageCursor: inner }),
      ...(mode === 'incremental' && checkpoint !== undefined ? { since: { kind: 'updated-since' as const, value: checkpoint.since } } : {}),
    });
    if (result.state !== 'page') return retrieval(result.diagnostic);
    const nextCursor = result.nextCursor === null ? null : encode({ version: 1, binding: this.connector.checkpointBinding,
      checkpoint: request.checkpoint ?? null, forceFull: request.forceFull ?? false, mode, inner: result.nextCursor } satisfies Cursor);
    const nextCheckpoint = result.checkpoint === null ? undefined : encode({ version: 1, binding: this.connector.checkpointBinding,
      since: result.checkpoint.value, lastFullReadAt: mode === 'full' ? result.checkpoint.value : checkpoint!.lastFullReadAt } satisfies Checkpoint);
    return { items: result.items.map(change => ({ identity: change.identity, ...(safeTicketKey(change.sourceKey) === undefined ? {} : { sourceKey: safeTicketKey(change.sourceKey)! }), ...(change.sourceUpdatedAt === undefined ? {} : { sourceUpdatedAt: change.sourceUpdatedAt }) })), nextCursor, complete: result.coverage === 'complete', discoveryMode: mode,
      ...(nextCheckpoint === undefined ? {} : { checkpoint: nextCheckpoint }) };
  }
  async read(identity: SourceIdentity, request: Parameters<SyncSource['read']>[1]): Promise<NormalizedTicket> {
    request.onActivity?.({ phase: 'reading-ticket' });
    const detail = await this.connector.readTicket(identity, request.signal);
    if (detail.state !== 'ticket') return retrieval(detail.diagnostic);
    const ticket = safeTicketKey('value' in detail.ticket.displayKey ? detail.ticket.displayKey.value : undefined);
    const context = ticket === undefined ? {} : { ticket };
    try {
      const pageOptions = request.signal === undefined ? {} : { signal: request.signal };
      request.onActivity?.({ phase: 'reading-comments', ...context });
      const comments = await collectPages(page => this.connector.listComments({ ...page, ticket: identity }), pageOptions);
      if (comments.state !== 'complete') return retrieval('diagnostics' in comments ? comments.diagnostics[0] : comments.diagnostic);
      request.onActivity?.({ phase: 'reading-relationships', ...context });
      const relationships = await collectPages(page => this.connector.listRelationships({ ...page, ticket: identity }), pageOptions);
      if (relationships.state !== 'complete') return retrieval('diagnostics' in relationships ? relationships.diagnostics[0] : relationships.diagnostic);
      return { ...detail.ticket, comments, relationships };
    } catch (error) { throw withTicketContext(error, ticket); }
  }
}
