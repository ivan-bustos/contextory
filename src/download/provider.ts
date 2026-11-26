import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError } from '../config/index.js';
import type { ContextoryConfig } from '../config/index.js';
import type { ConnectorOptions, GitHubConnectorConfig } from '../connector-sdk.js';
import type { SyncSource } from '../sync/source.js';
import { downloadAdapterConfig } from './config.js';
import type { DownloadConfig } from './config.js';

const packages = { 'jira-cloud': 'contextory-jira', github: 'contextory-github' } as const;
type Provider = keyof typeof packages;
interface ConnectorModule {
  readonly connectorApiVersion: 1;
  readonly providerId: Provider;
  readonly createSource: (options: ConnectorOptions<ContextoryConfig | GitHubConnectorConfig>) => Promise<SyncSource>;
}
export type PreparedConnector = (dependencies: {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
}, signal?: AbortSignal) => Promise<SyncSource>;

// Find even a broken installed package before loading anything. Only inspect
// first-party names in Node's local ancestor node_modules, not the project config.
function installedPackage(packageName: string): boolean {
  let directory = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(directory, 'node_modules', packageName, 'package.json'))) return true;
    const parent = dirname(directory);
    if (directory === parent) return false;
    directory = parent;
  }
}

export async function prepareConnector(config: DownloadConfig): Promise<PreparedConnector> {
  const provider = config.provider;
  if (provider.name === 'storyboard-fixture') throw new ConfigError('The storyboard fixture is for internal tests only. Configure Jira Cloud or GitHub.');
  const packageName = packages[provider.name];
  const installed = Object.values(packages).filter(installedPackage);
  if (installed.length > 1) throw new ConfigError('Contextory requires exactly one connector per installation. Remove the unused package with npm uninstall, or use separate installation directories for Jira and GitHub.');
  if (!installed.includes(packageName)) {
    const next = installed.length === 1 ? `Remove ${installed[0]} or use a separate installation. ` : '';
    throw new ConfigError(`This configuration requires ${packageName}. ${next}Install it alongside Contextory. See the installation guide in docs/connector-packages.md.`);
  }
  return bindConnector(config);
}

/** Bind the named first-party module only after enforcing the CLI installation rule. */
export async function bindConnector(config: DownloadConfig): Promise<PreparedConnector> {
  const provider = config.provider;
  if (provider.name === 'storyboard-fixture') throw new ConfigError('No production connector is available for the fixture.');
  const packageName = packages[provider.name];
  let module: Partial<ConnectorModule>;
  try { module = await import(packageName) as Partial<ConnectorModule>; }
  catch { throw new ConfigError(`Unable to load ${packageName}. Check that the connector and Contextory versions match.`); }
  if (module.connectorApiVersion !== 1 || module.providerId !== provider.name || typeof module.createSource !== 'function') {
    throw new ConfigError(`Incompatible ${packageName}. Contextory requires connector API version 1.`);
  }
  const createSource = module.createSource;
  const connectorConfig = provider.name === 'github' ? {
    instance: provider.instance, repository: provider.scope.value,
    ...(provider.credentialReference === undefined ? {} : { credentialReference: provider.credentialReference }),
  } : downloadAdapterConfig(config);
  return async (dependencies, signal) => {
    const source = await createSource({ config: connectorConfig, environment: dependencies.environment ?? process.env,
      fetch: dependencies.fetch ?? globalThis.fetch, ...(signal === undefined ? {} : { signal }) });
    if (source.id !== provider.name || source.instance !== provider.instance ||
      typeof source.discover !== 'function' || typeof source.read !== 'function') throw new ConfigError('Connector returned an incompatible source.');
    return source;
  };
}
