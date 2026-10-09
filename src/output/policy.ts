import { validateRelativePath } from '../config/index.js';
import { posix } from 'node:path';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

/** A portable comparison key, including compatibility and case-fold collisions. */
export const portablePathKey = (value: string): string => value.normalize('NFKC').toUpperCase().toLowerCase();

export class OutputError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'OutputError'; }
}
export function outputFailure(code: string, message: string): never { throw new OutputError(code, message); }

export function assertOutputPath(path: unknown): asserts path is string {
  try {
    validateRelativePath(path);
    if (typeof path === 'string') validateRelativePath(path.normalize('NFKC'));
    if (typeof path !== 'string' || path !== path.normalize('NFC') || /[%?#]/u.test(path)
      || path.split('/').some(part => portablePathKey(part).startsWith('.contextory')))
      throw new Error();
  } catch { outputFailure('unsafe-path', 'Output filenames must be canonical, portable relative paths outside private runtime data.'); }
}

function unsafeLink(raw: string, fromPath: string): boolean {
  let link = raw.replace(/&#(?:x([a-f0-9]+)|(\d+));?/giu, (_match, hex: string | undefined, decimal: string | undefined) => {
    const point = Number.parseInt(hex ?? decimal!, hex ? 16 : 10);
    return Number.isSafeInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '\u0000';
  }).replace(/&(?:colon|tab|newline);/giu, entity => entity.toLowerCase() === '&colon;' ? ':' : '\u0000').replace(/&amp;/giu, '&');
  if (/&[a-z][a-z0-9]+;/iu.test(link)) return true;
  // Decode repeatedly to catch nested escapes, but never follow or fetch the link.
  for (let i = 0; i < 3; i++) {
    try { const decoded = decodeURIComponent(link); if (decoded === link) break; link = decoded; } catch { return true; }
  }
  if (/%[a-f0-9]{2}/iu.test(link)) return true;
  if (/[\\\u0000-\u001f\u007f]/u.test(link) || /^\s*(?:file|javascript|data|vbscript):/iu.test(link)
    || /^\s*[a-z]:[/\\]/iu.test(link) || /^\s*\/\//u.test(link)) return true;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(link)) {
    try {
      const url = new URL(link);
      if (url.username || url.password) return true;
      if ([...url.searchParams.keys(), ...new URLSearchParams(url.hash.replace(/^#(?:[^?]*\?)?/u, '')).keys()].some(key => /^(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|secret|authorization|signature|sig|x-amz-signature)$/iu.test(key))) return true;
    } catch { return true; }
    return false;
  }
  const path = link.split(/[?#]/u, 1)[0]!;
  // Root-relative OKF links are legitimate bundle paths; local-home/system paths are not.
  if (/^\/(?:Users|home|private|tmp|etc|var|workspace)(?:\/|$)/iu.test(path)) return true;
  let depth = path.startsWith('/') ? 0 : posix.dirname(fromPath).split('/').filter(part => part && part !== '.').length;
  for (const part of path.split('/')) {
    if (part === '..') { if (--depth < 0) return true; }
    else if (part && part !== '.') depth++;
  }
  return false;
}

/** Fail closed on clear credential payloads. Ordinary source prose/code is not rewritten. */
export function assertSafeOutputContent(content: string, fromPath = 'index.md'): void {
  if (typeof content !== 'string' || /\u0000/u.test(content)) outputFailure('unsafe-content', 'Output must contain text without binary null bytes.');
  if (/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/u.test(content)
    || /\b(?:Authorization\s*[:=]\s*["']?\s*(?:Bearer|Basic)|Bearer)\s+[A-Za-z0-9+/_=.\-]{8,}/iu.test(content)
    || /(?:["']?(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|authorization|cookie|set[_-]?cookie)["']?\s*[:=]\s*["']?)(?!\[redacted\]|redacted\b|<[^>]*>|null\b|false\b|true\b)([^\s"'`,;}]{8,})/iu.test(content)
    || /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/u.test(content))
    outputFailure('unsafe-content', 'Output contains a credential-shaped payload. Review the source and export policy; nothing was redacted or written.');
  const links: string[] = [];
  const visit = (node: { type?: string; value?: string; url?: string; children?: unknown[] }) => {
    if (node.url) links.push(node.url);
    if (node.type === 'html' && node.value) for (const match of node.value.matchAll(/\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu)) links.push(match[1] ?? match[2] ?? match[3]!);
    for (const child of node.children ?? []) visit(child as { type?: string; value?: string; url?: string; children?: unknown[] });
  };
  visit(unified().use(remarkParse).use(remarkGfm).parse(content));
  // Serialized provenance/metadata URLs also pass through the same boundary.
  for (const match of content.matchAll(/\bhttps?:\/\/[^\s<>"')\]]+/giu)) links.push(match[0]);
  for (const match of content.matchAll(/(?:^|\n)\s*(?:resource|url|href|src|outputPath|localPath)\s*:\s*["']?([^\s"']+)/giu)) links.push(match[1]!);
  if (links.some(link => unsafeLink(link, fromPath))) outputFailure('unsafe-content', 'Output contains an unsafe or credential-bearing link. No source content was changed.');
}
