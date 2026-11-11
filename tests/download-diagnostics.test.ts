import test from 'node:test';
import assert from 'node:assert/strict';
import { assertNormalizedTicket, NormalizedDataError } from '../src/core/validation.js';
import { OutputError } from '../src/output/policy.js';
import { SchemaValidationError } from '../src/schema/validation.js';
import { StateError } from '../src/state/schema.js';
import { sourceFailure, SyncSourceError } from '../src/sync/source.js';
import { diagnosticForCode, downloadDiagnostic } from '../src/download/diagnostics.js';
import { createDownloadSource } from '../src/download/provider.js';
import { validateDownloadConfig } from '../src/download/config.js';

const secret = 'synthetic-private-token https://private.invalid/?cursor=private-cursor /private/path person@example.invalid';
const noRead = (): never => { throw new Error('No accessor may be called'); };
const noDetails = (error: Error): Error => {
  for (const key of ['message', 'stack', 'cause', 'toString']) Object.defineProperty(error, key, { get: noRead });
  return error;
};
const fallback = diagnosticForCode(undefined);

test('download diagnostics use fixed source codes without raw details or mutable error fields', () => {
  for (const code of ['jira-authentication', 'jira-permission', 'jira-not-found-or-inaccessible', 'jira-rate-limit',
    'jira-network', 'jira-timeout', 'jira-unavailable', 'jira-comment-pagination', 'jira-changing-results',
    'jira-invalid-comment', 'jira-invalid-issue', 'jira-identity-mismatch', 'jira-response']) {
    const error = sourceFailure({ code, message: secret, retryable: true });
    noDetails(error);
    for (const property of ['code', 'retryable', 'sourceCode', 'diagnostic']) Object.defineProperty(error, property, { get: noRead });
    const diagnostic = downloadDiagnostic(error);
    assert.equal(diagnostic.code, code);
    assert.deepEqual(diagnostic, diagnosticForCode(code));
    assert.doesNotMatch(JSON.stringify(diagnostic), /synthetic-private|https:|private-cursor|\/private|person@/u);
  }
  assert.equal(downloadDiagnostic(new SyncSourceError('retrieval-failed', false)).retryable, false);
});

test('untrusted source diagnostics and own, inherited or accessor lookalikes cannot inject text', () => {
  for (const code of [secret, '__proto__', 'constructor', 'toString', 'jira-timeout\nPRIVATE', { toString: noRead }, null]) {
    assert.deepEqual(diagnosticForCode(code), fallback);
    assert.equal(downloadDiagnostic(sourceFailure({ code, message: secret })).code, 'retrieval-failed');
    assert.equal(downloadDiagnostic(new SyncSourceError('retrieval-failed', true, code as string)).code, 'retrieval-failed');
  }
  const hostile = Object.defineProperties({}, { code: { get: noRead }, retryable: { get: noRead }, message: { get: noRead } });
  assert.equal(downloadDiagnostic(sourceFailure(hostile)).code, 'retrieval-failed');
  assert.equal(downloadDiagnostic(sourceFailure(Object.create({ code: 'jira-timeout' }))).code, 'retrieval-failed');
  for (const value of [undefined, null, secret, {}, noDetails(new Error(secret)),
    { name: 'SyncSourceError', code: 'jira-authentication', message: secret },
    Object.create(new SyncSourceError('access-denied', false, 'jira-authentication')),
    new Proxy({}, { get: noRead, getOwnPropertyDescriptor: noRead, getPrototypeOf: noRead })]) {
    assert.deepEqual(downloadDiagnostic(value), fallback);
  }
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  assert.deepEqual(downloadDiagnostic(revoked.proxy), fallback);
});

test('schema and normalized-data failures are recognized without parsing exception messages', () => {
  assert.equal(downloadDiagnostic(noDetails(new NormalizedDataError(secret))).code, 'invalid-normalized-data');
  assert.equal(downloadDiagnostic(noDetails(new SchemaValidationError('download'))).code, 'schema-validation');
  for (const value of [null, { identity: secret }, Object.defineProperty({}, 'identity', { get: noRead })]) {
    assert.throws(() => assertNormalizedTicket(value), error => {
      assert.equal(downloadDiagnostic(error).code, 'invalid-normalized-data');
      assert.doesNotMatch(JSON.stringify(downloadDiagnostic(error)), /synthetic-private|https:|person@/u);
      return true;
    });
  }
  // A message merely resembling validation output is not a trusted error class.
  assert.deepEqual(downloadDiagnostic(new Error('Invalid normalized source data at private-field.')), fallback);
});

test('filesystem and state diagnostics read only allowlisted own data codes', () => {
  for (const [code, expected] of [['ENOSPC', 'disk-full'], ['EDQUOT', 'disk-full'], ['EACCES', 'permission-denied'], ['EPERM', 'permission-denied'], ['EROFS', 'permission-denied'], ['EIO', 'filesystem-unavailable']]) {
    const error = Object.assign(new Error(secret), { code, path: secret });
    assert.equal(downloadDiagnostic(noDetails(error)).code, expected);
  }
  for (const code of ['stale-source-read', 'invalid-download-state', 'cursor-loop', 'run-locked', 'unsafe-state-file']) {
    assert.equal(downloadDiagnostic(noDetails(new StateError(code, secret))).code, code);
  }
  const accessor = Object.defineProperty(new StateError('stale-source-read', secret), 'code', { get: noRead });
  assert.deepEqual(downloadDiagnostic(accessor), fallback);
  assert.deepEqual(downloadDiagnostic(new StateError(secret, secret)), fallback);
  assert.deepEqual(downloadDiagnostic({ code: 'ENOSPC', message: secret }), fallback);
  const inherited = Object.create(new Error(secret)) as Error;
  Object.setPrototypeOf(inherited, Object.assign(new Error(secret), { code: 'ENOSPC' }));
  assert.deepEqual(downloadDiagnostic(inherited), fallback);
});

test('safety diagnostics retain only fixed own reason and field values', () => {
  const safe = downloadDiagnostic(noDetails(new OutputError('unsafe-content', secret, 'unsafe-link', 'comment')));
  assert.equal(safe.code, 'unsafe-content'); assert.equal(safe.reason, 'unsafe-link'); assert.equal(safe.field, 'comment');
  for (const key of ['reason', 'field']) {
    const error = new OutputError('unsafe-content', secret, 'unsafe-link', 'description');
    Object.defineProperty(error, key, { get: noRead });
    assert.equal(downloadDiagnostic(error)[key as 'reason' | 'field'], undefined);
  }
  for (const value of [secret, '__proto__', { toString: noRead }]) {
    const error = new OutputError('unsafe-content', secret);
    Object.defineProperty(error, 'reason', { value }); Object.defineProperty(error, 'field', { value });
    assert.deepEqual(downloadDiagnostic(error), diagnosticForCode('unsafe-content'));
  }
  assert.deepEqual(downloadDiagnostic({ name: 'OutputError', code: 'unsafe-content', reason: 'unsafe-link', field: 'comment' }), fallback);
});

test('Jira provider retains trusted authentication diagnostics instead of collapsing rejection reasons', async () => {
  const config = validateDownloadConfig({ schemaVersion: 2, provider: { name: 'jira-cloud', instance: 'cloud', siteUrl: 'https://fixture.atlassian.net', scope: { kind: 'project', value: 'TEST' } }, downloadDirectory: 'downloads' });
  for (const [status, code] of [[401, 'jira-authentication'], [403, 'jira-permission'], [429, 'jira-rate-limit'], [503, 'jira-unavailable']] as const) {
    await assert.rejects(createDownloadSource(config, {
      environment: { CONTEXTORY_JIRA_EMAIL: 'synthetic@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'synthetic-token' },
      fetch: async input => String(input).endsWith('/_edge/tenant_info') ? Response.json({ cloudId: 'cloud' }) : new Response(secret, { status }),
    }), error => {
      assert.ok(error instanceof Error); assert.match(error.message, /Jira authentication failed/u);
      assert.equal(downloadDiagnostic(error).code, code);
      assert.doesNotMatch(JSON.stringify(downloadDiagnostic(error)), /synthetic-private|synthetic-token|synthetic@|private-cursor/u);
      return true;
    });
  }
});
