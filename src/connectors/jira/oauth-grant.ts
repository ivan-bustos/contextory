import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { inspect } from 'node:util';

export const JIRA_OAUTH_SCOPE = 'read:jira-work';
const AUTHORIZE_URL = 'https://auth.atlassian.com/authorize';
const TOKEN_URL = 'https://auth.atlassian.com/oauth/token';
const MAX_PENDING_GRANTS = 1_000;
const MAX_VALUE_LENGTH = 16_384;
const messages = {
  'oauth-configuration': 'Jira OAuth configuration is invalid. Use a confidential service with its registered HTTPS callback.',
  'oauth-session': 'Jira OAuth requires an authenticated user session.',
  'oauth-capacity': 'Too many Jira sign-ins are pending. Try again later.',
  'oauth-callback': 'Jira OAuth callback is invalid or does not exactly match the registered HTTPS callback.',
  'oauth-state': 'Jira sign-in state is invalid, expired, already used, or belongs to another session. Start sign-in again.',
  'oauth-denied': 'Jira authorization was declined or failed. Start sign-in again when ready.',
  'oauth-secret': 'The confidential service could not resolve its Jira client secret.',
  'oauth-network': 'The Jira token exchange failed. Start sign-in again; no remote error content was recorded.',
  'oauth-response': 'Jira returned an invalid or unsupported token response. Start sign-in again.',
  'oauth-redirect': 'Jira token exchange rejected a redirect or unexpected response origin.',
  'oauth-size': 'Jira token response exceeded the supported size limit.',
  'oauth-timeout': 'Jira token exchange timed out. Start sign-in again.',
  'oauth-cancelled': 'Jira sign-in was cancelled. Start sign-in again.',
  'oauth-expired': 'Jira access token expired. Sign in again to replace it.',
} as const;
export type JiraOAuthFailureCode = keyof typeof messages;

/** Deliberately contains no remote response, cause, callback, secret or token. */
export class JiraOAuthFailure extends Error {
  constructor(readonly code: JiraOAuthFailureCode) {
    super(messages[code]);
    this.name = 'JiraOAuthFailure';
  }
}
function fail(code: JiraOAuthFailureCode): JiraOAuthFailure { return new JiraOAuthFailure(code); }
function stopped(signal?: AbortSignal): void {
  if (signal?.aborted) throw fail('oauth-cancelled');
}
function validToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_VALUE_LENGTH && /^[A-Za-z0-9._~+/-]+=*$/.test(value);
}
function minimumScope(scopes: readonly string[]): boolean {
  return Array.isArray(scopes) && scopes.length === 1 && scopes[0] === JIRA_OAUTH_SCOPE;
}
export interface OAuthCredentialInput {
  readonly accessToken: string;
  /** Epoch milliseconds; persisted credential resolvers must preserve the original expiry. */
  readonly expiresAt: number;
  readonly scopes: readonly string[];
}

/**
 * Opaque access-token-only credential. Keep instances inside the trusted service/session.
 * JSON, inspection and enumerable properties never expose the token. A credential
 * reference resolver may construct an instance without exposing raw secrets to config.
 */
export class OAuthCredential {
  readonly #accessToken: string;
  readonly #expiresAt: number;
  readonly #scopes: readonly string[];
  readonly #now: () => number;

  constructor(input: OAuthCredentialInput, now: () => number = Date.now) {
    if (typeof input !== 'object' || input === null || !validToken(input.accessToken) || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= 0 || !minimumScope(input.scopes) || typeof now !== 'function') throw fail('oauth-response');
    this.#accessToken = input.accessToken;
    this.#expiresAt = input.expiresAt;
    this.#scopes = Object.freeze([...input.scopes]);
    this.#now = now;
    Object.freeze(this);
  }
  get expiresAt(): number { return this.#expiresAt; }
  get scopes(): readonly string[] { return this.#scopes; }
  /** Internal, source-bound HTTPS transport use only. Never log this return value. */
  authorizationHeader(): string {
    const now = this.#now();
    if (!Number.isFinite(now) || now >= this.#expiresAt) throw fail('oauth-expired');
    return `Bearer ${this.#accessToken}`;
  }
  toJSON() { return { type: 'OAuthCredential', expiresAt: this.#expiresAt, scopes: this.#scopes, credential: '[REDACTED]' }; }
  [inspect.custom]() { return this.toJSON(); }
  toString(): string { return '[OAuthCredential REDACTED]'; }
}

export interface JiraOAuthGrantOptions {
  readonly clientId: string;
  /** Exact registered HTTPS URL, with no credentials, query or fragment. */
  readonly callbackUrl: string;
  /** Resolve only within a trusted confidential service, never a distributed CLI. */
  readonly resolveClientSecret: (signal: AbortSignal) => Promise<string>;
  /** Explicit injection: no ambient network, token endpoint override or implicit fetch. */
  readonly fetch: typeof globalThis.fetch;
  readonly now?: () => number;
  readonly stateTtlMs?: number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}
export interface JiraOAuthCallback {
  readonly sessionId: string;
  readonly callbackUrl: string;
  readonly signal?: AbortSignal;
}
export interface JiraOAuthAuthorization {
  readonly authorizationUrl: string;
  readonly expiresAt: number;
}
export interface JiraOAuthGrant {
  begin(sessionId: string): JiraOAuthAuthorization;
  complete(callback: JiraOAuthCallback): Promise<OAuthCredential>;
}
interface PendingGrant { readonly session: Buffer; readonly expiresAt: number }

function bounded(value: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw fail('oauth-configuration');
  return value;
}
function sessionDigest(sessionId: string): Buffer {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 1_024 || /[\u0000-\u0020\u007f]/.test(sessionId)) throw fail('oauth-session');
  return createHash('sha256').update(sessionId).digest();
}
function digest(state: string): string { return createHash('sha256').update(state).digest('hex'); }
function validateCallback(value: string): void {
  try {
    const url = new URL(value);
    if (value.length > 2_048 || value.includes('?') || value.includes('#') || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.href !== value) throw new Error();
  } catch { throw fail('oauth-configuration'); }
}
function cancelBody(response: Response): void {
  try { void response.body?.cancel().catch(() => {}); } catch { /* Best-effort cleanup only. */ }
}
async function readTokenResponse(response: Response, limit: number, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    cancelBody(response);
    throw fail('oauth-size');
  }
  if (!response.body) throw fail('oauth-response');
  const reader = response.body.getReader();
  // One bounded buffer also limits memory overhead from many tiny stream chunks.
  const bytes = Buffer.alloc(limit);
  let size = 0;
  let chunkCount = 0;
  const cancel = () => { try { void reader.cancel().catch(() => {}); } catch { /* Cleanup cannot replace safe errors. */ } };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      stopped(signal);
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); } catch { throw fail('oauth-response'); }
      stopped(signal);
      if (chunk.done) break;
      if (!(chunk.value instanceof Uint8Array) || ++chunkCount > 16_384) throw fail('oauth-size');
      if (size + chunk.value.byteLength > limit) throw fail('oauth-size');
      bytes.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))) as unknown; }
    catch { throw fail('oauth-response'); }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

/**
 * Confidential-service-only Atlassian 3LO authorization-code protocol.
 * https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/
 * Atlassian requires client_secret. This is NOT a public/native/CLI, device-code,
 * or assumed-PKCE flow. The host supplies authenticated, CSRF-protected session IDs
 * derived from its server session (never from untrusted callback query parameters).
 * Pending state is bounded, process-local and single-use; restart requires re-auth.
 * No refresh/offline grants: expired/revoked credentials are replaced by signing in.
 */
export function createJiraOAuthGrant(options: JiraOAuthGrantOptions): JiraOAuthGrant {
  validateCallback(options.callbackUrl);
  if (typeof options.clientId !== 'string' || !/^[A-Za-z0-9._~-]{1,256}$/.test(options.clientId) || typeof options.fetch !== 'function' || typeof options.resolveClientSecret !== 'function') throw fail('oauth-configuration');
  const stateTtlMs = bounded(options.stateTtlMs ?? 300_000, 900_000);
  const timeoutMs = bounded(options.timeoutMs ?? 10_000, 120_000);
  const maxResponseBytes = bounded(options.maxResponseBytes ?? 65_536, 1_048_576);
  const now = options.now ?? Date.now;
  // Copy destination/configuration: a caller cannot mutate options mid-grant.
  const { clientId, callbackUrl, fetch: send, resolveClientSecret } = options;
  const pending = new Map<string, PendingGrant>();
  const timestamp = () => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(value + 604_800_000)) throw fail('oauth-configuration');
    return value;
  };

  return Object.freeze({
    begin(sessionId: string): JiraOAuthAuthorization {
      const session = sessionDigest(sessionId);
      const started = timestamp();
      for (const [key, value] of pending) {
        // A new sign-in replaces the same session's previous outstanding attempt.
        if (value.expiresAt <= started || timingSafeEqual(value.session, session)) pending.delete(key);
      }
      if (pending.size >= MAX_PENDING_GRANTS) throw fail('oauth-capacity');
      const state = randomBytes(32).toString('base64url');
      const expiresAt = started + stateTtlMs;
      pending.set(digest(state), { session, expiresAt });
      const url = new URL(AUTHORIZE_URL);
      url.search = new URLSearchParams({ audience: 'api.atlassian.com', client_id: clientId, scope: JIRA_OAUTH_SCOPE, redirect_uri: callbackUrl, state, response_type: 'code', prompt: 'consent' }).toString();
      return Object.freeze({ authorizationUrl: url.href, expiresAt });
    },
    async complete(callback: JiraOAuthCallback): Promise<OAuthCredential> {
      const signal = callback.signal;
      stopped(signal);
      const session = sessionDigest(callback.sessionId);
      const incoming = callback.callbackUrl;
      let query: URLSearchParams;
      try {
        if (typeof incoming !== 'string' || incoming.length > 32_768 || /[\u0000-\u0020\u007f]/.test(incoming) || incoming.includes('#') || incoming.slice(0, incoming.indexOf('?')) !== callbackUrl) throw new Error();
        query = new URL(incoming).searchParams;
        const allowed = new Set(['state', 'code', 'error', 'error_description', 'error_uri']);
        for (const key of query.keys()) if (!allowed.has(key) || query.getAll(key).length !== 1) throw new Error();
      } catch { throw fail('oauth-callback'); }
      const state = query.get('state');
      if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw fail('oauth-state');
      const key = digest(state);
      const grant = pending.get(key);
      if (!grant || !timingSafeEqual(grant.session, session)) throw fail('oauth-state');
      // Atomic consume before every await; failed/denied exchanges cannot replay.
      pending.delete(key);
      if (timestamp() >= grant.expiresAt) throw fail('oauth-state');
      if (query.has('error')) throw fail('oauth-denied');
      const code = query.get('code');
      if (!code || code.length > MAX_VALUE_LENGTH || /[\u0000-\u0020\u007f]/.test(code) || query.has('error_description') || query.has('error_uri')) throw fail('oauth-callback');

      const controller = new AbortController();
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onStopped: (() => void) | undefined;
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const stop = new Promise<never>((_, reject) => {
        onStopped = () => reject(fail(timedOut ? 'oauth-timeout' : 'oauth-cancelled'));
        controller.signal.addEventListener('abort', onStopped, { once: true });
        timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      });
      const exchange = async (): Promise<OAuthCredential> => {
        stopped(controller.signal);
        let secret: string;
        try { secret = await resolveClientSecret(controller.signal); } catch { throw fail('oauth-secret'); }
        stopped(controller.signal);
        if (typeof secret !== 'string' || secret.length === 0 || secret.length > MAX_VALUE_LENGTH || /[\u0000-\u001f\u007f]/.test(secret)) throw fail('oauth-secret');
        const issuedAt = timestamp();
        let response: Response;
        try {
          response = await send(TOKEN_URL, {
            method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ grant_type: 'authorization_code', client_id: clientId, client_secret: secret, code, redirect_uri: callbackUrl }),
            signal: controller.signal,
          });
        } catch { throw fail('oauth-network'); }
        if (controller.signal.aborted) { cancelBody(response); stopped(controller.signal); }
        if (response.redirected || response.status >= 300 && response.status < 400 || response.url && response.url !== TOKEN_URL) { cancelBody(response); throw fail('oauth-redirect'); }
        if (response.status !== 200) { cancelBody(response); throw fail('oauth-response'); }
        const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (contentType !== 'application/json') { cancelBody(response); throw fail('oauth-response'); }
        const body = await readTokenResponse(response, maxResponseBytes, controller.signal);
        stopped(controller.signal);
        if (typeof body !== 'object' || body === null || Array.isArray(body)) throw fail('oauth-response');
        const token = body as Record<string, unknown>;
        if (!validToken(token.access_token) || typeof token.expires_in !== 'number' || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0 || token.expires_in > 604_800 || token.scope !== JIRA_OAUTH_SCOPE || token.token_type !== undefined && token.token_type !== 'Bearer' || token.refresh_token !== undefined) throw fail('oauth-response');
        // Starting the expiry clock before the request is conservative about network time.
        const credential = new OAuthCredential({ accessToken: token.access_token, expiresAt: issuedAt + token.expires_in * 1_000, scopes: [JIRA_OAUTH_SCOPE] }, now);
        credential.authorizationHeader();
        return credential;
      };
      try { return await Promise.race([exchange(), stop]); }
      finally {
        clearTimeout(timer);
        if (onStopped) controller.signal.removeEventListener('abort', onStopped);
        signal?.removeEventListener('abort', onAbort);
      }
    },
  });
}
