import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncReporter } from '../src/cli/sync-reporter.js';

test('slow activity emits bounded heartbeats and stops immediately when closed', context => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const lines: string[] = [];
  const reporter = createSyncReporter(text => { lines.push(text); });
  reporter.update({ phase: 'authenticating' });
  assert.equal(lines.length, 1);
  context.mock.timers.tick(4999); assert.equal(lines.length, 1);
  context.mock.timers.tick(1); assert.match(lines.at(-1)!, /Still working.*checking Jira authentication/);
  reporter.update({ phase: 'reading-comments', ticket: 'DEMO-12' });
  const count = lines.length;
  reporter.update({ phase: 'reading-comments', ticket: 'DEMO-12' });
  assert.equal(lines.length, count); // Repeated page notifications do not spam.
  context.mock.timers.tick(5000);
  assert.match(lines.at(-1)!, /Still working.*reading comments.*Ticket DEMO-12/);
  reporter.close(); const closedCount = lines.length;
  context.mock.timers.tick(60000);
  reporter.update({ phase: 'discovering' });
  assert.equal(lines.length, closedCount);
});

test('phase changes clear stale ticket context; terminal activity is never repeated as active work', context => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const lines: string[] = [];
  const reporter = createSyncReporter(text => { lines.push(text); });
  reporter.update({ phase: 'reading-ticket', ticket: 'DEMO-1' });
  reporter.update({ phase: 'discovering' });
  context.mock.timers.tick(5000);
  assert.doesNotMatch(lines.at(-1)!, /DEMO-1/);
  for (const phase of ['committed', 'staged', 'failed', 'safety-blocked']) {
    reporter.update({ phase, ticket: 'DEMO-2' });
    const count = lines.length;
    context.mock.timers.tick(10000);
    assert.equal(lines.length, count);
  }
  reporter.close();
});

test('activity output allowlists phase, identifier, failure and safety metadata without coercion', () => {
  const lines: string[] = [];
  const reporter = createSyncReporter(text => { lines.push(text); });
  const secret = 'synthetic-secret https://private.invalid/path';
  const malicious = { toString(): never { throw new Error('Do not coerce'); } };
  for (const phase of [secret, '__proto__', 'constructor', malicious]) reporter.update({ phase, ticket: secret });
  assert.equal(lines.length, 0);
  for (const ticket of ['DEMO-1\nFORGED-2', 'DEMO-1\x1b[2J', 'https://private.invalid', 'Bearer secret', '../DEMO-1', 'DEMO-0', 'DEMO-1 ', 'a'.repeat(1000), malicious]) {
    reporter.update({ phase: 'reading-ticket', ticket });
    reporter.update({ phase: 'safety-blocked', ticket, reason: secret, field: malicious });
  }
  const accessor = Object.create({ phase: 'failed', ticket: 'DEMO-2' }) as object;
  Object.defineProperty(accessor, 'phase', { get(): never { throw new Error('Do not invoke'); } });
  reporter.update(accessor);
  reporter.update({ phase: 'failed', ticket: 'DEMO-9', failureCode: secret });
  reporter.update({ phase: 'safety-blocked', ticket: 'DEMO-8', reason: 'unsafe-link', field: 'comment', message: secret });
  reporter.close();
  const output = lines.join('');
  assert.match(output, /Ticket not available/);
  assert.match(output, /Warning \[safety-blocked\]\. Ticket DEMO-8\. Reason: unsafe-link\. Field: comment\./);
  assert.doesNotMatch(output, /synthetic-secret|private\.invalid|FORGED|Bearer|\x1b|constructor|Code:/);
});

test('broken or absent progress sinks do not fail work or leave heartbeat timers', context => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  let calls = 0;
  const reporter = createSyncReporter(() => { calls++; throw new Error('closed stream'); });
  assert.doesNotThrow(() => reporter.update({ phase: 'reading-ticket', ticket: 'DEMO-1' }));
  context.mock.timers.tick(10000);
  reporter.update({ phase: 'discovering' });
  assert.equal(calls, 1); reporter.close();
  const silent = createSyncReporter();
  silent.update({ phase: 'discovering' }); context.mock.timers.tick(10000); silent.close();
});
