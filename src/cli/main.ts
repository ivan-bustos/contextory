#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ConfigError, DEFAULT_CONFIG_FILE } from '../config/index.js';
import { StateError } from '../state/index.js';
import { loadDownloadConfig } from '../download/config.js';
import { createDownloadSource } from '../download/provider.js';
import { readDownloadStatus, runDownload } from '../download/engine.js';
import { hasDownloadState, readDownloadState } from '../download/store.js';
import { outputDiagnostic } from './output-diagnostic.js';

const version = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const HELP = `Contextory ${version}

Download Jira or GitHub Issues content as local JSON files.

Usage: contextory validate-config [--json]
       contextory start [--json]
       contextory resume [--json]

  validate-config  Check project configuration locally without accessing the source.
  start            Download tickets; check for updates on later runs.
  resume           Continue interrupted or incomplete work.

Run from the project containing contextory.config.json. Set downloadDirectory
there to choose where ticket JSON files are saved. First start sets up its own
checkpoint; no separate setup command is needed. Stop safely with Ctrl-C.

Each JSON file includes downloadedAt and a conversion status/reason. Updated
content is downloaded again and marked awaiting-conversion with reason updated.
No AI conversion is performed. Existing downloads are preserved on read failures.

Supply CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN through your environment
or password manager. Credentials are not stored, and .env is not loaded automatically.

Options:
  --json         Emit a compact JSON result; progress remains on stderr.
  -h, --help     Show help.
  -v, --version  Show version.

Exit codes: 0 complete/valid, 3 paused/incomplete, 2 configuration or safety error.
`;
function unsupported(): never { throw new ConfigError('Unsupported command or arguments. Run contextory --help.'); }
export interface CliDependencies {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly writeProgress?: (text: string) => void;
}
export async function run(args: string[], cwd = process.cwd(), dependencies: CliDependencies = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]!))) return { code: 0, stdout: HELP, stderr: '' };
  if (args.length === 1 && ['--version', '-v'].includes(args[0]!)) return { code: 0, stdout: `${version}\n`, stderr: '' };
  try {
    const command = args[0];
    if (!['validate-config', 'start', 'resume'].includes(command ?? '') || args.length > 2 || (args.length === 2 && args[1] !== '--json')) unsupported();
    const json = args[1] === '--json';
    const output = (value: object): string => `${JSON.stringify(value, null, json ? undefined : 2)}\n`;
    const { config, root } = loadDownloadConfig(DEFAULT_CONFIG_FILE, cwd);
    if (command === 'validate-config') return { code: 0, stdout: json ? output({ valid: true }) : 'Configuration is valid. Credentials and source access were not checked.\n', stderr: '' };

    // Check local state before resolving credentials; never silently reset it.
    const initialized = hasDownloadState(root);
    if (!initialized && command === 'resume') throw new ConfigError('No download is available to resume. Run contextory start.');
    if (initialized) {
      const state = readDownloadState(root, config);
      if (command === 'resume' && !state.scan) return { code: 0, stdout: output(readDownloadStatus(root, config)), stderr: '' };
    }
    const controller = new AbortController(); const stop = (): void => controller.abort();
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    try {
      dependencies.writeProgress?.(`Validating ${config.provider.name === 'github' ? 'GitHub' : 'Jira'} access.\n`);
      let source: Awaited<ReturnType<typeof createDownloadSource>>;
      try { source = await createDownloadSource(config, dependencies, controller.signal); }
      catch (cause) {
        if (controller.signal.aborted) return { code: 3, stdout: output({ status: 'paused', reason: 'interrupted' }), stderr: '' };
        throw cause;
      }
      if (controller.signal.aborted) return { code: 3, stdout: output({ status: 'paused', reason: 'interrupted' }), stderr: '' };
      const result = await runDownload({ root, config, source, mode: command as 'start' | 'resume', signal: controller.signal,
        onProgress: progress => dependencies.writeProgress?.(`Discovered ${progress.discovered}; downloaded ${progress.downloaded}; unchanged ${progress.unchanged}; awaiting conversion ${progress.pending}; failed ${progress.failed}.\n`) });
      return { code: result.status === 'complete' ? 0 : 3, stdout: output(result), stderr: '' };
    } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
  } catch (cause) {
    const message = outputDiagnostic(cause) ?? (cause instanceof ConfigError || cause instanceof StateError
      ? cause.message : 'Unable to complete the command safely. No source content or credential values were displayed.');
    return { code: 2, stdout: '', stderr: `${message}\n` };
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
