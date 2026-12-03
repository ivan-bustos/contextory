import type { CliDependencies } from '../src/cli/main.js';

const dist = (path: string) => new URL(`../../dist/${path}`, import.meta.url).href;
const { run: runCli } = await import(dist('cli/main.js')) as typeof import('../src/cli/main.js');
export const { bindConnector } = await import(dist('download/provider.js')) as typeof import('../src/download/provider.js');
const { downloadAdapterConfig } = await import(dist('download/config.js')) as typeof import('../src/download/config.js');
const { FixtureSyncSource } = await import(dist('sync/fixture-source.js')) as typeof import('../src/sync/fixture-source.js');

// Unit tests share a development install. Packed tests use the default CLI in
// isolated consumer installs, without dependency injection.
export function run(args: string[], cwd: string, dependencies: CliDependencies = {}): ReturnType<typeof runCli> {
  return runCli(args, cwd, { ...dependencies, prepareConnector: async config =>
    config.provider.name === 'storyboard-fixture'
      ? async () => new FixtureSyncSource(downloadAdapterConfig(config))
      : bindConnector(config) });
}
