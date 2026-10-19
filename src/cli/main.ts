#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FixtureSyncSource, formatProgress, readSyncStatus, requestPause, runSync } from '../sync/index.js';
import { StateError } from '../state/index.js';
import { PackError } from '../retrieval/archive.js';
import { buildEvidenceIndex, loadPortablePack, retrieveEvidence, resolveEvidence, RetrievalError } from '../retrieval/index.js';
import { ReconciliationError } from '../reconciliation/index.js';
import { ConfigError, createConfig, DEFAULT_CONFIG_FILE, initialize, inspectConfig, loadConfig } from '../config/index.js';

const version = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const HELP = `Contextory ${version}\n\nPortable, source-linked requirements knowledge.\n\nUsage: contextory [--help | --version]\n       contextory init --connector NAME --output PATH [options]\n       contextory config <validate | inspect> [--config PATH]\n       contextory config inspect [--config PATH] [--show-values]\n       contextory <sync | resume> [--config PATH] [limits] [--json]\n       contextory <status | pause> [--config PATH] [--json]\n       contextory retrieve --pack PATH --query TEXT [--limit N] [--include-history] [--json]\n       contextory evidence --pack PATH --passage SHA256 [--json]\n\nInitialization:\n  --connector NAME       jira-cloud or storyboard-fixture\n  --instance ID          Stable source instance (Jira cloud ID)\n  --site-url URL         Jira HTTPS site origin\n  --project VALUE        Project scope (mutually exclusive with --jql)\n  --jql VALUE            Exact JQL; no filters or ordering are added\n  --output PATH          Relative knowledge directory, beside the config\n  --use-default-output   Explicitly choose knowledge/contextory\n  --output-mode MODE     code-repository (default) or knowledge-repository\n  --config PATH          Config file (default: contextory.config.json)\n  --credential-reference ref:NAME  External reference label only, never a secret\n  --acceptance-criteria-field ID   Exact source field ID; optional\n  --batch-size N         1..100 (default: 50)\n  --repetitions N        1..10000 (default: 1)\n  --max-tickets N        1..10000000 (default: 1000)\n  --max-duration-seconds N  1..604800 (default: 300)\n\nOptions:\n  -h, --help     Show help\n  -v, --version  Show version\n\nAll commands are noninteractive. init creates local config/layout only.\ninspect redacts source values/paths by default; --show-values reveals those\nfor local review. Credential references are always redacted.\nJira uses the approved OAuth 2.0 (3LO) method. Real app/login setup is pending.\nNo live retrieval or login is wired into this CLI; configuration commands never\nresolve references, read credentials, open a browser, or access the network.\nSync/resume run the built-in synthetic fixture without network access.\nLimits can override config for one invocation. --max-attempts 1..100 (default3),\n--retry-delay-seconds 0..86400 (default30), --retry-failed, --reconcile, and\n--recover-locks are optional. --recover-last-good explicitly restores the prior\ncheckpoint when corrupt. status is read-only; pause requests a durable safe stop.\nExit codes: 0 complete/status/pause, 3 incomplete, 2 configuration/setup/safety error.\nJira sync requires an injected authenticated library source; live CLI setup is gated.\nretrieve/evidence read a portable pack only; no config, credentials, private cache or network.\nRetrieval supports --connector, --instance, --project filters; --from-connector,\n--from-instance and --from-id together select a relationship seed. --max-depth 0..3\nand --max-visited 1..1000 bound graph traversal. --max-result-bytes bounds returned\nmatch payloads (default 8388608, range 1024..33554432). Results never verify claims.\n`;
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
export async function run(args: string[], cwd = process.cwd()): Promise<{ code: number; stdout: string; stderr: string }> {
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]!))) return { code: 0, stdout: HELP, stderr: '' };
  if (args.length === 1 && ['--version', '-v'].includes(args[0]!)) return { code: 0, stdout: `${version}\n`, stderr: '' };
  try {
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
      const path = values.get('--config') ?? DEFAULT_CONFIG_FILE;
      const config = loadConfig(path, cwd); const root = dirname(resolve(realpathSync(cwd), path));
      const numeric = (flag: string): number | undefined => optionalNumber(values, flag);
      if (!active) {
        const result = args[0] === 'status' ? readSyncStatus({ root, config }) : requestPause({ root, config });
        return { code: 0, stdout: formatProgress(result, values.has('--json')), stderr: '' };
      }
      if (config.source.connector !== 'storyboard-fixture') throw new ConfigError('Live Jira sync is setup-gated. Use the authenticated JiraSyncSource library API after approved OAuth app/login setup; this CLI does not resolve credentials or access Jira.');
      const limits: Record<string, number> = {};
      for (const [flag, name] of [['--batch-size', 'batchSize'], ['--repetitions', 'repetitions'], ['--max-tickets', 'maxTickets'], ['--max-duration-seconds', 'maxDurationSeconds']] as const) {
        const number = numeric(flag); if (number !== undefined) limits[name] = number;
      }
      const controller = new AbortController(); const stop = (): void => controller.abort();
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
      try {
        const maxAttempts = numeric('--max-attempts'); const delaySeconds = numeric('--retry-delay-seconds');
        const result = await runSync({ root, config, source: new FixtureSyncSource(config), mode: args[0] as 'sync' | 'resume', limits,
          retry: { ...(maxAttempts === undefined ? {} : { maxAttempts }), ...(delaySeconds === undefined ? {} : { delaySeconds }) },
          recoverLocks: values.has('--recover-locks'), retryFailed: values.has('--retry-failed'), reconcile: values.has('--reconcile'),
          ...(values.has('--recover-last-good') ? { recovery: 'last-good' as const } : {}), signal: controller.signal });
        return { code: result.status === 'complete' ? 0 : 3, stdout: formatProgress(result, values.has('--json')), stderr: '' };
      } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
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
    return { code: 0, stdout: `${result.state === 'created' ? 'Initialized local configuration and separate generated, human notes, and private runtime directories.' : 'Configuration already matches; existing files were preserved.'}\nNo source data was retrieved. ${config.source.connector === 'jira-cloud' ? 'Jira OAuth 2.0 (3LO) is selected; real authentication setup remains pending. Any external reference was stored only as an unverified label.' : 'The selected fixture is synthetic and requires no credentials.'}\n`, stderr: '' };
  } catch (cause) {
    return { code: 2, stdout: '', stderr: `${cause instanceof ConfigError || cause instanceof StateError || cause instanceof ReconciliationError || cause instanceof RetrievalError || cause instanceof PackError ? cause.message : 'Unable to complete the command safely. No input values were displayed.'}\n` };
  }
}
function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
}
if (isEntrypoint()) {
  const result = await run(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
