/** Versioned, credential-free configuration with the local Jira API-token method. */
export type SourceConfig = {
  readonly connector: 'jira-cloud';
  /** Stable Jira cloud ID, separate from the site's mutable URL. */
  readonly instance: string;
  readonly siteUrl: string;
  readonly scope: { readonly kind: 'project' | 'jql'; readonly value: string };
} | {
  readonly connector: 'storyboard-fixture';
  readonly instance: string;
  readonly scope: { readonly kind: 'project'; readonly value: string };
};
export type AuthenticationConfig =
  /** No custom reference; sync uses the default environment variables, not a verified session. */
  | { readonly method: 'api-token'; readonly state: 'pending' }
  | { readonly state: 'not-required' }
  | { readonly method: 'api-token'; readonly state: 'external-reference'; readonly credentialReference: string };
export interface ContextoryConfig {
  readonly schemaVersion: 1;
  readonly source: SourceConfig;
  readonly authentication: AuthenticationConfig;
  readonly output: {
    readonly mode: 'code-repository' | 'knowledge-repository';
    readonly generated: string;
    readonly notes: string;
  };
  readonly runtime: { readonly directory: '.contextory' };
  readonly limits: {
    readonly batchSize: number;
    readonly repetitions: number;
    readonly maxTickets: number;
    readonly maxDurationSeconds: number;
  };
  readonly attachments: 'links-only';
  readonly fields: { readonly acceptanceCriteria?: string };
}

export class ConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'ConfigError'; }
}
export const DEFAULT_JIRA_CREDENTIAL_REFERENCE = 'env:CONTEXTORY_JIRA';
/** Select a label only, without reading credentials or changing configuration. */
export function jiraCredentialReference(authentication: AuthenticationConfig): string {
  if (authentication.state === 'not-required') throw new ConfigError('Jira credential references require API-token authentication.');
  return authentication.state === 'external-reference' ? authentication.credentialReference : DEFAULT_JIRA_CREDENTIAL_REFERENCE;
}
function fail(message: string): never { throw new ConfigError(message); }
function record(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) fail(`${label} must be an object.`);
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some(key => !allowed.includes(key))) fail(`${label} contains unsupported fields. Credentials and arbitrary metadata are not accepted.`);
  return result;
}
function string(value: unknown, label: string, max = 4096, multiline = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u).test(value)) fail(`${label} must be nonempty text without control characters.`);
  return value;
}
function integer(value: unknown, label: string, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) fail(`${label} must be a positive integer within the documented limit.`);
  return value;
}
/** Portable paths are relative to the configuration file, never to a later caller's cwd. */
export function validateRelativePath(value: unknown): string {
  const path = string(value, 'Output path', 1024);
  if (path.includes('\\') || path.startsWith('/') || path.split('/').some(part =>
    !part || part === '.' || part === '..' || /[<>:"|?*]/u.test(part) || /[. ]$/u.test(part) ||
    /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(part) ||
    ['.git', '.contextory', '.contextory-init.lock'].includes(part.toLowerCase()))) fail('Output paths must be safe portable relative directories outside Git and private runtime data.');
  return path;
}
export function pathsOverlap(left: string, right: string): boolean {
  const a = left.toLowerCase(); const b = right.toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}
export function validateConfig(value: unknown): ContextoryConfig {
  const root = record(value, ['schemaVersion', 'source', 'authentication', 'output', 'runtime', 'limits', 'attachments', 'fields'], 'Configuration');
  if (root.schemaVersion !== 1) fail('Unsupported configuration schema version; no migration or reset was performed.');
  const source = record(root.source, ['connector', 'instance', 'siteUrl', 'scope'], 'Source');
  const instance = string(source.instance, 'Source instance', 255);
  if (instance !== instance.trim()) fail('Source instance must not contain leading or trailing whitespace.');
  const scope = record(source.scope, ['kind', 'value'], 'Source scope');
  const scopeValue = string(scope.value, 'Source scope', 32768, scope.kind === 'jql');
  let validatedSource: SourceConfig;
  if (source.connector === 'jira-cloud') {
    if (scope.kind !== 'project' && scope.kind !== 'jql') fail('Jira requires exactly one project or JQL scope.');
    if (scope.kind === 'project' && !/^[A-Za-z][A-Za-z0-9_]*$/u.test(scopeValue)) fail('Jira project scope must be a project key; use explicit JQL for other selectors.');
    const siteUrl = string(source.siteUrl, 'Jira site URL', 2048);
    try {
      const parsed = new URL(siteUrl);
      if (parsed.protocol !== 'https:' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/u.test(parsed.hostname) || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash || !['', '/'].includes(parsed.pathname) || siteUrl !== siteUrl.trim() || /[?#\\]/u.test(siteUrl)) throw new Error();
    } catch { fail('Jira site URL must be an HTTPS tenant.atlassian.net origin without credentials, a query, or a fragment.'); }
    validatedSource = { connector: 'jira-cloud', instance, siteUrl, scope: { kind: scope.kind, value: scopeValue } };
  } else if (source.connector === 'storyboard-fixture') {
    if (source.siteUrl !== undefined || scope.kind !== 'project') fail('The synthetic fixture accepts a project scope and no Jira URL or JQL.');
    validatedSource = { connector: 'storyboard-fixture', instance, scope: { kind: 'project', value: scopeValue } };
  } else fail('Unsupported connector. Choose jira-cloud or storyboard-fixture.');
  const auth = record(root.authentication, ['method', 'state', 'credentialReference'], 'Authentication');
  let authentication: AuthenticationConfig;
  if (validatedSource.connector === 'storyboard-fixture') {
    if (auth.state !== 'not-required' || auth.method !== undefined || auth.credentialReference !== undefined) fail('The synthetic fixture requires not-required authentication without a method or credential reference.');
    authentication = { state: 'not-required' };
  } else {
    // Old OAuth references must never become token references. Reading is non-mutating.
    const legacy = auth.method === undefined || auth.method === 'oauth2-3lo';
    if (!legacy && auth.method !== 'api-token') fail('Jira authentication method must be api-token. Credentials are managed externally.');
    if (auth.state === 'external-reference') {
      const reference = string(auth.credentialReference, 'Credential reference', 128);
      if (legacy) {
        if (!/^ref:[A-Za-z][A-Za-z0-9._-]{0,63}$/u.test(reference)) fail('Legacy credential reference is invalid; no migration was performed.');
        authentication = { method: 'api-token', state: 'pending' };
      } else {
        if (!/^env:[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(reference)) fail('Credential reference must be env:NAME, selecting NAME_EMAIL and NAME_API_TOKEN environment variables; never supply a credential value.');
        authentication = { method: 'api-token', state: 'external-reference', credentialReference: reference };
      }
    } else if (auth.state === 'pending') {
      if (auth.credentialReference !== undefined) fail('Pending authentication does not accept a credential reference.');
      authentication = { method: 'api-token', state: 'pending' };
    } else fail('Jira API-token setup must be pending or reference externally managed material.');
  }
  const output = record(root.output, ['mode', 'generated', 'notes'], 'Output');
  if (output.mode !== 'code-repository' && output.mode !== 'knowledge-repository') fail('Output mode must be code-repository or knowledge-repository.');
  const generated = validateRelativePath(output.generated); const notes = validateRelativePath(output.notes);
  if (pathsOverlap(generated, notes)) fail('Generated output and human notes must use separate, nonoverlapping directories.');
  const runtime = record(root.runtime, ['directory'], 'Runtime');
  if (runtime.directory !== '.contextory') fail('Private runtime data must remain in .contextory beside the configuration file.');
  const limits = record(root.limits, ['batchSize', 'repetitions', 'maxTickets', 'maxDurationSeconds'], 'Limits');
  if (root.attachments !== 'links-only') fail('Only attachment links and metadata are supported.');
  const fields = record(root.fields, ['acceptanceCriteria'], 'Field mapping');
  const acceptanceCriteria = fields.acceptanceCriteria === undefined ? undefined : string(fields.acceptanceCriteria, 'Acceptance-criteria source field ID', 255);
  if (validatedSource.connector === 'jira-cloud' && acceptanceCriteria !== undefined && !/^customfield_\d+$/u.test(acceptanceCriteria)) fail('Jira acceptance criteria require an explicit customfield_ numeric source field ID.');
  return {
    schemaVersion: 1, source: validatedSource, authentication,
    output: { mode: output.mode, generated, notes }, runtime: { directory: '.contextory' },
    limits: { batchSize: integer(limits.batchSize, 'Batch size', 100), repetitions: integer(limits.repetitions, 'Repetitions', 10000), maxTickets: integer(limits.maxTickets, 'Ticket limit', 10000000), maxDurationSeconds: integer(limits.maxDurationSeconds, 'Duration limit', 604800) },
    attachments: 'links-only', fields: acceptanceCriteria === undefined ? {} : { acceptanceCriteria },
  };
}

export interface InitOptions {
  readonly connector: string;
  readonly instance?: string;
  readonly siteUrl?: string;
  readonly project?: string;
  readonly jql?: string;
  /** Must be explicit; the CLI can explicitly confirm the documented default. */
  readonly output: string;
  readonly outputMode?: string;
  readonly credentialReference?: string;
  readonly acceptanceCriteriaField?: string;
  readonly batchSize?: number;
  readonly repetitions?: number;
  readonly maxTickets?: number;
  readonly maxDurationSeconds?: number;
}
export function createConfig(options: InitOptions): ContextoryConfig {
  if (options.project !== undefined && options.jql !== undefined) fail('Choose a project or JQL, not both; scope is never combined or rewritten.');
  if (options.project === undefined && options.jql === undefined && options.connector !== 'storyboard-fixture') fail('An explicit project or JQL scope is required.');
  const output = validateRelativePath(options.output);
  return validateConfig({
    schemaVersion: 1,
    source: {
      connector: options.connector, instance: options.instance ?? (options.connector === 'storyboard-fixture' ? 'synthetic-team' : undefined),
      ...(options.siteUrl === undefined ? {} : { siteUrl: options.siteUrl }),
      scope: { kind: options.jql === undefined ? 'project' : 'jql', value: options.jql ?? options.project ?? 'demo' },
    },
    authentication: options.credentialReference !== undefined ? { method: 'api-token', state: 'external-reference', credentialReference: options.credentialReference }
      : options.connector === 'storyboard-fixture' ? { state: 'not-required' } : { method: 'api-token', state: 'pending' },
    output: { mode: options.outputMode ?? 'code-repository', generated: `${output}/generated`, notes: `${output}/notes` },
    runtime: { directory: '.contextory' },
    limits: { batchSize: options.batchSize ?? 50, repetitions: options.repetitions ?? 1, maxTickets: options.maxTickets ?? 1000, maxDurationSeconds: options.maxDurationSeconds ?? 300 },
    attachments: 'links-only', fields: options.acceptanceCriteriaField === undefined ? {} : { acceptanceCriteria: options.acceptanceCriteriaField },
  });
}

/** Whitelist projection; showValues is explicit local disclosure, and references remain redacted. */
export function inspectConfig(config: ContextoryConfig, options: { readonly showValues?: boolean } = {}): object {
  const value = validateConfig(config);
  const display = (text: string) => options.showValues === true ? text : '[redacted]';
  return {
    schemaVersion: value.schemaVersion,
    source: { connector: value.source.connector, instance: display(value.source.instance), ...(value.source.connector === 'jira-cloud' ? { siteUrl: display(value.source.siteUrl) } : {}), scope: { kind: value.source.scope.kind, value: display(value.source.scope.value) } },
    authentication: { ...(value.authentication.state === 'not-required' ? {} : { method: value.authentication.method }), state: value.authentication.state, ...(value.authentication.state === 'external-reference' ? { credentialReference: '[redacted]' } : {}) },
    output: { mode: value.output.mode, generated: display(value.output.generated), notes: display(value.output.notes) },
    runtime: { directory: '.contextory' }, limits: value.limits, attachments: value.attachments,
    fields: { acceptanceCriteria: value.fields.acceptanceCriteria === undefined ? 'unconfigured' : display(value.fields.acceptanceCriteria) },
    readiness: { configuration: 'valid', liveRetrieval: 'available-via-sync; not checked by configuration commands', authentication: value.authentication.state === 'not-required' ? 'not-required' : value.authentication.state === 'pending' ? 'default-environment-unverified; not resolved by configuration commands' : 'external-reference-unverified; not resolved by configuration commands' },
  };
}
