import { OutputError } from '../output/index.js';
import { ticketForError } from '../core/ticket-diagnostic.js';

/** Fixed diagnostics only: error messages, causes, stacks and input values are never rendered. */
const OUTPUT_GUIDANCE: Readonly<Record<string, string>> = Object.freeze({
  'unsafe-content': 'Export was blocked by the content safety policy. Review source content locally; do not bypass the check.',
  'unsafe-path': 'An output path is unsafe. Review the configured layout without following links or removing files.',
  'path-collision': 'Output paths collide. Review case, Unicode and file/directory conflicts locally.',
  'missing-layout': 'A required managed directory is missing. Restore the configured layout without resetting existing data.',
  'permission-denied': 'Output could not be written with current filesystem permissions. Review local access and preserve recovery data.',
  'disk-full': 'Output storage is full. Free space without deleting Contextory state or managed output.',
  'invalid-state': 'Output recovery metadata is invalid or incomplete. Preserve state and staged files for inspection.',
  'recovery-required': 'An output transaction is pending. Preserve its recovery data and investigate the interruption before retrying.',
  'interrupted': 'Output did not finish. Preserve recovery data and investigate the local failure before retrying.',
  'concurrent-change': 'Managed output changed during the operation. Stop concurrent writers and inspect local files before retrying.',
  'invalid-lease': 'The output writer does not have the expected active run. Preserve recovery data and inspect the run before restarting.',
  'run-unavailable': 'The output run is unavailable. Preserve recovery data and resolve the local failure before reopening it.',
  'checkpoint-write-failed': 'The output checkpoint could not be saved. Preserve recovery data and resolve the local storage failure.',
  'inventory-unavailable': 'Managed output could not be inspected safely. Review local layout and access; preserve recovery data.',
  'invalid-input': 'The output request is invalid. Preserve existing data and report the diagnostic code.',
  'invalid-records': 'Output record metadata is invalid. Preserve existing data and report the diagnostic code.',
  'invalid-export': 'Output export metadata is invalid. Preserve existing data and report the diagnostic code.',
  'undiscovered-record': 'Output metadata refers to undiscovered work. Preserve existing data and report the diagnostic code.',
  'stale-export': 'Output metadata differs from the latest discovery. Preserve existing data and investigate before retrying.',
});

/** Unknown classes/codes retain the CLI's generic fallback, including prototype property names. */
export function outputDiagnostic(error: unknown): string | undefined {
  try {
    if (!(error instanceof OutputError)) return undefined;
    // Only read the own data property: never invoke a getter or coerce an arbitrary value.
    const code: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value;
    if (typeof code !== 'string' || !Object.hasOwn(OUTPUT_GUIDANCE, code)) return undefined;
    let detail = '';
    if (code === 'unsafe-content') {
      const reason: unknown = Object.getOwnPropertyDescriptor(error, 'reason')?.value;
      const field: unknown = Object.getOwnPropertyDescriptor(error, 'field')?.value;
      if (typeof reason === 'string' && ['invalid-text', 'credential-shaped-text', 'unsafe-link'].includes(reason)) {
        detail = ` Reason: ${reason}.`;
        if (typeof field === 'string' && ['generated-document', 'description', 'acceptance-criteria', 'comment'].includes(field)) detail += ` Field: ${field}.`;
      }
    }
    const ticket = ticketForError(error);
    return `Output error [${code}].${ticket ? ` Ticket ${ticket}.` : ''}${detail} ${OUTPUT_GUIDANCE[code]} ${ticket ? 'No source body or credential values were displayed.' : 'No source values were displayed.'}`;
  } catch { return undefined; }
}
