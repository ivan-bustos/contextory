import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';
import { validateConfig, validateRelativePath } from '../config/index.js';
import type { ContextoryConfig } from '../config/index.js';
import { assertSourceIdentity, sourceIdentityKey } from '../core/model.js';
import type { SourceIdentity } from '../core/model.js';
import { isTimestamp } from '../core/evidence.js';
import type { KnowledgeBundle } from '../export/okf.js';
import { assertOutputPath, assertSafeOutputContent, OutputError, outputFailure, portablePathKey } from './policy.js';

export interface ExportedRecord {
  readonly identity: SourceIdentity;
  readonly sourceKey?: string;
  readonly sourceUpdatedAt?: string;
  readonly contentHash: string;
  /** Configuration-root-relative path, including output.generated. */
  readonly outputPath: string;
}
export interface OutputLease {
  readonly root: string;
  readonly generated: string;
  assertActive(): void;
  /** Durably invalidates old completion before any generated file is replaced. */
  prepareExport(records: readonly ExportedRecord[]): void;
}
export interface DurableExportReceipt {
  readonly root: string;
  readonly generated: string;
  readonly transactionId: string;
  readonly exportedAt: string;
  readonly outputHash: string;
  readonly records: readonly ExportedRecord[];
}
export type OutputFaultPoint = 'before-stage' | 'after-stage' | 'before-journal' | 'after-journal' | 'before-prepare' | 'after-prepare' | 'before-replace' | 'after-replace' | 'before-manifest' | 'after-manifest' | 'before-cleanup' | 'after-cleanup';
interface BaseOutputWriterOptions {
  readonly root: string;
  readonly lease: OutputLease;
  /** Test-only failure boundary. Exceptions deliberately leave recovery data in place. */
  readonly fault?: (point: OutputFaultPoint, path?: string) => void;
}
/** The converter only needs output paths; it has no source adapter configuration. */
type OutputLayout = Pick<ContextoryConfig['output'], 'generated' | 'notes'>;
export type OutputWriterOptions = BaseOutputWriterOptions & (
  | { readonly config: ContextoryConfig; readonly namespace?: never }
  | { readonly layout: OutputLayout; readonly namespace: 'conversion-v1' }
);
export interface OutputWriteOptions {
  readonly records: readonly ExportedRecord[];
  readonly exportedAt: string;
  readonly transactionId?: string;
}
export interface OutputResult {
  readonly status: 'written' | 'unchanged' | 'conflict';
  readonly receipt?: DurableExportReceipt;
  /** Safe generated-relative paths. Existing user content is never overwritten. */
  readonly conflicts: readonly string[];
}
/** Read-only, manifest-validated inventory. Paths are configuration-root-relative; file content is never returned. */
export interface OutputInventory {
  readonly state: 'untracked' | 'verified' | 'conflict' | 'in-progress';
  readonly files: readonly {
    readonly outputPath: string;
    readonly expectedHash: string;
    readonly actualHash: string | null;
    readonly status: 'verified' | 'missing' | 'modified';
  }[];
}
interface Manifest { schemaVersion: 1; generated: string; outputHash: string; files: Record<string, string> }
interface Change { path: string; before: string | null; after: string | null; stage: string | null }
interface Journal {
  schemaVersion: 1; generated: string; transactionId: string; exportedAt: string;
  records: ExportedRecord[]; manifest: Manifest; changes: Change[];
}
const brandedReceipts = new WeakSet<object>();
const HASH = /^[0-9a-f]{64}$/u;
const MAX_CONTROL_BYTES = 32 * 1024 * 1024;
const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const bundleDigest = (files: Record<string, string>): string => digest(JSON.stringify(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const keys = (value: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(value).every(key => allowed.includes(key));
function stat(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
/** Inspects all existing ancestors and portability aliases; never resolves through a link. */
function safePath(path: string, kind: 'file' | 'directory'): void {
  const full = resolve(path); const root = parse(full).root; let current = root;
  const parts = relative(root, full).split(sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (stat(current)?.isDirectory()) {
      const aliases = readdirSync(current).filter(name => portablePathKey(name) === portablePathKey(part));
      if (aliases.some(name => name !== part)) outputFailure('path-collision', 'An output path collides with an existing case or Unicode variant.');
    }
    current = join(current, part);
    const info = stat(current); if (!info) continue;
    if (info.isSymbolicLink()) outputFailure('unsafe-path', 'Symbolic links are forbidden in output and runtime paths.');
    const expected = i === parts.length - 1 ? kind : 'directory';
    if (expected === 'directory' ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)
      outputFailure('path-collision', 'An output path is not a regular single-link file or real directory.');
  }
}
function syncDirectory(path: string): void {
  safePath(path, 'directory');
  let fd: number | undefined;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0)); fsyncSync(fd); }
  catch (error) {
    // Windows does not expose portable directory fsync. Rename is atomic, but power-loss
    // durability on Windows depends on the filesystem; process-crash recovery still applies.
    if (process.platform !== 'win32' || !['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}
function makeDirectory(path: string): void {
  safePath(path, 'directory');
  const missing: string[] = [];
  for (let current = path; !stat(current); current = dirname(current)) missing.unshift(current);
  for (const current of missing) { safePath(current, 'directory'); mkdirSync(current, { mode: 0o700 }); syncDirectory(dirname(current)); }
}
function read(path: string, limit?: number): string | undefined {
  safePath(path, 'file'); if (!stat(path)) return undefined;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || (limit !== undefined && info.size > limit)) outputFailure('invalid-state', 'Output recovery metadata is not a bounded regular single-link file.');
    const content = readFileSync(fd, 'utf8');
    const after = lstatSync(path);
    if (after.isSymbolicLink() || after.ino !== info.ino || after.dev !== info.dev || after.size !== info.size) outputFailure('concurrent-change', 'Output changed while it was being inspected.');
    return content;
  } finally { closeSync(fd); }
}
function currentHash(path: string): string | null { const content = read(path); return content === undefined ? null : digest(content); }
function createFile(path: string, text: string): void {
  safePath(path, 'file');
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { writeFileSync(fd, text, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory(dirname(path));
}
function atomicFile(path: string, text: string): void {
  safePath(path, 'file');
  const temporary = join(dirname(path), `temporary-${randomUUID()}.json`);
  let inode: number | undefined;
  try {
    createFile(temporary, text); inode = lstatSync(temporary).ino;
    safePath(path, 'file'); safePath(temporary, 'file'); renameSync(temporary, path); syncDirectory(dirname(path));
  } finally {
    const info = stat(temporary);
    if (info && !info.isSymbolicLink() && info.ino === inode && info.nlink === 1) { unlinkSync(temporary); syncDirectory(dirname(path)); }
  }
}
function json(path: string): unknown {
  const text = read(path, MAX_CONTROL_BYTES); if (text === undefined) return undefined;
  try { return JSON.parse(text); } catch { return outputFailure('invalid-state', 'Output recovery metadata is corrupt. Nothing was reset; restore or inspect the private runtime data.'); }
}
function validatePaths(paths: readonly string[]): void {
  const seen = new Set<string>();
  for (const path of paths) {
    assertOutputPath(path); const key = portablePathKey(path);
    if (seen.has(key)) outputFailure('path-collision', 'Output filenames collide after case or Unicode normalization.');
    seen.add(key);
  }
  for (const path of seen) {
    let prefix = '';
    for (const part of path.split('/').slice(0, -1)) { prefix = prefix ? `${prefix}/${part}` : part; if (seen.has(prefix)) outputFailure('path-collision', 'Output contains a file/directory collision.'); }
  }
}
function manifest(value: unknown, generated: string): Manifest {
  if (!object(value) || !keys(value, ['schemaVersion', 'generated', 'outputHash', 'files']) || value.schemaVersion !== 1 || value.generated !== generated || !object(value.files)
    || typeof value.outputHash !== 'string' || !HASH.test(value.outputHash) || Object.values(value.files).some(hash => typeof hash !== 'string' || !HASH.test(hash)))
    outputFailure('invalid-state', 'Output manifest is incompatible or corrupt; it was not reset.');
  validatePaths(Object.keys(value.files));
  if (bundleDigest(value.files as Record<string, string>) !== value.outputHash) outputFailure('invalid-state', 'Output manifest checksum is invalid; it was not reset.');
  return value as unknown as Manifest;
}
function records(value: unknown, generated: string, files: Record<string, string>): ExportedRecord[] {
  if (!Array.isArray(value)) outputFailure('invalid-records', 'Output receipts require a record list.');
  const identities = new Set<string>(); const paths = new Set<string>();
  return value.map(item => {
    if (!object(item) || !keys(item, ['identity', 'sourceKey', 'sourceUpdatedAt', 'contentHash', 'outputPath']) || typeof item.contentHash !== 'string' || !HASH.test(item.contentHash)
      || typeof item.outputPath !== 'string' || !item.outputPath.startsWith(`${generated}/`)
      || (item.sourceKey !== undefined && (typeof item.sourceKey !== 'string' || !item.sourceKey.trim() || /[\u0000-\u001f\u007f]/u.test(item.sourceKey)))
      || (item.sourceUpdatedAt !== undefined && !isTimestamp(item.sourceUpdatedAt))) outputFailure('invalid-records', 'Output receipt records require valid identity, source revision/hash and generated output paths.');
    try { assertSourceIdentity(item.identity); } catch { outputFailure('invalid-records', 'Output receipt contains an invalid source identity.'); }
    const key = sourceIdentityKey(item.identity); const path = item.outputPath.slice(generated.length + 1);
    assertOutputPath(path);
    if (!Object.hasOwn(files, path) || identities.has(key) || paths.has(path)) outputFailure('invalid-records', 'Every exported record must have one distinct existing bundle path and source identity.');
    identities.add(key); paths.add(path);
    return { identity: { ...item.identity }, contentHash: item.contentHash, outputPath: item.outputPath,
      ...(item.sourceKey === undefined ? {} : { sourceKey: item.sourceKey as string }), ...(item.sourceUpdatedAt === undefined ? {} : { sourceUpdatedAt: item.sourceUpdatedAt as string }) };
  });
}
function journal(value: unknown, generated: string): Journal {
  if (!object(value) || !keys(value, ['schemaVersion', 'generated', 'transactionId', 'exportedAt', 'records', 'manifest', 'changes']) || value.schemaVersion !== 1 || value.generated !== generated
    || typeof value.transactionId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/u.test(value.transactionId) || !isTimestamp(value.exportedAt) || !Array.isArray(value.changes)) outputFailure('invalid-state', 'Output transaction is incompatible or corrupt; it was not reset.');
  const next = manifest(value.manifest, generated); const list = records(value.records, generated, next.files); const paths: string[] = [];
  for (const change of value.changes) {
    if (!object(change) || !keys(change, ['path', 'before', 'after', 'stage']) || typeof change.path !== 'string'
      || (change.before !== null && (typeof change.before !== 'string' || !HASH.test(change.before)))
      || (change.after !== null && (typeof change.after !== 'string' || !HASH.test(change.after)))
      || (change.after === null ? change.stage !== null || Object.hasOwn(next.files, change.path) : change.after !== next.files[change.path] || change.stage !== `${digest(change.path)}.new`))
      outputFailure('invalid-state', 'Output transaction entries are corrupt; they were not reset.');
    assertOutputPath(change.path); paths.push(change.path);
  }
  validatePaths(paths);
  return { schemaVersion: 1, generated, transactionId: value.transactionId, exportedAt: value.exportedAt as string, records: list, manifest: next, changes: value.changes as unknown as Change[] };
}
function makeReceipt(root: string, data: Journal): DurableExportReceipt {
  const receipt = Object.freeze({ root, generated: data.generated, transactionId: data.transactionId, exportedAt: data.exportedAt, outputHash: data.manifest.outputHash,
    records: Object.freeze(data.records.map(record => Object.freeze({ ...record, identity: Object.freeze({ ...record.identity }) }))) });
  brandedReceipts.add(receipt); return receipt;
}
function verifyFiles(root: string, generated: string, value: Manifest): boolean {
  return Object.entries(value.files).every(([path, hash]) => currentHash(join(root, generated, path)) === hash);
}

/** Neither JSON deserialization nor a caller-created object can manufacture completion. */
export function verifyDurableExportReceipt(receipt: unknown, expected: { readonly root: string; readonly generated: string }): receipt is DurableExportReceipt {
  if (typeof receipt !== 'object' || receipt === null || !brandedReceipts.has(receipt)) return false;
  const item = receipt as DurableExportReceipt;
  if (item.root !== resolve(expected.root) || item.generated !== expected.generated) return false;
  try {
    const directory = join(item.root, '.contextory/state/output');
    if (read(join(directory, 'pending.json')) !== undefined) return false;
    const value = manifest(json(join(directory, 'manifest.json')), item.generated);
    return value.outputHash === item.outputHash && verifyFiles(item.root, item.generated, value);
  } catch { return false; }
}

function inspectOutputInventory(root: string, generated: string, runtime: string): OutputInventory {
  if (json(join(runtime, 'pending.json')) !== undefined) return { state: 'in-progress', files: [] };
  const stored = json(join(runtime, 'manifest.json'));
  if (stored === undefined) return { state: 'untracked', files: [] };
  const validated = manifest(stored, generated);
  const files = Object.entries(validated.files).map(([path, expectedHash]) => {
    const actualHash = currentHash(join(root, generated, path));
    return { outputPath: `${generated}/${path}`, expectedHash, actualHash,
      status: actualHash === expectedHash ? 'verified' as const : actualHash === null ? 'missing' as const : 'modified' as const };
  });
  // A read-only observer may overlap an output transaction. Never call that current.
  if (json(join(runtime, 'pending.json')) !== undefined || JSON.stringify(json(join(runtime, 'manifest.json'))) !== JSON.stringify(stored)) return { state: 'in-progress', files };
  return { state: files.every(file => file.status === 'verified') ? 'verified' : 'conflict', files };
}
/** Safe read-only status without a lease. An active run is explicitly non-authoritative. */
export function readOutputInventory(options: { readonly root: string; readonly config: ContextoryConfig }): OutputInventory {
  try {
    const root = resolve(options.root); const config = validateConfig(options.config);
    const runtime = join(root, config.runtime.directory, 'state/output');
    for (const path of [root, join(root, config.output.generated), join(root, config.runtime.directory, 'state')]) safePath(path, 'directory');
    const locked = (): boolean => [join(root, config.runtime.directory, 'state/run.lock'), join(root, config.output.generated, '.contextory-run.lock')].some(path => { safePath(path, 'file'); return stat(path) !== undefined; });
    if (locked()) return { state: 'in-progress', files: [] };
    const result = inspectOutputInventory(root, config.output.generated, runtime);
    return locked() ? { state: 'in-progress', files: result.files } : result;
  } catch (error) {
    if (error instanceof OutputError) throw error;
    throw new OutputError('inventory-unavailable', 'Unable to inspect the managed output inventory safely. No source values were displayed.');
  }
}

/** Local, single-writer transaction engine. A state-store lease is mandatory. */
export class RecoverableOutputWriter {
  readonly root: string;
  private readonly layout: OutputLayout;
  private readonly runtime: string;
  private readonly output: string;
  private readonly lease: OutputLease;
  private readonly fault: ((point: OutputFaultPoint, path?: string) => void) | undefined;
  constructor(options: OutputWriterOptions) {
    this.root = resolve(options.root); this.lease = options.lease; this.fault = options.fault;
    this.layout = 'layout' in options
      ? { generated: validateRelativePath(options.layout.generated), notes: validateRelativePath(options.layout.notes) }
      : validateConfig(options.config).output;
    this.output = join(this.root, this.layout.generated); this.runtime = join(this.root, `.contextory/${options.namespace ?? 'state'}/output`);
    this.guard();
  }
  private guard(): void {
    this.lease.assertActive();
    if (this.lease.root !== this.root || this.lease.generated !== this.layout.generated) outputFailure('invalid-lease', 'The active state lease belongs to a different output.');
    const generated = portablePathKey(this.layout.generated); const notes = portablePathKey(this.layout.notes);
    if (generated === notes || generated.startsWith(`${notes}/`) || notes.startsWith(`${generated}/`)) outputFailure('unsafe-path', 'Generated output and human notes overlap after Unicode normalization.');
    for (const path of [this.root, this.output, join(this.root, this.layout.notes), join(this.root, '.contextory/state')]) {
      safePath(path, 'directory'); if (!stat(path)?.isDirectory()) outputFailure('missing-layout', 'Initialize the selected configuration layout before exporting.');
    }
    safePath(this.runtime, 'directory');
  }
  private hit(point: OutputFaultPoint, path?: string): void { this.guard(); this.fault?.(point, path); this.guard(); }
  private protected<T>(callback: () => T): T {
    try { return callback(); } catch (cause) {
      if (cause instanceof OutputError) throw cause;
      const code = (cause as NodeJS.ErrnoException).code;
      const recognized = ['stale-export', 'undiscovered-record', 'invalid-export', 'run-unavailable', 'checkpoint-write-failed'];
      throw new OutputError(code === 'ENOSPC' ? 'disk-full' : ['EACCES', 'EPERM'].includes(code ?? '') ? 'permission-denied' : recognized.includes(code ?? '') ? code! : 'interrupted', 'Output did not finish. Source values were not displayed; keep the private recovery data and retry after resolving the local failure.');
    }
  }
  /** Inspect managed output without adopting, replacing, or deleting any generated or human file. */
  inventory(): OutputInventory {
    return this.protected(() => {
      this.guard();
      const result = inspectOutputInventory(this.root, this.layout.generated, this.runtime);
      if (result.state === 'in-progress') outputFailure('recovery-required', 'Recover the pending output transaction before inspecting its final inventory.');
      this.guard();
      return result;
    });
  }
  /** Capture only explicitly requested, manifest-owned bytes under the active lease. */
  captureVerified(paths: readonly string[]): KnowledgeBundle {
    return this.protected(() => {
      this.guard(); validatePaths(paths);
      if (json(join(this.runtime, 'pending.json')) !== undefined) outputFailure('recovery-required', 'Recover pending output before preserving published content.');
      const stored = json(join(this.runtime, 'manifest.json'));
      if (stored === undefined) outputFailure('invalid-state', 'Published content cannot be preserved without its verified manifest.');
      const previous = manifest(stored, this.layout.generated);
      const entries: Array<[string, string]> = [];
      for (const path of paths) {
        if (!Object.hasOwn(previous.files, path)) outputFailure('invalid-state', 'Published content is not owned by the output manifest.');
        const content = read(join(this.output, path));
        if (content === undefined || digest(content) !== previous.files[path]) outputFailure('concurrent-change', 'Published content changed before it could be preserved.');
        entries.push([path, content]);
      }
      if (JSON.stringify(json(join(this.runtime, 'manifest.json'))) !== JSON.stringify(stored)) outputFailure('concurrent-change', 'The output manifest changed while published content was captured.');
      this.guard(); return Object.fromEntries(entries);
    });
  }
  write(bundle: KnowledgeBundle, options: OutputWriteOptions): OutputResult {
    return this.protected(() => {
      this.guard();
      if (!object(bundle) || !isTimestamp(options.exportedAt)) outputFailure('invalid-input', 'A text bundle and explicit export timestamp are required.');
      validatePaths(Object.keys(bundle));
      const files: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const path of Object.keys(bundle).sort()) { assertSafeOutputContent(bundle[path]!, path); files[path] = digest(bundle[path]!); safePath(join(this.output, path), 'file'); }
      const exported = records(options.records, this.layout.generated, files);
      const transactionId = options.transactionId ?? randomUUID();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/u.test(transactionId)) outputFailure('invalid-input', 'Transaction IDs must be bounded safe identifiers.');
      if (json(join(this.runtime, 'pending.json')) !== undefined) outputFailure('recovery-required', 'An interrupted output transaction must be recovered before starting another bundle.');
      const stored = json(join(this.runtime, 'manifest.json'));
      const previous = stored === undefined ? undefined : manifest(stored, this.layout.generated);
      // A partial retrieval is not evidence of deletion. Reconciliation is a separate operation.
      for (const [path, hash] of Object.entries(previous?.files ?? {})) if (!Object.hasOwn(files, path)) files[path] = hash;
      const changes: Change[] = []; const conflicts: string[] = [];
      const allPaths = [...new Set([...Object.keys(previous?.files ?? {}), ...Object.keys(files)])].sort();
      validatePaths(allPaths);
      for (const path of allPaths) {
        const actual = currentHash(join(this.output, path)); const before = previous && Object.hasOwn(previous.files, path) ? previous.files[path]! : null; const after = Object.hasOwn(files, path) ? files[path]! : null;
        // Existing unowned files remain unowned even when bytes happen to match.
        if (actual !== before) { conflicts.push(path); continue; }
        if (before !== after) changes.push({ path, before, after, stage: after === null ? null : `${digest(path)}.new` });
      }
      if (conflicts.length) return { status: 'conflict', conflicts };
      const data: Journal = { schemaVersion: 1, generated: this.layout.generated, transactionId, exportedAt: options.exportedAt, records: exported,
        manifest: { schemaVersion: 1, generated: this.layout.generated, outputHash: bundleDigest(files), files }, changes };
      if (previous && changes.length === 0) {
        this.lease.prepareExport(exported); return { status: 'unchanged', receipt: makeReceipt(this.root, data), conflicts: [] };
      }
      // Reject stale/undiscovered metadata before leaving a durable transaction that
      // could otherwise block all future recovery. Repeated preparation is idempotent.
      this.lease.prepareExport(exported);
      makeDirectory(this.runtime); const stageDirectory = join(this.runtime, `transaction-${transactionId}`); makeDirectory(stageDirectory);
      for (const change of changes) {
        if (change.stage === null) continue;
        this.hit('before-stage', change.path); const stage = join(stageDirectory, change.stage);
        const existing = read(stage);
        if (existing === undefined) createFile(stage, bundle[change.path]!);
        else if (digest(existing) !== change.after) outputFailure('invalid-state', 'A staging file differs from this transaction; it was preserved.');
        this.hit('after-stage', change.path);
      }
      this.hit('before-journal'); atomicFile(join(this.runtime, 'pending.json'), `${JSON.stringify(data)}\n`); this.hit('after-journal');
      return this.apply(data);
    });
  }
  recover(): OutputResult | undefined {
    return this.protected(() => {
      this.guard(); const pending = json(join(this.runtime, 'pending.json'));
      if (pending === undefined) return undefined;
      return this.apply(journal(pending, this.layout.generated));
    });
  }
  private apply(data: Journal): OutputResult {
    const stageDirectory = join(this.runtime, `transaction-${data.transactionId}`);
    const conflicts: string[] = [];
    // Validate every remaining target and staged byte before making any new replacement.
    for (const change of data.changes) {
      const actual = currentHash(join(this.output, change.path));
      if (actual !== change.before && actual !== change.after) conflicts.push(change.path);
      if (actual === change.before && change.after !== null && actual !== change.after) {
        const staged = read(join(stageDirectory, change.stage!));
        if (staged === undefined || digest(staged) !== change.after) outputFailure('invalid-state', 'Required staged output is missing or corrupt; existing output was preserved.');
        assertSafeOutputContent(staged, change.path);
      }
    }
    const changedPaths = new Set(data.changes.map(change => change.path));
    for (const [path, hash] of Object.entries(data.manifest.files)) if (!changedPaths.has(path) && currentHash(join(this.output, path)) !== hash) conflicts.push(path);
    if (conflicts.length) return { status: 'conflict', conflicts };
    this.hit('before-prepare'); this.lease.prepareExport(data.records); this.hit('after-prepare');
    for (const change of data.changes) {
      this.hit('before-replace', change.path);
      const path = join(this.output, change.path); const actual = currentHash(path);
      if (actual === change.after) continue;
      if (actual !== change.before) return { status: 'conflict', conflicts: [change.path] };
      if (change.after === null) { safePath(path, 'file'); unlinkSync(path); syncDirectory(dirname(path)); }
      else {
        makeDirectory(dirname(path)); const stage = join(stageDirectory, change.stage!);
        safePath(stage, 'file'); safePath(path, 'file');
        if (currentHash(stage) !== change.after) outputFailure('invalid-state', 'Staged output changed before replacement.');
        renameSync(stage, path); syncDirectory(dirname(path)); syncDirectory(stageDirectory);
      }
      this.hit('after-replace', change.path);
    }
    if (!verifyFiles(this.root, this.layout.generated, data.manifest)) outputFailure('concurrent-change', 'Output changed before its completion checkpoint.');
    this.hit('before-manifest'); atomicFile(join(this.runtime, 'manifest.json'), `${JSON.stringify(data.manifest)}\n`); this.hit('after-manifest');
    this.hit('before-cleanup');
    // Only delete the exact private journal and stage filenames owned by this transaction.
    for (const change of data.changes) if (change.stage !== null) {
      const path = join(stageDirectory, change.stage); const content = read(path);
      if (content !== undefined) { if (digest(content) !== change.after) outputFailure('invalid-state', 'Unexpected staging content was preserved.'); unlinkSync(path); }
    }
    if (stat(stageDirectory)) { syncDirectory(stageDirectory); if (readdirSync(stageDirectory).length === 0) rmdirSync(stageDirectory); }
    const pending = journal(json(join(this.runtime, 'pending.json')), this.layout.generated);
    if (pending.transactionId !== data.transactionId || pending.manifest.outputHash !== data.manifest.outputHash) outputFailure('concurrent-change', 'The output journal changed during completion.');
    safePath(join(this.runtime, 'pending.json'), 'file'); unlinkSync(join(this.runtime, 'pending.json')); syncDirectory(this.runtime);
    this.hit('after-cleanup');
    return { status: 'written', receipt: makeReceipt(this.root, data), conflicts: [] };
  }
}
