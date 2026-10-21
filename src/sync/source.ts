import type { NormalizedTicket, SourceIdentity } from '../core/model.js';
import type { Discovery } from '../state/index.js';
import type { SyncReadActivity } from './activity.js';

/** Adapter-owned cursors are private and opaque to the scheduler. */
export interface SyncDiscoveryPage {
  readonly items: readonly Discovery[];
  readonly nextCursor: string | null;
  /** False means source coverage is incomplete even at the end of pagination. */
  readonly complete?: boolean;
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
  constructor(readonly code: 'retrieval-failed' | 'rate-limited' | 'access-denied', readonly retryable = true) {
    super('Source retrieval did not complete. No source values were displayed.'); this.name = 'SyncSourceError';
  }
}
