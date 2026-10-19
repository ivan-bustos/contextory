import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { JiraApiTokenCredential, JiraApiTokenCredentialError } from '../src/connectors/jira/token-credential.js';

test('external email/API token credential produces Basic authentication without guessed expiry', () => {
  const credential = new JiraApiTokenCredential({ email: 'user@example.test', apiToken: 'synthetic-token:opaque' });
  assert.equal(credential.authorizationHeader(), `Basic ${Buffer.from('user@example.test:synthetic-token:opaque').toString('base64')}`);
  assert.deepEqual(Object.keys(credential), []);
  assert.ok(Object.isFrozen(credential));
  assert.equal('expiresAt' in credential, false);
  assert.equal('scopes' in credential, false);
  for (const serialized of [JSON.stringify(credential), inspect(credential, { showHidden: true, depth: 10 }), String(credential)]) {
    assert.ok(!serialized.includes('synthetic-token'));
    assert.ok(!serialized.includes('user@example.test'));
    assert.ok(!serialized.includes(credential.authorizationHeader()));
  }
});
test('credential validation redacts invalid input and rejects control characters', () => {
  for (const input of [
    { email: '', apiToken: 'synthetic-token' },
    { email: 'user:bad@example.test', apiToken: 'synthetic-token' },
    { email: 'user@example.test\n', apiToken: 'synthetic-token' },
    { email: 'user@example.test', apiToken: '' },
    { email: 'user@example.test', apiToken: 'synthetic token' },
    { email: 'user@example.test', apiToken: 'synthetic\ntoken' },
    { email: 'user@example.test', apiToken: 'x'.repeat(16_385) },
  ]) assert.throws(() => new JiraApiTokenCredential(input), error => error instanceof JiraApiTokenCredentialError && !String(error).includes('synthetic'));
});
