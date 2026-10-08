import { available, missing } from '../../core/model.js';
import type { Diagnostic, Field, TextContent } from '../../core/model.js';

/** These limits bound traversal and output, including malformed non-JSON inputs. */
export interface JiraRichTextOptions {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly maxCharacters?: number;
}

const PARTIAL = '⟦Partial Jira content: some content or formatting could not be represented.⟧';
const OMITTED = '⟦Jira content omitted⟧';
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const escapeText = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\`*_{}\[\]()#+.!|~\-]/g, '\\$&');

/** No fetching: only credential-free absolute HTTP(S) links are representable. */
export function safeJiraHttpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value !== value.trim() || /[\u0000-\u0020\u007f\\]/u.test(value)) return undefined;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
    // Reject common credential-bearing/signed URLs rather than exporting a secret.
    const secret = /^(?:access[_-]?token|refresh[_-]?token|api[_-]?key|token|password|secret|authorization|signature|sig|x-amz-.+|x-goog-.+)$/i;
    if ([...parsed.searchParams.keys()].some(key => secret.test(key))) return undefined;
    const fragment = parsed.hash.slice(1);
    if (secret.test(fragment.split('=')[0] ?? '')) return undefined;
    const fragmentQueries = [fragment, ...(fragment.includes('?') ? [fragment.slice(fragment.indexOf('?') + 1)] : [])];
    if (fragmentQueries.some(query => [...new URLSearchParams(query).keys()].some(key => secret.test(key)))) return undefined;
    return parsed.href.replace(/[()<>\[\]]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  } catch { return undefined; }
}

function limit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > fallback) throw new Error('Jira rich-text limits must be positive integers no greater than the default limit.');
  return value;
}

function prefix(value: string, length: number): string {
  // Never cut a UTF-16 surrogate pair in half.
  const end = length > 0 && /[\uD800-\uDBFF]/u.test(value[length - 1] ?? '') ? length - 1 : length;
  return value.slice(0, end);
}

/** Plain strings, explicit null/empty, or ADF v1. Never treats arbitrary HTML as Markdown. */
export function normalizeJiraRichText(raw: unknown, options: JiraRichTextOptions = {}): Field<TextContent> {
  const maxDepth = limit(options.maxDepth, 64);
  const maxNodes = limit(options.maxNodes, 10_000);
  const maxCharacters = limit(options.maxCharacters, 200_000);
  if (raw === undefined) return missing('The Jira text field was absent from the source response.');
  if (raw === null) return available({ format: 'plain', text: '' });
  if (typeof raw === 'string') {
    if (raw.length <= maxCharacters) return available({ format: 'plain', text: raw });
    return { state: 'partial', value: { format: 'plain', text: `${prefix(raw, maxCharacters)}\n\n${PARTIAL}` }, diagnostics: [{ code: 'jira-text-truncated', message: 'The Jira text exceeded the configured character limit.' }] };
  }
  if (!object(raw) || raw.type !== 'doc' || raw.version !== 1 || !Array.isArray(raw.content)) {
    return { state: 'unsupported', diagnostic: { code: 'jira-text-format-unsupported', message: 'The Jira field is neither plain text nor a supported ADF v1 document.' } };
  }

  const problems = new Map<string, Diagnostic>();
  const ancestors = new Set<object>();
  let nodes = 0;
  let characters = 0;
  let exhausted = false;
  function problem(code: string, message: string): void { problems.set(code, { code, message }); }
  function malformed(): string {
    problem('jira-adf-malformed', 'Part of the Jira document had an invalid or incomplete shape.');
    return OMITTED;
  }
  function take(value: string): string {
    const room = Math.max(0, maxCharacters - characters);
    if (value.length > room) {
      problem('jira-text-truncated', 'The Jira text exceeded the configured character limit.');
      exhausted = true;
      const result = prefix(value, room);
      characters += result.length;
      return result;
    }
    characters += value.length;
    return value;
  }
  function children(node: Record<string, unknown>, depth: number, separator: string, code = false): string {
    if (node.content === undefined) return '';
    if (!Array.isArray(node.content)) return malformed();
    const parts: string[] = [];
    for (const child of node.content) {
      if (exhausted) break;
      parts.push(render(child, depth + 1, code));
    }
    return parts.join(separator);
  }
  function marked(node: Record<string, unknown>, text: string): string {
    if (node.marks === undefined) return escapeText(text);
    if (!Array.isArray(node.marks)) return `${escapeText(text)}${malformed()}`;
    let result = escapeText(text);
    let code = false;
    const marks = node.marks;
    if (marks.length > 64) problem('jira-adf-truncated', 'The Jira document exceeded the mark limit.');
    for (const mark of marks.slice(0, 64)) {
      if (!object(mark) || typeof mark.type !== 'string') { malformed(); continue; }
      if (mark.type === 'code') {
        const fence = '`'.repeat([...text.matchAll(/`+/g)].reduce((longest, match) => Math.max(longest, match[0].length + 1), 1));
        result = `${fence} ${text.replace(/\r?\n/g, ' ')} ${fence}`;
        code = true;
      }
    }
    for (const mark of marks.slice(0, 64)) {
      if (!object(mark) || typeof mark.type !== 'string') continue;
      switch (mark.type) {
        case 'code': break;
        case 'strong': result = `**${result}**`; break;
        case 'em': result = `*${result}*`; break;
        case 'strike': result = `~~${result}~~`; break;
        case 'link': {
          const href = object(mark.attrs) ? safeJiraHttpUrl(mark.attrs.href) : undefined;
          if (href && href.length <= maxCharacters - characters) {
            characters += href.length;
            result = `[${result}](<${href}>)`;
          } else problem('jira-adf-link-omitted', 'An unsafe, credential-bearing, invalid, or oversized Jira link was omitted.');
          break;
        }
        default: problem('jira-adf-mark-unsupported', 'Some Jira text formatting is not supported.');
      }
    }
    // Inline code escaping is deliberately handled by a delimiter longer than its content.
    if (code && text.includes('\n')) problem('jira-adf-format-loss', 'Newlines in an inline code span were represented as spaces.');
    return result;
  }
  function table(node: Record<string, unknown>, depth: number): string {
    if (!Array.isArray(node.content)) return malformed();
    const rows: string[][] = [];
    let firstIsHeader = false;
    for (const row of node.content) {
      if (exhausted) break;
      if (++nodes > maxNodes) { exhausted = true; problem('jira-adf-truncated', 'The Jira document exceeded the node limit.'); break; }
      if (!object(row) || row.type !== 'tableRow' || !Array.isArray(row.content)) { rows.push([malformed()]); continue; }
      if (rows.length === 0) firstIsHeader = row.content.length > 0 && row.content.every(cell => object(cell) && cell.type === 'tableHeader');
      const cells: string[] = [];
      for (const cell of row.content) {
        if (exhausted) break;
        if (!object(cell) || !['tableCell', 'tableHeader'].includes(String(cell.type))) {
          cells.push(malformed());
          if (++nodes > maxNodes) { exhausted = true; problem('jira-adf-truncated', 'The Jira document exceeded the node limit.'); }
          continue;
        }
        if (object(cell.attrs) && ((cell.attrs.colspan !== undefined && cell.attrs.colspan !== 1) || (cell.attrs.rowspan !== undefined && cell.attrs.rowspan !== 1))) {
          problem('jira-adf-table-span-unsupported', 'Merged Jira table cells were flattened; row and column spans are not preserved.');
        }
        const value = render(cell, depth + 1).replace(/\r?\n/g, ' / ').replace(/(?<!\\)\|/g, '\\|');
        cells.push(value);
      }
      rows.push(cells);
    }
    if (rows.length === 0) return '';
    const width = Math.max(1, ...rows.map(row => row.length));
    const syntaxSize = (width * 3 + 4) * (rows.length + (firstIsHeader ? 1 : 2));
    const contentSize = rows.reduce((sum, row) => sum + row.reduce((length, cell) => length + cell.length, 0), 0);
    if (width * rows.length > maxNodes || syntaxSize + contentSize > maxCharacters) {
      problem('jira-adf-table-truncated', 'A Jira table exceeded the generated cell or character limit; bounded rows were retained as text.');
      const lines: string[] = [];
      let remaining = maxCharacters;
      for (const [index, row] of rows.entries()) {
        if (remaining <= 0) break;
        const line = `Row ${index + 1}: ${row.join(' / ')}`;
        lines.push(prefix(line, remaining));
        remaining -= line.length + 1;
      }
      return lines.join('\n');
    }
    if (rows.some(row => row.length !== width)) problem('jira-adf-table-ragged', 'An irregular Jira table was padded with empty cells.');
    const line = (row: string[]): string => `| ${Array.from({ length: width }, (_, index) => row[index] ?? '').join(' | ')} |`;
    const header = firstIsHeader ? rows.shift()! : Array.from({ length: width }, () => '');
    return [line(header), line(Array.from({ length: width }, () => '---')), ...rows.map(line)].join('\n');
  }
  function render(value: unknown, depth: number, code = false): string {
    if (depth > maxDepth || ++nodes > maxNodes) {
      problem('jira-adf-truncated', 'The Jira document exceeded its depth or node limit.');
      if (nodes > maxNodes) exhausted = true;
      return OMITTED;
    }
    if (!object(value) || typeof value.type !== 'string') return malformed();
    if (ancestors.has(value)) { problem('jira-adf-cycle', 'Cyclic Jira document content was omitted.'); return OMITTED; }
    ancestors.add(value);
    try {
      const attrs = object(value.attrs) ? value.attrs : {};
      const textAttr = (key: string): string => typeof attrs[key] === 'string' ? escapeText(take(attrs[key] as string)) : malformed();
      switch (value.type) {
        case 'doc': return children(value, depth, '\n\n');
        case 'text': return typeof value.text === 'string' ? (code ? take(value.text) : marked(value, take(value.text))) : malformed();
        case 'paragraph': return children(value, depth, '', code);
        case 'hardBreak': return code ? '\n' : '  \n';
        case 'heading': {
          const level = attrs.level;
          if (!Number.isInteger(level) || Number(level) < 1 || Number(level) > 6) { malformed(); return children(value, depth, ''); }
          return `${'#'.repeat(Number(level))} ${children(value, depth, '')}`;
        }
        case 'bulletList':
        case 'orderedList': {
          if (!Array.isArray(value.content)) return malformed();
          let order = 1;
          if (value.type === 'orderedList' && attrs.order !== undefined) {
            if (Number.isSafeInteger(attrs.order) && Number(attrs.order) >= 0 && Number(attrs.order) <= 999_999_999) order = Number(attrs.order);
            else malformed();
          }
          const parts: string[] = [];
          for (const [index, child] of value.content.entries()) {
            if (exhausted) break;
            if (!object(child) || child.type !== 'listItem') malformed();
            const marker = value.type === 'bulletList' ? '- ' : `${order + index}. `;
            const indent = ' '.repeat(marker.length);
            parts.push(marker + render(child, depth + 1).split('\n').join(`\n${indent}`));
          }
          return parts.join('\n');
        }
        case 'listItem': return children(value, depth, '\n\n');
        case 'blockquote': return children(value, depth, '\n\n').split('\n').map(line => `> ${line}`).join('\n');
        case 'codeBlock': {
          const content = children(value, depth, '', true);
          const fence = '`'.repeat([...content.matchAll(/`+/g)].reduce((longest, match) => Math.max(longest, match[0].length + 1), 3));
          const language = typeof attrs.language === 'string' && /^[A-Za-z0-9_+.-]{0,40}$/.test(attrs.language) ? attrs.language : '';
          if (attrs.language !== undefined && language === '' && attrs.language !== '') problem('jira-adf-format-loss', 'An unsupported code language label was omitted.');
          return `${fence}${language}\n${content}\n${fence}`;
        }
        case 'rule': return '---';
        case 'table': return table(value, depth);
        case 'tableHeader':
        case 'tableCell': return children(value, depth, '\n\n');
        case 'mention': return typeof attrs.text === 'string' ? textAttr('text') : malformed();
        case 'emoji': return typeof attrs.text === 'string' ? textAttr('text') : textAttr('shortName');
        case 'status': return textAttr('text');
        case 'date': {
          if (typeof attrs.timestamp !== 'string' || !/^-?\d+$/.test(attrs.timestamp)) return malformed();
          const date = new Date(Number(attrs.timestamp));
          return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : malformed();
        }
        case 'inlineCard': {
          const url = safeJiraHttpUrl(attrs.url);
          if (url && url.length <= maxCharacters - characters) { characters += url.length; return `[${escapeText(url)}](<${url}>)`; }
          problem('jira-adf-link-omitted', 'An unsafe, credential-bearing, invalid, or oversized Jira link was omitted.');
          return OMITTED;
        }
        case 'panel': {
          const type = typeof attrs.panelType === 'string' && ['info', 'note', 'warning', 'success', 'error'].includes(attrs.panelType) ? attrs.panelType : 'panel';
          return `> ${type}:\n${children(value, depth, '\n\n').split('\n').map(line => `> ${line}`).join('\n')}`;
        }
        case 'expand':
        case 'nestedExpand': return `${typeof attrs.title === 'string' ? `**${textAttr('title')}**\n\n` : ''}${children(value, depth, '\n\n')}`;
        case 'media':
        case 'mediaInline':
          problem('jira-adf-media-unsupported', 'Embedded media is not downloaded or decoded; consult source attachments.');
          return `${OMITTED}${typeof attrs.alt === 'string' ? ` ${textAttr('alt')}` : ''}`;
        case 'mediaGroup':
        case 'mediaSingle': return children(value, depth, '\n\n');
        default:
          problem('jira-adf-node-unsupported', 'An unsupported Jira document node was omitted; readable child content was retained.');
          return `${OMITTED}${value.content === undefined ? '' : `\n${children(value, depth, '\n\n')}`}`;
      }
    } finally { ancestors.delete(value); }
  }
  let text = render(raw, 0);
  if (text.length > maxCharacters) {
    text = prefix(text, maxCharacters);
    problem('jira-text-truncated', 'The converted Jira text exceeded the configured character limit.');
  }
  const diagnostics = [...problems.values()];
  return diagnostics.length ? { state: 'partial', value: { format: 'markdown', text: `${text}\n\n${PARTIAL}` }, diagnostics: [diagnostics[0]!, ...diagnostics.slice(1)] } : available({ format: 'markdown', text });
}
