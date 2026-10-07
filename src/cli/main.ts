#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const version = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
export function run(args: string[]): { code: number; stdout: string; stderr: string } {
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]!))) {
    return { code: 0, stdout: `Contextory ${version}\n\nPortable, source-linked requirements knowledge.\n\nUsage: contextory [--help | --version]\n\nOptions:\n  -h, --help     Show help\n  -v, --version  Show version\n\nThis foundation build does not connect to Jira or export live data.\nInit, sync, status, pause and review commands remain future proposals.\n`, stderr: '' };
  }
  if (args.length === 1 && ['--version', '-v'].includes(args[0]!)) return { code: 0, stdout: `${version}\n`, stderr: '' };
  return { code: 2, stdout: '', stderr: 'Unsupported command or arguments. Run contextory --help.\n' };
}
const result = run(process.argv.slice(2));
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
