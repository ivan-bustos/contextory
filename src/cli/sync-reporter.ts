import { safeTicketKey } from '../core/ticket-diagnostic.js';

const PHASES: Readonly<Record<string, string>> = Object.freeze({
  preparing: 'preparing sync',
  authenticating: 'checking Jira authentication',
  recovering: 'checking local recovery and queued work',
  discovering: 'discovering tickets',
  'reading-ticket': 'reading ticket',
  'reading-comments': 'reading comments',
  'reading-relationships': 'reading relationships',
  validating: 'validating export safety',
  exporting: 'writing protected output',
  staged: 'staged validated content; awaiting remaining baselines',
  committed: 'committed verified output',
  failed: 'ticket processing failed',
});
const FAILURE_CODES = ['retrieval-failed', 'rate-limited', 'access-denied', 'export-failed', 'interrupted'];
const SAFETY_REASONS = ['invalid-text', 'credential-shaped-text', 'unsafe-link'];
const SAFETY_FIELDS = ['generated-document', 'description', 'acceptance-criteria', 'comment'];

/** Never render arbitrary metadata, invoke getters, or coerce source-owned values. */
function own(value: unknown, key: string): unknown {
  try { return value !== null && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined; }
  catch { return undefined; }
}
function listed(value: unknown, values: readonly string[]): string | undefined {
  return typeof value === 'string' && values.includes(value) ? value : undefined;
}
function activityText(activity: unknown): string | undefined {
  const phase = own(activity, 'phase');
  const ticket = safeTicketKey(own(activity, 'ticket'));
  const context = ticket ? ` Ticket ${ticket}.` : ' Ticket not available.';
  if (phase === 'safety-blocked') {
    const reason = listed(own(activity, 'reason'), SAFETY_REASONS);
    const field = listed(own(activity, 'field'), SAFETY_FIELDS);
    return `Warning [safety-blocked].${context}${reason ? ` Reason: ${reason}.` : ''}${field ? ` Field: ${field}.` : ''} Export skipped; any previous output is preserved. Other tickets can continue. No source body or credential values were displayed.`;
  }
  if (typeof phase !== 'string' || !Object.hasOwn(PHASES, phase)) return undefined;
  const failure = phase === 'failed' ? listed(own(activity, 'failureCode'), FAILURE_CODES) : undefined;
  const suffix = ['preparing', 'authenticating', 'recovering', 'discovering', 'exporting'].includes(phase) && !ticket ? '' : context;
  return `Sync: ${PHASES[phase]}.${suffix}${failure ? ` Code: ${failure}.` : ''}`;
}

/** Live stderr is separate from the final stdout/JSON contract. No transcript is retained. */
export function createSyncReporter(write?: (text: string) => void): { update(activity: unknown): void; close(): void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  let current: string | undefined;
  let closed = false;
  const clear = (): void => { if (timer !== undefined) clearInterval(timer); timer = undefined; };
  const send = (text: string): void => {
    if (!write || closed) return;
    try { write(`${text}\n`); }
    catch { closed = true; clear(); } // Reporting must not alter durable sync behavior.
  };
  return {
    update(activity): void {
      if (!write || closed) return;
      const text = activityText(activity);
      if (text === undefined || text === current) return;
      clear(); current = text; send(text);
      if (closed) return;
      const phase = own(activity, 'phase');
      // Completion/warning lines are facts, not operations that can still be running.
      if (typeof phase === 'string' && ['committed', 'staged', 'failed', 'safety-blocked'].includes(phase)) return;
      timer = setInterval(() => send(`Still working. ${text}`), 5000);
      timer.unref?.();
    },
    close(): void { closed = true; clear(); },
  };
}
