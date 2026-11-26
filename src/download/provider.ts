import { GitHubIssuesSource } from '../connectors/github/source.js';
import { ConfigError, DEFAULT_JIRA_CREDENTIAL_REFERENCE, jiraCredentialReference } from '../config/index.js';
import { createAuthenticatedJiraConnector } from '../connectors/jira/token-session.js';
import { JiraApiTokenCredential } from '../connectors/jira/token-credential.js';
import { JiraSyncSource } from '../connectors/jira/sync-source.js';
import { FixtureSyncSource } from '../sync/fixture-source.js';
import type { SyncSource } from '../sync/source.js';
import { preserveSyncSourceDiagnostic, sourceFailure } from '../sync/source.js';
import { downloadAdapterConfig, validateDownloadConfig } from './config.js';
import type { DownloadConfig } from './config.js';

export async function createDownloadSource(config: DownloadConfig, dependencies: {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
} = {}, signal?: AbortSignal): Promise<SyncSource> {
  const validated = validateDownloadConfig(config);
  if (validated.provider.name === 'github') {
    const variable = (validated.provider.credentialReference ?? 'env:CONTEXTORY_GITHUB').slice(4) + '_TOKEN';
    const token = (dependencies.environment ?? process.env)[variable];
    if (!token) throw new ConfigError('GitHub credentials are missing. Supply CONTEXTORY_GITHUB_TOKEN or NAME_TOKEN for env:NAME.');
    return GitHubIssuesSource.connect({ instance: validated.provider.instance, repository: validated.provider.scope.value,
      token, fetch: dependencies.fetch ?? globalThis.fetch }, signal);
  }
  const adapter = downloadAdapterConfig(validated);
  if (adapter.source.connector === 'storyboard-fixture') return new FixtureSyncSource(adapter);
  const reference = jiraCredentialReference(adapter.authentication);
  const environment = dependencies.environment ?? process.env;
  const name = reference.slice(4);
  const email = environment[`${name}_EMAIL`]; const apiToken = environment[`${name}_API_TOKEN`];
  if (!email || !apiToken) throw new ConfigError(reference === DEFAULT_JIRA_CREDENTIAL_REFERENCE
    ? 'Jira credentials are missing. Supply CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN through your environment or password manager.'
    : 'Jira credentials are missing. Supply NAME_EMAIL and NAME_API_TOKEN for the configured env:NAME reference. Custom references never fall back to defaults.');
  try {
    const credential = new JiraApiTokenCredential({ email, apiToken });
    const connector = createAuthenticatedJiraConnector(adapter, { resolveCredential: async requested => requested === reference ? credential : undefined, fetch: dependencies.fetch ?? globalThis.fetch });
    const authentication = await connector.authenticate(signal === undefined ? {} : { signal });
    if (authentication.state !== 'authenticated') throw sourceFailure(authentication.diagnostic);
    return new JiraSyncSource(connector);
  } catch (cause) {
    throw preserveSyncSourceDiagnostic(new ConfigError('Jira authentication failed. Check the configured site, instance, credentials and access. No credential values were displayed.'), cause);
  }
}
