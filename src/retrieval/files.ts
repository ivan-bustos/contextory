import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { join, parse, relative, resolve, sep } from 'node:path';
import type { KnowledgeBundle } from '../export/okf.js';
import { assertOutputPath, portablePathKey } from '../output/policy.js';
import { PackError, parsePortablePack } from './archive.js';
import type { PortablePack } from './archive.js';

export interface PackReadLimits {
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  readonly maxDepth: number;
  readonly maxEntries: number;
}
export const DEFAULT_PACK_LIMITS: PackReadLimits = Object.freeze({ maxFiles: 10_000, maxFileBytes: 8 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024, maxDepth: 16, maxEntries: 20_000 });
interface CapturedEntry { readonly path: string; readonly stat: BigIntStats; readonly names?: readonly string[]; readonly ancestor?: boolean }
const same = (a: BigIntStats, b: BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const fail = (code: string, message: string): never => { throw new PackError(code, message); };
function checkedStat(path: string, kind: 'file' | 'directory'): BigIntStats {
  const info = lstatSync(path, { bigint: true });
  if (info.isSymbolicLink()) fail('unsafe-path', 'Symbolic links are forbidden in portable pack paths, including their ancestors.');
  if (kind === 'directory' ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) fail('unsafe-path', 'Portable pack entries must be real directories or regular single-link files.');
  return info;
}
function directoryNames(path: string, limit: number): string[] {
  const directory = opendirSync(path); const names: string[] = [];
  try {
    for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
      if (names.length >= limit) fail('pack-limit', 'Portable pack entry count exceeds the configured limit.');
      names.push(entry.name);
    }
  } finally { directory.closeSync(); }
  return names.sort();
}
function readCaptured(path: string, before: BigIntStats, limit: number): string {
  if (before.size > BigInt(limit)) fail('pack-limit', 'A portable pack file exceeds the configured byte limit.');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!same(before, opened) || !opened.isFile() || opened.nlink !== 1n) fail('concurrent-change', 'Portable pack content changed while it was being captured.');
    // Read a bounded allocation, plus one byte to detect a file growing during read.
    const buffer = Buffer.alloc(Number(opened.size) + 1); let offset = 0;
    while (offset < buffer.length) { const count = readSync(fd, buffer, offset, buffer.length - offset, offset); if (!count) break; offset += count; }
    const after = fstatSync(fd, { bigint: true });
    if (offset !== Number(opened.size) || !same(opened, after) || !same(after, checkedStat(path, 'file'))) fail('concurrent-change', 'Portable pack content changed while it was being captured.');
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset)); }
    catch { return fail('invalid-encoding', 'Portable pack files must be valid UTF-8 text.'); }
  } finally { closeSync(fd); }
}

/** Capture and verify the complete tree once; later parsing never reopens input paths. */
export function readPortableFiles(directory: string, overrides: Partial<PackReadLimits> = {}): Readonly<KnowledgeBundle> {
  try {
    if (typeof directory !== 'string' || !directory || /[\u0000-\u001f\u007f]/u.test(directory)) fail('unsafe-path', 'Select a portable pack directory using a nonempty local path.');
    const limits = { ...DEFAULT_PACK_LIMITS, ...overrides };
    if (Object.keys(overrides).some(key => !Object.hasOwn(DEFAULT_PACK_LIMITS, key)) || Object.values(limits).some(value => !Number.isSafeInteger(value) || value < 1)) fail('invalid-limit', 'Portable pack limits must be positive safe integers.');
    const root = resolve(directory); const base = parse(root).root;
    const captured: CapturedEntry[] = []; let current = base;
    captured.push({ path: base, stat: checkedStat(base, 'directory'), ancestor: true });
    // Do not realpath through an untrusted alias. Every explicit ancestor is checked.
    for (const part of relative(base, root).split(sep).filter(Boolean)) {
      const aliases = directoryNames(current, DEFAULT_PACK_LIMITS.maxEntries).filter(name => portablePathKey(name) === portablePathKey(part));
      if (aliases.some(name => name !== part)) fail('path-collision', 'A portable pack ancestor collides with a case or Unicode alias.');
      current = join(current, part); captured.push({ path: current, stat: checkedStat(current, 'directory'), ancestor: true });
    }
    const files: KnowledgeBundle = Object.create(null) as KnowledgeBundle;
    let count = 0; let entries = 0; let bytes = 0;
    const visit = (path: string, prefix: string, depth: number): void => {
      if (depth > limits.maxDepth) fail('pack-limit', 'Portable pack directory depth exceeds the configured limit.');
      const before = checkedStat(path, 'directory'); const names = directoryNames(path, limits.maxEntries - entries);
      entries += names.length;
      if (entries > limits.maxEntries) fail('pack-limit', 'Portable pack entry count exceeds the configured limit.');
      if (!same(before, checkedStat(path, 'directory'))) fail('concurrent-change', 'Portable pack directories changed during enumeration.');
      captured.push({ path, stat: before, names }); const seen = new Set<string>();
      for (const name of names) {
        const portable = prefix ? `${prefix}/${name}` : name;
        try { assertOutputPath(portable); } catch { fail('unsafe-path', 'Portable pack filenames must be safe canonical relative paths outside private runtime data.'); }
        const key = portablePathKey(name);
        if (seen.has(key)) fail('path-collision', 'Portable pack paths collide after case or Unicode normalization.');
        seen.add(key);
        const child = join(path, name); const info = lstatSync(child, { bigint: true });
        if (info.isSymbolicLink()) fail('unsafe-path', 'Symbolic links are forbidden anywhere in a portable pack.');
        if (info.isDirectory()) visit(child, portable, depth + 1);
        else {
          if (!info.isFile() || info.nlink !== 1n) fail('unsafe-path', 'Portable pack files must be regular files with exactly one hard link.');
          if (++count > limits.maxFiles) fail('pack-limit', 'Portable pack file count exceeds the configured limit.');
          if (info.size > BigInt(limits.maxFileBytes)) fail('pack-limit', 'A portable pack file exceeds the configured byte limit.');
          bytes += Number(info.size);
          if (bytes > limits.maxTotalBytes) fail('pack-limit', 'Portable pack total bytes exceed the configured limit.');
          files[portable] = readCaptured(child, info, limits.maxFileBytes); captured.push({ path: child, stat: info });
        }
      }
    };
    visit(root, '', 0);
    // Verify the complete read set after capture, including high-resolution ctime.
    // A writer cannot replace a previously read same-size file unnoticed.
    for (const entry of captured) {
      const after = checkedStat(entry.path, entry.stat.isDirectory() ? 'directory' : 'file');
      const unchanged = entry.ancestor ? entry.stat.dev === after.dev && entry.stat.ino === after.ino && entry.stat.mode === after.mode : same(entry.stat, after);
      if (!unchanged) fail('concurrent-change', 'Portable pack changed during capture; retry only after the writer finishes.');
      if (entry.names && JSON.stringify(directoryNames(entry.path, limits.maxEntries)) !== JSON.stringify(entry.names)) fail('concurrent-change', 'Portable pack membership changed during capture.');
    }
    return Object.freeze(files);
  } catch (error) {
    if (error instanceof PackError) throw error;
    throw new PackError('pack-read-failed', 'Unable to safely read the portable pack. Check that its real directory exists and is readable; no paths or source excerpts are displayed.');
  }
}
export function loadPortablePack(directory: string, limits: Partial<PackReadLimits> = {}): PortablePack {
  return parsePortablePack(readPortableFiles(directory, limits));
}
