import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const cli = (root: string, args: string[]) => spawnSync(process.execPath, [executable, ...args], { cwd: root, encoding: 'utf8' });
function directory(run: (root: string) => void): void { const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-cli-sync-'))); try { run(root); } finally { rmSync(root, { recursive: true, force: true }); } }

test('offline fixture CLI bounded sync, progress, pause and resume are redacted and stable', () => directory(root => {
  assert.equal(cli(root, ['init', '--connector', 'storyboard-fixture', '--instance', 'private-source-name', '--output', 'private-output']).status, 0);
  const note = join(root, 'private-output/notes/keep.md'); writeFileSync(note, 'Human review');
  const first = cli(root, ['sync', '--batch-size', '1', '--json']); assert.equal(first.status, 3, first.stderr);
  assert.equal(JSON.parse(first.stdout).counts.current, 1); assert.doesNotMatch(first.stdout, /private-|DEMO|work-1|fixture.example/);
  assert.equal(cli(root, ['pause', '--json']).status, 0);
  const paused = cli(root, ['status', '--json']); assert.equal(paused.status, 0); assert.equal(JSON.parse(paused.stdout).status, 'paused');
  const stopped = cli(root, ['sync', '--json']); assert.equal(stopped.status, 3); assert.equal(JSON.parse(stopped.stdout).processed, 0);
  const resumed = cli(root, ['resume', '--repetitions', '5', '--json']); assert.equal(resumed.status, 0, resumed.stderr); assert.equal(JSON.parse(resumed.stdout).counts.current, 3);
  const again = cli(root, ['resume']); assert.equal(again.status, 0); assert.match(again.stdout, /Processed this invocation: 0/);
  assert.equal(readFileSync(note, 'utf8'), 'Human review');
}));

test('CLI honors config-relative root from unrelated cwd and rejects unsafe options without echo', () => directory(root => {
  const config = join(root, 'selected.json');
  assert.equal(cli(root, ['init', '--config', config, '--connector', 'storyboard-fixture', '--output', 'knowledge']).status, 0);
  const result = cli(tmpdir(), ['sync', '--config', config, '--json']); assert.equal(result.status, 0, result.stderr);
  for (const args of [['--max-attempts', '0'], ['--retry-delay-seconds', '86401'], ['--batch-size', '101'], ['--unknown-token', 'private-secret-value'], ['--json', '--json']]) {
    const invalid = cli(root, ['sync', '--config', config, ...args]); assert.equal(invalid.status, 2); assert.doesNotMatch(invalid.stderr, /private-secret-value/);
  }
}));

test('Jira CLI reports missing injected credentials without exposing configuration', () => directory(root => {
  assert.equal(cli(root, ['init', '--connector', 'jira-cloud', '--instance', 'private-id', '--site-url', 'https://example.atlassian.net', '--project', 'PRIVATE', '--output', 'knowledge', '--credential-reference', 'env:PRIVATE_PROFILE']).status, 0);
  const result = cli(root, ['sync', '--json']); assert.equal(result.status, 2); assert.match(result.stderr, /credentials are missing/); assert.doesNotMatch(result.stderr, /private-id|private-profile|PRIVATE/);
  const status = cli(root, ['status', '--json']); assert.equal(status.status, 0); assert.equal(JSON.parse(status.stdout).status, 'incomplete');
}));

// npm/npx invokes the installed binary through a .bin symlink on POSIX.
test('CLI entrypoint works through an npm-style symlink', context => directory(root => {
  const link = join(root, 'contextory');
  try { symlinkSync(executable, link, 'file'); }
  catch (error) { if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) { context.skip('Windows symlink privilege is unavailable.'); return; } throw error; }
  const result = spawnSync(process.execPath, [link, '--version'], { cwd: root, encoding: 'utf8' });
  const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version;
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), version);
}));
