import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const { run } = await import(pathToFileURL(executable).href) as typeof import('../src/cli/main.js');
const fixture = { schemaVersion: 2, provider: { name: 'storyboard-fixture', instance: 'synthetic-team', scope: { kind: 'project', value: 'demo' } }, downloadDirectory: 'downloads' };
function directory(check: (root: string) => Promise<void> | void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-cli-')));
  return Promise.resolve().then(() => check(root)).finally(() => rmSync(root, { recursive: true, force: true }));
}
const offline = { environment: new Proxy({}, { get() { throw new Error('Credentials read'); } }), fetch: async () => { throw new Error('Network accessed'); } };

test('help exposes only validate-config, start and resume plus help/version, JSON and verbose options', () => directory(async root => {
  for (const args of [[], ['--help'], ['-h']]) {
    const result = await run(args, root, offline); assert.equal(result.code, 0); assert.match(result.stdout, /Usage: contextory/);
    for (const command of ['validate-config', 'start', 'resume']) assert.ok(result.stdout.includes(command));
    assert.match(result.stdout, /--verbose/);
    assert.doesNotMatch(result.stdout, /\blegacy\b|\binit\b|\bsync\b|\binbox\b|\bretrieve\b|\bevidence\b|\bpause\b|--config|--provider|--recover-/i);
  }
  const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version;
  for (const flag of ['--version', '-v']) assert.equal((await run([flag], root, offline)).stdout.trim(), version);
  assert.deepEqual(readdirSync(root), []);
}));

test('removed commands and all unsupported, duplicate or positional arguments fail before reads or writes', () => directory(async root => {
  writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(fixture));
  const args = [
    ...['init', 'sync', 'status', 'pause', 'inbox', 'retrieve', 'evidence', 'config', 'help'].map(command => [command]),
    ...['--config', '--provider', '--max-tickets', '--recover-locks', '--credential-reference', '--unknown-token'].map(flag => ['start', flag, 'private-secret-marker']),
    ['start', '--json', '--json'], ['start', '--verbose', '--verbose'], ['start', '--json', '--verbose', '--json'],
    ['validate-config', 'private-secret-marker'], ['resume', '--help'], ['--version', '--json'],
  ];
  for (const command of args) {
    const result = await run(command, root, offline); assert.equal(result.code, 2, command.join(' '));
    assert.equal(result.stdout, ''); assert.doesNotMatch(result.stderr, /private-secret-marker|Credentials read|Network accessed/);
  }
  assert.deepEqual(readdirSync(root), ['contextory.config.json']);
}));

test('verbose combines with JSON in either order and remains offline for validation', () => directory(async root => {
  writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(fixture));
  for (const flags of [['--verbose', '--json'], ['--json', '--verbose']]) {
    const result = await run(['validate-config', ...flags], root, offline);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { valid: true });
    assert.match(result.stderr, /validating project configuration/);
  }
  assert.deepEqual(readdirSync(root), ['contextory.config.json']);
}));

test('validate-config is a read-only local check with no credentials or runtime initialization', () => directory(async root => {
  const path = join(root, 'contextory.config.json');
  const contents = JSON.stringify({ ...fixture, provider: { name: 'jira-cloud', instance: 'private-cloud', siteUrl: 'https://tenant.atlassian.net', scope: { kind: 'project', value: 'DEMO' } } });
  writeFileSync(path, contents);
  for (const args of [['validate-config'], ['validate-config', '--json']]) {
    const result = await run(args, root, offline); assert.equal(result.code, 0, result.stderr);
    if (args.includes('--json')) assert.ok(JSON.parse(result.stdout));
    assert.doesNotMatch(result.stdout + result.stderr, /private-cloud|tenant\.atlassian/);
  }
  assert.equal(readFileSync(path, 'utf8'), contents); assert.deepEqual(readdirSync(root), ['contextory.config.json']);
}));

test('malformed config, wrong schema and missing download directory fail without payload echo', () => directory(async root => {
  for (const contents of ['{"private-secret-marker":', JSON.stringify({ ...fixture, schemaVersion: 1 }), JSON.stringify({ schemaVersion: 2, provider: fixture.provider }), JSON.stringify({ ...fixture, downloadDirectory: '../private-secret-marker' })]) {
    writeFileSync(join(root, 'contextory.config.json'), contents);
    for (const command of ['validate-config', 'start', 'resume']) {
      const result = await run([command], root, offline); assert.equal(result.code, 2); assert.doesNotMatch(result.stderr, /private-secret-marker|Credentials read|Network accessed/);
    }
    assert.equal(existsSync(join(root, '.contextory')), false); assert.equal(existsSync(join(root, 'downloads')), false);
  }
}));

test('CLI reads only contextory.config.json in its current working directory', () => directory(root => {
  writeFileSync(join(root, 'alternate.json'), JSON.stringify(fixture));
  const result = spawnSync(process.execPath, [executable, 'validate-config', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 2); assert.deepEqual(readdirSync(root), ['alternate.json']);
}));
