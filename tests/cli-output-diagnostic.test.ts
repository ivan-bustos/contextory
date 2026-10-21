import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const { run } = await import(pathToFileURL(executable).href) as typeof import('../src/cli/main.js');
const { outputDiagnostic } = await import(pathToFileURL(join(dirname(executable), 'output-diagnostic.js')).href) as typeof import('../src/cli/output-diagnostic.js');
const { OutputError, RecoverableOutputWriter } = await import(pathToFileURL(resolve(dirname(executable), '../output/index.js')).href) as typeof import('../src/output/index.js');
const { FixtureSyncSource } = await import(pathToFileURL(resolve(dirname(executable), '../sync/index.js')).href) as typeof import('../src/sync/index.js');
const secret = 'synthetic-private-payload https://private.invalid/secret /private/local/file';
const fallback = 'Unable to complete the command safely. No input values were displayed.\n';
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

test('CLI reports known output errors and preserves generic fallback without leaking payloads', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-output-diagnostic-')));
  const recover = RecoverableOutputWriter.prototype.recover;
  try {
    assert.equal((await run(['init', '--connector', 'storyboard-fixture', '--output', 'knowledge'], root)).code, 0);
    for (const error of [new OutputError('disk-full', secret), new OutputError(secret, secret), new Error(secret)]) {
      error.cause = new Error(secret); error.stack = secret;
      RecoverableOutputWriter.prototype.recover = function () { throw error; };
      for (const json of [false, true]) {
        const result = await run(['sync', ...(json ? ['--json'] : [])], root);
        assert.equal(result.code, 2); assert.equal(result.stdout, '');
        assert.equal(result.stderr, error instanceof OutputError && error.code === 'disk-full' ? `${outputDiagnostic(error)}\n` : fallback);
        assert.doesNotMatch(result.stderr, /synthetic-private|https:|\/private/);
      }
    }
  } finally { RecoverableOutputWriter.prototype.recover = recover; rmSync(root, { recursive: true, force: true }); }
});

test('real fixture sync content rejection reports a safe code and preserves notes and existing data', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-output-policy-')));
  const read = FixtureSyncSource.prototype.read;
  try {
    assert.equal((await run(['init', '--connector', 'storyboard-fixture', '--output', 'knowledge'], root)).code, 0);
    const note = join(root, 'knowledge/notes/human.md'); writeFileSync(note, 'Preserve this human note.');
    const configBefore = readFileSync(join(root, 'contextory.config.json'), 'utf8');
    FixtureSyncSource.prototype.read = async function (...args) {
      const ticket = await read.apply(this, args);
      return { ...ticket, description: { state: 'available', value: { format: 'markdown', text: '[Synthetic reference](file:///private/synthetic-source)' } } };
    };
    const result = await run(['sync', '--batch-size', '1', '--max-tickets', '1'], root);
    assert.equal(result.code, 2); assert.equal(result.stdout, '');
    assert.equal(result.stderr, `${outputDiagnostic(new OutputError('unsafe-content', 'ignored', 'unsafe-link', 'description'))}\n`);
    assert.doesNotMatch(result.stderr, /synthetic-source|file:|\/private/);
    assert.equal(readFileSync(note, 'utf8'), 'Preserve this human note.');
    assert.equal(readFileSync(join(root, 'contextory.config.json'), 'utf8'), configBefore);
    assert.equal(existsSync(join(root, '.contextory/cache/snapshots')), false);
    assert.equal(existsSync(join(root, '.contextory/state/output/pending.json')), false);
    const state = readFileSync(join(root, '.contextory/state/checkpoint.json'), 'utf8');
    assert.doesNotMatch(state, /synthetic-source|file:/);
    assert.ok(state.includes('in-progress')); // Diagnostics do not alter the existing recovery semantics.
  } finally { FixtureSyncSource.prototype.read = read; rmSync(root, { recursive: true, force: true }); }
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
