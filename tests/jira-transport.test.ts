import test from 'node:test';
import assert from 'node:assert/strict';
import { createJiraRequester, JiraFailure } from '../src/connectors/jira/transport.js';
import type { JiraResponse } from '../src/connectors/jira/transport.js';
const request = { method: 'GET' as const, path: '/rest/api/3/issue/1' };
const policy = { baseDelayMs: 0, maxDelayMs: 100, maxElapsedMs: 500, timeoutMs: 30, maxAttempts: 3 };

test('Jira transport succeeds without exposing response headers', async () => {
  const result = await createJiraRequester(async () => ({ status: 200, headers: { authorization: 'not-real-secret' }, body: { ok: true } }), policy)(request);
  assert.deepEqual(result, { ok: true });
});
for (const [status, code] of [[400, 'jira-configuration'], [401, 'jira-authentication'], [403, 'jira-permission'], [404, 'jira-not-found-or-inaccessible'], [302, 'jira-http']] as const) {
  test(`Jira ${status} fails once with actionable redacted ${code}`, async () => {
    let calls = 0;
    const run = createJiraRequester(async () => { calls++; return { status, body: 'remote-secret-and-JQL' }; }, policy);
    await assert.rejects(run(request), error => error instanceof JiraFailure && error.diagnostic.code === code && !JSON.stringify(error).includes('remote-secret'));
    assert.equal(calls, 1);
  });
}
test('Jira retries rate-limit and transient status responses', async () => {
  const responses: JiraResponse[] = [{ status: 429, headers: { 'Retry-After': '0' }, body: {} }, { status: 503, body: {} }, { status: 200, body: 'ok' }];
  let calls = 0;
  assert.equal(await createJiraRequester(async () => responses[calls++]!, policy)(request), 'ok');
  assert.equal(calls, 3);
});
test('Jira honors Retry-After rather than shortening it to configured max delay', async () => {
  let calls = 0;
  await assert.rejects(createJiraRequester(async () => { calls++; return { status: 429, headers: { 'retry-after': '3600' }, body: {} }; }, policy)(request), /rate limit/);
  assert.equal(calls, 1);
});
test('Jira honors future HTTP-date Retry-After and rejects wait outside budget', async () => {
  let calls = 0;
  await assert.rejects(createJiraRequester(async () => { calls++; return { status: 503, headers: { 'Retry-After': new Date(Date.now() + 60_000).toUTCString() }, body: {} }; }, policy)(request), /unavailable/);
  assert.equal(calls, 1);
});
test('Jira retries thrown network errors without exposing arbitrary exception strings', async () => {
  let calls = 0;
  await assert.rejects(createJiraRequester(async () => { calls++; throw new Error('secret-token'); }, policy)(request), error => error instanceof JiraFailure && error.diagnostic.code === 'jira-network' && !error.message.includes('secret-token'));
  assert.equal(calls, 3);
});
test('Jira timeout bounds even a transport that ignores cancellation', async () => {
  let calls = 0;
  const signals: AbortSignal[] = [];
  await assert.rejects(createJiraRequester(async request => { calls++; signals.push(request.signal); return new Promise(() => {}); }, { ...policy, timeoutMs: 5 })(request), /timed out/);
  assert.equal(calls, 3);
  assert.ok(signals.every(signal => signal.aborted));
});
test('Jira rejects pre-cancelled operations without making a request', async () => {
  let calls = 0;
  await assert.rejects(createJiraRequester(async () => { calls++; return { status: 200, body: {} }; }, policy)(request, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(calls, 0);
});
test('Jira cancellation interrupts active requests and does not retry', async () => {
  const controller = new AbortController();
  let calls = 0;
  const pending = createJiraRequester(async () => { calls++; controller.abort(); return new Promise<JiraResponse>(() => {}); }, policy)(request, controller.signal);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls, 1);
});
test('Jira cancellation interrupts rate-limit sleep', async () => {
  const controller = new AbortController();
  const pending = createJiraRequester(async () => { setTimeout(() => controller.abort(), 5); return { status: 429, headers: { 'Retry-After': '0.1' }, body: {} }; }, policy)(request, controller.signal);
  await assert.rejects(pending, { name: 'AbortError' });
});
test('Jira retry configuration rejects invalid or unbounded settings', () => {
  for (const bad of [{ maxAttempts: 0 }, { maxAttempts: 11 }, { timeoutMs: NaN }, { maxElapsedMs: Infinity }, { baseDelayMs: -1 }, { maxDelayMs: 999_999 }]) {
    assert.throws(() => createJiraRequester(async () => ({ status: 200, body: {} }), bad), /policy/);
  }
});
test('Jira sanitizes even typed failures thrown by injected transport', async () => {
  await assert.rejects(createJiraRequester(async () => { throw new JiraFailure({ code: 'secret-token', message: 'secret-token' }); }, { ...policy, maxAttempts: 1 })(request), error => error instanceof JiraFailure && error.diagnostic.code === 'jira-network' && !JSON.stringify(error).includes('secret-token'));
});
test('Jira immediate cancellation prevents a deferred transport call', async () => {
  let calls = 0; const controller = new AbortController();
  const pending = createJiraRequester(async () => { calls++; return { status: 200, body: {} }; }, policy)(request, controller.signal);
  controller.abort(); await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls, 0);
});
