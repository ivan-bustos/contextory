#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FixtureSyncSource, formatProgress, readSyncStatus, requestPause, runSync } from '../sync/index.js';
import { StateError } from '../state/index.js';
import { PackError } from '../retrieval/archive.js';
import { buildEvidenceIndex, loadPortablePack, retrieveEvidence, resolveEvidence, RetrievalError } from '../retrieval/index.js';
import { ReconciliationError } from '../reconciliation/index.js';
import { ConfigError, createConfig, DEFAULT_CONFIG_FILE, DEFAULT_JIRA_CREDENTIAL_REFERENCE, initialize, inspectConfig, jiraCredentialReference, loadConfig, setCredentialReference, validateConfig } from '../config/index.js';

import { createAuthenticatedJiraConnector } from '../connectors/jira/token-session.js';
import { JiraApiTokenCredential } from '../connectors/jira/token-credential.js';
import { JiraSyncSource } from '../connectors/jira/sync-source.js';
import { outputDiagnostic } from './output-diagnostic.js';
import { ticketForError } from '../core/ticket-diagnostic.js';
import { createSyncReporter } from './sync-reporter.js';

import { loadDownloadConfig, readDownloadConfigInput } from '../download/config.js';
import { createDownloadSource } from '../download/provider.js';
import { listInbox, acknowledgeInbox } from '../download/conversion.js';
import { initializeDownload, readDownloadStatus, runDownload } from '../download/engine.js';

const version = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const HELP = `Contextory ${version}\n\nPortable, source-linked requirements knowledge.\n\nUsage: contextory [--help | --version]\n       contextory init --provider NAME [--config PATH] [--json]\n       contextory <start | resume | status> [--config PATH] [--json]\n       contextory inbox list [--config PATH] [--limit N] [--json]\n       contextory inbox acknowledge --receipt PATH [--config PATH] [--json]\n       contextory init --connector NAME --output PATH [options]\n       contextory config <validate | inspect> [--config PATH]\n       contextory config inspect [--config PATH] [--show-values]\n       contextory <sync | resume> [--config PATH] [limits] [--json]\n       contextory <status | pause> [--config PATH] [--json]\n       contextory retrieve --pack PATH --query TEXT [--limit N] [--include-history] [--json]\n       contextory evidence --pack PATH --passage SHA256 [--json]\n\nSimple workflow (schemaVersion 2):\n  Save provider settings in contextory.config.json, then init --provider jira-cloud.\n  start downloads every issue type in scope as sanitized JSON; resume continues it.\n  Stop safely with Ctrl-C; start again after completion to discover updates.\n  Use skills/contextory-convert/SKILL.md in your AI harness to produce linked OKF.\n  inbox list/acknowledge are offline and never load provider credentials.\n  --recover-locks also works on inbox commands after a verified process crash.\n  JSON stdout is separate from live progress on stderr. Exit codes: 0 complete,\n  3 paused/incomplete, 2 setup/safety error. See docs/simple-workflow.md.\n\nLegacy initialization (--connector, schemaVersion 1):\n  --connector NAME       jira-cloud or storyboard-fixture\n  --instance ID          Stable source instance (Jira cloud ID)\n  --site-url URL         Jira HTTPS site origin\n  --project VALUE        Project scope (mutually exclusive with --jql)\n  --jql VALUE            Exact JQL; no filters or ordering are added\n  --output PATH          Relative knowledge directory, beside the config\n  --use-default-output   Explicitly choose knowledge/contextory\n  --output-mode MODE     code-repository (default) or knowledge-repository\n  --config PATH          Config file (default: contextory.config.json)\n  --acceptance-criteria-field ID   Exact source field ID; optional\n  --batch-size N         1..100 (default: 50)\n  --repetitions N        1..10000 (default: 1)\n  --max-tickets N        1..10000000 (default: 1000)\n  --max-duration-seconds N  1..604800 (default: 300)\n\nAdvanced Jira authentication (optional):\n  --credential-reference env:NAME  Override defaults with NAME_EMAIL and NAME_API_TOKEN\n  contextory config set-credential-reference --credential-reference env:NAME [--config PATH]\n  Custom references take precedence; missing custom values never fall back to defaults.\n\nOptions:\n  -h, --help     Show help\n  -v, --version  Show version\n\nAll commands are noninteractive. init --provider reads an existing schemaVersion 2\nconfiguration and validates provider authentication and scope connectivity before\ninitializing local downloads. start/resume download sanitized JSON only.\nLegacy init --connector creates local config/layout only.\ninspect redacts source values/paths by default; --show-values reveals those\nfor local review. Credential references are always redacted.\nLegacy Jira sync/resume use your email and scoped API token directly with Atlassian.\nSupply CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN via your environment/password manager.\nThen run contextory sync; no credential-reference setup is needed.\nExisting pending configurations use the same defaults without rewriting the file.\nNever put credentials in arguments or shared config. No credentials are persisted.\nAuthentication checks have separate 10-second per-request timeouts; sync duration\nlimits start after those checks.\nConfiguration, status/pause and offline retrieval commands never resolve credentials\nor access Jira. Fixture sync/resume remain network-free.\nLegacy sync limits can override config for one invocation. --max-attempts 1..100 (default3),\n--retry-delay-seconds 0..86400 (default30), --retry-failed, --reconcile, and\n--recover-locks are optional. --recover-last-good explicitly restores the prior\ncheckpoint when corrupt. status is read-only; pause requests a durable safe stop.\nLegacy live sync/resume activity and validated ticket keys are printed to stderr, even with --json.\nSlow asynchronous work reports every 5 seconds. Final JSON stays on stdout.\nUnsafe ticket content warns and skips that ticket; previous output is preserved.\nLegacy exit codes: 0 complete or safety-only skips/status/pause, 3 other incomplete, 2 command/setup error.\nSafety-only skips remain incomplete; inspect safetyBlocked and coverage even on exit 0.\nretrieve/evidence read a portable pack only; no config, credentials, private cache or network.\nRetrieval supports --connector, --instance, --project filters; --from-connector,\n--from-instance and --from-id together select a relationship seed. --max-depth 0..3\nand --max-visited 1..1000 bound graph traversal. --max-result-bytes bounds returned\nmatch payloads (default 8388608, range 1024..33554432). Results never verify claims.\n`;
const INIT_FLAGS = ['--connector', '--instance', '--site-url', '--project', '--jql', '--output', '--output-mode', '--config', '--credential-reference', '--acceptance-criteria-field', '--batch-size', '--repetitions', '--max-tickets', '--max-duration-seconds'];
function unsupported(): never { throw new ConfigError('Unsupported command or arguments. Run contextory --help.'); }
function flags(args: string[], allowed: readonly string[], booleans: readonly string[] = []): Map<string, string> {
  const result = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (result.has(key) || (!allowed.includes(key) && !booleans.includes(key))) unsupported();
    if (booleans.includes(key)) { result.set(key, 'true'); continue; }
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) unsupported();
    result.set(key, value);
  }
  return result;
}
function optionalNumber(values: Map<string, string>, flag: string): number | undefined {
  const text = values.get(flag);
  if (text === undefined) return undefined;
  if (!/^[0-9]+$/u.test(text) || !Number.isSafeInteger(Number(text))) throw new ConfigError('Numeric limits require positive decimal integers.');
  return Number(text);
}
export interface CliDependencies {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  /** Live human-readable activity; the installed CLI writes this to stderr, including with --json. */
  readonly writeProgress?: (text: string) => void;
}
export async function run(args: string[], cwd = process.cwd(), dependencies: CliDependencies = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]!))) return { code: 0, stdout: HELP, stderr: '' };
  if (args.length === 1 && ['--version', '-v'].includes(args[0]!)) return { code: 0, stdout: `${version}\n`, stderr: '' };
  const reporter = createSyncReporter(dependencies.writeProgress);
  try {
    const simpleInit = args[0] === 'init' && args.includes('--provider');
    let simple = simpleInit || args[0] === 'start' || args[0] === 'inbox';
    if (!simple && ['resume', 'status'].includes(args[0] ?? '')) {
      const configIndex = args.indexOf('--config');
      const path = configIndex < 0 ? DEFAULT_CONFIG_FILE : args[configIndex + 1];
      if (path === undefined || path.startsWith('--')) unsupported();
      const { value } = readDownloadConfigInput(path, cwd);
      simple = value !== null && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 2;
    }
    if (simple && args[0] === 'inbox') {
      if (!['list', 'acknowledge'].includes(args[1] ?? '')) unsupported();
      const listing = args[1] === 'list';
      const values = flags(args.slice(2), ['--config', ...(listing ? ['--limit'] : ['--receipt'])], ['--json', '--recover-locks']);
      const { config, root } = loadDownloadConfig(values.get('--config') ?? DEFAULT_CONFIG_FILE, cwd);
      if (!listing && !values.has('--receipt')) throw new ConfigError('Choose --receipt PATH for the completed local conversion receipt.');
      const result = listing ? listInbox(root, config, optionalNumber(values, '--limit') ?? 10, { recoverLocks: values.has('--recover-locks') })
        : acknowledgeInbox(root, config, resolve(cwd, values.get('--receipt')!), { recoverLocks: values.has('--recover-locks') });
      return { code: 0, stdout: `${JSON.stringify(result, null, values.has('--json') ? undefined : 2)}\n`, stderr: '' };
    }
    if (simple) {
      const active = args[0] === 'start' || args[0] === 'resume';
      const values = flags(args.slice(1), ['--config', ...(simpleInit ? ['--provider'] : [])], ['--json', ...(active ? ['--recover-locks'] : [])]);
      const { config, root } = loadDownloadConfig(values.get('--config') ?? DEFAULT_CONFIG_FILE, cwd);
      const output = (result: object): string => `${JSON.stringify(result, null, values.has('--json') ? undefined : 2)}\n`;
      if (args[0] === 'status') return { code: 0, stdout: output(readDownloadStatus(root, config)), stderr: '' };
      if (simpleInit && values.get('--provider') !== config.provider.name) throw new ConfigError('The requested provider does not match the configuration. No files were changed.');
      const controller = new AbortController(); const stop = (): void => controller.abort();
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
      try {
        // Reject missing initialization or a changed source before resolving credentials.
        if (!simpleInit) readDownloadStatus(root, config);
        dependencies.writeProgress?.('Validating provider access.\n');
        const source = await createDownloadSource(config, dependencies, controller.signal);
        if (simpleInit) {
          try { await source.discover({ pageSize: 1, signal: controller.signal }); }
          catch { throw new ConfigError('Provider scope connectivity check failed. Verify the configured scope and read permissions. No files were changed.'); }
          if (controller.signal.aborted) throw new ConfigError('Initialization cancelled. No files were changed.');
          const result = await initializeDownload({ root, config, source, signal: controller.signal });
          return { code: 0, stdout: output(result), stderr: '' };
        }
        const result = await runDownload({ root, config, source, mode: args[0] as 'start' | 'resume', signal: controller.signal,
          recoverLocks: values.has('--recover-locks'),
          onProgress: progress => dependencies.writeProgress?.(`Discovered ${progress.discovered}; downloaded ${progress.downloaded}; unchanged ${progress.unchanged}; awaiting conversion ${progress.pending}; failed ${progress.failed}.\n`) });
        return { code: result.status === 'complete' ? 0 : 3, stdout: output(result), stderr: '' };
      } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
    }
    if (args[0] === 'retrieve' || args[0] === 'evidence') {
      const search = args[0] === 'retrieve';
      const values = flags(args.slice(1), ['--pack', ...(search ? ['--query', '--limit', '--connector', '--instance', '--project', '--from-connector', '--from-instance', '--from-id', '--max-depth', '--max-visited', '--max-result-bytes'] : ['--passage'])], ['--json', ...(search ? ['--include-history'] : [])]);
      if (!values.get('--pack')) throw new ConfigError('Choose the explicit portable knowledge directory with --pack PATH.');
      const pack = loadPortablePack(resolve(cwd, values.get('--pack')!));
      const index = buildEvidenceIndex(pack);
      if (!search) {
        const id = values.get('--passage');
        if (id === undefined || !/^[0-9a-f]{64}$/u.test(id)) throw new ConfigError('Choose the exact passage SHA256 returned by retrieve.');
        const found = index.passages.find(item => item.reference.passageId === id);
        const result = found ? resolveEvidence(index, found.reference) : { state: 'missing', reason: 'The exact archived passage/version is absent or invalid. Current text was not substituted.' };
        return { code: result.state === 'resolved' ? 0 : 3, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: '' };
      }
      const seed = ['--from-connector', '--from-instance', '--from-id'];
      if (seed.some(flag => values.has(flag)) && !seed.every(flag => values.has(flag))) throw new ConfigError('A relationship seed requires --from-connector, --from-instance and --from-id together.');
      const query = {
        ...(values.has('--query') ? { text: values.get('--query')! } : {}),
        ...(values.has('--from-id') ? { from: { connector: values.get('--from-connector')!, instance: values.get('--from-instance')!, immutableId: values.get('--from-id')! } } : {}),
        ...(values.has('--connector') ? { connector: values.get('--connector')! } : {}),
        ...(values.has('--instance') ? { instance: values.get('--instance')! } : {}),
        ...(values.has('--project') ? { projectId: values.get('--project')! } : {}),
        ...(values.has('--limit') ? { limit: optionalNumber(values, '--limit')! } : {}),
        ...(values.has('--max-depth') ? { maxDepth: optionalNumber(values, '--max-depth')! } : {}),
        ...(values.has('--max-visited') ? { maxVisited: optionalNumber(values, '--max-visited')! } : {}),
        ...(values.has('--max-result-bytes') ? { maxResultBytes: optionalNumber(values, '--max-result-bytes')! } : {}),
        includeHistory: values.has('--include-history'),
      };
      const result = retrieveEvidence(index, query);
      const stdout = values.has('--json') ? `${JSON.stringify(result)}\n` :
        [`${result.matches.length} of ${result.candidateCount} local evidence passages. Remote freshness and permissions: unknown. Retrieval does not verify claims.`,
          ...result.matches.map(item => `\n${item.identity.connector}/${item.identity.instance}/${item.identity.immutableId} (${item.localFreshness})\nPassage ${item.reference.passageId}\n${item.text}`),
          ...result.diagnostics.map(item => `Evidence gap: ${item.code}`),
          ...(result.truncated || result.graphTruncated ? ['Results or relationship traversal reached the selected bound.'] : [])].join('\n') + '\n';
      return { code: result.diagnostics.length ? 3 : 0, stdout, stderr: '' };
    }
    if (['sync', 'resume', 'status', 'pause'].includes(args[0] ?? '')) {
      const active = args[0] === 'sync' || args[0] === 'resume';
      const numericFlags = ['--batch-size', '--repetitions', '--max-tickets', '--max-duration-seconds', '--max-attempts', '--retry-delay-seconds'];
      const values = flags(args.slice(1), ['--config', ...(active ? numericFlags : [])], ['--json', ...(active ? ['--recover-locks', '--recover-last-good', '--retry-failed', '--reconcile'] : [])]);
      if (active) reporter.update({ phase: 'preparing' });
      const path = values.get('--config') ?? DEFAULT_CONFIG_FILE;
      const config = loadConfig(path, cwd); const root = dirname(resolve(realpathSync(cwd), path));
      const numeric = (flag: string): number | undefined => optionalNumber(values, flag);
      if (!active) {
        const result = args[0] === 'status' ? readSyncStatus({ root, config }) : requestPause({ root, config });
        return { code: 0, stdout: formatProgress(result, values.has('--json')), stderr: '' };
      }
      const limits: Record<string, number> = {};
      for (const [flag, name] of [['--batch-size', 'batchSize'], ['--repetitions', 'repetitions'], ['--max-tickets', 'maxTickets'], ['--max-duration-seconds', 'maxDurationSeconds']] as const) {
        const number = numeric(flag); if (number !== undefined) limits[name] = number;
      }
      // Validate all runtime options before resolving any credentials or accessing Jira.
      validateConfig({ ...config, limits: { ...config.limits, ...limits } });
      const maxAttempts = numeric('--max-attempts'); const delaySeconds = numeric('--retry-delay-seconds');
      if (maxAttempts !== undefined && (maxAttempts < 1 || maxAttempts > 100) || delaySeconds !== undefined && delaySeconds > 86400) throw new ConfigError('Retry limits require 1..100 attempts and 0..86400 delay seconds.');
      const controller = new AbortController(); const stop = (): void => controller.abort();
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
      try {
        let source;
        if (config.source.connector === 'storyboard-fixture') source = new FixtureSyncSource(config);
        else {
          const reference = jiraCredentialReference(config.authentication);
          const name = reference.slice(4);
          const environment = dependencies.environment ?? process.env;
          const email = environment[`${name}_EMAIL`]; const apiToken = environment[`${name}_API_TOKEN`];
          if (!email || !apiToken) throw new ConfigError(reference === DEFAULT_JIRA_CREDENTIAL_REFERENCE
            ? 'Jira credentials are missing. Supply both CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN using your environment or password manager, then run sync or resume; no credential-reference setup is needed. Never pass credentials as command arguments.'
            : 'Jira credentials are missing. Inject both NAME_EMAIL and NAME_API_TOKEN for the configured custom env:NAME reference using your environment or password manager; default variables are not used with a custom reference. Never pass credentials as command arguments.');
          let credential: JiraApiTokenCredential;
          try { credential = new JiraApiTokenCredential({ email, apiToken }); }
          catch { throw new ConfigError('Jira credentials are invalid. Check the injected email and scoped API token; no credential values were displayed.'); }
          const connector = createAuthenticatedJiraConnector(config, { resolveCredential: async requested => requested === reference ? credential : undefined, fetch: dependencies.fetch ?? globalThis.fetch });
          reporter.update({ phase: 'authenticating' });
          const authentication = await connector.authenticate({ signal: controller.signal });
          if (authentication.state !== 'authenticated') throw new ConfigError(`Jira authentication failed (${authentication.diagnostic.code}): ${authentication.diagnostic.message}`);
          source = new JiraSyncSource(connector);
        }
        const result = await runSync({ root, config, source, mode: args[0] as 'sync' | 'resume', limits,
          retry: { ...(maxAttempts === undefined ? {} : { maxAttempts }), ...(delaySeconds === undefined ? {} : { delaySeconds }) },
          recoverLocks: values.has('--recover-locks'), retryFailed: values.has('--retry-failed'), reconcile: values.has('--reconcile'),
          ...(values.has('--recover-last-good') ? { recovery: 'last-good' as const } : {}), signal: controller.signal,
          onActivity: activity => reporter.update(activity) });
        return { code: result.status === 'complete' || result.reason === 'safety-blocked' ? 0 : 3, stdout: formatProgress(result, values.has('--json')), stderr: '' };
      } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
    }
    if (args[0] === 'config' && args[1] === 'set-credential-reference') {
      const values = flags(args.slice(2), ['--config', '--credential-reference']);
      if (!values.has('--credential-reference')) throw new ConfigError('Choose --credential-reference env:NAME. Supply credentials only through NAME_EMAIL and NAME_API_TOKEN in the environment.');
      setCredentialReference(values.get('--credential-reference')!, values.get('--config') ?? DEFAULT_CONFIG_FILE, cwd);
      return { code: 0, stdout: 'Updated the Jira API-token environment reference. Source, output, notes and sync state were preserved. Credentials and live access were not checked.\n', stderr: '' };
    }
    if (args[0] === 'config' && ['validate', 'inspect'].includes(args[1] ?? '')) {
      const values = flags(args.slice(2), ['--config'], args[1] === 'inspect' ? ['--show-values'] : []);
      const config = loadConfig(values.get('--config') ?? DEFAULT_CONFIG_FILE, cwd);
      return { code: 0, stdout: args[1] === 'inspect' ? `${JSON.stringify(inspectConfig(config, { showValues: values.has('--show-values') }), null, 2)}\n` : 'Configuration is valid. Live retrieval and authentication were not checked.\n', stderr: '' };
    }
    if (args[0] !== 'init') unsupported();
    const values = flags(args.slice(1), INIT_FLAGS, ['--use-default-output']);
    if (!values.has('--connector')) throw new ConfigError('Choose an explicit connector with --connector.');
    if (values.has('--output') === values.has('--use-default-output')) throw new ConfigError('Choose --output PATH or explicitly confirm --use-default-output, not both.');
    const optional = <K extends string>(key: K, flag: string): Partial<Record<K, string>> => values.has(flag) ? { [key]: values.get(flag)! } as Record<K, string> : {};
    const numeric = <K extends string>(key: K, flag: string): Partial<Record<K, number>> => {
      const value = optionalNumber(values, flag); return value === undefined ? {} : { [key]: value } as Record<K, number>;
    };
    const config = createConfig({
      connector: values.get('--connector')!, output: values.get('--output') ?? 'knowledge/contextory',
      ...optional('instance', '--instance'), ...optional('siteUrl', '--site-url'),
      ...optional('project', '--project'), ...optional('jql', '--jql'), ...optional('outputMode', '--output-mode'),
      ...optional('credentialReference', '--credential-reference'), ...optional('acceptanceCriteriaField', '--acceptance-criteria-field'),
      ...numeric('batchSize', '--batch-size'), ...numeric('repetitions', '--repetitions'),
      ...numeric('maxTickets', '--max-tickets'), ...numeric('maxDurationSeconds', '--max-duration-seconds'),
    });
    const result = initialize(config, values.get('--config') ?? DEFAULT_CONFIG_FILE, cwd);
    const authHint = config.source.connector !== 'jira-cloud' ? 'The selected fixture is synthetic and requires no credentials.'
      : `Jira API-token authentication is selected. ${jiraCredentialReference(config.authentication) === DEFAULT_JIRA_CREDENTIAL_REFERENCE ? 'Supply CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN via your environment or password manager, then run contextory sync; no credential-reference setup is needed' : 'Inject email and scoped API token through the configured custom environment reference before sync'}; credentials and live access were not checked.`;
    return { code: 0, stdout: `${result.state === 'created' ? 'Initialized local configuration and separate generated, human notes, and private runtime directories.' : 'Configuration already matches; existing files were preserved.'}\nNo source data was retrieved. ${authHint}\n`, stderr: '' };
  } catch (cause) {
    const diagnostic = outputDiagnostic(cause);
    const ticket = ticketForError(cause);
    const fallback = cause instanceof ConfigError || cause instanceof StateError || cause instanceof ReconciliationError || cause instanceof RetrievalError || cause instanceof PackError ? cause.message : ticket ? 'Unable to complete the command safely. No source body or credential values were displayed.' : 'Unable to complete the command safely. No input values were displayed.';
    return { code: 2, stdout: '', stderr: `${diagnostic ?? `${ticket ? `Ticket ${ticket}. ` : ''}${fallback}`}\n` };
  } finally { reporter.close(); }
}
function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
}
if (isEntrypoint()) {
  const result = await run(process.argv.slice(2), process.cwd(), { writeProgress: text => { process.stderr.write(text); } });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
