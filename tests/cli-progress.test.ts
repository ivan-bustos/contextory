import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const { run } = await import(pathToFileURL(executable).href) as typeof import('../src/cli/main.js');
const fixture = { schemaVersion: 2, provider: { name: 'storyboard-fixture', instance: 'private-fixture', scope: { kind: 'project', value: 'demo' } }, downloadDirectory: 'downloads', limits: { maxTickets: 1 } };
const directory = () => realpathSync(mkdtempSync(join(tmpdir(), 'contextory-cli-progress-')));

test('download progress is separate from the final machine-readable JSON document', async () => {
  const root = directory(); const messages: string[] = [];
  try {
    writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(fixture));
    const result = await run(['start', '--json'], root, { writeProgress: message => { messages.push(message); } });
    assert.equal(result.code, 3, result.stderr); assert.equal(result.stderr, ''); assert.equal(JSON.parse(result.stdout).downloaded, 1);
    assert.equal(result.stdout.trim().split('\n').length, 1);
    assert.match(messages.join(''), /downloaded|awaiting conversion/i);
    assert.doesNotMatch(result.stdout + messages.join(''), /private-fixture|Keep source facts|Use immutable IDs/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('authentication progress arrives before a pending network request completes', { timeout: 10_000 }, async () => {
  const root = directory(); const messages: string[] = [];
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void; const waiting = new Promise<void>(resolve => { reached = resolve; });
  let pending: ReturnType<typeof run> | undefined;
  try {
    writeFileSync(join(root, 'contextory.config.json'), JSON.stringify({ ...fixture, provider: { name: 'jira-cloud', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', scope: { kind: 'project', value: 'DEMO' } } }));
    pending = run(['start', '--json'], root, { environment: { CONTEXTORY_JIRA_EMAIL: 'synthetic@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'synthetic-token-not-real' }, writeProgress: message => { messages.push(message); }, fetch: async () => { reached(); await gate; return new Response('private-remote-marker', { status: 401 }); } });
    await Promise.race([waiting, pending.then(() => { throw new Error('Command finished before authentication'); })]);
    assert.match(messages.join(''), /validating|authenticat/i); release();
    const result = await pending; assert.equal(result.code, 2); assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr + messages.join(''), /synthetic@example|synthetic-token|private-remote-marker/);
  } finally { release(); if (pending) await pending; rmSync(root, { recursive: true, force: true }); }
});

test('distributed executable writes progress to stderr and only final JSON to stdout', () => {
  const root = directory();
  try {
    writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(fixture));
    const result = spawnSync(process.execPath, [executable, 'start', '--json'], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 3, result.stderr); assert.equal(JSON.parse(result.stdout).downloaded, 1);
    assert.equal(result.stdout.trim().split('\n').length, 1); assert.match(result.stderr, /downloaded|awaiting conversion/i);
    assert.doesNotMatch(result.stdout + result.stderr, /private-fixture|Keep source facts|Use immutable IDs/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
