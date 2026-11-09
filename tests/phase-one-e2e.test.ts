import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
function files(root: string, prefix = ''): Record<string, string> {
  return Object.fromEntries(readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? Object.entries(files(root, relative)) : [[relative, readFileSync(join(root, relative), 'utf8')]];
  }));
}
function guard(root: string): string {
  const path = join(root, 'no-network-or-process.mjs');
  writeFileSync(path, `import net from 'node:net'; import tls from 'node:tls'; import http from 'node:http'; import https from 'node:https'; import childProcess from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
const blocked = () => { throw new Error('Fixture CLI attempted a network request or subprocess.'); }; globalThis.fetch = blocked;
for (const [module, names] of [[net, ['connect', 'createConnection', 'createServer']], [tls, ['connect', 'createServer']], [http, ['request', 'get', 'createServer']], [https, ['request', 'get', 'createServer']], [childProcess, ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']]]) for (const name of names) module[name] = blocked;
net.Socket.prototype.connect = blocked; syncBuiltinESMExports();\n`);
  return path;
}

test('clean fixture CLI validates, starts and resumes portable JSON without network, subprocesses or Git changes', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-json-e2e-')));
  try {
    const preload = guard(root);
    const cli = (args: string[]) => spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, executable, ...args], { cwd: root, encoding: 'utf8' });
    const git = join(root, '.git'); mkdirSync(join(git, 'refs/heads'), { recursive: true });
    writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n'); writeFileSync(join(git, 'refs/heads/main'), '0'.repeat(40));
    writeFileSync(join(git, 'config'), '[core]\n  repositoryformatversion = 0\n'); const gitBefore = files(git);
    const config = JSON.stringify({ schemaVersion: 2, provider: { name: 'storyboard-fixture', instance: 'synthetic-team', scope: { kind: 'project', value: 'demo' } }, downloadDirectory: 'knowledge/tickets', limits: { maxTickets: 1 } });
    writeFileSync(join(root, 'contextory.config.json'), config);
    const note = join(root, 'decision.md'); const noteContent = 'Human decision: evaluate both alternatives.\n'; writeFileSync(note, noteContent);
    const before = files(root); const validated = cli(['validate-config', '--json']); assert.equal(validated.status, 0, validated.stderr); assert.deepEqual(files(root), before);
    const started = cli(['start', '--json']); assert.equal(started.status, 3, started.stderr); assert.equal(JSON.parse(started.stdout).downloaded, 1);
    const continued = cli(['resume', '--json']); assert.equal(continued.status, 3, continued.stderr);
    const resumed = cli(['resume', '--json']); assert.equal(resumed.status, 0, resumed.stderr); assert.equal(JSON.parse(resumed.stdout).status, 'complete');
    const downloads = join(root, 'knowledge/tickets'); const initial = files(downloads); assert.equal(Object.keys(initial).length, 3);
    for (const [filename, contents] of Object.entries(initial)) {
      const item = JSON.parse(contents); assert.equal(item.schemaVersion, 2); assert.equal(filename, `${item.id}.json`);
      assert.ok(Number.isFinite(Date.parse(item.downloadedAt))); assert.deepEqual(item.conversion, { status: 'awaiting-conversion', reason: 'new' }); assert.ok(item.ticket);
      assert.doesNotMatch(contents, /Bearer |access_token|client_secret|refresh_token|\.contextory\/|\/workspace\//);
    }
    const timestamps = Object.fromEntries(Object.keys(initial).map(path => [path, statSync(join(downloads, path)).mtimeMs]));
    const completed = files(root); const noOp = cli(['resume', '--json']); assert.equal(noOp.status, 0, noOp.stderr); assert.deepEqual(files(root), completed);
    const repeated = cli(['start', '--json']); assert.equal(repeated.status, 3, repeated.stderr);
    assert.equal(cli(['resume', '--json']).status, 3); const finished = cli(['resume', '--json']); assert.equal(finished.status, 0, finished.stderr); assert.deepEqual(files(downloads), initial);
    for (const [path, stamp] of Object.entries(timestamps)) assert.equal(statSync(join(downloads, path)).mtimeMs, stamp, `Unchanged JSON was rewritten: ${path}`);
    assert.equal(readFileSync(note, 'utf8'), noteContent); assert.deepEqual(files(git), gitBefore); assert.equal(readFileSync(join(root, 'contextory.config.json'), 'utf8'), config);
    const moved = join(root, 'copied-json'); cpSync(downloads, moved, { recursive: true }); assert.deepEqual(files(moved), initial);
    for (const response of [started, continued, resumed, noOp, repeated]) assert.doesNotMatch(response.stdout + response.stderr, /synthetic-team|Keep source facts|Use immutable IDs|decision\.md/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
