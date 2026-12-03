import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { ConfigError, createConfig, DEFAULT_CONFIG_FILE, pathsOverlap, validateRelativePath } from '../config/index.js';
import type { ContextoryConfig } from '../config/index.js';
import { assertSafePath } from '../config/files.js';
import { assertConfigSchema, SchemaValidationError } from '../schema/validation.js';

export interface DownloadConfig {
  readonly schemaVersion: 2;
  readonly provider: {
    readonly name: 'jira-cloud' | 'storyboard-fixture' | 'github';
    readonly instance: string;
    readonly siteUrl?: string;
    readonly scope: { readonly kind: 'project' | 'jql' | 'repository'; readonly value: string };
    readonly credentialReference?: string;
    readonly acceptanceCriteriaField?: string;
  };
  readonly downloadDirectory: string;
  readonly limits: { readonly pageSize: number; readonly maxTickets: number; readonly maxDurationSeconds: number };
}
const padded = (value: string): boolean => value.trim() !== value;
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(key => !keys.includes(key))) throw new ConfigError('Download configuration contains unsupported fields. Credentials must stay in the environment.');
  return value as Record<string, unknown>;
}
/** Reuse connector validation internally; downloading does not create conversion output. */
export function downloadAdapterConfig(config: DownloadConfig): ContextoryConfig {
  const p = config.provider;
  if (p.name === 'github') throw new ConfigError('GitHub uses its own connector configuration.');
  return createConfig({ connector: p.name, instance: p.instance,
    ...(p.siteUrl === undefined ? {} : { siteUrl: p.siteUrl }),
    ...(p.scope.kind === 'project' ? { project: p.scope.value } : { jql: p.scope.value }),
    ...(p.credentialReference === undefined ? {} : { credentialReference: p.credentialReference }),
    ...(p.acceptanceCriteriaField === undefined ? {} : { acceptanceCriteriaField: p.acceptanceCriteriaField }),
    output: config.downloadDirectory, batchSize: config.limits.pageSize, maxTickets: config.limits.maxTickets,
    maxDurationSeconds: config.limits.maxDurationSeconds });
}
export function validateDownloadConfig(input: unknown): DownloadConfig {
  try { assertConfigSchema(input); }
  catch (error) {
    if (error instanceof SchemaValidationError) throw new ConfigError(error.message);
    throw error;
  }
  const value = object(input, ['schemaVersion', 'provider', 'downloadDirectory', 'limits']);
  if (value.schemaVersion !== 2) throw new ConfigError('Download configuration requires schemaVersion 2.');
  const provider = object(value.provider, ['name', 'instance', 'siteUrl', 'scope', 'credentialReference', 'acceptanceCriteriaField']);
  const scope = object(provider.scope, ['kind', 'value']);
  if (scope.kind !== 'project' && scope.kind !== 'jql' && scope.kind !== 'repository') throw new ConfigError('Choose a project or JQL provider scope.');
  if (typeof scope.value !== 'string' || !scope.value) throw new ConfigError('A provider scope value is required.');
  let downloadDirectory: string;
  try { downloadDirectory = validateRelativePath(value.downloadDirectory); }
  catch { throw new ConfigError('downloadDirectory is required and must be a safe project-relative directory outside Git and private runtime data.'); }
  if (typeof provider.instance !== 'string' || !provider.instance) throw new ConfigError('A stable provider instance is required.');
  for (const key of ['siteUrl', 'credentialReference', 'acceptanceCriteriaField'] as const) {
    if (provider[key] !== undefined && typeof provider[key] !== 'string') throw new ConfigError('Provider fields must be text.');
  }
  const limits = value.limits === undefined ? {} : object(value.limits, ['pageSize', 'maxTickets', 'maxDurationSeconds']);
  for (const key of ['pageSize', 'maxTickets', 'maxDurationSeconds'] as const) {
    if (limits[key] !== undefined && typeof limits[key] !== 'number') throw new ConfigError('Download limits must be positive integers.');
  }
  const config = { schemaVersion: 2, provider: { ...provider, scope: { ...scope } }, downloadDirectory,
    limits: { pageSize: limits.pageSize ?? 50, maxTickets: limits.maxTickets ?? 10_000_000, maxDurationSeconds: limits.maxDurationSeconds ?? 604800 } } as DownloadConfig;
  if (config.provider.name === 'github') {
    if (padded(config.provider.instance)) throw new ConfigError('GitHub instance must be a nonblank identifier without surrounding whitespace.');
  } else downloadAdapterConfig(config);
  return config;
}
/** Read safely and bounded; validation never writes or falls back on invalid input. */
export function readDownloadConfigInput(configPath = DEFAULT_CONFIG_FILE, cwd = process.cwd()): { value: unknown; root: string } {
  try {
    if (!configPath || /[\u0000-\u001f\u007f]/u.test(configPath)) throw new ConfigError('Choose a safe JSON configuration path.');
    const path = resolve(realpathSync(cwd), configPath);
    if (!basename(path).endsWith('.json') || path.split(sep).some(part => ['.git', '.contextory'].includes(part.toLowerCase()))) throw new ConfigError('Choose a JSON configuration file outside private runtime data.');
    assertSafePath(path, 'file');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw new ConfigError('Configuration must be a regular single-link JSON file smaller than 1 MiB.');
      let value: unknown;
      try { value = JSON.parse(readFileSync(fd, 'utf8')); } catch { throw new ConfigError('Configuration is not valid JSON. No values were displayed.'); }
      return { value, root: dirname(path) };
    } finally { closeSync(fd); }
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('Unable to read configuration safely. Check the configuration path and local permissions.');
  }
}
export function loadDownloadConfig(configPath = DEFAULT_CONFIG_FILE, cwd = process.cwd()): { config: DownloadConfig; root: string } {
  const { value, root } = readDownloadConfigInput(configPath, cwd);
  const config = validateDownloadConfig(value);
  if (pathsOverlap(config.downloadDirectory, basename(configPath))) throw new ConfigError('Configuration collides with the download directory.');
  assertSafePath(resolve(root, config.downloadDirectory), 'directory');
  return { config, root };
}
/** Credential labels and operational limits do not alter source identity or exported content. */
export function downloadBinding(config: DownloadConfig): string {
  const validated = validateDownloadConfig(config);
  const p = validated.provider;
  return createHash('sha256').update(JSON.stringify({ schemaVersion: 2, name: p.name, instance: p.instance,
    siteUrl: p.siteUrl === undefined ? null : new URL(p.siteUrl).origin, scope: { kind: p.scope.kind, value: p.scope.value },
    acceptanceCriteriaField: p.acceptanceCriteriaField ?? null, downloadDirectory: validated.downloadDirectory })).digest('hex');
}
