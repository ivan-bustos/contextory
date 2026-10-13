import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createConfig } from '../src/config/schema.js';
import { OAuthCredential, createJiraOAuthGrant } from '../src/connectors/jira/oauth-grant.js';
import { createAuthenticatedJiraConnector, JiraOAuthSession } from '../src/connectors/jira/oauth-session.js';
import type { JiraOAuthSessionOptions } from '../src/connectors/jira/oauth-session.js';
import { createJiraRequester, JiraFailure, JiraTransportError } from '../src/connectors/jira/transport.js';
import { readScopeSnapshot } from '../src/connectors/read.js';
const TOKEN = 'synthetic-oauth-access-token';
const RESOURCE = 'https://api.atlassian.com/oauth/token/accessible-resources';
const instance = 'synthetic-cloud';
const siteUrl = 'https://fixture.atlassian.net';
const resource = () => [{ id: instance, url: siteUrl, scopes: ['read:jira-work'] }];
const credential = () => new OAuthCredential({ accessToken: TOKEN, expiresAt: Date.now() + 60_000, scopes: ['read:jira-work'] });
const config = () => createConfig({ connector: 'jira-cloud', instance, siteUrl, jql: 'project = TEST', output: 'knowledge', credentialReference: 'ref:work' });
const issue = { id: '1', key: 'TEST-1', fields: { summary: 'OAuth-read ticket', description: 'Source facts', status: { id: '1', name: 'Open' }, created: '2026-10-08T00:00:00.000+0000', updated: '2026-10-08T00:00:00.000+0000', attachment: [] } };
function fixture(responses: Response[], overrides: Partial<JiraOAuthSessionOptions> = {}) {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  let resolutions = 0;
  const dependencies = {
    resolveCredential: async () => { resolutions++; return credential(); },
    fetch: (async (url: URL | RequestInfo, init?: RequestInit) => { requests.push({ url: String(url), init }); const response = responses.shift(); assert.ok(response, 'unexpected mocked HTTP request'); return response; }) as typeof fetch,
    ...overrides,
  };
  const session = new JiraOAuthSession({ instance, siteUrl, credentialReference: 'ref:work', ...dependencies });
  return { session, dependencies, requests, resolutions: () => resolutions };
}
const json = (body: unknown, status = 200) => Response.json(body, { status });
const input = () => ({ method: 'GET' as const, path: '/rest/api/3/issue/1', signal: new AbortController().signal });

test('OAuth session verifies exact cloud/site/read scope then sends bearer only to fixed Jira gateway', async () => {
  const f = fixture([json(resource()), json(issue)]);
  assert.deepEqual(await f.session.authenticate({ credentialReference: 'ref:work' }), { state: 'authenticated', mode: 'external' });
  assert.equal((await f.session.transport(input())).status, 200);
  assert.deepEqual(f.requests.map(x => x.url), [RESOURCE, 'https://api.atlassian.com/ex/jira/synthetic-cloud/rest/api/3/issue/1']);
  for (const request of f.requests) {
    const headers = new Headers(request.init?.headers);
    assert.equal(headers.get('authorization'), `Bearer ${TOKEN}`);
    assert.equal(request.init?.redirect, 'error');
    assert.equal(request.init?.credentials, 'omit');
    assert.equal(request.init?.referrerPolicy, 'no-referrer');
  }
  assert.equal(f.resolutions(), 1);
});
test('OAuth transport automatically verifies source access before the first source read', async () => {
  const f = fixture([json(resource()), json(issue)]);
  assert.equal((await f.session.transport(input())).status, 200);
  assert.equal(f.requests[0]?.url, RESOURCE);
});
test('OAuth session and credential serialization/inspection never expose bearer values', async () => {
  const f = fixture([json(resource())]); await f.session.authenticate();
  assert.ok(!JSON.stringify(f.session).includes(TOKEN));
  assert.ok(!inspect(f.session, { showHidden: true }).includes(TOKEN));
  assert.ok(!JSON.stringify(credential()).includes(TOKEN));
  assert.ok(!inspect(credential(), { showHidden: true }).includes(TOKEN));
});
test('OAuth mismatched reference, missing, expired and invalid credentials fail before HTTP', async () => {
  const wrong = fixture([]); const result = await wrong.session.authenticate({ credentialReference: 'ref:other' });
  assert.equal(result.state, 'unauthenticated'); assert.equal(wrong.resolutions(), 0);
  for (const [resolveCredential, code] of [
    [async () => undefined, 'jira-credential-missing'],
    [async () => new OAuthCredential({ accessToken: TOKEN, expiresAt: Date.now() - 1, scopes: ['read:jira-work'] }), 'jira-credential-expired'],
    [async () => ({ accessToken: TOKEN }) as unknown as OAuthCredential, 'jira-credential-invalid'],
    [async () => { throw new Error(TOKEN); }, 'jira-credential-invalid'],
  ] as const) {
    const f = fixture([], { resolveCredential }); const auth = await f.session.authenticate();
    if (auth.state !== 'unauthenticated') return assert.fail();
    assert.equal(auth.diagnostic.code, code); assert.ok(!JSON.stringify(auth).includes(TOKEN)); assert.equal(f.requests.length, 0);
  }
});
for (const [body, code] of [
  [[{ id: 'other', url: siteUrl, scopes: ['read:jira-work'] }], 'jira-source-mismatch'],
  [[{ id: instance, url: 'https://other.atlassian.net', scopes: ['read:jira-work'] }], 'jira-source-mismatch'],
  [[{ id: instance, url: siteUrl, scopes: [] }], 'jira-scope-denied'],
  [[{ id: instance, url: siteUrl, scopes: ['read:jira-work', 'write:jira-work'] }], 'jira-scope-denied'],
  [[...resource(), ...resource()], 'jira-source-mismatch'],
  [{ token: TOKEN }, 'jira-response'],
] as const) test(`OAuth source verification rejects ${code} (${JSON.stringify(body).length})`, async () => {
  const f = fixture([json(body)]); const result = await f.session.authenticate();
  if (result.state !== 'unauthenticated') return assert.fail();
  assert.equal(result.diagnostic.code, code); assert.ok(!JSON.stringify(result).includes(TOKEN));
  assert.equal(f.requests.length, 1);
});
for (const [status, code] of [[401, 'jira-authentication'], [403, 'jira-permission'], [500, 'jira-unavailable']] as const) test(`OAuth auth ${status} is safe and distinguishable`, async () => {
  const f = fixture([json({ error: TOKEN }, status)]); const result = await f.session.authenticate();
  if (result.state !== 'unauthenticated') return assert.fail();
  assert.equal(result.diagnostic.code, code); assert.ok(!JSON.stringify(result).includes(TOKEN));
});
test('OAuth endpoint/method/body allowlist prevents arbitrary token destinations and writes', async () => {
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
test('OAuth search permits only ID discovery or the narrow ID/updated revision projection', async () => {
  for (const fields of [['id'], ['id', 'updated']]) {
    const f = fixture([json(resource()), json({ issues: [], isLast: true })]);
    await f.session.transport({ ...input(), method: 'POST', path: '/rest/api/3/search/jql', body: { jql: 'project=TEST', maxResults: 10, fields } });
    assert.equal(f.requests.length, 2);
    assert.deepEqual(JSON.parse(String(f.requests[1]?.init?.body)).fields, fields);
    assert.equal(f.requests[1]?.url, 'https://api.atlassian.com/ex/jira/synthetic-cloud/rest/api/3/search/jql');
  }
  const denied = fixture([]);
  for (const fields of [[], ['updated'], ['updated', 'id'], ['id', 'summary'], ['id', 'updated', 'summary'], ['id', '*all']]) {
    await assert.rejects(denied.session.transport({ ...input(), method: 'POST', path: '/rest/api/3/search/jql', body: { jql: 'project=TEST', maxResults: 10, fields } }), error => error instanceof JiraTransportError && error.code === 'request-denied');
  }
  assert.equal(denied.requests.length, 0);
  assert.equal(denied.resolutions(), 0);
});
test('authenticated Jira incremental discovery carries source revision hints through the real allowlist', async () => {
  const f = fixture([json(resource()), json({ issues: [{ id: '1', fields: { updated: '2026-10-08T00:00:00.000+0000' } }], isLast: true })]);
  const connector = createAuthenticatedJiraConnector(config(), { ...f.dependencies, retry: { maxAttempts: 1 } });
  const result = await connector.discoverChanges({ scopeId: 'configured' });
  if (result.state !== 'page') return assert.fail();
  assert.equal(result.items[0]?.sourceUpdatedAt, '2026-10-08T00:00:00.000+00:00');
  assert.deepEqual(JSON.parse(String(f.requests[1]?.init?.body)).fields, ['id', 'updated']);
});
test('OAuth rejects redirect responses without following attacker locations', async () => {
  const f = fixture([new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })]);
  const auth = await f.session.authenticate();
  if (auth.state !== 'unauthenticated') return assert.fail();
  assert.equal(auth.diagnostic.code, 'jira-response'); assert.equal(f.requests.length, 1);
});
test('OAuth body byte limits reject oversized streaming and declared response lengths', async () => {
  for (const response of [new Response('x'.repeat(101)), new Response('[]', { headers: { 'content-length': '101' } })]) {
    const f = fixture([response], { maxResponseBytes: 100 }); const auth = await f.session.authenticate();
    if (auth.state !== 'unauthenticated') return assert.fail();
    assert.equal(auth.diagnostic.code, 'jira-response');
  }
});
test('OAuth malformed JSON and invalid UTF-8 never surface parser excerpts', async () => {
  for (const response of [new Response(`{${TOKEN}`), new Response(new Uint8Array([0xff]))]) {
    const f = fixture([response]); const auth = await f.session.authenticate();
    if (auth.state !== 'unauthenticated') return assert.fail();
    assert.equal(auth.diagnostic.code, 'jira-response'); assert.ok(!JSON.stringify(auth).includes(TOKEN));
  }
});
test('OAuth resolver and HTTP hangs are bounded even when injected code ignores cancellation', async () => {
  for (const overrides of [
    { resolveCredential: async () => new Promise<OAuthCredential>(() => {}) },
    { fetch: (async () => new Promise<Response>(() => {})) as typeof fetch },
  ]) {
    const f = fixture([], { timeoutMs: 5, ...overrides }); const auth = await f.session.authenticate();
    if (auth.state !== 'unauthenticated') return assert.fail();
    assert.equal(auth.diagnostic.code, 'jira-timeout');
  }
});
test('OAuth cancellation interrupts authentication and never becomes an empty success', async () => {
  const controller = new AbortController();
  const f = fixture([], { resolveCredential: async () => { controller.abort(); return new Promise<OAuthCredential>(() => {}); } });
  await assert.rejects(f.session.authenticate({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.requests.length, 0);
});
test('OAuth revoked token clears verified session and preserves API permission diagnostics', async () => {
  const f = fixture([json(resource()), json({ error: TOKEN }, 401), json({ error: TOKEN }, 401)]);
  const request = createJiraRequester(f.session.transport, { maxAttempts: 3 });
  await assert.rejects(request(input()), error => error instanceof JiraFailure && error.diagnostic.code === 'jira-authentication');
  const auth = await f.session.authenticate(); assert.equal(auth.state, 'unauthenticated');
  assert.equal(f.resolutions(), 2);
});
test('OAuth externally rotated access token is used only after explicit reauthentication', async () => {
  let selected = credential();
  const f = fixture([json(resource()), json(resource()), json(issue)], { resolveCredential: async () => selected });
  await f.session.authenticate();
  selected = new OAuthCredential({ accessToken: 'synthetic-replacement-token', expiresAt: Date.now() + 60_000, scopes: ['read:jira-work'] });
  await f.session.authenticate(); await f.session.transport(input());
  assert.equal(new Headers(f.requests[2]?.init?.headers).get('authorization'), 'Bearer synthetic-replacement-token');
});
test('OAuth expired credential retains its distinct code through the bounded requester without retry', async () => {
  const f = fixture([], { resolveCredential: async () => new OAuthCredential({ accessToken: TOKEN, expiresAt: Date.now() - 1, scopes: ['read:jira-work'] }) });
  await assert.rejects(createJiraRequester(f.session.transport, { maxAttempts: 3 })(input()), error => error instanceof JiraFailure && error.diagnostic.code === 'jira-credential-expired');
  assert.equal(f.requests.length, 0);
});
test('OAuth config factory requires explicit Jira external-reference config', () => {
  const f = fixture([]);
  assert.throws(() => createAuthenticatedJiraConnector(createConfig({ connector: 'storyboard-fixture', output: 'knowledge' }), f.dependencies), /reference/);
  assert.throws(() => createAuthenticatedJiraConnector(createConfig({ connector: 'jira-cloud', instance, siteUrl, project: 'TEST', output: 'knowledge' }), f.dependencies), /reference/);
});
test('OAuth mock grant -> reference -> source verification -> complete Jira/comment/relationship snapshot', async () => {
  const grant = createJiraOAuthGrant({ clientId: 'synthetic-client', callbackUrl: 'https://app.example/oauth/callback', resolveClientSecret: async () => 'synthetic-client-secret', fetch: (async () => json({ access_token: TOKEN, expires_in: 3600, scope: 'read:jira-work' })) as typeof fetch });
  const authorization = grant.begin('synthetic-owner-session');
  const callback = new URL('https://app.example/oauth/callback'); callback.searchParams.set('state', new URL(authorization.authorizationUrl).searchParams.get('state')!); callback.searchParams.set('code', 'synthetic-authorization-code');
  const issued = await grant.complete({ sessionId: 'synthetic-owner-session', callbackUrl: callback.href });
  const f = fixture([
    json(resource()), json({ issues: [{ id: '1' }], isLast: true }), json(issue),
    json({ startAt: 0, total: 1, comments: [{ id: '11', body: 'Mock OAuth comment', created: '2026-10-08T00:00:00.000+0000', updated: '2026-10-08T00:00:00.000+0000' }] }),
    json({ id: '1', fields: { parent: null, subtasks: [], issuelinks: [] } }),
  ], { resolveCredential: async reference => { assert.equal(reference, 'ref:work'); return issued; } });
  const adapter = createAuthenticatedJiraConnector(config(), f.dependencies);
  assert.equal((await adapter.authenticate({ credentialReference: 'ref:work' })).state, 'authenticated');
  const snapshot = await readScopeSnapshot(adapter, adapter.scopeId);
  assert.equal(snapshot.state, 'complete');
  if (snapshot.state !== 'complete') return assert.fail();
  assert.equal(snapshot.items[0]?.comments.state, 'complete');
  assert.equal(snapshot.items[0]?.relationships.state, 'complete');
  assert.equal(snapshot.items[0]?.identity.instance, instance);
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
  assert.ok(!JSON.stringify(adapter).includes(TOKEN));
  assert.ok(!inspect(adapter, { depth: 8, showHidden: true }).includes(TOKEN));
  assert.equal(f.requests.length, 5);
  assert.equal(new URL(f.requests[4]!.url).searchParams.get('fields'), 'parent,subtasks,issuelinks');
});
test('OAuth superseded authentication cannot overwrite a newer credential', async () => {
  let release!: (response: Response) => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let count = 0;
  const old = credential();
  const fresh = new OAuthCredential({ accessToken: 'synthetic-new-token', expiresAt: Date.now() + 60_000, scopes: ['read:jira-work'] });
  let current = old;
  const sent: string[] = [];
  const session = new JiraOAuthSession({ instance, siteUrl, credentialReference: 'ref:work', resolveCredential: async () => current, fetch: (async (_url, init) => {
    sent.push(new Headers(init?.headers).get('authorization')!);
    count++;
    if (count === 1) { entered(); return new Promise<Response>(resolve => { release = resolve; }); }
    return json(count === 2 ? resource() : issue);
  }) as typeof fetch });
  const first = session.authenticate(); await started;
  current = fresh; assert.equal((await session.authenticate()).state, 'authenticated');
  release(json(resource())); assert.equal((await first).state, 'unauthenticated');
  await session.transport(input());
  assert.equal(sent.at(-1), 'Bearer synthetic-new-token');
});
test('OAuth old in-flight denial does not invalidate a newly authenticated session', async () => {
  let release!: (response: Response) => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let count = 0;
  const session = new JiraOAuthSession({ instance, siteUrl, credentialReference: 'ref:work', resolveCredential: async () => credential(), fetch: (async () => {
    count++;
    if (count === 2) { entered(); return new Promise<Response>(resolve => { release = resolve; }); }
    return json(count === 4 ? issue : resource());
  }) as typeof fetch });
  await session.authenticate();
  const pending = session.transport(input()); await started;
  assert.equal((await session.authenticate()).state, 'authenticated');
  release(json({}, 401)); await assert.rejects(pending, error => error instanceof JiraTransportError && error.code === 'credential-invalid');
  assert.equal((await session.transport(input())).status, 200);
  assert.equal(count, 4);
});
test('OAuth concurrent first reads share the first verified credential generation', async () => {
  let release!: (response: Response) => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let resources = 0; let reads = 0;
  const session = new JiraOAuthSession({ instance, siteUrl, credentialReference: 'ref:work', resolveCredential: async () => credential(), fetch: (async url => {
    if (String(url) === RESOURCE) {
      resources++; if (resources === 1) { entered(); return new Promise<Response>(resolve => { release = resolve; }); }
      return json(resource());
    }
    reads++; return json(issue);
  }) as typeof fetch });
  const first = session.transport(input()); await started;
  assert.equal((await session.transport(input())).status, 200);
  release(json(resource())); assert.equal((await first).status, 200);
  assert.equal(reads, 2);
});
test('OAuth denied current credential invalidates pending bootstrap verification', async () => {
  let release!: (response: Response) => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let resources = 0; let reads = 0;
  const session = new JiraOAuthSession({ instance, siteUrl, credentialReference: 'ref:work', resolveCredential: async () => credential(), fetch: (async url => {
    if (String(url) === RESOURCE) {
      resources++; if (resources === 1) { entered(); return new Promise<Response>(resolve => { release = resolve; }); }
      return json(resource());
    }
    reads++; return json({}, 403);
  }) as typeof fetch });
  const first = session.transport(input()); await started;
  assert.equal((await session.transport(input())).status, 403);
  release(json(resource())); await assert.rejects(first, error => error instanceof JiraTransportError && error.code === 'credential-invalid');
  assert.equal(reads, 1);
});
test('OAuth verification rate limits preserve Retry-After and never retry early', async () => {
  const f = fixture([new Response(null, { status: 429, headers: { 'Retry-After': '3600' } })]);
  await assert.rejects(createJiraRequester(f.session.transport, { maxAttempts: 3, maxDelayMs: 5, baseDelayMs: 0, maxElapsedMs: 500 })(input()), error => error instanceof JiraFailure && error.diagnostic.code === 'jira-rate-limit');
  assert.equal(f.requests.length, 1);
});
test('OAuth verification transient failures obey Retry-After before retrying source verification', async () => {
  const f = fixture([new Response(null, { status: 503, headers: { 'Retry-After': '0' } }), json(resource()), json(issue)]);
  const response = await createJiraRequester(f.session.transport, { maxAttempts: 3, maxDelayMs: 100, baseDelayMs: 0 })(input());
  assert.deepEqual(response, issue); assert.equal(f.requests.length, 3);
});
test('OAuth response chunk count bounds streams that never advance the byte budget', async () => {
  let chunks = 0; let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ pull(controller) { chunks++; controller.enqueue(new Uint8Array()); }, cancel() { cancelled = true; } });
  const f = fixture([new Response(stream)]);
  const auth = await f.session.authenticate();
  if (auth.state !== 'unauthenticated') return assert.fail();
  assert.equal(auth.diagnostic.code, 'jira-response');
  assert.ok(chunks < 16_390); assert.equal(cancelled, true);
});
test('OAuth immediate cancellation does not start deferred credential resolution', async () => {
  const f = fixture([]); const controller = new AbortController();
  const pending = f.session.authenticate({ signal: controller.signal }); controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(f.resolutions(), 0); assert.equal(f.requests.length, 0);
});
