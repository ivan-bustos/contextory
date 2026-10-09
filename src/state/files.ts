import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { assertSafePath } from '../config/files.js';
import { StateError } from './schema.js';

export type StateFaultPoint = 'before-temp-write' | 'after-temp-write' | 'after-temp-sync' | 'before-rename' | 'after-rename' | 'after-directory-sync';
export type StateFault = (point: StateFaultPoint, target: 'checkpoint' | 'backup') => void;
const MAX_STATE_BYTES = 64 * 1024 * 1024;
export function exists(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
/** File fsync is always mandatory. Windows lacks portable directory-flush support in Node. */
export function syncDirectory(path: string): void {
  assertSafePath(path, 'directory');
  let descriptor: number | undefined;
  try { descriptor = openSync(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0)); fsyncSync(descriptor); }
  catch (error) {
    if (process.platform !== 'win32' || !['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
}
export function safeDirectory(path: string): void {
  assertSafePath(path, 'directory');
  if (!exists(path)) { safeDirectory(dirname(path)); mkdirSync(path, { mode: 0o700 }); syncDirectory(dirname(path)); }
}
export function readPrivateFile(path: string): string {
  assertSafePath(path, 'file');
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_STATE_BYTES) throw new StateError('unsafe-state-file', 'Sync state must be a bounded, regular, single-link file.');
    return readFileSync(descriptor, 'utf8');
  } finally { closeSync(descriptor); }
}
export function durableReplace(path: string, content: string, target: 'checkpoint' | 'backup', fault?: StateFault): void {
  assertSafePath(path, 'file');
  if (Buffer.byteLength(content) > MAX_STATE_BYTES) throw new StateError('state-capacity', 'Sync state exceeds the supported JSON size. No checkpoint was advanced.');
  const temporary = join(dirname(path), `.state-${randomUUID()}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    fault?.('before-temp-write', target);
    writeFileSync(descriptor, content, 'utf8'); fault?.('after-temp-write', target);
    fsyncSync(descriptor); fault?.('after-temp-sync', target);
    closeSync(descriptor); descriptor = undefined;
    assertSafePath(path, 'file'); fault?.('before-rename', target);
    renameSync(temporary, path); fault?.('after-rename', target);
    syncDirectory(dirname(path)); fault?.('after-directory-sync', target);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    try { unlinkSync(temporary); } catch { /* Interrupted temporary files are never accepted as checkpoints. */ }
  }
}
export function durableBackup(path: string, content: string): void {
  assertSafePath(path, 'file');
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { writeFileSync(descriptor, content, 'utf8'); fsyncSync(descriptor); } finally { closeSync(descriptor); }
  syncDirectory(dirname(path));
}
interface LockMetadata { readonly schemaVersion: 1; readonly pid: number; readonly hostname: string; readonly nonce: string }
export class RunLock {
  private descriptor: number | undefined;
  constructor(readonly path: string) {
    assertSafePath(path, 'file');
    try {
      this.descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    } catch {
      throw new StateError('run-locked', 'Sync state or generated output is locked. Finish the other run, or explicitly recover a verified abandoned lock.');
    }
    try {
      const metadata: LockMetadata = { schemaVersion: 1, pid: process.pid, hostname: hostname(), nonce: randomUUID() };
      writeFileSync(this.descriptor, JSON.stringify(metadata), 'utf8'); fsyncSync(this.descriptor); syncDirectory(dirname(path));
    } catch { this.close(); throw new StateError('lock-write-failed', 'Unable to persist the exclusive run lock. No sync work started.'); }
  }
  assertActive(): void {
    if (this.descriptor === undefined) throw new StateError('run-closed', 'The exclusive sync run is closed.');
    const held = fstatSync(this.descriptor);
    let current;
    try { current = lstatSync(this.path); } catch { throw new StateError('run-lock-lost', 'The exclusive run lock was lost. Stop and inspect local state.'); }
    if (current.isSymbolicLink() || current.nlink !== 1 || current.ino !== held.ino || current.dev !== held.dev) throw new StateError('run-lock-lost', 'The exclusive run lock changed. Stop and inspect local state.');
  }
  close(): void {
    if (this.descriptor === undefined) return;
    try { this.assertActive(); unlinkSync(this.path); syncDirectory(dirname(this.path)); }
    finally { closeSync(this.descriptor); this.descriptor = undefined; }
  }
}
/** Explicit offline recovery only: never steal a live, remote-host, malformed, or uncertain lock. */
export function removeAbandonedLock(path: string): void {
  if (!exists(path)) return;
  let metadata: LockMetadata;
  const before = lstatSync(path);
  try { metadata = JSON.parse(readPrivateFile(path)) as LockMetadata; }
  catch { throw new StateError('lock-recovery-blocked', 'The abandoned lock cannot be verified. Inspect it manually; nothing was removed.'); }
  if (metadata.schemaVersion !== 1 || !Number.isSafeInteger(metadata.pid) || metadata.pid <= 0 || metadata.hostname !== hostname() || typeof metadata.nonce !== 'string') throw new StateError('lock-recovery-blocked', 'The lock owner cannot be verified on this machine. Nothing was removed.');
  try {
    process.kill(metadata.pid, 0);
    throw new StateError('run-locked', 'The lock owner is still running. No lock was removed.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new StateError('run-locked', 'The lock owner is running or cannot be checked. No lock was removed.');
  }
  const current = lstatSync(path);
  if (current.ino !== before.ino || current.dev !== before.dev || current.isSymbolicLink()) throw new StateError('run-lock-lost', 'The lock changed during recovery. Nothing was removed.');
  unlinkSync(path); syncDirectory(dirname(path));
}
