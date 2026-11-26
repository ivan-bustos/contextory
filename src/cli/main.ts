#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ConfigError, DEFAULT_CONFIG_FILE } from '../config/index.js';
import { loadDownloadConfig } from '../download/config.js';
import { prepareConnector } from '../download/provider.js';
import { readDownloadStatus, runDownload } from '../download/engine.js';
import { hasDownloadState, readDownloadState } from '../download/store.js';
import { outputDiagnostic } from './output-diagnostic.js';
import { downloadDiagnostic } from '../download/diagnostics.js';
import { createDownloadReporter } from './download-reporter.js';

const version = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const HELP = `Contextory ${version}

Download source content as local JSON files with one installed connector.

Usage: contextory validate-config [--json] [--verbose]
       contextory start [--json] [--verbose]
       contextory resume [--json] [--verbose]

  validate-config  Check configuration and the installed connector without accessing the source.
  start            Check for updates; download new or changed content only.
  resume           Continue interrupted work and retry unfinished tickets.

Run from the project containing contextory.config.json. Set downloadDirectory
there to choose where ticket JSON files are saved. First start sets up its own
checkpoint; no separate setup command is needed. Stop safely with Ctrl-C.

Each JSON file includes downloadedAt and a conversion status/reason. Updated
content is downloaded again and marked awaiting-conversion with reason updated.
No AI conversion is performed. Existing downloads are preserved on read failures.

Install exactly one of contextory-jira or contextory-github alongside Contextory.
Supply that connector’s credentials through the environment. .env is not loaded.

Options:
  --json         Emit a compact JSON result; progress remains on stderr.
  --verbose      Show ticket stages and safe diagnostics on stderr.
  -h, --help     Show help.
  -v, --version  Show version.

Exit codes: 0 complete/valid, 3 paused/incomplete, 2 configuration or safety error.
`;
function unsupported(): never { throw new ConfigError('Unsupported command or arguments. Run contextory --help.'); }
export interface CliDependencies {
  readonly prepareConnector?: typeof prepareConnector;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly writeProgress?: (text: string) => void;
}
export async function run(args: string[], cwd = process.cwd(), dependencies: CliDependencies = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]!))) return { code: 0, stdout: HELP, stderr: '' };
  if (args.length === 1 && ['--version', '-v'].includes(args[0]!)) return { code: 0, stdout: `${version}\n`, stderr: '' };
  const messages: string[] = [];
  let writerFailed = false;
  const emit = (text: string): void => {
    if (writerFailed) return;
    if (!dependencies.writeProgress) { messages.push(text); return; }
    try { dependencies.writeProgress(text); } catch { writerFailed = true; }
  };
  try {
    const command = args[0];
    const flags = args.slice(1);
    if (!['validate-config', 'start', 'resume'].includes(command ?? '') || flags.some(flag => !['--json', '--verbose'].includes(flag)) || new Set(flags).size !== flags.length) unsupported();
    const json = flags.includes('--json');
    const verbose = flags.includes('--verbose');
    const output = (value: object): string => `${JSON.stringify(value, null, json ? undefined : 2)}\n`;
    if (verbose) emit('Download: validating project configuration and local paths.\n');
    const { config, root } = loadDownloadConfig(DEFAULT_CONFIG_FILE, cwd);
    const connect = await (dependencies.prepareConnector ?? prepareConnector)(config);
    if (command === 'validate-config') return { code: 0, stdout: json ? output({ valid: true }) : 'Configuration is valid. Credentials and source access were not checked.\n', stderr: messages.join('') };

    // Check local state before resolving credentials; never silently reset it.
    const initialized = hasDownloadState(root);
    if (!initialized && command === 'resume') throw new ConfigError('No download is available to resume. Run contextory start.');
    if (initialized) {
      const state = readDownloadState(root, config);
      if (command === 'resume' && !state.scan) {
        if (verbose) emit('No unfinished scan. Run contextory start --verbose to check for changes.\n');
        return { code: 0, stdout: output(readDownloadStatus(root, config)), stderr: messages.join('') };
      }
    }
    const controller = new AbortController(); const stop = (): void => controller.abort();
    const reporter = createDownloadReporter(emit, verbose);
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    try {
      if (verbose || dependencies.writeProgress) {
        const provider = config.provider.name;
        emit(provider === 'storyboard-fixture' ? 'Preparing local fixture.\n'
          : `Validating ${provider === 'github' ? 'GitHub' : 'Jira'} access.\n`);
      }
      if (verbose) emit(command === 'start'
        ? 'Starting fresh discovery; unchanged files are preserved and unfinished tickets are retained.\n'
        : 'Continuing the saved scan and retrying unfinished tickets.\n');
      let source: Awaited<ReturnType<typeof connect>>;
      try { source = await connect(dependencies, controller.signal); }
      catch (cause) {
        if (controller.signal.aborted) return { code: 3, stdout: output({ status: 'paused', reason: 'interrupted' }), stderr: messages.join('') };
        throw cause;
      }
      if (controller.signal.aborted) return { code: 3, stdout: output({ status: 'paused', reason: 'interrupted' }), stderr: messages.join('') };
      const result = await runDownload({ root, config, source, mode: command as 'start' | 'resume', signal: controller.signal,
        onEvent: event => reporter.update(event),
        onProgress: progress => { if (dependencies.writeProgress) emit(`Discovered ${progress.discovered}; downloaded ${progress.downloaded}; unchanged ${progress.unchanged}; awaiting conversion ${progress.pending}; tickets remaining ${progress.retryPending}; failed ${progress.failed}.\n`); } });
      if (result.status !== 'complete') emit('Unfinished work is saved. Retry with contextory resume --verbose, or use contextory start --verbose for fresh discovery. Keep the downloaded files and checkpoints.\n');
      return { code: result.status === 'complete' ? 0 : 3, stdout: output(result), stderr: messages.join('') };
    } finally { reporter.close(); process.off('SIGINT', stop); process.off('SIGTERM', stop); }
  } catch (cause) {
    const diagnostic = downloadDiagnostic(cause);
    const message = outputDiagnostic(cause) ?? (diagnostic.code !== 'download-failed'
      ? `[${diagnostic.code}] ${diagnostic.message}`
      : cause instanceof ConfigError ? cause.message : `[${diagnostic.code}] ${diagnostic.message}`);
    return { code: 2, stdout: '', stderr: `${messages.join('')}${message}\n` };
  }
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
