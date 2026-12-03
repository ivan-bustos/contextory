import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
function directory(run: (root: string) => void): void { const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-cli-sync-'))); try { run(root); } finally { rmSync(root, { recursive: true, force: true }); } }

// npm/npx invokes the installed binary through a .bin symlink on POSIX.
test('CLI entrypoint works through an npm-style symlink', context => directory(root => {
  const link = join(root, 'contextory');
  try { symlinkSync(executable, link, 'file'); }
  catch (error) { if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) { context.skip('Windows symlink privilege is unavailable.'); return; } throw error; }
  const result = spawnSync(process.execPath, [link, '--version'], { cwd: root, encoding: 'utf8' });
  const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version;
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), version);
}));
