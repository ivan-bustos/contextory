import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const { outputDiagnostic } = await import(pathToFileURL(join(dirname(executable), 'output-diagnostic.js')).href) as typeof import('../src/cli/output-diagnostic.js');
const { OutputError } = await import(pathToFileURL(resolve(dirname(executable), '../output/index.js')).href) as typeof import('../src/output/index.js');
const { withTicketContext } = await import(pathToFileURL(resolve(dirname(executable), '../core/ticket-diagnostic.js')).href) as typeof import('../src/core/ticket-diagnostic.js');
const secret = 'synthetic-private-payload https://private.invalid/secret /private/local/file';
const codes = ['unsafe-content', 'unsafe-path', 'path-collision', 'missing-layout', 'permission-denied', 'disk-full',
  'invalid-state', 'recovery-required', 'interrupted', 'concurrent-change', 'invalid-lease', 'run-unavailable',
  'checkpoint-write-failed', 'inventory-unavailable', 'invalid-input', 'invalid-records', 'invalid-export', 'undiscovered-record', 'stale-export'];

test('known output codes receive fixed diagnostics without reading arbitrary error details', () => {
  for (const code of codes) {
    const error = new OutputError(code, secret);
    for (const property of ['message', 'cause', 'stack']) Object.defineProperty(error, property, { get() { throw new Error('Do not read error details'); } });
    const diagnostic = outputDiagnostic(error);
    assert.equal(typeof diagnostic, 'string');
    assert.ok(diagnostic!.startsWith(`Output error [${code}]. `));
    assert.ok(diagnostic!.endsWith('No source values were displayed.'));
    assert.doesNotMatch(diagnostic!, /synthetic-private|https:|\/private/);
  }
  assert.equal(outputDiagnostic(new OutputError('disk-full', 'first')), outputDiagnostic(new OutputError('disk-full', secret)));
});

test('unknown, malicious and lookalike output codes do not cross the diagnostic boundary', () => {
  for (const code of [secret, 'future-output-code', '__proto__', 'constructor', 'toString', 'unsafe-content\nprivate']) {
    assert.equal(outputDiagnostic(new OutputError(code, secret)), undefined);
  }
  assert.equal(outputDiagnostic(new Error(secret)), undefined);
  assert.equal(outputDiagnostic({ name: 'OutputError', code: 'unsafe-content', message: secret }), undefined);
  const accessor = new OutputError('unsafe-content', secret);
  Object.defineProperty(accessor, 'code', { get() { throw new Error('Do not invoke code getter'); } });
  assert.equal(outputDiagnostic(accessor), undefined);
  const objectCode = new OutputError('unsafe-content', secret);
  Object.defineProperty(objectCode, 'code', { value: { toString() { throw new Error('Do not coerce code'); } } });
  assert.equal(outputDiagnostic(objectCode), undefined);
});

test('known ticket context is separate from untrusted error metadata and message text', () => {
  const known = new OutputError('unsafe-content', secret, 'unsafe-link', 'description');
  assert.equal(withTicketContext(known, 'DEMO-17'), known);
  assert.match(outputDiagnostic(known)!, /Output error \[unsafe-content\]\. Ticket DEMO-17\. Reason: unsafe-link\. Field: description\./);
  assert.match(outputDiagnostic(known)!, /No source body or credential values were displayed/);
  for (const key of [secret, 'DEMO-17\nFAKE-2', 'DEMO-17\x1b[2J', 'https://private.invalid', 'DEMO-17 ']) {
    const error = new OutputError('disk-full', secret);
    withTicketContext(error, key);
    Object.defineProperty(error, 'ticket', { value: 'FORGED-1' });
    assert.doesNotMatch(outputDiagnostic(error)!, /Ticket|FORGED|FAKE|private\.invalid|\x1b/);
  }
});

test('CLI safety detail accepts only own allowlisted reason and field values', () => {
  const known = new OutputError('unsafe-content', secret, 'unsafe-link', 'description');
  assert.match(outputDiagnostic(known)!, /Reason: unsafe-link\. Field: description\./);
  for (const value of [secret, '__proto__', 'constructor', 'unsafe-link\nprivate', { toString() { throw new Error('Do not coerce'); } }]) {
    const error = new OutputError('unsafe-content', secret);
    Object.defineProperty(error, 'reason', { value }); Object.defineProperty(error, 'field', { value });
    assert.doesNotMatch(outputDiagnostic(error)!, /Reason:|Field:|synthetic-private|https:|\/private/);
  }
  for (const property of ['reason', 'field']) {
    const error = new OutputError('unsafe-content', secret, 'unsafe-link', 'description');
    Object.defineProperty(error, property, { get() { throw new Error('Do not invoke diagnostic getter'); } });
    assert.doesNotMatch(outputDiagnostic(error)!, /synthetic-private|https:|\/private/);
    assert.doesNotMatch(outputDiagnostic(error)!, property === 'reason' ? /Reason:|Field:/ : /Field:/);
  }
  const inherited = Object.create(new OutputError('unsafe-content', secret, 'unsafe-link', 'comment')) as InstanceType<typeof OutputError>;
  Object.defineProperty(inherited, 'code', { value: 'unsafe-content' });
  assert.doesNotMatch(outputDiagnostic(inherited)!, /Reason:|Field:/);
  const maliciousField = new OutputError('unsafe-content', secret, 'unsafe-link', 'comment');
  Object.defineProperty(maliciousField, 'field', { value: secret });
  assert.match(outputDiagnostic(maliciousField)!, /Reason: unsafe-link\./);
  assert.doesNotMatch(outputDiagnostic(maliciousField)!, /Field:|synthetic-private/);
});
