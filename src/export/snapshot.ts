import { posix } from 'node:path';
import type { ContextoryConfig } from '../config/index.js';
import { isTimestamp } from '../core/evidence.js';
import { sourceIdentityKey } from '../core/model.js';
import type { NormalizedTicket } from '../core/model.js';
import { RecoverableOutputWriter } from '../output/index.js';
import type { OutputResult, OutputWriterOptions } from '../output/index.js';
import { RunStateStore } from '../state/index.js';
import type { OpenStateOptions } from '../state/index.js';
import { renderNormalizedBundle } from './normalized.js';
import type { NormalizedExportOptions } from './normalized.js';

export interface SnapshotExportOptions extends NormalizedExportOptions {
  readonly root: string;
  readonly config: ContextoryConfig;
  /** Run metadata lives in private state only; it never changes managed concept content. */
  readonly exportedAt: string;
  readonly recovery?: OpenStateOptions['recovery'];
  readonly stateFault?: OpenStateOptions['fault'];
  readonly outputFault?: OutputWriterOptions['fault'];
}
export interface SnapshotExportResult {
  readonly status: OutputResult['status'];
  readonly ticketCount: number;
  readonly fileCount: number;
  readonly conflicts: readonly string[];
  readonly recovered: boolean;
}

/** Export an explicit caller-supplied snapshot; live retrieval/sync scheduling are separate work. */
export function exportNormalizedSnapshot(tickets: readonly NormalizedTicket[], options: SnapshotExportOptions): SnapshotExportResult {
  if (!isTimestamp(options.exportedAt)) throw new Error('Exported-at run metadata requires an ISO timestamp with an explicit offset.');
  const rendered = renderNormalizedBundle(tickets, options);
  const store = RunStateStore.open({ root: options.root, config: options.config, now: () => options.exportedAt, ...(options.recovery ? { recovery: options.recovery } : {}), ...(options.stateFault ? { fault: options.stateFault } : {}) });
  try {
    const writer = new RecoverableOutputWriter({ root: options.root, config: options.config, lease: store, ...(options.outputFault ? { fault: options.outputFault } : {}) });
    // Finish the previous transaction before changing its discovered-work metadata.
    const recovered = writer.recover();
    if (recovered?.status === 'conflict') return { status: 'conflict', ticketCount: tickets.length, fileCount: Object.keys(rendered.files).length, conflicts: recovered.conflicts, recovered: false };
    if (recovered?.receipt) store.commitExport(recovered.receipt);
    const byIdentity = new Map(tickets.map(ticket => [sourceIdentityKey(ticket.identity), ticket]));
    const records = rendered.tickets.map(record => {
      const ticket = byIdentity.get(sourceIdentityKey(record.identity))!;
      return { ...record, ...('value' in ticket.updatedAt ? { sourceUpdatedAt: ticket.updatedAt.value } : {}), outputPath: posix.join(options.config.output.generated, record.outputPath) };
    });
    store.discover(records.map(({ outputPath: _outputPath, ...record }) => record));
    const result = writer.write(rendered.files, { records, exportedAt: options.exportedAt });
    if (result.receipt) store.commitExport(result.receipt);
    return { status: result.status, ticketCount: records.length, fileCount: Object.keys(rendered.files).length, conflicts: result.conflicts, recovered: recovered !== undefined };
  } finally { store.close(); }
}
