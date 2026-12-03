import test from 'node:test';
import assert from 'node:assert/strict';
import { safeTicketKey, ticketForError, withTicketContext } from '../src/core/ticket-diagnostic.js';
import { SyncSourceError } from '../src/sync/source.js';

test('ticket diagnostic keys accept only bounded ASCII issue keys with positive issue numbers', () => {
  for (const key of ['A-1', 'TEST-123', 'A_B2-9', `${'A'.repeat(62)}-1`, `A-${'9'.repeat(62)}`]) {
    assert.equal(safeTicketKey(key), key);
  }
  for (const key of ['', '1', '12345', 'test-1', '1TEST-1', '_TEST-1', 'TEST-0', 'TEST-01', 'TEST--1', 'TEST-1.0', 'TEST-1e3',
    'TEST-1 trailing', ' TEST-1', 'TEST-1 ', 'TEST-1\n', 'TEST-1\r\n', 'TEST-1\u2028', 'TEST-1\u2029', 'TEST-1\0',
    '\u001b[31mTEST-1', 'TÉST-1', 'ТEST-1', 'TEST-１', 'TEST‐1', 'https://fixture.atlassian.net/browse/TEST-1',
    '../TEST-1', '${TEST-1}', `${'A'.repeat(63)}-1`]) {
    assert.equal(safeTicketKey(key), undefined);
  }
});

test('ticket diagnostic key validation never coerces values or invokes their accessors', () => {
  let inspected = 0;
  const hostile = new Proxy({}, {
    get() { inspected++; throw new Error('value must not be inspected'); },
    getPrototypeOf() { inspected++; throw new Error('prototype must not be inspected'); },
  });
  for (const value of [undefined, null, true, 1, 1n, Symbol('TEST-1'), ['TEST-1'], new String('TEST-1'), hostile]) {
    assert.equal(safeTicketKey(value), undefined);
  }
  assert.equal(inspected, 0);
});

test('ticket error context preserves exact error identity, class, cause and frozen own properties', () => {
  const cause = new Error('synthetic cause');
  const error = new SyncSourceError('access-denied', false);
  Object.defineProperty(error, 'cause', { value: cause });
  Object.freeze(error);
  const before = Object.getOwnPropertyDescriptors(error);
  assert.equal(withTicketContext(error, 'TEST-12'), error);
  assert.ok(error instanceof SyncSourceError);
  assert.equal(error.code, 'access-denied');
  assert.equal(error.retryable, false);
  assert.equal(error.cause, cause);
  assert.deepEqual(Object.getOwnPropertyDescriptors(error), before);
  assert.equal(ticketForError(error), 'TEST-12');
});

test('ticket error context retains the first validated attribution without accepting invalid replacements', () => {
  const error = new Error('synthetic error');
  assert.equal(withTicketContext(error, 'invalid key'), error);
  assert.equal(ticketForError(error), undefined);
  assert.equal(withTicketContext(error, 'FIRST-1'), error);
  assert.equal(withTicketContext(error, 'SECOND-2'), error);
  assert.equal(withTicketContext(error, 'FIRST-1\n'), error);
  assert.equal(ticketForError(error), 'FIRST-1');
  assert.equal(ticketForError(new Error('synthetic error')), undefined);
});

test('ticket error lookup ignores untrusted metadata and never reads error accessors or proxy traps', () => {
  let inspected = 0;
  const error = Object.create(null) as object;
  for (const property of ['ticket', 'ticketKey', 'sourceKey', 'context', 'cause', 'message']) {
    Object.defineProperty(error, property, { get() { inspected++; throw new Error('error property must not be inspected'); } });
  }
  const proxy = new Proxy(error, {
    get() { inspected++; throw new Error('error proxy must not be inspected'); },
    getPrototypeOf() { inspected++; throw new Error('error prototype must not be inspected'); },
    ownKeys() { inspected++; throw new Error('error keys must not be inspected'); },
  });
  assert.equal(ticketForError({ ticket: 'SPOOF-1', sourceKey: 'SPOOF-2', context: { ticket: 'SPOOF-3' } }), undefined);
  for (const value of [error, proxy]) {
    assert.equal(ticketForError(value), undefined);
    assert.equal(withTicketContext(value, 'TEST-1'), value);
    assert.equal(ticketForError(value), 'TEST-1');
  }
  assert.equal(inspected, 0);
});

test('ticket error context handles thrown primitives without changing them or creating an attribution', () => {
  for (const value of [undefined, null, false, 42, 1n, 'synthetic failure', Symbol('failure')]) {
    assert.equal(withTicketContext(value, 'TEST-1'), value);
    assert.equal(ticketForError(value), undefined);
  }
  const error = new Error('synthetic error');
  const hostileKey = new Proxy({}, { get() { throw new Error('key must not be inspected'); } });
  assert.equal(withTicketContext(error, hostileKey), error);
  assert.equal(ticketForError(error), undefined);
});
