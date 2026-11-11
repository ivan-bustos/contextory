import { safeTicketKey } from '../core/ticket-diagnostic.js';
import { diagnosticForCode } from '../download/diagnostics.js';

const PHASES: Readonly<Record<string, string>> = Object.freeze({
  recovering: 'checking local recovery and saved files',
  discovering: 'discovering tickets',
  'reading-ticket': 'reading ticket',
  'reading-comments': 'reading comments',
  'reading-relationships': 'reading relationships',
  validating: 'validating normalized content and safety',
  writing: 'saving validated JSON',
  downloaded: 'downloaded ticket',
  unchanged: 'unchanged; saved JSON and conversion status kept',
});
function own(value: unknown, key: string): unknown {
  try { return value !== null && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined; }
  catch { return undefined; }
}
function listed(value: unknown, choices: readonly string[]): string | undefined {
  return typeof value === 'string' && choices.includes(value) ? value : undefined;
}
/** Allowlisted diagnostics only; never render arbitrary error messages or source metadata. */
export function downloadEventText(event: unknown, verbose: boolean): string | undefined {
  const phase = own(event, 'phase');
  if (phase !== 'failed' && (!verbose || typeof phase !== 'string' || !Object.hasOwn(PHASES, phase))) return undefined;
  const ticket = safeTicketKey(own(event, 'ticket'));
  const rawId = own(event, 'id');
  const id = typeof rawId === 'string' && /^[a-f0-9]{64}$/u.test(rawId) ? rawId : undefined;
  const context = `${ticket ? ` Ticket ${ticket}.` : ''}${id ? ` File ${id}.json.` : ''}`;
  if (phase === 'failed') {
    const raw = own(event, 'diagnostic');
    const diagnostic = diagnosticForCode(own(raw, 'code'));
    const stage = own(event, 'stage');
    const stageText = typeof stage === 'string' && Object.hasOwn(PHASES, stage) ? ` Stage: ${PHASES[stage]}.` : '';
    const reason = listed(own(raw, 'reason'), ['invalid-text', 'credential-shaped-text', 'unsafe-link']);
    const field = listed(own(raw, 'field'), ['generated-document', 'description', 'acceptance-criteria', 'comment']);
    return `Download failed [${diagnostic.code}].${context}${stageText}${reason ? ` Reason: ${reason}.` : ''}${field ? ` Field: ${field}.` : ''} ${diagnostic.message}`;
  }
  return `Download: ${PHASES[phase as string]}.${context}`;
}

/** Verbose heartbeats describe the current operation without retaining a transcript. */
export function createDownloadReporter(write: (text: string) => void, verbose: boolean): { update(event: unknown): void; close(): void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const clear = (): void => { if (timer !== undefined) clearInterval(timer); timer = undefined; };
  const send = (text: string): void => {
    if (closed) return;
    try { write(`${text}\n`); } catch { closed = true; clear(); }
  };
  return {
    update(event): void {
      if (closed) return;
      const text = downloadEventText(event, verbose);
      if (text === undefined) return;
      clear(); send(text);
      const phase = own(event, 'phase');
      if (closed || !verbose || ['failed', 'downloaded', 'unchanged'].includes(String(phase))) return;
      timer = setInterval(() => send(`Still working. ${text}`), 5000);
      timer.unref?.();
    },
    close(): void { closed = true; clear(); },
  };
}
