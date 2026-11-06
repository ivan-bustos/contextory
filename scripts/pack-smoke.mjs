import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { validateBundle } from '../dist/export/okf.js';
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Run this check through npm run pack:check');
const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-pack-')));
function run(args, cwd = process.cwd(), expectedStatus = 0, environment = process.env) {
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8', env: environment });
  if (result.error) throw result.error;
  if (result.status !== expectedStatus) throw new Error(`${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
  return result.stdout;
}
try {
  const data = JSON.parse(run(['pack', '--ignore-scripts', '--json', '--pack-destination', temporary]));
  const files = data[0].files.map(item => item.path);
  if (!files.includes('skills/contextory-convert/SKILL.md')) throw new Error('Packed offline conversion skill missing');
  if (!files.includes('dist/cli/main.js')) throw new Error('Packed CLI missing');
  for (const path of files) {
    if (!/^(?:dist\/[\w./-]+\.(?:js|d\.ts)|docs\/[\w./-]+\.md|skills\/[\w./-]+\.md|README\.md|package\.json)$/.test(path)) throw new Error(`Unexpected package file: ${path}`);
    if (/(?:^|\/)(?:\.env|\.contextory|fixtures|tests|node_modules)(?:\/|$)/.test(path)) throw new Error(`Private/dev file packaged: ${path}`);
  }
  const archive = resolve(temporary, data[0].filename);
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const common = ['exec', '--yes', '--ignore-scripts', '--package', archive, '--', 'contextory'];
  if (run([...common, '--version'], temporary).trim() !== pkg.version) throw new Error('Tarball version mismatch');
  if (!run([...common, '--help'], temporary).includes('Usage: contextory')) throw new Error('Tarball help missing');
  const simpleWorkspace = join(temporary, 'simple-workspace'); mkdirSync(simpleWorkspace);
  writeFileSync(join(simpleWorkspace, 'contextory.config.json'), JSON.stringify({ schemaVersion: 2,
    provider: { name: 'storyboard-fixture', instance: 'synthetic-team', scope: { kind: 'project', value: 'demo' } },
    limits: { maxTickets: 1 } }));
  run([...common, 'init', '--provider', 'storyboard-fixture', '--json'], simpleWorkspace);
  const firstDownload = JSON.parse(run([...common, 'start', '--json'], simpleWorkspace, 3));
  if (firstDownload.status !== 'paused' || firstDownload.downloaded !== 1) throw new Error('Packed simple download did not preserve bounded work');
  run([...common, 'resume', '--json'], simpleWorkspace, 3);
  const finalDownload = JSON.parse(run([...common, 'resume', '--json'], simpleWorkspace));
  if (finalDownload.status !== 'complete' || finalDownload.pending !== 3) throw new Error('Packed simple resume did not finish the JSON inbox');
  const inbox = JSON.parse(run([...common, 'inbox', 'list', '--limit', '2', '--json'], simpleWorkspace));
  if (inbox.items.length !== 2 || inbox.remaining !== 1 || !inbox.items.every(item => item.schemaVersion === 1 && item.ticket)) throw new Error('Packed offline inbox listing failed');
  if (readdirSync(join(simpleWorkspace, 'knowledge/contextory/generated')).length) throw new Error('Simple download unexpectedly produced OKF');
  const workspace = join(temporary, 'clean-workspace'); mkdirSync(workspace);
  run([...common, 'init', '--connector', 'storyboard-fixture', '--output', 'knowledge', '--batch-size', '1'], workspace);
  const partial = JSON.parse(run([...common, 'sync', '--json'], workspace, 3));
  if (partial.status !== 'incomplete' || partial.counts.current !== 1) throw new Error('Packed bounded sync did not checkpoint one item');
  const resumed = JSON.parse(run([...common, 'resume', '--repetitions', '10', '--json'], workspace));
  if (resumed.status !== 'complete' || resumed.counts.current !== 3) throw new Error('Packed resume did not finish fixture export');
  const status = JSON.parse(run([...common, 'status', '--json'], workspace));
  if (status.status !== 'complete' || status.counts.current !== 3) throw new Error('Packed status did not report durable completed work');
  if (!readFileSync(join(workspace, 'knowledge/generated/index.md'), 'utf8').includes('okf_version')) throw new Error('Packed export did not produce an OKF bundle');
  if (readdirSync(join(workspace, 'knowledge/generated/concepts')).filter(path => path.endsWith('.md')).length !== 4) throw new Error('Packed export produced missing or duplicate concepts');
  const bundle = {};
  const collect = (directory, prefix = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) collect(join(directory, entry.name), name);
      else if (name.endsWith('.md') && name !== 'README.md') bundle[name] = readFileSync(join(directory, entry.name), 'utf8');
    }
  };
  collect(join(workspace, 'knowledge/generated'));
  const validation = validateBundle(bundle, { profile: true });
  if (!validation.valid || validation.diagnostics.length) throw new Error('Packed CLI produced a bundle that failed pinned profile/link validation');
  const retrieved = JSON.parse(run([...common, 'retrieve', '--pack', 'knowledge/generated', '--query', 'source', '--json'], workspace));
  if (!retrieved.matches.length || retrieved.remoteFreshness !== 'unknown') throw new Error('Packed local retrieval did not return honest versioned evidence');
  const reference = retrieved.matches[0].reference;
  const exact = JSON.parse(run([...common, 'evidence', '--pack', 'knowledge/generated', '--passage', reference.passageId, '--json'], workspace));
  if (exact.state !== 'resolved' || exact.passage.reference.documentDigest !== reference.documentDigest) throw new Error('Packed evidence did not resolve the exact archived version');
  if (files.some(path => /oauth-(?:grant|session)/.test(path))) throw new Error('Obsolete OAuth runtime is packaged');
  const jira = join(temporary, 'jira-workspace'); mkdirSync(jira);
  const env = { ...process.env, CONTEXTORY_JIRA_EMAIL: 'packed-user@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'packed-token-sentinel', CTY_PACK_FAILURE: '', CTY_PACK_UNSAFE_COMMENT: '',
    NODE_OPTIONS: `--import=${pathToFileURL(resolve('scripts/jira-pack-fixture.mjs')).href}` };
  const jiraRun = (args, expectedStatus = 0, environment = env) => run([...common, ...args], jira, expectedStatus, environment);
  const initialized = jiraRun(['init', '--connector', 'jira-cloud', '--instance', 'packed-cloud', '--site-url', 'https://packed-fixture.atlassian.net', '--project', 'DEMO', '--output', 'knowledge', '--batch-size', '1']);
  if (!initialized.includes('CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN')) throw new Error('Packed Jira init did not explain the default variables');
  const configBytes = readFileSync(join(jira, 'contextory.config.json'), 'utf8');
  writeFileSync(join(jira, 'knowledge/notes/human.md'), 'Keep this human note.\n');
  const boundedJira = JSON.parse(jiraRun(['sync', '--json'], 3));
  if (boundedJira.status !== 'incomplete' || boundedJira.counts.current !== 1) throw new Error(`Packed Jira sync did not retain bounded progress: ${JSON.stringify(boundedJira)}`);
  const completeJira = JSON.parse(jiraRun(['resume', '--repetitions', '10', '--json']));
  if (completeJira.status !== 'complete' || completeJira.counts.current !== 2) throw new Error('Packed Jira resume failed');
  const jiraConcepts = join(jira, 'knowledge/generated/concepts');
  const before = Object.fromEntries(readdirSync(jiraConcepts).map(path => [path, readFileSync(join(jiraConcepts, path), 'utf8')]));
  const repeatedJira = JSON.parse(jiraRun(['sync', '--repetitions', '10', '--json']));
  if (repeatedJira.status !== 'complete' || repeatedJira.counts.current !== 2) throw new Error('Packed repeated Jira sync failed');
  if (JSON.stringify(before) !== JSON.stringify(Object.fromEntries(readdirSync(jiraConcepts).map(path => [path, readFileSync(join(jiraConcepts, path), 'utf8')])))) throw new Error('Repeated Jira sync changed stable concepts');
  if (readFileSync(join(jira, 'knowledge/notes/human.md'), 'utf8') !== 'Keep this human note.\n') throw new Error('Packed Jira sync modified human notes');
  if (readFileSync(join(jira, 'contextory.config.json'), 'utf8') !== configBytes) throw new Error('Packed Jira sync rewrote the pending configuration');
  const secrets = ['packed-token-sentinel', 'packed-user@example.invalid', Buffer.from('packed-user@example.invalid:packed-token-sentinel').toString('base64')];
  const containsSecret = text => secrets.some(secret => text.includes(secret));
  const scan = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) scan(path);
      else if (containsSecret(readFileSync(path, 'utf8'))) throw new Error('Credentials persisted by packed Jira CLI');
    }
  };
  scan(jira);
  for (const [extra, expected] of [
    [{ CONTEXTORY_JIRA_API_TOKEN: '' }, /CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN/],
    [{ CTY_PACK_FAILURE: '401' }, /jira-authentication/],
    [{ CTY_PACK_FAILURE: '403' }, /jira-permission/],
  ]) {
    const failure = spawnSync(process.execPath, [npmCli, ...common, 'sync', '--json'], { cwd: jira, encoding: 'utf8', env: { ...env, ...extra } });
    if (failure.status !== 2 || !expected.test(failure.stderr)) throw new Error('Packed Jira failure was not reported safely');
    if (containsSecret(failure.stdout + failure.stderr) || (failure.stdout + failure.stderr).includes('opaque remote body')) throw new Error('Packed Jira failure exposed credentials or remote error body');
  }
  scan(jira);
  jiraRun(['config', 'set-credential-reference', '--credential-reference', 'env:CTY_PACK']);
  const customEnv = { ...env, CONTEXTORY_JIRA_EMAIL: 'unused-default@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'unused-default-token', CTY_PACK_EMAIL: env.CONTEXTORY_JIRA_EMAIL, CTY_PACK_API_TOKEN: env.CONTEXTORY_JIRA_API_TOKEN };
  const customJira = JSON.parse(jiraRun(['sync', '--repetitions', '10', '--json'], 0, customEnv));
  if (customJira.status !== 'complete' || customJira.counts.current !== 2) throw new Error('Packed Jira custom reference did not override the default variables');
  const missingCustom = spawnSync(process.execPath, [npmCli, ...common, 'sync', '--json'], { cwd: jira, encoding: 'utf8', env: { ...customEnv, CTY_PACK_API_TOKEN: '' } });
  if (missingCustom.status !== 2 || !/default variables are not used with a custom reference/.test(missingCustom.stderr)) throw new Error('Packed Jira custom reference fell back to default variables');
  if (containsSecret(missingCustom.stdout + missingCustom.stderr)) throw new Error('Packed Jira custom failure exposed credentials');
  scan(jira);

  const blockedWorkspace = join(temporary, 'jira-safety-warning'); mkdirSync(blockedWorkspace);
  run([...common, 'init', '--connector', 'jira-cloud', '--instance', 'packed-cloud', '--site-url', 'https://packed-fixture.atlassian.net', '--project', 'DEMO', '--output', 'knowledge'], blockedWorkspace, 0, env);
  const blocked = spawnSync(process.execPath, [npmCli, ...common, 'sync', '--json'], { cwd: blockedWorkspace, encoding: 'utf8', env: { ...env, CTY_PACK_UNSAFE_COMMENT: '1' } });
  if (blocked.status !== 0) throw new Error('Packed safety-only warnings did not exit successfully');
  const blockedSummary = JSON.parse(blocked.stdout);
  if (blockedSummary.status !== 'incomplete' || blockedSummary.reason !== 'safety-blocked' || blockedSummary.safetyBlocked !== 1 || blockedSummary.counts.current !== 1) throw new Error('Packed safety warning falsely reported complete coverage or failed to continue');
  if (!/Warning \[safety-blocked\]\. Ticket DEMO-1\./.test(blocked.stderr) || !/Field: comment\./.test(blocked.stderr) || !/reading comments/.test(blocked.stderr)) throw new Error('Packed stderr lacks ticket-aware comment progress and warning');
  if (containsSecret(blocked.stdout + blocked.stderr) || /blocked-private-marker|blocked\.invalid/.test(blocked.stdout + blocked.stderr)) throw new Error('Packed warning exposed source content');
  const inspectBlocked = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) inspectBlocked(path);
      else if (/blocked-private-marker|blocked\.invalid/.test(readFileSync(path, 'utf8'))) throw new Error('Packed safety block persisted unsafe content');
    }
  };
  inspectBlocked(blockedWorkspace); scan(blockedWorkspace);

  const jiraBundle = {}; const collectJira = (directory, prefix = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) collectJira(join(directory, entry.name), name);
      else if (name.endsWith('.md') && name !== 'README.md') jiraBundle[name] = readFileSync(join(directory, entry.name), 'utf8');
    }
  };
  collectJira(join(jira, 'knowledge/generated'));
  const jiraValidation = validateBundle(jiraBundle, { profile: true });
  if (!jiraValidation.valid || jiraValidation.diagnostics.length) throw new Error('Packed Jira export failed bundle validation');
  console.log(`Verified local npx-compatible tarball: ${files.length} allowlisted files; help/version, simple JSON init/start/resume and offline inbox, legacy bounded sync, status/export exact local retrieval/evidence and mocked Jira full/repeat/resume and ticket-aware comment safety warnings passed.`);
} finally { rmSync(temporary, { recursive: true, force: true }); }
