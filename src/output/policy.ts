import { validateRelativePath } from '../config/index.js';
import { posix } from 'node:path';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

/** A portable comparison key, including compatibility and case-fold collisions. */
export const portablePathKey = (value: string): string => value.normalize('NFKC').toUpperCase().toLowerCase();

export type OutputSafetyReason = 'invalid-text' | 'credential-shaped-text' | 'unsafe-link';
export type OutputSafetyField = 'generated-document' | 'description' | 'acceptance-criteria' | 'comment';
/** Character offsets in the final document, supplied only by exporter-owned source boundaries. */
export interface OutputContentRegion { readonly start: number; readonly end: number; readonly field: OutputSafetyField }
export class OutputError extends Error {
  constructor(public readonly code: string, message: string, public readonly reason?: OutputSafetyReason, public readonly field?: OutputSafetyField) { super(message); this.name = 'OutputError'; }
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
export function assertSafeOutputContent(content: string, fromPath = 'index.md', regions: readonly OutputContentRegion[] = []): void {
  const fail = (reason: OutputSafetyReason, message: string, start?: number, end?: number): never => {
    const region = start === undefined || end === undefined ? undefined : regions.find(item => Number.isSafeInteger(item.start) && Number.isSafeInteger(item.end)
      && item.start >= 0 && item.end <= content.length && start >= item.start && end <= item.end
      && ['description', 'acceptance-criteria', 'comment'].includes(item.field));
    throw new OutputError('unsafe-content', message, reason, region?.field ?? 'generated-document');
  };
  if (typeof content !== 'string') fail('invalid-text', 'Output must contain text without binary null bytes.');
  const binary = content.indexOf('\u0000');
  if (binary !== -1) fail('invalid-text', 'Output must contain text without binary null bytes.', binary, binary + 1);
  for (const pattern of [
    /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/u,
    /\b(?:Authorization\s*[:=]\s*["']?\s*(?:Bearer|Basic)|Bearer)\s+[A-Za-z0-9+/_=.\-]{8,}/iu,
    /(?:["']?(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|authorization|cookie|set[_-]?cookie)["']?\s*[:=]\s*["']?)(?!\[redacted\]|redacted\b|<[^>]*>|null\b|false\b|true\b)([^\s"'`,;}]{8,})/iu,
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/u,
  ]) {
    const match = pattern.exec(content);
    if (match) fail('credential-shaped-text', 'Output contains a credential-shaped payload. Review the source and export policy; nothing was redacted or written.', match.index, match.index + match[0].length);
  }
  type Position = { start?: { offset?: number }; end?: { offset?: number } };
  type Node = { type?: string; value?: string; url?: string; position?: Position; children?: Node[] };
  const links: Array<{ value: string; start?: number; end?: number }> = [];
  const add = (value: string, position?: Position, offset = 0): void => {
    links.push({ value, ...(position?.start?.offset === undefined ? {} : { start: position.start.offset + offset }), ...(position?.end?.offset === undefined ? {} : { end: position.end.offset + offset }) });
  };
  // Frontmatter is YAML, not Markdown: retain literal scanning there.
  let body = content; let offset = 0; let malformedFrontmatter = false;
  const opening = /^(?:\uFEFF)?---\r?\n/u.exec(content);
  if (opening) {
    const closing = /^---[\t ]*(?:\r?\n|$)/mu.exec(content.slice(opening[0].length));
    if (closing) { offset = opening[0].length + closing.index + closing[0].length; body = content.slice(offset); }
    else malformedFrontmatter = true;
  }
  const prose: Array<{ value: string; start: number; end: number }> = [];
  // remark can replace invalid numeric entities with U+FFFD or decode named
  // entities that unsafeLink rejects. Preserve raw checks for those references.
  const hasNonAmpersandEntity = (source: string): boolean => /&(?:#(?:x[a-f0-9]+|\d+);?|[a-z][a-z0-9]+;)/iu.test(source.replace(/&amp;/giu, '&'));
  const collect = (node: Node): void => {
    // GFM suppresses nested autolinks in labels. Only a whole, plain HTTP(S)
    // label can use decoded text, and its FULL value must be checked separately
    // so punctuation cannot hide a credential-bearing suffix.
    if (node.type === 'link') {
      const label = node.children?.[0];
      if (node.children?.length === 1 && label?.type === 'text' && label.value !== undefined && /^https?:\/\/[^\s<>]+$/iu.test(label.value)) {
        add(label.value, label.position, offset);
        if (label.position?.start?.offset !== undefined && label.position.end?.offset !== undefined
          && !hasNonAmpersandEntity(content.slice(label.position.start.offset + offset, label.position.end.offset + offset))) collect(label);
      }
      return;
    }
    // Reference identifiers, mixed labels and inline code retain raw coverage.
    if (node.type === 'linkReference') return;
    if (node.type === 'text' && node.value !== undefined && node.position?.start?.offset !== undefined && node.position.end?.offset !== undefined)
      prose.push({ value: node.value, start: node.position.start.offset + offset, end: node.position.end.offset + offset });
    for (const child of node.children ?? []) collect(child);
  };
  // Without GFM, literal URLs are decoded prose rather than synthetic link nodes
  // whose URL still contains Markdown escapes. Actual backslashes survive decoding.
  const proseParser = unified().use(remarkParse);
  const plainText = (source: string): string | undefined => {
    const parsed = proseParser.parse(source) as Node;
    const paragraph = parsed.children?.[0]; const text = paragraph?.children?.[0];
    return parsed.children?.length === 1 && paragraph?.type === 'paragraph' && paragraph.children?.length === 1 && text?.type === 'text' ? text.value : undefined;
  };
  if (!malformedFrontmatter) collect(proseParser.parse(body) as Node);
  const withinProse = (start: number, end: number): boolean => prose.some(item => start >= item.start && end <= item.end);
  const scan = (value: string, position?: Position, raw = false): void => {
    for (const pattern of [/\bhttps?:\/\/[^\s<>"')\]]+/giu, /(?:^|\n)\s*(?:resource|url|href|src|outputPath|localPath)\s*:\s*["']?([^\s"']+)/giu]) {
      for (const match of value.matchAll(pattern)) {
        const url = match[1] ?? match[0]; const start = match.index + match[0].lastIndexOf(url); const end = start + url.length;
        if (raw && withinProse(start, end)) continue;
        const sourcePosition = raw ? { start: { offset: start }, end: { offset: end } } : position;
        // A raw token can consume closing emphasis syntax beyond its text node.
        // Decode only the proven prose prefix; NEVER decode adjacent code or
        // other syntax. Keep the complete suffix for credential/backslash checks.
        const prefix = raw ? prose.find(item => start >= item.start && start < item.end && end > item.end) : undefined;
        const prefixSource = prefix ? content.slice(start, prefix.end) : undefined;
        const decoded = prefixSource !== undefined && !hasNonAmpersandEntity(prefixSource) ? plainText(prefixSource) : undefined;
        add(decoded === undefined ? url : decoded + content.slice(prefix!.end, end), sourcePosition);
      }
    }
  };
  // Preserve raw coverage of metadata, code, HTML, titles, alt text, reference
  // labels and code info strings. Only positively identified prose is replaced.
  scan(content, undefined, true);
  for (const item of prose) {
    const position = { start: { offset: item.start }, end: { offset: item.end } };
    scan(item.value, position);
    // GFM also recognizes bare www URLs; retain that boundary on decoded prose.
    for (const match of item.value.matchAll(/\bwww\.[^\s<>"')\]|]+/giu)) add(`http://${match[0]}`, position);
  }
  const visit = (node: Node): void => {
    const start = node.position?.start?.offset; const end = node.position?.end?.offset;
    const literalProseLink = node.type === 'link' && start !== undefined && end !== undefined
      && /^(?:https?:\/\/|www\.)/iu.test(content.slice(start, end)) && withinProse(start, end);
    if (node.url) {
      let semantic: string | undefined;
      if (literalProseLink && node.url.includes('\\')) {
        // Validate the full GFM URL span, not a punctuation-truncated regex token.
        // Decode only an unambiguous plain-text parse; ambiguous syntax retains
        // the original destination check rather than guessing or stripping slashes.
        const source = content.slice(start!, end!);
        // GFM can exclude a closing ] while retaining its Markdown escape in
        // the URL span. Complete that escape only within proven prose; parse
        // it rather than stripping a slash, so actual backslashes stay unsafe.
        const escapedClosingBracket = source.endsWith('\\') && content[end!] === ']'
          && withinProse(start!, end! + 1) && !hasNonAmpersandEntity(source);
        const decoded = plainText(source + (escapedClosingBracket ? ']' : ''));
        // The supplied delimiter is outside GFM's destination, not a URL byte.
        const text = escapedClosingBracket ? (decoded?.endsWith(']') ? decoded.slice(0, -1) : undefined) : decoded;
        if (text !== undefined) semantic = /^www\./iu.test(text) ? `http://${text}` : text;
      }
      add(semantic ?? node.url, node.position);
    }
    if (node.type === 'html' && node.value) for (const match of node.value.matchAll(/\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu)) add(match[1] ?? match[2] ?? match[3]!, node.position);
    for (const child of node.children ?? []) visit(child);
  };
  // Keep legacy GFM detection over the whole document, including frontmatter.
  visit(unified().use(remarkParse).use(remarkGfm).parse(content) as Node);
  for (const link of links) if (unsafeLink(link.value, fromPath)) fail('unsafe-link', 'Output contains an unsafe or credential-bearing link. No source content was changed.', link.start, link.end);
}
