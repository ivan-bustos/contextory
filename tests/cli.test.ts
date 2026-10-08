import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version;
const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
function cli(args: string[], cwd = process.cwd()) { return spawnSync(process.execPath, [executable, ...args], { encoding: 'utf8', cwd }); }
function directory(run: (root: string) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-cli-')));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
for (const args of [[], ['--help'], ['-h']]) test(`help ${args.join(' ')}`, () => {
  const result = cli(args); assert.equal(result.status, 0); assert.match(result.stdout, /Usage: contextory/); assert.equal(result.stderr, '');
});
for (const flag of ['--version', '-v']) test(flag, () => {
  const result = cli([flag]); assert.equal(result.status, 0); assert.equal(result.stdout.trim(), version); assert.equal(result.stderr, '');
});
for (const args of [['sync'], ['--unknown'], ['--help', 'sync'], ['--version', '--help'], ['--help', '--token=secret-value']]) test(`reject ${args[0]} arguments`, () => {
  const result = cli(args); assert.equal(result.status, 2); assert.equal(result.stdout, ''); assert.match(result.stderr, /Unsupported/); assert.doesNotMatch(result.stderr, /secret-value/);
});

test('noninteractive fixture init, exact rerun, validation and redacted inspection', () => directory(root => {
  const args = ['init', '--connector', 'storyboard-fixture', '--use-default-output'];
  const first = cli(args, root); assert.equal(first.status, 0, first.stderr); assert.match(first.stdout, /Initialized/); assert.equal(first.stderr, '');
  writeFileSync(join(root, 'knowledge/contextory/notes/mine.md'), 'Preserve me');
  const again = cli(args, root); assert.equal(again.status, 0, again.stderr); assert.match(again.stdout, /already matches/);
  assert.equal(readFileSync(join(root, 'knowledge/contextory/notes/mine.md'), 'utf8'), 'Preserve me');
  const validate = cli(['config', 'validate'], root); assert.equal(validate.status, 0); assert.match(validate.stdout, /not checked/);
  const inspect = cli(['config', 'inspect'], root); assert.equal(inspect.status, 0);
  const config = JSON.parse(inspect.stdout) as { source: { instance: string }; limits: { batchSize: number } };
  assert.equal(config.source.instance, '[redacted]'); assert.equal(config.limits.batchSize, 50);
  assert.ok(!existsSync(join(root, '.contextory-init.lock')));
}));
test('Jira init with explicit config preserves JQL and exposes auth limitation without leaking values', () => directory(root => {
  const jql = 'project = "PRIVATE" ORDER BY created DESC';
  const args = ['init', '--config', 'custom.json', '--connector', 'jira-cloud', '--instance', 'private-cloud', '--site-url', 'https://private-tenant.atlassian.net', '--jql', jql, '--output', 'private-output', '--output-mode', 'knowledge-repository', '--credential-reference', 'ref:private-profile', '--batch-size', '20', '--repetitions', '2', '--max-tickets', '100', '--max-duration-seconds', '60', '--acceptance-criteria-field', 'customfield_123'];
  const result = cli(args, root); assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /owner decision/); assert.doesNotMatch(result.stdout, /private-/);
  const stored = JSON.parse(readFileSync(join(root, 'custom.json'), 'utf8')) as { source: { scope: { value: string } }; limits: object };
  assert.equal(stored.source.scope.value, jql); assert.deepEqual(stored.limits, { batchSize: 20, repetitions: 2, maxTickets: 100, maxDurationSeconds: 60 });
  const inspect = cli(['config', 'inspect', '--config', 'custom.json'], root); assert.equal(inspect.status, 0); assert.doesNotMatch(inspect.stdout, /private-|PRIVATE/);
  const visible = cli(['config', 'inspect', '--config', 'custom.json', '--show-values'], root); assert.equal(visible.status, 0); assert.match(visible.stdout, /private-output/); assert.doesNotMatch(visible.stdout, /private-profile/);
  assert.equal(cli(['config', 'validate'], root).status, 2);
}));
test('missing, conflicting and duplicate flags fail without side effects or input echo', () => directory(root => {
  const prefix = ['init', '--connector', 'storyboard-fixture'];
  for (const args of [prefix, [...prefix, '--output', 'knowledge', '--use-default-output'], [...prefix, '--use-default-output', '--batch-size', '0'], [...prefix, '--use-default-output', '--batch-size', '1e2'], [...prefix, '--use-default-output', '--token', 'secret-value'], [...prefix, '--use-default-output', '--password=secret-value'], [...prefix, '--use-default-output', '--project', 'demo', '--project', 'other'], [...prefix, '--use-default-output', '--jql', 'secret-value'], ['config', 'inspect', '--unsafe'], ['config', 'validate', '--show-values']]) {
    const result = cli(args, root); assert.equal(result.status, 2, JSON.stringify(args)); assert.equal(result.stdout, ''); assert.doesNotMatch(result.stderr, /secret-value/);
    assert.ok(!existsSync(join(root, 'contextory.config.json'))); assert.ok(!existsSync(join(root, '.contextory')));
  }
}));
test('malformed config and unsupported schema are reported without parser snippets', () => directory(root => {
  writeFileSync(join(root, 'bad.json'), '{"secret-value": INVALID');
  const bad = cli(['config', 'inspect', '--config', 'bad.json'], root); assert.equal(bad.status, 2); assert.doesNotMatch(bad.stderr, /secret-value/);
  writeFileSync(join(root, 'future.json'), '{"schemaVersion":999,"token":"secret-value"}');
  const future = cli(['config', 'validate', '--config', 'future.json'], root); assert.equal(future.status, 2); assert.doesNotMatch(future.stderr, /secret-value/);
}));
