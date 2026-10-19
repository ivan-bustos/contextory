import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { ConfigError, pathsOverlap, validateConfig, validateRelativePath } from './schema.js';
import type { ContextoryConfig } from './schema.js';

export const DEFAULT_CONFIG_FILE = 'contextory.config.json';
const MAX_CONFIG_BYTES = 1024 * 1024;
const RUNTIME_IGNORE = '*\n';
const GENERATED_README = '# Generated knowledge\n\nReserved for Contextory-generated source knowledge. No source data has been retrieved.\nKeep hand-written material in the separate notes directory.\n';
const NOTES_README = '# Human notes\n\nThis directory is for human-authored notes and decisions. Contextory initialization\nnever replaces these files, including on a repeated initialization.\n';
function error(message: string): never { throw new ConfigError(message); }
function stat(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    error('Unable to inspect a configuration path. Check local access permissions.');
  }
}
/** Refuse symlinks in every existing component, including a symlinked configuration root. */
export function assertSafePath(path: string, leaf: 'file' | 'directory'): void {
  const full = resolve(path); const root = parse(full).root;
  const parts = relative(root, full).split(sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!);
    const info = stat(current);
    if (info === undefined) continue;
    if (info.isSymbolicLink()) error('Symbolic links are not allowed in configuration or managed paths. Use a real directory.');
    const expected = i === parts.length - 1 ? leaf : 'directory';
    if (expected === 'directory' ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) error('A configuration path collides with an incompatible or multiply linked filesystem entry.');
  }
}
function configLocation(configPath: string, cwd: string): { path: string; root: string } {
  if (!configPath || /[\u0000-\u001f\u007f]/u.test(configPath)) error('Configuration path must be a nonempty file path.');
  // Default cwd may contain an OS alias such as macOS /var; canonicalize that trusted base.
  const base = realpathSync(cwd);
  const path = isAbsolute(configPath) ? resolve(configPath) : resolve(base, configPath);
  if (path.split(sep).some(part => ['.git', '.contextory'].includes(part.toLowerCase()))) error('Configuration cannot be placed inside Git metadata or private runtime data.');
  assertSafePath(path, 'file');
  const root = dirname(path);
  if (!stat(root)?.isDirectory()) error('The configuration parent directory must already exist. Create or select the intended repository first.');
  if (['.gitignore', '.contextory-init.lock'].includes(basename(path).toLowerCase()) || !basename(path).endsWith('.json')) error('Configuration must use a separate .json file.');
  validateRelativePath(basename(path));
  return { path, root };
}
function verifyLayout(config: ContextoryConfig, root: string, configPath: string): void {
  const configName = basename(configPath);
  const directories = [config.output.generated, config.output.notes, config.runtime.directory];
  if (directories.some(directory => pathsOverlap(directory, configName))) error('The configuration file collides with a managed directory.');
  for (const directory of directories) assertSafePath(join(root, directory), 'directory');
  assertSafePath(join(root, config.runtime.directory, 'state'), 'directory');
  assertSafePath(join(root, '.contextory-init.lock'), 'file');
}
function readConfigFile(path: string): ContextoryConfig {
  assertSafePath(path, 'file');
  let descriptor: number;
  try { descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch { return error('Unable to read the configuration file. Check the explicit path and local permissions.'); }
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_CONFIG_BYTES) error('Configuration must be a regular, single-link JSON file smaller than 1 MiB.');
    let value: unknown;
    try { value = JSON.parse(readFileSync(descriptor, 'utf8')); }
    catch { return error('Configuration is not valid JSON. No values or parser excerpts are displayed.'); }
    return validateConfig(value);
  } finally { closeSync(descriptor); }
}
export function loadConfig(configPath = DEFAULT_CONFIG_FILE, cwd = process.cwd()): ContextoryConfig {
  try {
    const location = configLocation(configPath, cwd);
    const config = readConfigFile(location.path);
    verifyLayout(config, location.root, location.path);
    return config;
  } catch (cause) {
    if (cause instanceof ConfigError) throw cause;
    throw new ConfigError('Unable to read configuration safely. No input values were displayed.');
  }
}

export interface InitResult { readonly state: 'created' | 'unchanged'; readonly config: ContextoryConfig }
/** Single-writer, no-clobber initialization; does not read credentials, retrieve data, or run Git. */
export function initialize(input: ContextoryConfig, configPath = DEFAULT_CONFIG_FILE, cwd = process.cwd()): InitResult {
  const config = validateConfig(input);
  let lock: number | undefined; let lockPath: string | undefined;
  const files: Array<{ path: string; inode: number; device: number }> = [];
  const directories: string[] = [];
  let committed = false;
  const createFile = (path: string, content: string) => {
    assertSafePath(path, 'file');
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const info = fstatSync(fd); files.push({ path, inode: info.ino, device: info.dev });
      writeFileSync(fd, content, 'utf8'); fsyncSync(fd);
    } finally { closeSync(fd); }
  };
  const createDirectory = (path: string, privateDirectory = false) => {
    const missing: string[] = [];
    for (let current = path; !stat(current); current = dirname(current)) missing.unshift(current);
    for (const entry of missing) {
      assertSafePath(entry, 'directory'); mkdirSync(entry, { mode: privateDirectory ? 0o700 : 0o755 }); directories.push(entry);
    }
  };
  try {
    const location = configLocation(configPath, cwd);
    verifyLayout(config, location.root, location.path);
    lockPath = join(location.root, '.contextory-init.lock');
    try { lock = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600); }
    catch { error('Initialization is locked or the lock path is unavailable. Check for another initializer; inspect a stale lock manually before removing it.'); }
    verifyLayout(config, location.root, location.path);
    const targets = [config.output.generated, config.output.notes, config.runtime.directory].map(path => join(location.root, path));
    if (stat(location.path)) {
      const existing = readConfigFile(location.path);
      if (JSON.stringify(existing) !== JSON.stringify(config)) error('An existing configuration differs. Initialization never overwrites it; review or use a different explicit config path.');
      if (targets.some(path => !stat(path)?.isDirectory())) error('Existing configuration has an incomplete layout. Review or restore the missing directories; nothing was reset.');
      const ignore = join(location.root, config.runtime.directory, '.gitignore');
      assertSafePath(ignore, 'file');
      if (!stat(ignore) || readFileSync(ignore, 'utf8') !== RUNTIME_IGNORE) error('Private runtime ignore protection is missing or changed. Review it before continuing; nothing was overwritten.');
      committed = true;
      return { state: 'unchanged', config: existing };
    }
    if (targets.some(path => stat(path) !== undefined)) error('A managed directory already exists without this configuration. Initialization will not adopt or overwrite existing files.');
    // All expected conflicts are checked before creating directories or writing content.
    for (const target of targets) createDirectory(target, target === targets[2]);
    createDirectory(join(location.root, config.runtime.directory, 'state'), true);
    createFile(join(location.root, config.output.generated, 'README.md'), GENERATED_README);
    createFile(join(location.root, config.output.notes, 'README.md'), NOTES_README);
    createFile(join(location.root, config.runtime.directory, '.gitignore'), RUNTIME_IGNORE);
    // Commit marker is written last. A partial/invalid file after a process crash fails closed.
    createFile(location.path, `${JSON.stringify(config, null, 2)}\n`);
    committed = true;
    return { state: 'created', config };
  } catch (cause) {
    if (cause instanceof ConfigError) throw cause;
    throw new ConfigError('Initialization could not finish safely. Existing files were not overwritten; inspect the layout before retrying.');
  } finally {
    if (!committed) {
      // Only remove entries created by this call; preserve concurrent or unrelated material.
      for (const file of files.reverse()) {
        try { const info = lstatSync(file.path); if (!info.isSymbolicLink() && info.ino === file.inode && info.dev === file.device) unlinkSync(file.path); } catch { /* Recovery is deliberately non-destructive. */ }
      }
      for (const directory of directories.reverse()) { try { if (readdirSync(directory).length === 0) rmdirSync(directory); } catch { /* Preserve nonempty directories. */ } }
    }
    if (lock !== undefined) {
      try {
        const held = fstatSync(lock); const current = lstatSync(lockPath!);
        if (!current.isSymbolicLink() && held.ino === current.ino && held.dev === current.dev) unlinkSync(lockPath!);
      } catch { /* Never remove an uncertain or replaced lock; a later init will fail closed. */ } finally { closeSync(lock); }
    }
  }
}

/** Replace only authentication, under the initialization lock, with no secret resolution. */
export function setCredentialReference(reference: string, configPath = DEFAULT_CONFIG_FILE, cwd = process.cwd()): ContextoryConfig {
  let lock: number | undefined; let temporary: string | undefined; let temporaryInfo: Stats | undefined; let lockPath: string | undefined;
  try {
    const location = configLocation(configPath, cwd);
    lockPath = join(location.root, '.contextory-init.lock');
    try { lock = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600); }
    catch { error('Configuration is locked. Check for another initializer or configuration update before retrying.'); }
    const existing = loadConfig(configPath, cwd);
    if (existing.source.connector !== 'jira-cloud') error('Credential references apply only to Jira configurations.');
    const config = validateConfig({ ...existing, authentication: { method: 'api-token', state: 'external-reference', credentialReference: reference } });
    const original = readFileSync(location.path, 'utf8');
    if (JSON.stringify(validateConfig(JSON.parse(original))) !== JSON.stringify(existing)) error('Configuration changed during the update; retry after reviewing it.');
    const before = lstatSync(location.path);
    const candidate = join(location.root, `.contextory-config-${process.pid}-${Date.now()}.tmp`);
    const fd = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    temporary = candidate; temporaryInfo = fstatSync(fd);
    try { writeFileSync(fd, `${JSON.stringify(config, null, 2)}\n`, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
    assertSafePath(location.path, 'file');
    const current = lstatSync(location.path);
    if (before.ino !== current.ino || before.dev !== current.dev || readFileSync(location.path, 'utf8') !== original) error('Configuration changed during the update; retry after reviewing it.');
    const staged = lstatSync(temporary);
    if (staged.isSymbolicLink() || staged.ino !== temporaryInfo.ino || staged.dev !== temporaryInfo.dev) error('Configuration update staging changed unexpectedly; no configuration was replaced.');
    renameSync(temporary, location.path); temporary = undefined;
    return config;
  } catch (cause) {
    if (cause instanceof ConfigError) throw cause;
    throw new ConfigError('Unable to update the credential reference safely. Review configuration and local permissions before retrying.');
  } finally {
    if (temporary !== undefined && temporaryInfo !== undefined) {
      try { const current = lstatSync(temporary); if (!current.isSymbolicLink() && current.ino === temporaryInfo.ino && current.dev === temporaryInfo.dev) unlinkSync(temporary); } catch { /* Preserve uncertain paths. */ }
    }
    if (lock !== undefined) {
      try {
        const held = fstatSync(lock); const current = lstatSync(lockPath!);
        if (!current.isSymbolicLink() && held.ino === current.ino && held.dev === current.dev) unlinkSync(lockPath!);
      } catch { /* Never remove an uncertain lock. */ } finally { closeSync(lock); }
    }
  }
}
