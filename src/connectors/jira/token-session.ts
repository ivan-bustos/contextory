import { inspect } from 'node:util';
import type { Authentication } from '../contract.js';
import { validateConfig } from '../../config/schema.js';
import type { ContextoryConfig } from '../../config/schema.js';
import { JiraConnector } from './connector.js';
import { JiraApiTokenCredential } from './token-credential.js';
import { cancelled, JiraTransportError, parseRetryAfter, transportFailure } from './transport.js';
import type { JiraRequest, JiraResponse, JiraTransport, RetryPolicy } from './transport.js';

export type JiraCredentialResolver = (reference: string, signal: AbortSignal) => Promise<JiraApiTokenCredential | undefined>;
export interface JiraApiTokenDependencies {
  readonly resolveCredential: JiraCredentialResolver;
  readonly fetch: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}
export interface JiraApiTokenSessionOptions extends JiraApiTokenDependencies {
  readonly instance: string;
  readonly siteUrl: string;
  readonly credentialReference: string;
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function reject(code: ConstructorParameters<typeof JiraTransportError>[0]): never { throw new JiraTransportError(code); }
function origin(value: unknown): string {
  if (typeof value !== 'string' || value !== value.trim() || /[\u0000-\u0020\u007f\\?#]/u.test(value)) return reject('source-mismatch');
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/.test(url.hostname)) return reject('source-mismatch');
    return url.origin;
  } catch { return reject('source-mismatch'); }
}
function bounded(value: number | undefined, fallback: number, max: number): number {
  const number = value ?? fallback;
  if (!Number.isSafeInteger(number) || number < 1 || number > max) throw new Error('Invalid API token session resource limit.');
  return number;
}

/** Source-bound, read-only API token session. Secrets remain behind private fields/resolver capabilities. */
export class JiraApiTokenSession {
  #instance: string;
  #site: string;
  #reference: string;
  #resolver: JiraCredentialResolver;
  #fetch: typeof fetch;
  #timeout: number;
  #maxBytes: number;
  #credential: JiraApiTokenCredential | undefined;
  #generation = 0;
  constructor(options: JiraApiTokenSessionOptions) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,254}$/.test(options.instance)) reject('source-mismatch');
    if (!/^env:[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(options.credentialReference)) reject('reference-mismatch');
    this.#instance = options.instance; this.#site = origin(options.siteUrl); this.#reference = options.credentialReference;
    this.#resolver = options.resolveCredential; this.#fetch = options.fetch;
    this.#timeout = bounded(options.timeoutMs, 10_000, 120_000);
    this.#maxBytes = bounded(options.maxResponseBytes, 4 * 1024 * 1024, 8 * 1024 * 1024);
  }
  toJSON(): object { return { type: 'JiraApiTokenSession', authentication: this.#credential ? 'verified' : 'unverified', credential: '[redacted]' }; }
  [inspect.custom](): object { return this.toJSON(); }
  /** Explicit authentication replaces a rotated external credential; no expiry is inferred. */
  async authenticate(request: { readonly credentialReference?: string; readonly signal?: AbortSignal } = {}): Promise<Authentication> {
    cancelled(request.signal);
    if (request.credentialReference !== undefined && request.credentialReference !== this.#reference) {
      const failure = transportFailure(new JiraTransportError('reference-mismatch'));
      return { state: 'unauthenticated', diagnostic: failure.diagnostic };
    }
    this.#credential = undefined;
    const generation = ++this.#generation;
    try {
      await this.#verify(request.signal, generation);
      return { state: 'authenticated', mode: 'external' };
    } catch (error) {
      cancelled(request.signal);
      const failure = transportFailure(error instanceof JiraTransportError ? error : new JiraTransportError('credential-invalid'));
      return { state: 'unauthenticated', diagnostic: failure.diagnostic };
    }
  }
  #authorization(credential: JiraApiTokenCredential): string {
    try { return credential.authorizationHeader(); }
    catch { return reject('credential-invalid'); }
  }
  async #resolve(signal?: AbortSignal): Promise<JiraApiTokenCredential> {
    const credential = await this.#limited(async signal => {
      try { return await this.#resolver(this.#reference, signal); }
      catch { return reject('credential-invalid'); }
    }, signal);
    if (credential === undefined) return reject('credential-missing');
    if (!(credential instanceof JiraApiTokenCredential)) return reject('credential-invalid');
    this.#authorization(credential);
    return credential;
  }
  #verifiedResponse(result: JiraResponse): unknown {
    if (result.status === 401) reject('authentication-denied');
    if (result.status === 403) reject('permission-denied');
    if (result.status === 429 || result.status >= 500) throw new JiraTransportError(result.status === 429 ? 'rate-limit' : 'service-unavailable', parseRetryAfter(result.headers, Date.now()));
    if (result.status !== 200) reject('response');
    return result.body;
  }
  async #verify(signal?: AbortSignal, generation = this.#generation): Promise<void> {
    const credential = await this.#resolve(signal);
    // Public tenant lookup binds the configured site before any secret is transmitted.
    // Only an Atlassian-hosted site is accepted; redirects and cookies are disabled.
    const tenant = this.#verifiedResponse(await this.#http(new URL(`${this.#site}/_edge/tenant_info`), 'GET', undefined, undefined, signal));
    if (!object(tenant) || typeof tenant.cloudId !== 'string') reject('response');
    if (tenant.cloudId !== this.#instance) reject('source-mismatch');
    cancelled(signal);
    if (generation !== this.#generation) reject('credential-invalid');
    const info = this.#verifiedResponse(await this.#http(new URL(`https://api.atlassian.com/ex/jira/${this.#instance}/rest/api/3/serverInfo`), 'GET', undefined, credential, signal));
    if (!object(info) || typeof info.baseUrl !== 'string') reject('response');
    if (origin(info.baseUrl) !== this.#site) reject('source-mismatch');
    cancelled(signal);
    if (generation !== this.#generation) reject('credential-invalid');
    const user = this.#verifiedResponse(await this.#http(new URL(`https://api.atlassian.com/ex/jira/${this.#instance}/rest/api/3/myself`), 'GET', undefined, credential, signal));
    if (!object(user) || typeof user.accountId !== 'string' || !user.accountId.trim()) reject('response');
    // The authenticated identity response is validated but never retained or exported.
    // This source check does not introspect scopes or prove access to every issue.
    // Jira enforces permissions and token scopes separately on each subsequent read.
    cancelled(signal);
    if (generation !== this.#generation) reject('credential-invalid');
    if (this.#credential === undefined) this.#credential = credential;
  }
  async #limited<T>(operation: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    cancelled(signal);
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal?.addEventListener('abort', stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const stopped = new Promise<never>((_, rejectPromise) => {
        onAbort = () => rejectPromise(new JiraTransportError('timeout'));
        controller.signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(stop, this.#timeout);
      });
      const result = await Promise.race([Promise.resolve().then(() => { if (controller.signal.aborted) reject('timeout'); return operation(controller.signal); }), stopped]);
      cancelled(signal);
      return result;
    } catch (error) {
      cancelled(signal);
      if (error instanceof JiraTransportError) throw error;
      return reject(controller.signal.aborted ? 'timeout' : 'network');
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', stop);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
    }
  }
  async #json(response: Response, signal: AbortSignal): Promise<unknown> {
    const declared = response.headers.get('content-length');
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > this.#maxBytes)) reject('response');
    if (!response.body) reject('response');
    const reader = response.body.getReader();
    const stop = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', stop, { once: true });
    const bytes = new Uint8Array(this.#maxBytes); let size = 0; let chunks = 0;
    try {
      while (true) {
        if (signal.aborted) reject('timeout');
        const { value, done } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array) || ++chunks > 16_384 || size + value.byteLength > this.#maxBytes) { stop(); reject('response'); }
        bytes.set(value, size); size += value.byteLength;
      }
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))); } catch { return reject('response'); }
    } finally { signal.removeEventListener('abort', stop); reader.releaseLock(); }
  }
  async #http(url: URL, method: 'GET' | 'POST', body: string | undefined, credential: JiraApiTokenCredential | undefined, signal?: AbortSignal): Promise<JiraResponse> {
    return this.#limited(async signal => {
      const authorization = credential === undefined ? undefined : this.#authorization(credential);
      let response: Response | undefined;
      try {
        response = await this.#fetch(url, { method, headers: { Accept: 'application/json', ...(authorization === undefined ? {} : { Authorization: authorization }), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body }), redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal });
        if (response.redirected || (response.url && response.url !== url.href) || response.status >= 300 && response.status < 400) reject('response');
        const retryAfter = response.headers.get('retry-after');
        const headers = retryAfter !== null && retryAfter.length <= 128 ? { 'retry-after': retryAfter } : {};
        if (response.status !== 200) { void response.body?.cancel().catch(() => {}); return { status: response.status, headers, body: null }; }
        return { status: 200, headers, body: await this.#json(response, signal) };
      } catch (error) {
        void response?.body?.cancel().catch(() => {});
        if (error instanceof JiraTransportError) throw error;
        return reject(signal.aborted ? 'timeout' : 'network');
      }
    }, signal);
  }
  /** Read-only endpoint allowlist; request URLs cannot redirect credentials to source-provided hosts. */
  readonly transport: JiraTransport = async (request: JiraRequest): Promise<JiraResponse> => {
    cancelled(request.signal);
    const project = /^\/rest\/api\/3\/project\/[A-Za-z][A-Za-z0-9_]*$/.test(request.path);
    const issue = /^\/rest\/api\/3\/issue\/\d+$/.test(request.path);
    const comments = /^\/rest\/api\/3\/issue\/\d+\/comment$/.test(request.path);
    const search = request.path === '/rest/api/3/search/jql';
    if (!(request.method === 'GET' && (project || issue || comments) || request.method === 'POST' && search)) reject('request-denied');
    const allowedQuery = project || search ? [] : issue ? ['fields'] : ['startAt', 'maxResults', 'orderBy'];
    if (request.query && Object.keys(request.query).some(key => !allowedQuery.includes(key))) reject('request-denied');
    const url = new URL(`https://api.atlassian.com/ex/jira/${this.#instance}${request.path}`);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u001f\u007f]/u.test(value)) reject('request-denied');
      url.searchParams.set(key, value);
    }
    let body: string | undefined;
    if (search) {
      const input = request.body;
      if (!object(input) || Object.keys(input).some(key => !['jql', 'maxResults', 'fields', 'nextPageToken'].includes(key)) || typeof input.jql !== 'string' || !input.jql.trim()
        || !Number.isSafeInteger(input.maxResults) || Number(input.maxResults) < 1 || Number(input.maxResults) > 100
        || !Array.isArray(input.fields) || !(input.fields.length === 1 && input.fields[0] === 'id' || input.fields.length === 2 && input.fields[0] === 'id' && input.fields[1] === 'updated')
        || input.nextPageToken !== undefined && (typeof input.nextPageToken !== 'string' || input.nextPageToken.length > 8192)) reject('request-denied');
      body = JSON.stringify(input);
      if (body.length > 150_000) reject('request-denied');
    } else if (request.body !== undefined) reject('request-denied');
    if (!this.#credential) await this.#verify(request.signal);
    const credential = this.#credential;
    if (!credential) return reject('credential-missing');
    const result = await this.#http(url, request.method, body, credential, request.signal);
    if (this.#credential !== credential) reject('credential-invalid');
    if (result.status === 401 || result.status === 403) { this.#credential = undefined; this.#generation++; }
    return result;
  };
}

/** Config-to-connector integration: credentials are resolved externally, never loaded from shared config. */
export function createAuthenticatedJiraConnector(config: ContextoryConfig, dependencies: JiraApiTokenDependencies & { readonly retry?: RetryPolicy }): JiraConnector {
  const value = validateConfig(config);
  if (value.source.connector !== 'jira-cloud' || value.authentication.state !== 'external-reference') throw new Error('Jira API token requires an external credential reference and explicit source configuration.');
  const session = new JiraApiTokenSession({ ...dependencies, instance: value.source.instance, siteUrl: value.source.siteUrl, credentialReference: value.authentication.credentialReference });
  return new JiraConnector({ instance: value.source.instance, siteUrl: value.source.siteUrl, scope: value.source.scope, transport: session.transport, authentication: request => session.authenticate(request),
    ...(value.fields.acceptanceCriteria === undefined ? {} : { acceptanceCriteriaField: value.fields.acceptanceCriteria }), ...(dependencies.retry === undefined ? {} : { retry: dependencies.retry }) });
}
