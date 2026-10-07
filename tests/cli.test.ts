import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version;
function cli(args: string[]) { return spawnSync(process.execPath, ['dist/cli/main.js', ...args], { encoding: 'utf8' }); }
for (const args of [[], ['--help'], ['-h']]) test(`help ${args.join(' ')}`, () => {
  const result = cli(args); assert.equal(result.status, 0); assert.match(result.stdout, /Usage: contextory/); assert.equal(result.stderr, '');
});
for (const flag of ['--version', '-v']) test(flag, () => {
  const result = cli([flag]); assert.equal(result.status, 0); assert.equal(result.stdout.trim(), version); assert.equal(result.stderr, '');
});
for (const args of [['sync'], ['--unknown'], ['--help', 'sync'], ['--version', '--help'], ['--help', '--token=secret-value']]) test(`reject ${args[0]} arguments`, () => {
  const result = cli(args); assert.equal(result.status, 2); assert.equal(result.stdout, ''); assert.match(result.stderr, /Unsupported/); assert.doesNotMatch(result.stderr, /secret-value/);
});
