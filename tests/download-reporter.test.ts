import test from 'node:test';
import assert from 'node:assert/strict';
import { createDownloadReporter, downloadEventText } from '../src/cli/download-reporter.js';

const id = 'a'.repeat(64);
test('download reporter shows safe failure details without verbose and hides routine events', () => {
  assert.equal(downloadEventText({ phase: 'reading-comments', ticket: 'NSA-1', id }, false), undefined);
  const event = { phase: 'failed', stage: 'reading-comments', ticket: 'NSA-1', id,
    diagnostic: { code: 'jira-permission', message: 'private-source-body', retryable: false } };
  const text = downloadEventText(event, false)!;
  assert.match(text, /NSA-1/u); assert.ok(text.includes(`${id}.json`));
  assert.match(text, /reading comments/u); assert.match(text, /jira-permission/u); assert.match(text, /HTTP 403/u);
  assert.doesNotMatch(text, /private-source-body/u);
  assert.match(downloadEventText({ phase: 'unchanged', ticket: 'NSA-1', id }, true)!, /conversion status kept/u);
});

test('download reporter never trusts source-owned diagnostics, getters or stringification', () => {
  let touched = false;
  const hostile = { toString() { touched = true; throw new Error('secret'); } };
  for (const event of [null, hostile, { phase: hostile }, { get phase() { touched = true; throw new Error(); } }]) {
    assert.equal(downloadEventText(event, true), undefined);
  }
  const text = downloadEventText({ phase: 'failed', stage: hostile, ticket: 'NSA-1\nsecret', id: 'secret',
    diagnostic: { code: 'constructor', message: 'secret', reason: 'secret', field: 'secret' } }, true)!;
  assert.match(text, /download-failed/u); assert.doesNotMatch(text, /secret|constructor/u);
  assert.equal(touched, false);
  const safe = downloadEventText({ phase: 'failed', diagnostic: { code: 'unsafe-content', reason: 'unsafe-link', field: 'comment' } }, true)!;
  assert.match(safe, /Reason: unsafe-link/u); assert.match(safe, /Field: comment/u);
});

test('verbose heartbeat is cleared on result and reporter callback failures do not alter download work', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const lines: string[] = [];
  const reporter = createDownloadReporter(text => lines.push(text), true);
  reporter.update({ phase: 'reading-comments', id });
  t.mock.timers.tick(5000); assert.equal(lines.length, 2); assert.match(lines[1]!, /Still working/u);
  reporter.update({ phase: 'unchanged', id });
  t.mock.timers.tick(15000); assert.equal(lines.length, 3);
  reporter.close(); reporter.update({ phase: 'reading-ticket', id }); assert.equal(lines.length, 3);
  const broken = createDownloadReporter(() => { throw new Error('Do not abort work'); }, true);
  assert.doesNotThrow(() => broken.update({ phase: 'reading-ticket', id }));
  t.mock.timers.tick(10000); broken.close();
});
