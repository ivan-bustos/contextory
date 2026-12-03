import type { OutputSafetyField, OutputSafetyReason } from '../output/policy.js';

/** Ephemeral, content-free activity; deliberately separate from persisted/JSON progress. */
export type SyncActivityPhase = 'recovering' | 'discovering' | 'reading-ticket' | 'reading-comments' | 'reading-relationships' | 'validating' | 'exporting' | 'staged' | 'committed' | 'failed' | 'safety-blocked';
export type SyncActivityFailureCode = 'retrieval-failed' | 'rate-limited' | 'access-denied' | 'export-failed' | 'interrupted';
export interface SyncActivity {
  readonly phase: SyncActivityPhase;
  /** A validated source issue key. Absent means the ticket is not safely known. */
  readonly ticket?: string;
  readonly failureCode?: SyncActivityFailureCode;
  readonly reason?: OutputSafetyReason;
  readonly field?: OutputSafetyField;
}
export interface SyncReadActivity {
  readonly phase: 'reading-ticket' | 'reading-comments' | 'reading-relationships';
  readonly ticket?: string;
}
