import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createJiraOAuthGrant, JiraOAuthFailure, JIRA_OAUTH_SCOPE, OAuthCredential } from '../src/connectors/jira/oauth-grant.js';
import type { JiraOAuthFailureCode, JiraOAuthGrant, JiraOAuthGrantOptions } from '../src/connectors/jira/oauth-grant.js';

const CALLBACK = 'https://contextory.example/oauth/jira/callback';
const TOKEN_URL = 'https://auth.atlassian.com/oauth/token';
const NOW = 1_700_000_000_000;
const SECRET = 'synthetic-client-secret';
const TOKEN = 'synthetic-access-token';
const CODE = 'synthetic-authorization-code';
const tokenBody = { access_token: TOKEN, expires_in: 3_600, scope: JIRA_OAUTH_SCOPE };
function json(body: unknown = tokenBody, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}
function grant(overrides: Partial<JiraOAuthGrantOptions> = {}): JiraOAuthGrant {
  return createJiraOAuthGrant({ clientId: 'synthetic-client-id', callbackUrl: CALLBACK, resolveClientSecret: async () => SECRET, fetch: async () => json(), now: () => NOW, ...overrides });
}
function callback(flow: JiraOAuthGrant, sessionId = 'authenticated-session', code = CODE): string {
  const start = new URL(flow.begin(sessionId).authorizationUrl);
  return `${CALLBACK}?${new URLSearchParams({ state: start.searchParams.get('state')!, code })}`;
}
function failure(code: JiraOAuthFailureCode) {
  return (error: unknown) => {
    assert.ok(error instanceof JiraOAuthFailure);
    assert.equal(error.code, code);
    for (const value of [SECRET, TOKEN, CODE, 'remote-private-content']) {
      assert.ok(!`${error.message} ${error.stack} ${JSON.stringify(error)} ${inspect(error)}`.includes(value));
    }
    assert.equal(error.cause, undefined);
    return true;
  };
}

test('OAuth authorization uses documented endpoint, least scope and unpredictable per-session state', () => {
  const flow = grant();
  const first = flow.begin('session-one');
  const second = flow.begin('session-two');
  const url = new URL(first.authorizationUrl);
  assert.equal(url.origin + url.pathname, 'https://auth.atlassian.com/authorize');
  assert.deepEqual([...url.searchParams.keys()].sort(), ['audience', 'client_id', 'prompt', 'redirect_uri', 'response_type', 'scope', 'state']);
  assert.equal(url.searchParams.get('audience'), 'api.atlassian.com');
  assert.equal(url.searchParams.get('client_id'), 'synthetic-client-id');
  assert.equal(url.searchParams.get('redirect_uri'), CALLBACK);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('scope'), 'read:jira-work');
  assert.match(url.searchParams.get('state')!, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(url.searchParams.get('state'), new URL(second.authorizationUrl).searchParams.get('state'));
  assert.equal(first.expiresAt, NOW + 300_000);
  assert.ok(!JSON.stringify(first).includes('session-one'));
  assert.ok(!first.authorizationUrl.includes(SECRET));
});

test('OAuth callback exchanges exactly one mock code using the confidential secret resolver', async () => {
  let calls = 0;
  const flow = grant({ fetch: async (input, init) => {
    calls++;
    assert.equal(input, TOKEN_URL);
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    assert.equal(new Headers(init?.headers).get('Content-Type'), 'application/json');
    assert.deepEqual(JSON.parse(String(init?.body)), { grant_type: 'authorization_code', client_id: 'synthetic-client-id', client_secret: SECRET, code: CODE, redirect_uri: CALLBACK });
    assert.ok(init?.signal instanceof AbortSignal);
    return json();
  } });
  const credential = await flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) });
  assert.ok(credential instanceof OAuthCredential);
  assert.equal(credential.expiresAt, NOW + 3_600_000);
  assert.deepEqual(credential.scopes, ['read:jira-work']);
  assert.equal(credential.authorizationHeader(), `Bearer ${TOKEN}`);
  assert.equal(calls, 1);
});

test('OAuth credentials keep secrets out of object fields, JSON, string and inspection', () => {
  const scopes = ['read:jira-work'];
  const credential = new OAuthCredential({ accessToken: TOKEN, expiresAt: NOW + 1_000, scopes }, () => NOW);
  scopes[0] = 'write:jira-work';
  assert.deepEqual(Object.keys(credential), []);
  assert.deepEqual({ ...credential }, {});
  assert.deepEqual(credential.scopes, ['read:jira-work']);
  assert.ok(Object.isFrozen(credential));
  assert.ok(Object.isFrozen(credential.scopes));
  for (const output of [JSON.stringify(credential), inspect(credential), inspect(credential, { showHidden: true, customInspect: false }), String(credential)]) assert.ok(!output.includes(TOKEN));
  assert.match(JSON.stringify(credential), /REDACTED/);
});

test('OAuth credential expires exactly at its original deadline', () => {
  let now = NOW;
  const credential = new OAuthCredential({ accessToken: TOKEN, expiresAt: NOW + 1_000, scopes: ['read:jira-work'] }, () => now);
  assert.equal(credential.authorizationHeader(), `Bearer ${TOKEN}`);
  now += 1_000;
  assert.throws(() => credential.authorizationHeader(), failure('oauth-expired'));
});

test('OAuth credentials reject unsafe token grammar, oversized tokens, expanded scope and invalid expiry', () => {
  for (const accessToken of ['', 'a b', 'a\r\nAuthorization: secret', 'a:b', 'a'.repeat(16_385), '=invalid', 'unicodé']) {
    assert.throws(() => new OAuthCredential({ accessToken, expiresAt: NOW + 1_000, scopes: ['read:jira-work'] }), failure('oauth-response'));
  }
  for (const scopes of [[], ['offline_access'], ['read:jira-work', 'write:jira-work'], ['read:jira-work', 'read:jira-work']]) {
    assert.throws(() => new OAuthCredential({ accessToken: TOKEN, expiresAt: NOW + 1_000, scopes }), failure('oauth-response'));
  }
  for (const expiresAt of [NaN, Infinity, 0, -1, 1.5]) {
    assert.throws(() => new OAuthCredential({ accessToken: TOKEN, expiresAt, scopes: ['read:jira-work'] }), failure('oauth-response'));
  }
});

test('OAuth state is bound to the authenticated host session and wrong-session callbacks do not exchange', async () => {
  let calls = 0;
  const flow = grant({ fetch: async () => { calls++; return json(); } });
  const url = callback(flow);
  await assert.rejects(flow.complete({ sessionId: 'attacker-session', callbackUrl: url }), failure('oauth-state'));
  assert.equal(calls, 0);
  await flow.complete({ sessionId: 'authenticated-session', callbackUrl: url });
  assert.equal(calls, 1);
});

test('OAuth replay and simultaneous duplicate callbacks never trigger a second exchange', async () => {
  let calls = 0;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const flow = grant({ resolveClientSecret: async () => { calls++; await wait; return SECRET; } });
  const input = { sessionId: 'authenticated-session', callbackUrl: callback(flow) };
  const first = flow.complete(input);
  await assert.rejects(flow.complete(input), failure('oauth-state'));
  release();
  await first;
  await assert.rejects(flow.complete(input), failure('oauth-state'));
  assert.equal(calls, 1);
});

test('OAuth expired and replaced state cannot exchange tokens', async () => {
  let now = NOW;
  let calls = 0;
  const flow = grant({ now: () => now, stateTtlMs: 1_000, fetch: async () => { calls++; return json(); } });
  const old = callback(flow);
  const current = callback(flow);
  await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: old }), failure('oauth-state'));
  now += 1_000;
  await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: current }), failure('oauth-state'));
  assert.equal(calls, 0);
});

test('OAuth pending state is bounded and expired entries are reclaimed', () => {
  let now = NOW;
  const flow = grant({ now: () => now, stateTtlMs: 10 });
  for (let index = 0; index < 1_000; index++) flow.begin(`session-${index}`);
  assert.throws(() => flow.begin('another-session'), failure('oauth-capacity'));
  flow.begin('session-0');
  now += 10;
  assert.doesNotThrow(() => flow.begin('another-session'));
});

test('OAuth callback rejects lookalike destinations, URL normalization tricks and fragments', async () => {
  let calls = 0;
  const flow = grant({ fetch: async () => { calls++; return json(); } });
  const query = new URL(callback(flow)).search;
  for (const target of ['http://contextory.example/oauth/jira/callback', 'https://contextory.example.evil/oauth/jira/callback', 'https://contextory.example/oauth/jira/callback/', 'https://contextory.example/other/../oauth/jira/callback', 'https://user@contextory.example/oauth/jira/callback', 'https://contextory.example:443/oauth/jira/callback', 'https://CONTEXTORY.example/oauth/jira/callback', 'https://contextory.example/oauth/jira/%63allback']) {
    await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: target + query }), failure('oauth-callback'));
  }
  await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: CALLBACK + query + '#fragment' }), failure('oauth-callback'));
  assert.equal(calls, 0);
});

test('OAuth callback rejects duplicate parameters, missing/unknown states and ambiguous callback fields', async () => {
  let calls = 0;
  const flow = grant({ fetch: async () => { calls++; return json(); } });
  const url = callback(flow);
  for (const suffix of ['&state=another-state', '&code=second-code', '&unexpected=value']) {
    await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: url + suffix }), failure('oauth-callback'));
  }
  for (const url of [`${CALLBACK}?code=${CODE}`, `${CALLBACK}?state=${'x'.repeat(43)}&code=${CODE}`, `${CALLBACK}?state=invalid&code=${CODE}`]) {
    await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: url }), failure('oauth-state'));
  }
  assert.equal(calls, 0);
});

test('OAuth declined consent is redacted, terminal and never calls the secret resolver', async () => {
  let calls = 0;
  const flow = grant({ resolveClientSecret: async () => { calls++; return SECRET; } });
  const url = new URL(callback(flow));
  url.searchParams.delete('code');
  url.searchParams.set('error', 'remote-private-content');
  url.searchParams.set('error_description', SECRET);
  const input = { sessionId: 'authenticated-session', callbackUrl: url.href };
  await assert.rejects(flow.complete(input), failure('oauth-denied'));
  await assert.rejects(flow.complete(input), failure('oauth-state'));
  assert.equal(calls, 0);
});

test('OAuth empty or unsafe authorization code is rejected and consumes its state', async () => {
  for (const code of ['', 'code with spaces', 'code\nvalue', 'x'.repeat(16_385)]) {
    const flow = grant({ fetch: async () => { assert.fail('must not fetch'); } });
    const input = { sessionId: 'authenticated-session', callbackUrl: callback(flow, 'authenticated-session', code) };
    await assert.rejects(flow.complete(input), failure('oauth-callback'));
    await assert.rejects(flow.complete(input), failure('oauth-state'));
  }
});

test('OAuth client configuration accepts only exact HTTPS callbacks and bounded settings', () => {
  for (const callbackUrl of [`${CALLBACK}?`, `${CALLBACK}#`, 'http://contextory.example/callback', 'https://user:secret@contextory.example/callback', CALLBACK + '?q=1', CALLBACK + '#fragment', 'https://contextory.example:443/callback', 'https://contextory.example/../callback', 'not a URL']) {
    assert.throws(() => grant({ callbackUrl }), failure('oauth-configuration'));
  }
  for (const options of [{ clientId: '' }, { clientId: 'id?secret' }, { stateTtlMs: 0 }, { stateTtlMs: 900_001 }, { timeoutMs: Infinity }, { timeoutMs: 120_001 }, { maxResponseBytes: -1 }, { maxResponseBytes: 1_048_577 }]) {
    assert.throws(() => grant(options), failure('oauth-configuration'));
  }
  for (const sessionId of ['', 'has whitespace', 'has\ncontrol']) assert.throws(() => grant().begin(sessionId), failure('oauth-session'));
});

test('OAuth copies configuration so later mutation cannot redirect the secret or callback', async () => {
  let called = '';
  const options = { clientId: 'synthetic-client-id', callbackUrl: CALLBACK, resolveClientSecret: async () => SECRET, fetch: async (input: string | URL | Request) => { called = String(input); return json(); }, now: () => NOW };
  const flow = createJiraOAuthGrant(options);
  options.callbackUrl = 'https://attacker.example/callback';
  options.clientId = 'attacker';
  options.fetch = async () => { assert.fail('mutated fetch must not run'); };
  await flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) });
  assert.equal(called, TOKEN_URL);
});

test('OAuth resolver/network failures redact arbitrary errors and consume the grant without retries', async () => {
  for (const at of ['resolver', 'network'] as const) {
    let calls = 0;
    const flow = grant({
      resolveClientSecret: async () => { if (at === 'resolver') { calls++; throw new Error(SECRET); } return SECRET; },
      fetch: async () => { calls++; throw new JiraOAuthFailure('oauth-response'); },
    });
    const input = { sessionId: 'authenticated-session', callbackUrl: callback(flow) };
    await assert.rejects(flow.complete(input), failure(at === 'resolver' ? 'oauth-secret' : 'oauth-network'));
    await assert.rejects(flow.complete(input), failure('oauth-state'));
    assert.equal(calls, 1);
  }
});

test('OAuth resolver rejects empty, control-character and oversized client secrets', async () => {
  for (const secret of ['', 'secret\nunsafe', 'x'.repeat(16_385)]) {
    const flow = grant({ resolveClientSecret: async () => secret, fetch: async () => { assert.fail('must not fetch'); } });
    await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }), failure('oauth-secret'));
  }
});

for (const status of [301, 302, 307, 308, 400, 401, 403, 429, 500]) {
  test(`OAuth HTTP ${status} is rejected once without remote error details or following redirects`, async () => {
    let calls = 0;
    const flow = grant({ fetch: async () => { calls++; return json({ error: SECRET, description: 'remote-private-content' }, status); } });
    await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }), failure(status < 400 ? 'oauth-redirect' : 'oauth-response'));
    assert.equal(calls, 1);
  });
}

test('OAuth rejects already-followed redirects and unexpected response URLs', async () => {
  for (const properties of [{ redirected: true }, { url: 'https://attacker.example/token' }]) {
    const response = json();
    for (const [key, value] of Object.entries(properties)) Object.defineProperty(response, key, { value });
    const flow = grant({ fetch: async () => response });
    await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }), failure('oauth-redirect'));
  }
});

test('OAuth rejects malformed token shape, expanded scope, refresh tokens and unusable lifetimes', async () => {
  const bodies: unknown[] = [null, [], 'remote-private-content', {}, { ...tokenBody, access_token: 'unsafe token' }, { ...tokenBody, expires_in: 0 }, { ...tokenBody, expires_in: -1 }, { ...tokenBody, expires_in: 1.5 }, { ...tokenBody, expires_in: '3600' }, { ...tokenBody, expires_in: 604_801 }, { ...tokenBody, scope: 'read:jira-work offline_access' }, { ...tokenBody, scope: 'write:jira-work' }, { ...tokenBody, scope: '' }, { ...tokenBody, token_type: 'Basic' }, { ...tokenBody, refresh_token: 'synthetic-refresh-token' }];
  for (const body of bodies) {
    const flow = grant({ fetch: async () => json(body) });
    await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }), failure('oauth-response'));
  }
  const flow = grant({ fetch: async () => json({ ...tokenBody, token_type: 'Bearer' }) });
  assert.ok(await flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }) instanceof OAuthCredential);
});

test('OAuth rejects non-JSON content, malformed JSON and invalid UTF-8 without echoing the body', async () => {
  for (const response of [new Response(SECRET), new Response(SECRET, { headers: { 'Content-Type': 'application/json' } }), new Response(new Uint8Array([255]), { headers: { 'Content-Type': 'application/json' } })]) {
    const flow = grant({ fetch: async () => response });
    await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }), failure('oauth-response'));
  }
});

test('OAuth bounds declared and streamed response sizes and cancels oversized bodies', async () => {
  for (const declared of [true, false]) {
    let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(129)); }, cancel() { cancelled = true; } }), { headers: { 'Content-Type': 'application/json', ...(declared ? { 'Content-Length': '129' } : {}) } });
    const flow = grant({ maxResponseBytes: 128, fetch: async () => response });
    await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }), failure('oauth-size'));
    assert.equal(cancelled, true);
  }
});

test('OAuth timeout bounds a secret resolver that ignores cancellation and prevents late network calls', async () => {
  let signal!: AbortSignal;
  let resolve!: (secret: string) => void;
  let calls = 0;
  const flow = grant({ timeoutMs: 5, resolveClientSecret: async incoming => { signal = incoming; return new Promise<string>(done => { resolve = done; }); }, fetch: async () => { calls++; return json(); } });
  await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }), failure('oauth-timeout'));
  assert.equal(signal.aborted, true);
  resolve(SECRET);
  await new Promise<void>(done => setImmediate(done));
  assert.equal(calls, 0);
});

test('OAuth timeout bounds an injected fetch that ignores cancellation', async () => {
  let signal!: AbortSignal;
  const flow = grant({ timeoutMs: 5, fetch: async (_, init) => { signal = init!.signal!; return new Promise<Response>(() => {}); } });
  await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }), failure('oauth-timeout'));
  assert.equal(signal.aborted, true);
});

test('OAuth timeout covers the response stream and cancels it', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }), { headers: { 'Content-Type': 'application/json' } });
  const flow = grant({ timeoutMs: 5, fetch: async () => response });
  await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }), failure('oauth-timeout'));
  assert.equal(cancelled, true);
});

test('OAuth precancellation makes no secret or network call', async () => {
  let calls = 0;
  const flow = grant({ resolveClientSecret: async () => { calls++; return SECRET; } });
  await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow), signal: AbortSignal.abort(new Error(SECRET)) }), failure('oauth-cancelled'));
  assert.equal(calls, 0);
});

test('OAuth cancellation interrupts token exchange, consumes state and ignores unsafe abort reasons', async () => {
  const controller = new AbortController();
  let signal!: AbortSignal;
  const flow = grant({ fetch: async (_, init) => { signal = init!.signal!; controller.abort(new Error(SECRET)); return new Promise<Response>(() => {}); } });
  const input = { sessionId: 'authenticated-session', callbackUrl: callback(flow) };
  await assert.rejects(flow.complete({ ...input, signal: controller.signal }), failure('oauth-cancelled'));
  assert.equal(signal.aborted, true);
  await assert.rejects(flow.complete(input), failure('oauth-state'));
});

test('OAuth accounts for network time conservatively and rejects a token already expired on arrival', async () => {
  let now = NOW;
  const flow = grant({ now: () => now, fetch: async () => { now += 2_000; return json({ ...tokenBody, expires_in: 1 }); } });
  await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }), failure('oauth-expired'));
});

test('OAuth token response chunk budget stops an endlessly empty stream', async () => {
  let chunks = 0; let cancelled = false;
  const flow = grant({ fetch: async () => new Response(new ReadableStream<Uint8Array>({ pull(controller) { chunks++; controller.enqueue(new Uint8Array()); }, cancel() { cancelled = true; } }), { headers: { 'Content-Type': 'application/json' } }) });
  await assert.rejects(flow.complete({ sessionId: 'authenticated-session', callbackUrl: callback(flow) }), failure('oauth-size'));
  assert.ok(chunks < 16_390); assert.equal(cancelled, true);
});
