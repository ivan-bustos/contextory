import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createConfig } from '../src/config/schema.js';
import { JiraApiTokenCredential } from '../src/connectors/jira/token-credential.js';
import { createAuthenticatedJiraConnector, JiraApiTokenSession } from '../src/connectors/jira/token-session.js';
import type { JiraApiTokenSessionOptions } from '../src/connectors/jira/token-session.js';
import { createJiraRequester, JiraFailure, JiraTransportError } from '../src/connectors/jira/transport.js';
import { readScopeSnapshot } from '../src/connectors/read.js';
const TOKEN = 'synthetic-api-token';
const RESOURCE = 'https://fixture.atlassian.net/_edge/tenant_info';
const SERVER = 'https://api.atlassian.com/ex/jira/synthetic-cloud/rest/api/3/serverInfo';
const MYSELF = 'https://api.atlassian.com/ex/jira/synthetic-cloud/rest/api/3/myself';
const EMAIL = 'synthetic@example.test';
const basic = (token = TOKEN) => `Basic ${Buffer.from(`${EMAIL}:${token}`).toString('base64')}`;
const instance = 'synthetic-cloud';
const siteUrl = 'https://fixture.atlassian.net';
const resource = () => ({ cloudId: instance });
const verification = () => [json(resource()), json({ baseUrl: siteUrl }), json({ accountId: 'synthetic-account' })];
const credential = () => new JiraApiTokenCredential({ email: EMAIL, apiToken: TOKEN });
const config = () => createConfig({ connector: 'jira-cloud', instance, siteUrl, jql: 'project = TEST', output: 'knowledge', credentialReference: 'env:WORK' });
const issue = { id: '1', key: 'TEST-1', fields: { summary: 'API token-read ticket', description: 'Source facts', status: { id: '1', name: 'Open' }, created: '2026-10-08T00:00:00.000+0000', updated: '2026-10-08T00:00:00.000+0000', attachment: [] } };
function fixture(responses: Response[], overrides: Partial<JiraApiTokenSessionOptions> = {}) {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  let resolutions = 0;
  const dependencies = {
    resolveCredential: async () => { resolutions++; return credential(); },
    fetch: (async (url: URL | RequestInfo, init?: RequestInit) => { requests.push({ url: String(url), init }); const response = responses.shift(); assert.ok(response, 'unexpected mocked HTTP request'); return response; }) as typeof fetch,
    ...overrides,
  };
  const session = new JiraApiTokenSession({ instance, siteUrl, credentialReference: 'env:WORK', ...dependencies });
  return { session, dependencies, requests, resolutions: () => resolutions };
}
const json = (body: unknown, status = 200) => Response.json(body, { status });
const input = () => ({ method: 'GET' as const, path: '/rest/api/3/issue/1', signal: new AbortController().signal });

test('API token session verifies exact cloud/site and authenticated user then sends Basic credentials only to fixed Jira gateway', async () => {
  const f = fixture([...verification(), json(issue)]);
  assert.deepEqual(await f.session.authenticate({ credentialReference: 'env:WORK' }), { state: 'authenticated', mode: 'external' });
  assert.equal((await f.session.transport(input())).status, 200);
  assert.deepEqual(f.requests.map(x => x.url), [RESOURCE, SERVER, MYSELF, 'https://api.atlassian.com/ex/jira/synthetic-cloud/rest/api/3/issue/1']);
  for (const request of f.requests) {
    const headers = new Headers(request.init?.headers);
    assert.equal(headers.get('authorization'), request.url === RESOURCE ? null : basic());
    assert.equal(request.init?.redirect, 'error');
    assert.equal(request.init?.credentials, 'omit');
    assert.equal(request.init?.referrerPolicy, 'no-referrer');
  }
  assert.equal(f.resolutions(), 1);
});
test('API token transport automatically verifies source access before the first source read', async () => {
  const f = fixture([...verification(), json(issue)]);
  assert.equal((await f.session.transport(input())).status, 200);
  assert.equal(f.requests[0]?.url, RESOURCE);
});
test('API token session and credential serialization/inspection never expose credential values', async () => {
  const f = fixture([...verification()]); await f.session.authenticate();
  assert.ok(!JSON.stringify(f.session).includes(TOKEN));
  assert.ok(!inspect(f.session, { showHidden: true }).includes(TOKEN));
  assert.ok(!JSON.stringify(credential()).includes(TOKEN));
  assert.ok(!inspect(credential(), { showHidden: true }).includes(TOKEN));
});
test('API token mismatched reference, missing and invalid credentials fail before HTTP', async () => {
  const wrong = fixture([]); const result = await wrong.session.authenticate({ credentialReference: 'env:OTHER' });
  assert.equal(result.state, 'unauthenticated'); assert.equal(wrong.resolutions(), 0);
  for (const [resolveCredential, code] of [
    [async () => undefined, 'jira-credential-missing'],
    [async () => ({ accessToken: TOKEN }) as unknown as JiraApiTokenCredential, 'jira-credential-invalid'],
    [async () => { throw new Error(TOKEN); }, 'jira-credential-invalid'],
  ] as const) {
    const f = fixture([], { resolveCredential }); const auth = await f.session.authenticate();
    if (auth.state !== 'unauthenticated') return assert.fail();
    assert.equal(auth.diagnostic.code, code); assert.ok(!JSON.stringify(auth).includes(TOKEN)); assert.equal(f.requests.length, 0);
  }
});
for (const [body, code] of [
  [{ cloudId: 'other' }, 'jira-source-mismatch'],
  [{ token: TOKEN }, 'jira-response'],
] as const) test(`API token source verification rejects ${code}`, async () => {
  const f = fixture([json(body)]); const result = await f.session.authenticate();
  if (result.state !== 'unauthenticated') return assert.fail();
  assert.equal(result.diagnostic.code, code); assert.ok(!JSON.stringify(result).includes(TOKEN));
  assert.equal(f.requests.length, 1);
  assert.equal(new Headers(f.requests[0]?.init?.headers).get('authorization'), null);
});
test('gateway server info must match the configured site before identity or reads', async () => {
  const f = fixture([json(resource()), json({ baseUrl: 'https://other.atlassian.net' })]);
  const result = await f.session.authenticate();
  if (result.state !== 'unauthenticated') return assert.fail();
  assert.equal(result.diagnostic.code, 'jira-source-mismatch');
  assert.equal(f.requests.length, 2);
});
test('anonymous server info alone never establishes authenticated credentials', async () => {
  const f = fixture([json(resource()), json({ baseUrl: siteUrl }), json({ error: TOKEN }, 401)]);
  const result = await f.session.authenticate();
  if (result.state !== 'unauthenticated') return assert.fail();
  assert.equal(result.diagnostic.code, 'jira-authentication');
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});
for (const [status, code] of [[401, 'jira-authentication'], [403, 'jira-permission'], [500, 'jira-unavailable']] as const) test(`API token auth ${status} is safe and distinguishable`, async () => {
  const f = fixture([json({ error: TOKEN }, status)]); const result = await f.session.authenticate();
  if (result.state !== 'unauthenticated') return assert.fail();
  assert.equal(result.diagnostic.code, code); assert.ok(!JSON.stringify(result).includes(TOKEN));
});
test('API token endpoint/method/body allowlist prevents arbitrary token destinations and writes', async () => {
  const f = fixture([]);
  for (const request of [
    { ...input(), path: 'https://evil.example/steal' },
    { ...input(), path: '/rest/api/3/issue/1/../../myself' },
    { ...input(), path: '/rest/api/3/myself' },
    { ...input(), method: 'POST' as const },
    { ...input(), query: { token: TOKEN } },
    { ...input(), body: { secret: TOKEN } },
    { ...input(), method: 'POST' as const, path: '/rest/api/3/search/jql', body: { jql: 'project=TEST', maxResults: 50, fields: ['id'], token: TOKEN } },
  ]) await assert.rejects(f.session.transport(request), error => error instanceof JiraTransportError && error.code === 'request-denied');
  assert.equal(f.requests.length, 0); assert.equal(f.resolutions(), 0);
});
test('API token search permits only ID discovery or the narrow ID/updated revision projection', async () => {
  for (const fields of [['id'], ['id', 'updated']]) {
    const f = fixture([...verification(), json({ issues: [], isLast: true })]);
    await f.session.transport({ ...input(), method: 'POST', path: '/rest/api/3/search/jql', body: { jql: 'project=TEST', maxResults: 10, fields } });
    assert.equal(f.requests.length, 4);
    assert.deepEqual(JSON.parse(String(f.requests[3]?.init?.body)).fields, fields);
    assert.equal(f.requests[3]?.url, 'https://api.atlassian.com/ex/jira/synthetic-cloud/rest/api/3/search/jql');
  }
  const denied = fixture([]);
  for (const fields of [[], ['updated'], ['updated', 'id'], ['id', 'summary'], ['id', 'updated', 'summary'], ['id', '*all']]) {
    await assert.rejects(denied.session.transport({ ...input(), method: 'POST', path: '/rest/api/3/search/jql', body: { jql: 'project=TEST', maxResults: 10, fields } }), error => error instanceof JiraTransportError && error.code === 'request-denied');
  }
  assert.equal(denied.requests.length, 0);
  assert.equal(denied.resolutions(), 0);
});
test('authenticated Jira incremental discovery carries source revision hints through the real allowlist', async () => {
  const f = fixture([...verification(), json({ issues: [{ id: '1', fields: { updated: '2026-10-08T00:00:00.000+0000' } }], isLast: true })]);
  const connector = createAuthenticatedJiraConnector(config(), { ...f.dependencies, retry: { maxAttempts: 1 } });
  const result = await connector.discoverChanges({ scopeId: 'configured' });
  if (result.state !== 'page') return assert.fail();
  assert.equal(result.items[0]?.sourceUpdatedAt, '2026-10-08T00:00:00.000+00:00');
  assert.deepEqual(JSON.parse(String(f.requests[3]?.init?.body)).fields, ['id', 'updated']);
});
test('API token rejects redirect responses without following attacker locations', async () => {
  const f = fixture([new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })]);
  const auth = await f.session.authenticate();
  if (auth.state !== 'unauthenticated') return assert.fail();
  assert.equal(auth.diagnostic.code, 'jira-response'); assert.equal(f.requests.length, 1);
});
test('API token body byte limits reject oversized streaming and declared response lengths', async () => {
  for (const response of [new Response('x'.repeat(101)), new Response('[]', { headers: { 'content-length': '101' } })]) {
    const f = fixture([response], { maxResponseBytes: 100 }); const auth = await f.session.authenticate();
    if (auth.state !== 'unauthenticated') return assert.fail();
    assert.equal(auth.diagnostic.code, 'jira-response');
  }
});
test('API token malformed JSON and invalid UTF-8 never surface parser excerpts', async () => {
  for (const response of [new Response(`{${TOKEN}`), new Response(new Uint8Array([0xff]))]) {
    const f = fixture([response]); const auth = await f.session.authenticate();
    if (auth.state !== 'unauthenticated') return assert.fail();
    assert.equal(auth.diagnostic.code, 'jira-response'); assert.ok(!JSON.stringify(auth).includes(TOKEN));
  }
});
test('API token resolver and HTTP hangs are bounded even when injected code ignores cancellation', async () => {
  for (const overrides of [
    { resolveCredential: async () => new Promise<JiraApiTokenCredential>(() => {}) },
    { fetch: (async () => new Promise<Response>(() => {})) as typeof fetch },
  ]) {
    const f = fixture([], { timeoutMs: 5, ...overrides }); const auth = await f.session.authenticate();
    if (auth.state !== 'unauthenticated') return assert.fail();
    assert.equal(auth.diagnostic.code, 'jira-timeout');
  }
});
test('API token cancellation interrupts authentication and never becomes an empty success', async () => {
  const controller = new AbortController();
  const f = fixture([], { resolveCredential: async () => { controller.abort(); return new Promise<JiraApiTokenCredential>(() => {}); } });
  await assert.rejects(f.session.authenticate({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.requests.length, 0);
});
test('API token revoked token clears verified session and preserves API permission diagnostics', async () => {
  const f = fixture([...verification(), json({ error: TOKEN }, 401), json({ error: TOKEN }, 401)]);
  const request = createJiraRequester(f.session.transport, { maxAttempts: 3 });
  await assert.rejects(request(input()), error => error instanceof JiraFailure && error.diagnostic.code === 'jira-authentication');
  const auth = await f.session.authenticate(); assert.equal(auth.state, 'unauthenticated');
  assert.equal(f.resolutions(), 2);
});
test('API token externally rotated access token is used only after explicit reauthentication', async () => {
  let selected = credential();
  const f = fixture([...verification(), ...verification(), json(issue)], { resolveCredential: async () => selected });
  await f.session.authenticate();
  selected = new JiraApiTokenCredential({ email: EMAIL, apiToken: 'synthetic-replacement-token' });
  await f.session.authenticate(); await f.session.transport(input());
  assert.equal(new Headers(f.requests[6]?.init?.headers).get('authorization'), basic('synthetic-replacement-token'));
});
test('API token config factory requires explicit Jira source configuration', () => {
  const f = fixture([]);
  assert.throws(() => createAuthenticatedJiraConnector(createConfig({ connector: 'storyboard-fixture', output: 'knowledge' }), f.dependencies), /Jira source/);
});
test('API token config factory resolves the default label for pending configuration without mutating it', async () => {
  const pending = createConfig({ connector: 'jira-cloud', instance, siteUrl, project: 'TEST', output: 'knowledge' });
  const before = JSON.stringify(pending); let resolutions = 0;
  const f = fixture(verification(), { resolveCredential: async reference => { resolutions++; assert.equal(reference, 'env:CONTEXTORY_JIRA'); return credential(); } });
  const adapter = createAuthenticatedJiraConnector(pending, f.dependencies);
  assert.equal(resolutions, 0); assert.equal(f.requests.length, 0);
  assert.equal((await adapter.authenticate()).state, 'authenticated');
  assert.equal(resolutions, 1); assert.equal(JSON.stringify(pending), before);
});
test('API token reference -> source verification -> complete Jira/comment/relationship snapshot', async () => {
  const issued = credential();
  const f = fixture([
    ...verification(), json({ issues: [{ id: '1' }], isLast: true }), json(issue),
    json({ startAt: 0, total: 1, comments: [{ id: '11', body: 'Mock API token comment', created: '2026-10-08T00:00:00.000+0000', updated: '2026-10-08T00:00:00.000+0000' }] }),
    json({ id: '1', fields: { parent: null, subtasks: [], issuelinks: [] } }),
  ], { resolveCredential: async reference => { assert.equal(reference, 'env:WORK'); return issued; } });
  const adapter = createAuthenticatedJiraConnector(config(), f.dependencies);
  assert.equal((await adapter.authenticate({ credentialReference: 'env:WORK' })).state, 'authenticated');
  const snapshot = await readScopeSnapshot(adapter, adapter.scopeId);
  assert.equal(snapshot.state, 'complete');
  if (snapshot.state !== 'complete') return assert.fail();
  assert.equal(snapshot.items[0]?.comments.state, 'complete');
  assert.equal(snapshot.items[0]?.relationships.state, 'complete');
  assert.equal(snapshot.items[0]?.identity.instance, instance);
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
  assert.ok(!JSON.stringify(adapter).includes(TOKEN));
  assert.ok(!inspect(adapter, { depth: 8, showHidden: true }).includes(TOKEN));
  assert.equal(f.requests.length, 7);
  assert.equal(new URL(f.requests[6]!.url).searchParams.get('fields'), 'parent,subtasks,issuelinks');
});
test('API token verification rate limits preserve Retry-After and never retry early', async () => {
  const f = fixture([new Response(null, { status: 429, headers: { 'Retry-After': '3600' } })]);
  await assert.rejects(createJiraRequester(f.session.transport, { maxAttempts: 3, maxDelayMs: 5, baseDelayMs: 0, maxElapsedMs: 500 })(input()), error => error instanceof JiraFailure && error.diagnostic.code === 'jira-rate-limit');
  assert.equal(f.requests.length, 1);
});
test('API token verification transient failures obey Retry-After before retrying source verification', async () => {
  const f = fixture([new Response(null, { status: 503, headers: { 'Retry-After': '0' } }), ...verification(), json(issue)]);
  const response = await createJiraRequester(f.session.transport, { maxAttempts: 3, maxDelayMs: 100, baseDelayMs: 0 })(input());
  assert.deepEqual(response, issue); assert.equal(f.requests.length, 5);
});
test('API token response chunk count bounds streams that never advance the byte budget', async () => {
  let chunks = 0; let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ pull(controller) { chunks++; controller.enqueue(new Uint8Array()); }, cancel() { cancelled = true; } });
  const f = fixture([new Response(stream)]);
  const auth = await f.session.authenticate();
  if (auth.state !== 'unauthenticated') return assert.fail();
  assert.equal(auth.diagnostic.code, 'jira-response');
  assert.ok(chunks < 16_390); assert.equal(cancelled, true);
});
test('API token immediate cancellation does not start deferred credential resolution', async () => {
  const f = fixture([]); const controller = new AbortController();
  const pending = f.session.authenticate({ signal: controller.signal }); controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(f.resolutions(), 0); assert.equal(f.requests.length, 0);
});

test('unsafe site origins and injected cloud IDs fail without requests', () => {
  for (const siteUrl of ['http://fixture.atlassian.net', 'https://evil.example', 'https://fixture.atlassian.net.evil.example', 'https://127.0.0.1', 'https://fixture.atlassian.net:444', 'https://user@fixture.atlassian.net', 'https://fixture.atlassian.net/path', 'https://fixture.atlassian.net?x=1']) {
    assert.throws(() => fixture([], { siteUrl }), error => error instanceof JiraTransportError && error.code === 'source-mismatch');
  }
  for (const instance of ['../other', 'id?token=x', 'id/other', '']) assert.throws(() => fixture([], { instance }), JiraTransportError);
});
for (const status of [401, 403]) test(`authenticated identity ${status} fails closed without exposing response data`, async () => {
  const f = fixture([json(resource()), json({ baseUrl: siteUrl }), json({ message: TOKEN, email: EMAIL }, status)]);
  const auth = await f.session.authenticate();
  if (auth.state !== 'unauthenticated') return assert.fail();
  assert.equal(auth.diagnostic.code, status === 401 ? 'jira-authentication' : 'jira-permission');
  assert.ok(!JSON.stringify(auth).includes(TOKEN));
  assert.ok(!JSON.stringify(auth).includes(EMAIL));
  assert.equal(f.requests.length, 3);
});
test('authenticated requests reject redirects and unexpected response URLs', async () => {
  for (const response of [new Response(null, { status: 302 }), Object.defineProperty(json({}), 'url', { value: 'https://evil.example' }), Object.defineProperty(json({}), 'redirected', { value: true })]) {
    const f = fixture([...verification(), response]);
    await assert.rejects(f.session.transport(input()), error => error instanceof JiraTransportError && error.code === 'response');
    assert.equal(f.requests.length, 4);
  }
});
test('superseded authentication cannot overwrite the current credential', async () => {
  let release!: (response: Response) => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let tenants = 0;
  let current = credential();
  const sent: { url: string; authorization: string | null }[] = [];
  const session = new JiraApiTokenSession({ instance, siteUrl, credentialReference: 'env:WORK', resolveCredential: async () => current, fetch: (async (url, init) => {
    sent.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization') });
    if (String(url) === RESOURCE) {
      if (++tenants === 1) { entered(); return new Promise<Response>(resolve => { release = resolve; }); }
      return json(resource());
    }
    return json(String(url) === SERVER ? { baseUrl: siteUrl } : String(url) === MYSELF ? { accountId: 'account' } : issue);
  }) as typeof fetch });
  const first = session.authenticate(); await started;
  current = new JiraApiTokenCredential({ email: EMAIL, apiToken: 'synthetic-new-token' });
  assert.equal((await session.authenticate()).state, 'authenticated');
  release(json(resource()));
  assert.equal((await first).state, 'unauthenticated');
  await session.transport(input());
  assert.equal(sent.at(-1)?.authorization, basic('synthetic-new-token'));
  assert.ok(sent.every(request => request.authorization !== basic()));
});
test('old in-flight denial cannot invalidate a newer authenticated session', async () => {
  let release!: (response: Response) => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let reads = 0;
  const session = new JiraApiTokenSession({ instance, siteUrl, credentialReference: 'env:WORK', resolveCredential: async () => credential(), fetch: (async url => {
    if (String(url) === RESOURCE) return json(resource());
    if (String(url) === SERVER) return json({ baseUrl: siteUrl });
    if (String(url) === MYSELF) return json({ accountId: 'account' });
    if (++reads === 1) { entered(); return new Promise<Response>(resolve => { release = resolve; }); }
    return json(issue);
  }) as typeof fetch });
  await session.authenticate();
  const first = session.transport(input()); await started;
  assert.equal((await session.authenticate()).state, 'authenticated');
  release(json({}, 401));
  await assert.rejects(first, error => error instanceof JiraTransportError && error.code === 'credential-invalid');
  assert.equal((await session.transport(input())).status, 200);
});
for (const deny of [false, true]) test(`concurrent bootstrap observes credential generation (denied=${deny})`, async () => {
  let release!: (response: Response) => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let tenants = 0; let reads = 0;
  const session = new JiraApiTokenSession({ instance, siteUrl, credentialReference: 'env:WORK', resolveCredential: async () => credential(), fetch: (async url => {
    if (String(url) === RESOURCE) {
      if (++tenants === 1) { entered(); return new Promise<Response>(resolve => { release = resolve; }); }
      return json(resource());
    }
    if (String(url) === SERVER) return json({ baseUrl: siteUrl });
    if (String(url) === MYSELF) return json({ accountId: 'account' });
    reads++; return json(issue, deny ? 403 : 200);
  }) as typeof fetch });
  const first = session.transport(input()); await started;
  assert.equal((await session.transport(input())).status, deny ? 403 : 200);
  release(json(resource()));
  if (deny) await assert.rejects(first, error => error instanceof JiraTransportError && error.code === 'credential-invalid');
  else assert.equal((await first).status, 200);
  assert.equal(reads, deny ? 1 : 2);
});
test('superseded server-info verification never sends an old credential to the identity endpoint', async () => {
  let release!: (response: Response) => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let servers = 0;
  let current = credential();
  const identityHeaders: (string | null)[] = [];
  const session = new JiraApiTokenSession({ instance, siteUrl, credentialReference: 'env:WORK', resolveCredential: async () => current, fetch: (async (url, init) => {
    if (String(url) === RESOURCE) return json(resource());
    if (String(url) === SERVER) {
      if (++servers === 1) { entered(); return new Promise<Response>(resolve => { release = resolve; }); }
      return json({ baseUrl: siteUrl });
    }
    if (String(url) === MYSELF) {
      identityHeaders.push(new Headers(init?.headers).get('authorization'));
      return json({ accountId: 'account' });
    }
    return json(issue);
  }) as typeof fetch });
  const first = session.authenticate(); await started;
  current = new JiraApiTokenCredential({ email: EMAIL, apiToken: 'synthetic-new-token' });
  assert.equal((await session.authenticate()).state, 'authenticated');
  release(json({ baseUrl: siteUrl }));
  assert.equal((await first).state, 'unauthenticated');
  assert.deepEqual(identityHeaders, [basic('synthetic-new-token')]);
  assert.equal((await session.transport(input())).status, 200);
});
