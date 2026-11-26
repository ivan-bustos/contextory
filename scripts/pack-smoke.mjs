import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Run this check through npm run pack:check');
const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-pack-')));
function run(args, cwd = process.cwd(), expectedStatus = 0, environment = process.env) {
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8', env: environment });
  if (result.error) throw result.error;
  if (result.status !== expectedStatus) throw new Error(`${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
  return result.stdout;
}
function tree(directory) {
  return Object.fromEntries(readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? Object.entries(tree(path)).map(([name, bytes]) => [`${entry.name}/${name}`, bytes]) : [[entry.name, readFileSync(path, 'utf8')]];
  }));
}
function checkDownloads(directory, expected) {
  const files = tree(directory);
  if (Object.keys(files).length !== expected) throw new Error('Packed CLI produced an unexpected number of JSON files');
  for (const [filename, bytes] of Object.entries(files)) {
    const item = JSON.parse(bytes);
    if (item.schemaVersion !== 2 || typeof item.id !== 'string' || filename !== `${item.id}.json` || typeof item.revision !== 'string' || !Number.isFinite(Date.parse(item.downloadedAt)) || !item.ticket || item.conversion?.status !== 'awaiting-conversion' || item.conversion.reason !== 'new') throw new Error('Packed ticket lacks its stable filename, revision, download timestamp or conversion status');
  }
}
try {
  const data = JSON.parse(run(['pack', '--ignore-scripts', '--json', '--pack-destination', temporary]));
  const files = data[0].files.map(item => item.path);
  if (!files.includes('dist/cli/main.js')) throw new Error('Packed CLI missing');
  for (const path of ['schemas/contextory.config.schema.json', 'schemas/contextory.download.schema.json', 'schemas/examples/contextory.config.json', 'schemas/examples/downloaded-ticket.json']) {
    if (!files.includes(path)) throw new Error(`Packed JSON schema/example missing: ${path}`);
  }
  for (const path of files) {
    if (!/^(?:dist\/[\w./-]+\.(?:js|d\.ts)|docs\/[\w./-]+\.md|schemas\/[\w./-]+\.json|README\.md|package\.json)$/.test(path)) throw new Error(`Unexpected package file: ${path}`);
    if (/(?:^|\/)(?:\.env|\.contextory|fixtures|tests|skills|node_modules)(?:\/|$)/.test(path)) throw new Error(`Private/dev or removed skill file packaged: ${path}`);
  }
  if (files.some(path => /oauth-(?:grant|session)|dist\/download\/conversion\./.test(path))) throw new Error('Removed runtime is packaged');
  const archive = resolve(temporary, data[0].filename);
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const common = ['exec', '--yes', '--ignore-scripts', '--package', archive, '--', 'contextory'];
  if (run([...common, '--version'], temporary).trim() !== pkg.version) throw new Error('Tarball version mismatch');
  const help = run([...common, '--help'], temporary);
  if (!help.includes('Usage: contextory') || !['validate-config', 'start', 'resume'].every(command => help.includes(command)) || /\blegacy\b|\binit\b|\bsync\b|\binbox\b|\bretrieve\b|\bevidence\b|\bpause\b|--config|--provider|--recover-/i.test(help)) throw new Error('Packed help does not match the three-command interface');
  const workspace = join(temporary, 'fixture-workspace'); mkdirSync(workspace);
  const fixtureConfig = { schemaVersion: 2, provider: { name: 'storyboard-fixture', instance: 'synthetic-team', scope: { kind: 'project', value: 'demo' } }, downloadDirectory: 'downloaded/tickets', limits: { maxTickets: 1 } };
  writeFileSync(join(workspace, 'contextory.config.json'), JSON.stringify(fixtureConfig));
  const noNetwork = join(temporary, 'no-network.mjs'); writeFileSync(noNetwork, `globalThis.fetch = async () => { throw new Error('Offline command attempted network access'); };\n`);
  const offlineEnv = { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(noNetwork).href}`, CONTEXTORY_JIRA_EMAIL: '', CONTEXTORY_JIRA_API_TOKEN: '' };
  const beforeValidation = JSON.stringify(tree(workspace));
  JSON.parse(run([...common, 'validate-config', '--json'], workspace, 0, offlineEnv));
  if (JSON.stringify(tree(workspace)) !== beforeValidation) throw new Error('Packed validate-config wrote files');
  writeFileSync(join(workspace, 'contextory.config.json'), JSON.stringify({ ...fixtureConfig, limits: { maxTickets: 0 } }));
  const beforeInvalid = JSON.stringify(tree(workspace));
  run([...common, 'validate-config', '--json'], workspace, 2, offlineEnv);
  if (JSON.stringify(tree(workspace)) !== beforeInvalid) throw new Error('Packed schema validation changed invalid configuration');
  writeFileSync(join(workspace, 'contextory.config.json'), JSON.stringify(fixtureConfig));
  run([...common, 'resume', '--json'], workspace, 2, offlineEnv);
  if (JSON.stringify(tree(workspace)) !== beforeValidation) throw new Error('Packed resume initialized absent work');
  const first = JSON.parse(run([...common, 'start', '--json'], workspace, 3, offlineEnv));
  if (first.status !== 'paused' || first.downloaded !== 1) throw new Error('Packed start did not retain bounded work');
  run([...common, 'resume', '--json'], workspace, 3, offlineEnv);
  const completed = JSON.parse(run([...common, 'resume', '--json'], workspace, 0, offlineEnv));
  if (completed.status !== 'complete' || completed.pending !== 3) throw new Error('Packed resume did not complete the JSON downloads');
  checkDownloads(join(workspace, fixtureConfig.downloadDirectory), 3);
  const beforeNoOp = JSON.stringify(tree(workspace));
  run([...common, 'resume', '--json'], workspace, 0, offlineEnv);
  if (JSON.stringify(tree(workspace)) !== beforeNoOp) throw new Error('Completed resume was not a no-op');
  const downloads = JSON.stringify(tree(join(workspace, fixtureConfig.downloadDirectory)));
  run([...common, 'start', '--json'], workspace, 3, offlineEnv);
  run([...common, 'resume', '--json'], workspace, 3, offlineEnv);
  run([...common, 'resume', '--json'], workspace, 0, offlineEnv);
  if (JSON.stringify(tree(join(workspace, fixtureConfig.downloadDirectory))) !== downloads) throw new Error('Repeated start rewrote unchanged JSON');
  for (const command of ['init', 'sync', 'status', 'pause', 'inbox', 'retrieve', 'evidence', 'config']) run([...common, command], workspace, 2, offlineEnv);
  for (const flag of ['--config', '--provider', '--max-tickets', '--recover-locks']) run([...common, 'start', flag, 'private-marker'], workspace, 2, offlineEnv);

  if (files.some(path => /^dist\/connectors\/(?:jira|github)\//.test(path))) throw new Error('Vendor implementations must not ship in core');
  if (!files.includes('dist/connector-sdk.js')) throw new Error('Packed connector SDK is missing');
  const jiraTarball = process.env.CONTEXTORY_TEST_JIRA_TARBALL;
  if (!jiraTarball) {
    console.log(`Verified standalone core tarball: ${files.length} allowlisted files and offline CLI fixture.`);
  } else {
    const jira = join(temporary, 'jira-workspace'); mkdirSync(jira);
    const jiraConfig = { schemaVersion: 2, provider: { name: 'jira-cloud', instance: 'packed-cloud', siteUrl: 'https://packed-fixture.atlassian.net', scope: { kind: 'project', value: 'DEMO' } }, downloadDirectory: 'tickets', limits: { pageSize: 1, maxTickets: 1 } };
    writeFileSync(join(jira, 'contextory.config.json'), JSON.stringify(jiraConfig));
    const env = { ...process.env, CONTEXTORY_JIRA_EMAIL: 'packed-user@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'packed-token-sentinel', CTY_PACK_FAILURE: '', CTY_PACK_UNSAFE_COMMENT: '', NODE_OPTIONS: `--import=${pathToFileURL(resolve('scripts/jira-pack-fixture.mjs')).href}` };
    // Use installed tarballs, not a development link or a registry lookup for a first-party package.
    run(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock',
      archive, resolve(jiraTarball)], jira);
    const packed = resolve(jira, 'node_modules/contextory/dist/cli/main.js');
    const jiraRun = (args, expectedStatus = 0, environment = env, entry = packed) => {
      const result = spawnSync(process.execPath, [entry, ...args], { cwd: jira, encoding: 'utf8', env: environment });
      if (result.error) throw result.error;
      if (result.status !== expectedStatus) throw new Error('Packed Jira CLI returned unexpected status: ' + result.status + ': ' + result.stderr);
      return result.stdout;
    };
    const configBytes = readFileSync(join(jira, 'contextory.config.json'), 'utf8');
    const original = configBytes;
    jiraRun(['validate-config', '--json'], 0, offlineEnv);
    if (readFileSync(join(jira, 'contextory.config.json'), 'utf8') !== original || existsSync(join(jira, '.contextory'))) throw new Error('Packed Jira validation was not local and read-only');
    const secrets = [env.CONTEXTORY_JIRA_EMAIL, env.CONTEXTORY_JIRA_API_TOKEN, Buffer.from(`${env.CONTEXTORY_JIRA_EMAIL}:${env.CONTEXTORY_JIRA_API_TOKEN}`).toString('base64')];
    const containsSecret = text => secrets.some(secret => text.includes(secret));
    const safeFailure = (extra, expected) => {
      const failure = spawnSync(process.execPath, [packed, 'start', '--json'], { cwd: jira, encoding: 'utf8', env: { ...env, ...extra } });
      if (failure.status !== 2 || !expected.test(failure.stderr)) throw new Error('Packed Jira failure was not reported safely');
      if (containsSecret(failure.stdout + failure.stderr) || /opaque remote body/.test(failure.stdout + failure.stderr)) throw new Error('Packed Jira failure exposed credentials or remote content');
    };
    for (const [extra, expected] of [[{ CONTEXTORY_JIRA_API_TOKEN: '' }, /CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN/], [{ CTY_PACK_FAILURE: '401' }, /Jira authentication failed/], [{ CTY_PACK_FAILURE: '403' }, /Jira authentication failed/]]) safeFailure(extra, expected);
    if (existsSync(join(jira, '.contextory')) || existsSync(join(jira, 'tickets'))) throw new Error('Failed Jira authentication initialized work');
    const predecessor = process.env.CONTEXTORY_TEST_PRE_SPLIT_CLI;
    const bounded = JSON.parse(jiraRun(['start', '--json'], 3, env, predecessor ? resolve(predecessor) : packed));
    if (bounded.downloaded !== 1 || bounded.status !== 'paused') throw new Error('Packed Jira start did not retain bounded progress');
    const beforeResume = tree(join(jira, 'tickets'));
    const complete = JSON.parse(jiraRun(['resume', '--json']));
    const afterResume = tree(join(jira, 'tickets'));
    if (Object.entries(beforeResume).some(([name, content]) => afterResume[name] !== content)) {
      throw new Error('Migration rewrote an already completed Jira ticket');
    }
    if (complete.status !== 'complete' || complete.pending !== 2) throw new Error('Packed Jira resume failed');
    checkDownloads(join(jira, 'tickets'), 2);
    const noOp = JSON.stringify({ config: readFileSync(join(jira, 'contextory.config.json'), 'utf8'), state: tree(join(jira, '.contextory')), tickets: tree(join(jira, 'tickets')) }); jiraRun(['resume', '--json'], 0, offlineEnv);
    if (JSON.stringify({ config: readFileSync(join(jira, 'contextory.config.json'), 'utf8'), state: tree(join(jira, '.contextory')), tickets: tree(join(jira, 'tickets')) }) !== noOp) throw new Error('Packed Jira completed resume changed durable data');
    if (readFileSync(join(jira, 'contextory.config.json'), 'utf8') !== configBytes) throw new Error('Packed Jira start rewrote configuration');
    if (containsSecret(JSON.stringify({ config: readFileSync(join(jira, 'contextory.config.json'), 'utf8'), state: tree(join(jira, '.contextory')), tickets: tree(join(jira, 'tickets')) }))) throw new Error('Credentials persisted by packed Jira CLI');
    writeFileSync(join(jira, 'contextory.config.json'), JSON.stringify({ ...jiraConfig, provider: { ...jiraConfig.provider, credentialReference: 'env:CTY_PACK' } }));
    const customEnv = { ...env, CONTEXTORY_JIRA_EMAIL: 'unused-default@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'unused-default-token', CTY_PACK_EMAIL: env.CONTEXTORY_JIRA_EMAIL, CTY_PACK_API_TOKEN: env.CONTEXTORY_JIRA_API_TOKEN };
    jiraRun(['start', '--json'], 3, customEnv);
    const custom = JSON.parse(jiraRun(['resume', '--json'], 0, customEnv));
    if (custom.status !== 'complete' || custom.pending !== 2) throw new Error('Packed custom reference did not override default credentials');
    safeFailure({ ...customEnv, CTY_PACK_API_TOKEN: '' }, /Custom references never fall back to defaults/);
    if (containsSecret(JSON.stringify({ config: readFileSync(join(jira, 'contextory.config.json'), 'utf8'), state: tree(join(jira, '.contextory')), tickets: tree(join(jira, 'tickets')) }))) throw new Error('Credentials persisted by packed custom Jira CLI');
    console.log(`Verified local npx-compatible tarball: ${files.length} allowlisted files; three-command help/version, offline validation, bounded start/resume, configured JSON destination and metadata, completed no-op, removed command rejection, mocked Jira authentication and credential isolation passed.`);
  }
} finally { rmSync(temporary, { recursive: true, force: true }); }
