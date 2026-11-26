import { ConfigError } from '../config/index.js';
import type { ContextoryConfig } from '../config/index.js';
import type { ConnectorOptions, GitHubConnectorConfig } from '../connector-sdk.js';
import { FixtureSyncSource } from '../sync/fixture-source.js';
import type { SyncSource } from '../sync/source.js';
import { downloadAdapterConfig, validateDownloadConfig } from './config.js';
import type { DownloadConfig } from './config.js';

const packageFor = { 'jira-cloud': 'contextory-jira', github: 'contextory-github' } as const;

interface ConnectorModule {
  readonly connectorApiVersion: 1;
  readonly providerId: keyof typeof packageFor;
  readonly createSource: (options: ConnectorOptions<ContextoryConfig | GitHubConnectorConfig>) => Promise<SyncSource>;
}

/** Resolve only first-party package names, never a module or file path from config. */
async function loadConnector(name: keyof typeof packageFor): Promise<ConnectorModule> {
  const packageName = packageFor[name];
  let entry: string;
  try { entry = import.meta.resolve(packageName); }
  catch { throw new ConfigError(`Install the ${packageName} connector next to Contextory to use this provider.`); }
  let module: Partial<ConnectorModule>;
  try { module = await import(entry) as Partial<ConnectorModule>; }
  catch { throw new ConfigError(`Unable to load ${packageName}. Check that the connector and Contextory versions match.`); }
  if (module.connectorApiVersion !== 1 || module.providerId !== name || typeof module.createSource !== 'function') {
    throw new ConfigError(`Incompatible ${packageName}. Contextory requires connector API version 1.`);
  }
  return module as ConnectorModule;
}

export async function createDownloadSource(config: DownloadConfig, dependencies: {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
} = {}, signal?: AbortSignal): Promise<SyncSource> {
  const validated = validateDownloadConfig(config);
  const provider = validated.provider;
  if (provider.name === 'storyboard-fixture') return new FixtureSyncSource(downloadAdapterConfig(validated));
  const connector = await loadConnector(provider.name);
  const connectorConfig = provider.name === 'github' ? {
    instance: provider.instance, repository: provider.scope.value,
    ...(provider.credentialReference === undefined ? {} : { credentialReference: provider.credentialReference }),
  } : downloadAdapterConfig(validated);
  const source = await connector.createSource({ config: connectorConfig, environment: dependencies.environment ?? process.env,
    fetch: dependencies.fetch ?? globalThis.fetch, ...(signal === undefined ? {} : { signal }) });
  if (source.id !== provider.name || source.instance !== provider.instance ||
    typeof source.discover !== 'function' || typeof source.read !== 'function') throw new ConfigError('Connector returned an incompatible source.');
  return source;
}
