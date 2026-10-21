import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateBundle } from '../src/export/okf.js';
import type { KnowledgeBundle } from '../src/export/okf.js';

const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
function directory(run: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-phase-one-')));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function files(root: string, prefix = ''): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(result, files(root, relative));
    else result[relative] = readFileSync(join(root, relative), 'utf8');
  }
  return result;
}
function bundle(root: string): KnowledgeBundle {
  return Object.fromEntries(Object.entries(files(root)).filter(([name]) => name.endsWith('.md') && name !== 'README.md'));
}
function guard(root: string): string {
  const path = join(root, 'no-network-or-process.mjs');
  writeFileSync(path, `import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const blocked = () => { throw new Error('Fixture CLI attempted a network request or subprocess.'); };
globalThis.fetch = blocked;
for (const [module, names] of [[net, ['connect', 'createConnection', 'createServer']], [tls, ['connect', 'createServer']], [http, ['request', 'get', 'createServer']], [https, ['request', 'get', 'createServer']], [childProcess, ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']]]) {
  for (const name of names) module[name] = blocked;
}
net.Socket.prototype.connect = blocked;
syncBuiltinESMExports();
`);
  return path;
}
interface Progress {
  readonly status: string;
  readonly reason: string;
  readonly counts: { readonly current: number; readonly pending: number; readonly changed: number; readonly failed: number };
}

for (const mode of ['code-repository', 'knowledge-repository']) test(`clean ${mode} fixture CLI exports, resumes and stays portable without network or Git`, () => directory(root => {
  const preload = guard(root);
  const cli = (args: string[]) => spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, executable, ...args], { cwd: root, encoding: 'utf8' });
  const git = join(root, '.git'); mkdirSync(join(git, 'refs/heads'), { recursive: true });
  writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(git, 'refs/heads/main'), '0'.repeat(40));
  writeFileSync(join(git, 'config'), '[core]\n  repositoryformatversion = 0\n');
  const gitBefore = files(git);
  const init = cli(['init', '--connector', 'storyboard-fixture', '--instance', 'synthetic-team', '--project', 'demo', '--output', 'knowledge/contextory', '--output-mode', mode, '--batch-size', '1']);
  assert.equal(init.status, 0, init.stderr);
  const note = join(root, 'knowledge/contextory/notes/decision.md');
  const noteContent = 'Human decision: evaluate both alternatives; no AI resolution.\n'; writeFileSync(note, noteContent);
  const started = cli(['sync', '--json']); assert.equal(started.status, 3, started.stderr);
  const first = JSON.parse(started.stdout) as Progress; assert.equal(first.status, 'incomplete'); assert.equal(first.counts.current, 1);
  const paused = cli(['pause', '--json']); assert.ok(paused.status === 0 || paused.status === 3, paused.stderr);
  assert.equal((JSON.parse(paused.stdout) as Progress).status, 'paused');
  const resumed = cli(['resume', '--repetitions', '10', '--json']); assert.equal(resumed.status, 0, resumed.stderr);
  const complete = JSON.parse(resumed.stdout) as Progress;
  assert.equal(complete.status, 'complete'); assert.equal(complete.counts.current, 3); assert.equal(complete.counts.failed, 0);
  const generated = join(root, 'knowledge/contextory/generated');
  const initial = bundle(generated); const validation = validateBundle(initial, { profile: true });
  assert.equal(validation.valid, true, JSON.stringify(validation.diagnostics)); assert.deepEqual(validation.diagnostics, []);
  const timestamps = Object.fromEntries(Object.keys(initial).map(path => [path, statSync(join(generated, path)).mtimeMs]));
  const repeated = cli(['sync', '--batch-size', '100', '--repetitions', '10', '--json']); assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(bundle(generated), initial);
  for (const [path, stamp] of Object.entries(timestamps)) assert.equal(statSync(join(generated, path)).mtimeMs, stamp, `Unchanged document was rewritten: ${path}`);
  const status = cli(['status', '--json']); assert.equal(status.status, 0, status.stderr);
  assert.equal((JSON.parse(status.stdout) as Progress).counts.current, 3);
  for (const response of [started, resumed, repeated, status]) {
    assert.doesNotMatch(response.stdout, /synthetic-team|DEMO-1|Keep source facts|Use immutable IDs|decision\.md/);
    assert.doesNotMatch(response.stderr, /synthetic-team|Keep source facts|Use immutable IDs|decision\.md/);
  }
  assert.match(started.stderr, /Ticket DEMO-1/); // The owner explicitly requested safe ticket keys in live activity.
  assert.equal(status.stderr, '');
  assert.equal(readFileSync(note, 'utf8'), noteContent); assert.deepEqual(files(git), gitBefore);
  const moved = join(root, 'moved-bundle'); cpSync(generated, moved, { recursive: true });
  assert.equal(validateBundle(bundle(moved), { profile: true }).valid, true);
  const configured = readFileSync(join(root, 'contextory.config.json'), 'utf8');
  assert.doesNotMatch(configured, /Bearer |access_token|client_secret|refresh_token/);
  for (const content of Object.values(initial)) assert.doesNotMatch(content, /Bearer |access_token|client_secret|refresh_token|\.contextory\/|\/workspace\//);
}));
