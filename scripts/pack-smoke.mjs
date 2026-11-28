import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
function runFailure(args, cwd, environment) {
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8', env: environment });
  if (result.error) throw result.error;
  if (result.status !== 2) throw new Error(`Expected safe failure: ${result.status}: ${result.stderr}`);
  return result.stderr;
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
    if (!/^(?:dist\/[\w./-]+\.(?:js|d\.ts)|docs\/[\w./-]+\.md|schemas\/[\w./-]+\.json|skills\/contextory\/[\w./-]+\.(?:md|mjs)|README\.md|package\.json)$/.test(path)) throw new Error(`Unexpected package file: ${path}`);
    if (/(?:^|\/)(?:\.env|\.contextory|fixtures|tests|node_modules)(?:\/|$)/.test(path)) throw new Error(`Private/dev file packaged: ${path}`);
  }
  if (files.some(path => /oauth-(?:grant|session)|dist\/download\/conversion\./.test(path))) throw new Error('Removed runtime is packaged');
  for (const path of ['skills/contextory/SKILL.md', 'skills/contextory/scripts/run.mjs', 'skills/contextory/references/okf.md', 'dist/conversion/main.js']) {
    if (!files.includes(path)) throw new Error(`Offline skill missing: ${path}`);
  }
  const archive = resolve(temporary, data[0].filename);
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const common = ['exec', '--yes', '--ignore-scripts', '--package', archive, '--', 'contextory'];
  if (run([...common, '--version'], temporary).trim() !== pkg.version) throw new Error('Tarball version mismatch');
  const help = run([...common, '--help'], temporary);
  if (!help.includes('Usage: contextory') || !help.includes('--verbose') || !['validate-config', 'start', 'resume'].every(command => help.includes(command)) || /\blegacy\b|\binit\b|\bsync\b|\binbox\b|\bretrieve\b|\bevidence\b|\bpause\b|--config|--provider|--recover-/i.test(help)) throw new Error('Packed help does not match the three-command interface');
  const workspace = join(temporary, 'fixture-workspace'); mkdirSync(workspace);
  const fixtureConfig = { schemaVersion: 2, provider: { name: 'storyboard-fixture', instance: 'synthetic-team', scope: { kind: 'project', value: 'demo' } }, downloadDirectory: 'downloaded/tickets', limits: { maxTickets: 1 } };
  writeFileSync(join(workspace, 'contextory.config.json'), JSON.stringify(fixtureConfig));
  const noNetwork = join(temporary, 'no-network.mjs'); writeFileSync(noNetwork, `globalThis.fetch = async () => { throw new Error('Offline command attempted network access'); };\n`);
  const offlineEnv = { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(noNetwork).href}`, CONTEXTORY_JIRA_EMAIL: '', CONTEXTORY_JIRA_API_TOKEN: '' };
  for (const command of ['validate-config', 'start', 'resume']) {
    if (!runFailure([...common, command, '--json'], workspace, offlineEnv).includes('internal tests only')) throw new Error('Packed CLI exposed the synthetic fixture');
  }
  for (const command of ['init', 'sync', 'status', 'pause', 'inbox', 'retrieve', 'evidence', 'config']) run([...common, command], workspace, 2, offlineEnv);
  run([...common, 'start', '--verbose', '--verbose'], workspace, 2, offlineEnv);
  if (files.some(path => /^dist\/connectors\/(?:jira|github)\//.test(path)) || !files.includes('dist/connector-sdk.js')) throw new Error('Incorrect packed connector boundary');

  const jira = join(temporary, 'jira-workspace'); mkdirSync(jira);
  const jiraInstall = join(temporary, 'jira-install'); mkdirSync(jiraInstall);
  const jiraConfig = { schemaVersion: 2, provider: { name: 'jira-cloud', instance: 'packed-cloud', siteUrl: 'https://packed-fixture.atlassian.net', scope: { kind: 'project', value: 'DEMO' } }, downloadDirectory: 'tickets', limits: { pageSize: 1, maxTickets: 1 } };
  writeFileSync(join(jira, 'contextory.config.json'), JSON.stringify(jiraConfig));
  const env = { ...process.env, CONTEXTORY_JIRA_EMAIL: 'packed-user@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'packed-token-sentinel', CTY_PACK_FAILURE: '', CTY_PACK_UNSAFE_COMMENT: '', CTY_PACK_COMMENT_PERMISSION: '', NODE_OPTIONS: `--import=${pathToFileURL(resolve('scripts/jira-pack-fixture.mjs')).href}` };
  const install = (where, ...packages) => run(['install', '--save-exact', '--ignore-scripts', '--no-audit', '--no-fund', ...packages], where);
  const installedCli = where => join(where, 'node_modules/contextory/dist/cli/main.js');
  function launch(entry, cwd, args, environment = offlineEnv) {
    const result = spawnSync(process.execPath, [entry, ...args], { cwd, encoding: 'utf8', env: environment });
    if (result.error) throw result.error;
    return result;
  }
  function expect(result, status, diagnostic) {
    if (result.status !== status || (diagnostic && !diagnostic.test(result.stderr))) throw new Error(`Unexpected CLI result: ${result.status}: ${result.stderr} ${result.stdout}`);
    return result.stdout;
  }
  // Run the packaged skill from a copied Claude project skill directory.
  // The converter runtime itself is installed without either connector.
  const probe = join(temporary, 'gate-install'); mkdirSync(probe);
  install(probe, archive);
  const runtime = join(probe, 'node_modules', 'contextory');
  const guard = join(temporary, 'converter no network #guard.mjs');
  writeFileSync(guard, String.raw`import { registerHooks, syncBuiltinESMExports } from 'node:module';
import net from 'node:net'; import tls from 'node:tls'; import http from 'node:http'; import https from 'node:https';
const blocked = () => { throw new Error('Conversion must not touch the network or load a source adapter'); };
globalThis.fetch = blocked; net.Socket.prototype.connect = blocked;
for (const [module, names] of [[net, ['connect', 'createConnection']], [tls, ['connect']], [http, ['request', 'get']], [https, ['request', 'get']]]) for (const name of names) module[name] = blocked;
syncBuiltinESMExports();
registerHooks({resolve(specifier, context, next) { if (/(?:^contextory-(?:jira|github)(?:\/|$)|\/download\/provider\.js$)/.test(specifier)) blocked(); return next(specifier, context); }});
`);
  const convertEnv = { ...process.env, NODE_OPTIONS: '' };
  for (const key of ['CONTEXTORY_JIRA_EMAIL', 'CONTEXTORY_JIRA_API_TOKEN', 'CONTEXTORY_GITHUB_TOKEN']) delete convertEnv[key];
  const copySkill = cwd => {
    const skill = join(cwd, '.claude', 'skills', 'contextory');
    mkdirSync(join(cwd, '.claude', 'skills'), { recursive: true });
    cpSync(join(runtime, 'skills/contextory'), skill, { recursive: true });
    return join(skill, 'scripts/run.mjs');
  };
  const runSkill = (wrapper, cwd, args) => spawnSync(process.execPath, ['--import', pathToFileURL(guard).href, wrapper, '--runtime', runtime, ...args],
    { cwd, encoding: 'utf8', env: convertEnv });
  const testConversion = (cwd, downloadPath, evidence) => {
    const wrapper = copySkill(cwd);
    const args = ['--items-per-iteration', '1', '--iterations', '1'];
    const directory = join(cwd, downloadPath);
    const original = tree(directory);
    const first = JSON.parse(expect(runSkill(wrapper, cwd, args), 3));
    const pending = Object.fromEntries(Object.entries(tree(directory)).filter(([name]) => !name.includes('/') && name.endsWith('.json')));
    const output = `${downloadPath}/okf/generated`;
    if (first.output !== output || first.converted !== 1 || first.remaining !== 1 || Object.keys(pending).length !== 1
      || Object.entries(pending).some(([name, bytes]) => original[name] !== bytes)) throw new Error('Packed skill did not preserve the unconverted item');
    const complete = JSON.parse(expect(runSkill(wrapper, cwd, args), 0));
    const files = tree(join(cwd, output));
    const missingEvidence = evidence.filter(value => !Object.values(files).join('\n').includes(value));
    if (complete.output !== output || complete.converted !== 1 || complete.remaining !== 0 || readdirSync(directory).some(name => name.endsWith('.json'))) throw new Error('Packed skill did not finish the queue');
    if (!files['index.md'] || !files['contextory-pack.json']) throw new Error('Packed skill omitted the OKF index or manifest');
    if (missingEvidence.length) throw new Error(`Packed skill omitted synthetic source evidence: ${missingEvidence.join(', ')}`);
    const noOp = JSON.parse(expect(runSkill(wrapper, cwd, args), 0));
    if (noOp.converted !== 0 || JSON.stringify(tree(join(cwd, output))) !== JSON.stringify(files)) throw new Error('Packed skill retry changed an already-converted bundle');
  };
  const helpWrapper = copySkill(workspace);
  if (!expect(runSkill(helpWrapper, workspace, ['--help']), 0).includes('--items-per-iteration')) throw new Error('Packed Claude skill wrapper did not launch');

  const jiraTarball = process.env.CONTEXTORY_TEST_JIRA_TARBALL;
  const githubTarball = process.env.CONTEXTORY_TEST_GITHUB_TARBALL;
  const githubConfig = { schemaVersion: 2, provider: { name: 'github', instance: 'packed-github', scope: { kind: 'repository', value: 'example/stories' } }, downloadDirectory: 'issues', limits: { maxTickets: 1 } };
  const jiraEntry = installedCli(jiraInstall);
  if (jiraTarball) {
    install(jiraInstall, archive, resolve(jiraTarball));
    const jiraRun = (args, expectedStatus = 0, environment = env, entry = jiraEntry) => expect(launch(entry, jira, args, environment), expectedStatus);
    const configBytes = readFileSync(join(jira, 'contextory.config.json'), 'utf8');
    const original = JSON.stringify(tree(jira));
    jiraRun(['validate-config', '--json'], 0, offlineEnv);
    if (JSON.stringify(tree(jira)) !== original) throw new Error('Packed Jira validation was not local and read-only');
    const secrets = [env.CONTEXTORY_JIRA_EMAIL, env.CONTEXTORY_JIRA_API_TOKEN, Buffer.from(`${env.CONTEXTORY_JIRA_EMAIL}:${env.CONTEXTORY_JIRA_API_TOKEN}`).toString('base64')];
    const containsSecret = text => secrets.some(secret => text.includes(secret));
    const safeFailure = (extra, expected) => {
      const failure = launch(jiraEntry, jira, ['start', '--json'], { ...env, ...extra });
      if (failure.status !== 2 || !expected.test(failure.stderr)) throw new Error('Packed Jira failure was not reported safely');
      if (containsSecret(failure.stdout + failure.stderr) || /opaque remote body/.test(failure.stdout + failure.stderr)) throw new Error('Packed Jira failure exposed credentials or remote content');
    };
    for (const [extra, expected] of [[{ CONTEXTORY_JIRA_API_TOKEN: '' }, /CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN/], [{ CTY_PACK_FAILURE: '401' }, /jira-authentication/], [{ CTY_PACK_FAILURE: '403' }, /jira-permission/], [{ CTY_PACK_FAILURE: '429' }, /jira-rate-limit/], [{ CTY_PACK_FAILURE: '503' }, /jira-unavailable/]]) safeFailure(extra, expected);
    if (existsSync(join(jira, '.contextory')) || existsSync(join(jira, 'tickets'))) throw new Error('Failed Jira authentication initialized work');
    const prior = process.env.CONTEXTORY_TEST_PRE_SPLIT_CLI;
    const bounded = JSON.parse(jiraRun(['start', '--json'], 3, env, prior ? resolve(prior) : jiraEntry));
    if (bounded.downloaded !== 1 || bounded.status !== 'paused') throw new Error('Packed Jira start did not retain bounded progress');
    const firstTicket = tree(join(jira, 'tickets'));
    const complete = JSON.parse(jiraRun(['resume', '--json']));
    const afterResume = tree(join(jira, 'tickets'));
    if (Object.entries(firstTicket).some(([name, bytes]) => afterResume[name] !== bytes)) throw new Error('Resume rewrote a completed ticket');
    if (complete.status !== 'complete' || complete.pending !== 2) throw new Error('Packed Jira resume failed');
    checkDownloads(join(jira, 'tickets'), 2);
    const noOp = JSON.stringify(tree(jira)); jiraRun(['resume', '--json'], 0, offlineEnv);
    if (JSON.stringify(tree(jira)) !== noOp) throw new Error('Packed Jira completed resume changed durable data');
    if (readFileSync(join(jira, 'contextory.config.json'), 'utf8') !== configBytes) throw new Error('Packed Jira start rewrote configuration');
    if (containsSecret(JSON.stringify(tree(jira)))) throw new Error('Credentials persisted by packed Jira CLI');
    const beforeRetry = JSON.stringify(tree(join(jira, 'tickets')));
    writeFileSync(join(jira, 'contextory.config.json'), JSON.stringify({ ...jiraConfig, limits: { pageSize: 1, maxTickets: 10 } }));
    const rejected = launch(jiraEntry, jira, ['start', '--json', '--verbose'], { ...env, CTY_PACK_COMMENT_PERMISSION: '1' });
    const rejectedResult = JSON.parse(rejected.stdout);
    if (rejected.status !== 3 || rejectedResult.failed !== 1 || rejectedResult.unchanged !== 1 || rejectedResult.retryPending !== 1 || !/jira-permission/.test(rejected.stderr) || !/reading comments/.test(rejected.stderr) || !/resume --verbose/.test(rejected.stderr)) throw new Error('Packed verbose retry diagnostics failed');
    if (containsSecret(rejected.stdout + rejected.stderr) || /private-comment-error-body/.test(rejected.stdout + rejected.stderr)) throw new Error('Packed verbose output disclosed private data');
    const retried = JSON.parse(jiraRun(['resume', '--verbose', '--json']));
    if (retried.status !== 'complete' || retried.failed !== 0 || retried.downloaded !== 0 || retried.unchanged !== 1 || retried.retryPending !== 0) throw new Error('Packed resume did not retry only unfinished work');
    if (JSON.stringify(tree(join(jira, 'tickets'))) !== beforeRetry) throw new Error('Retry rewrote unchanged JSON');
    writeFileSync(join(jira, 'contextory.config.json'), JSON.stringify({ ...jiraConfig, provider: { ...jiraConfig.provider, credentialReference: 'env:CTY_PACK' } }));
    const customEnv = { ...env, CONTEXTORY_JIRA_EMAIL: 'unused-default@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'unused-default-token', CTY_PACK_EMAIL: env.CONTEXTORY_JIRA_EMAIL, CTY_PACK_API_TOKEN: env.CONTEXTORY_JIRA_API_TOKEN };
    jiraRun(['start', '--json'], 3, customEnv);
    const custom = JSON.parse(jiraRun(['resume', '--json'], 0, customEnv));
    if (custom.status !== 'complete' || custom.pending !== 2) throw new Error('Packed custom reference did not override default credentials');
    safeFailure({ ...customEnv, CTY_PACK_API_TOKEN: '' }, /Custom references never fall back to defaults/);
    if (containsSecret(JSON.stringify(tree(jira)))) throw new Error('Credentials persisted by packed custom Jira CLI');
    testConversion(jira, 'tickets', ['Packed synthetic requirement', 'Synthetic comment evidence', 'https://example.invalid/comment']);
    const afterSkill = JSON.parse(jiraRun(['start', '--verbose', '--json'], 3, customEnv));
    if (afterSkill.downloaded !== 0 || afterSkill.pending !== 0) throw new Error('Jira requeued or failed on archived JSON after conversion');
    const jiraRedaction = join(temporary, 'jira-redaction'); mkdirSync(jiraRedaction);
    writeFileSync(join(jiraRedaction, 'contextory.config.json'), JSON.stringify({ ...jiraConfig, limits: { pageSize: 1, maxTickets: 10 } }));
    const imported = JSON.parse(expect(launch(jiraEntry, jiraRedaction, ['start', '--json'], { ...env, CTY_PACK_JIRA_REDACTION: '1' }), 0));
    if (imported.downloaded !== 2) throw new Error('Jira ADF redaction fixture did not import both items');
    const checkRedaction = (label, records) => {
      if (!records.length) throw new Error(`Missing Jira redaction fixture at ${label}`);
      const text = records.join('\n').replace(/\\+/g, '');
      if (['91.234.567', '81.234.567'].some(value => text.includes(value))) throw new Error(`Jira ADF cédula retained at ${label}`);
      if (!text.includes('[redacted]') || !text.includes('71.234.567') || !text.includes('Comment remains')) throw new Error(`Jira ADF redaction lost ordinary content at ${label}`);
    };
    checkRedaction('pending queue', Object.values(tree(join(jiraRedaction, 'tickets'))));
    testConversion(jiraRedaction, 'tickets', ['Comment remains']);
    const redactedBundle = tree(join(jiraRedaction, 'tickets/okf/generated'));
    checkRedaction('OKF Markdown', Object.entries(redactedBundle).filter(([path]) => path.endsWith('.md')).map(([, text]) => text));
    checkRedaction('portable evidence', Object.entries(redactedBundle).filter(([path]) => path.startsWith('evidence/')).map(([, text]) => Buffer.from(JSON.parse(text).content, 'base64').toString('utf8')));
    checkRedaction('private recovery', Object.values(tree(join(jiraRedaction, '.contextory/download-v2/converted'))));
    console.log('Verified Jira ADF cédula redaction in queue, OKF, portable evidence, and private recovery.');
    console.log('Verified isolated Jira install, checkpoint resume and offline packed skill.');
  }

  const github = join(temporary, 'github-workspace'); mkdirSync(github);
  writeFileSync(join(github, 'contextory.config.json'), JSON.stringify(githubConfig));
  if (githubTarball) {
    // Same-directory install and npm entry point from the quickstart.
    install(github, archive, resolve(githubTarball));
    const githubEnv = { ...process.env, CONTEXTORY_GITHUB_TOKEN: 'packed-github-token', NODE_OPTIONS: `--import=${pathToFileURL(resolve('scripts/github-pack-fixture.mjs')).href}` };
    const githubRun = (args, status = 0, environment = githubEnv) =>
      run(['exec', '--offline', '--', 'contextory', ...args], github, status, environment);
    githubRun(['validate-config', '--json'], 0, offlineEnv);
    const first = JSON.parse(githubRun(['start', '--json', '--verbose'], 3));
    if (first.downloaded !== 1) throw new Error('GitHub did not retain bounded work');
    const finished = JSON.parse(githubRun(['resume', '--json']));
    if (finished.pending !== 2) throw new Error('GitHub did not resume both issues or incorrectly retained the PR');
    checkDownloads(join(github, 'issues'), 2);
    const tickets = Object.values(tree(join(github, 'issues')));
    if (tickets.some(bytes => {
      const { ticket } = JSON.parse(bytes);
      return !ticket.acceptanceCriteria.value.text.includes('Conservar SVG') || !ticket.comments.items.length || bytes.includes('packed-github-token');
    })) throw new Error('GitHub did not preserve safe comments and checklist');
    githubRun(['resume', '--json'], 0, offlineEnv);
    testConversion(github, 'issues', ['Conservar SVG', 'Revisión de prueba.', 'https://github.com/example/stories/issues/']);
    console.log('Verified GitHub Markdown, comments, PR exclusion and offline packed skill.');
  }

  const isolated = join(temporary, 'gate-workspace'); mkdirSync(isolated);
  install(probe, archive);
  const executable = installedCli(probe);
  const configFile = join(isolated, 'contextory.config.json');
  writeFileSync(configFile, JSON.stringify(githubConfig));
  const snapshot = JSON.stringify(tree(isolated));
  const rejectEveryCommand = message => {
    for (const command of ['validate-config', 'start', 'resume']) expect(launch(executable, isolated, [command, '--json']), 2, message);
    if (JSON.stringify(tree(isolated)) !== snapshot) throw new Error('Connector gate wrote workspace state');
  };
  rejectEveryCommand(/requires contextory-github/);
  // Small manifests model the cardinality guard independently of private repos.
  const stub = (name, source) => {
    const directory = join(probe, 'node_modules', name); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, type: 'module', exports: './index.js' }));
    writeFileSync(join(directory, 'index.js'), source);
    return directory;
  };
  const jiraStub = stub('contextory-jira', "throw Error('Wrong connector must not load');");
  rejectEveryCommand(/Remove contextory-jira/);
  stub('contextory-github', "export const connectorApiVersion = 2;");
  rejectEveryCommand(/requires exactly one connector/);
  rmSync(jiraStub, { recursive: true });
  rejectEveryCommand(/Incompatible contextory-github/);
  if (jiraTarball && githubTarball) {
    install(probe, resolve(jiraTarball), resolve(githubTarball));
    rejectEveryCommand(/requires exactly one connector/);
  }
  console.log(`Verified core tarball: ${files.length} allowlisted files; no fixture, no plugin, mismatch, multiple plugins and incompatible API fail safely.`);
} finally { rmSync(temporary, { recursive: true, force: true }); }
