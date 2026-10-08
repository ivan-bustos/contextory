import { setTimeout as delay } from 'node:timers/promises';
import type { Diagnostic } from '../../core/model.js';

/** Auth-neutral seam. The caller must supply an authorized, source-bound transport. */
export interface JiraRequest {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
}
export interface JiraResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: unknown;
}
export type JiraTransport = (request: JiraRequest) => Promise<JiraResponse>;
export interface RetryPolicy {
  readonly maxAttempts?: number;
  readonly timeoutMs?: number;
  readonly maxElapsedMs?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
}
export class JiraFailure extends Error {
  constructor(readonly diagnostic: Diagnostic, readonly inaccessible = false) { super(diagnostic.message); this.name = 'JiraFailure'; }
}
export function fail(code: string, message: string, retryable = false, inaccessible = false): JiraFailure {
  return new JiraFailure({ code, message, retryable }, inaccessible);
}
export function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Jira request cancelled.', 'AbortError');
}
function positive(value: number, name: string, zero = false): number {
  if (!Number.isSafeInteger(value) || value < (zero ? 0 : 1)) throw new Error(`Invalid Jira retry policy: ${name}.`);
  return value;
}
function retryAfter(headers: JiraResponse['headers'], now: number): number | undefined {
  const entry = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === 'retry-after')?.[1];
  if (entry === undefined) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(entry.trim())) return Math.ceil(Number(entry) * 1000);
  const parsed = Date.parse(entry);
  return Number.isFinite(parsed) ? Math.max(0, parsed - now) : undefined;
}

/** Bounded retries, deadline and cancellation; remote error bodies are never surfaced. */
export function createJiraRequester(transport: JiraTransport, policy: RetryPolicy = {}) {
  const maxAttempts = positive(policy.maxAttempts ?? 3, 'maxAttempts');
  const timeoutMs = positive(policy.timeoutMs ?? 10_000, 'timeoutMs');
  const maxElapsedMs = positive(policy.maxElapsedMs ?? 60_000, 'maxElapsedMs');
  const baseDelayMs = positive(policy.baseDelayMs ?? 500, 'baseDelayMs', true);
  const maxDelayMs = positive(policy.maxDelayMs ?? 30_000, 'maxDelayMs', true);
  if (maxAttempts > 10 || timeoutMs > 120_000 || maxElapsedMs > 600_000 || maxDelayMs > maxElapsedMs || baseDelayMs > maxDelayMs) throw new Error('Jira retry policy exceeds supported bounds.');
  return async (request: Omit<JiraRequest, 'signal'>, signal?: AbortSignal): Promise<unknown> => {
    const started = Date.now();
    let last = fail('jira-network', 'Jira could not be reached. Check the connection and retry.', true);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      cancelled(signal);
      const remaining = maxElapsedMs - (Date.now() - started);
      if (remaining <= 0) throw last;
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let stopListener: (() => void) | undefined;
      let response: JiraResponse | undefined;
      try {
        const stopped = new Promise<never>((_, reject) => {
          stopListener = () => reject(fail('jira-timeout', 'Jira request timed out. Retry the incomplete operation.', true));
          controller.signal.addEventListener('abort', stopListener, { once: true });
          timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, remaining));
        });
        response = await Promise.race([Promise.resolve().then(() => transport({ ...request, signal: controller.signal })), stopped]);
      } catch {
        cancelled(signal);
        last = controller.signal.aborted
          ? fail('jira-timeout', 'Jira request timed out. Retry the incomplete operation.', true)
          : fail('jira-network', 'Jira could not be reached. Check the connection and retry.', true);
      } finally {
        clearTimeout(timer);
        if (stopListener) controller.signal.removeEventListener('abort', stopListener);
        signal?.removeEventListener('abort', onAbort);
      }
      cancelled(signal);
      if (response) {
        if (!Number.isInteger(response.status)) throw fail('jira-response', 'Jira returned an invalid HTTP status.');
        if (response.status === 200) return response.body;
        if (response.status === 400) throw fail('jira-configuration', 'Jira rejected the configured scope or request. Check the project/JQL and field mapping.');
        if (response.status === 401) throw fail('jira-authentication', 'Jira authentication failed or expired. Reauthenticate using the configured mechanism.', false, true);
        if (response.status === 403) throw fail('jira-permission', 'Jira denied access. Check project, issue and comment permissions; access was not bypassed.', false, true);
        if (response.status === 404) throw fail('jira-not-found-or-inaccessible', 'Jira item was not found or is inaccessible. This does not establish deletion.', false, true);
        if (response.status !== 429 && (response.status < 500 || response.status > 599)) throw fail('jira-http', 'Jira request failed with an unsupported response. No remote error content was recorded.');
        last = response.status === 429
          ? fail('jira-rate-limit', 'Jira rate limit was reached. Retry the incomplete operation later.', true)
          : fail('jira-unavailable', 'Jira is temporarily unavailable. Retry the incomplete operation.', true);
      }
      if (attempt + 1 >= maxAttempts) throw last;
      const requestedDelay = retryAfter(response?.headers, Date.now());
      // Never shorten Retry-After: if it exceeds our budget, return a retryable gap.
      const wait = requestedDelay ?? Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      if (!Number.isFinite(wait) || wait > maxDelayMs || wait >= maxElapsedMs - (Date.now() - started)) throw last;
      try { await delay(wait, undefined, signal === undefined ? undefined : { signal }); }
      catch { cancelled(signal); throw last; }
    }
    throw last;
  };
}
