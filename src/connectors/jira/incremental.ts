import { isTimestamp } from '../../core/evidence.js';
import type { ChangeCheckpoint } from '../contract.js';
import { fail } from './transport.js';

export const DEFAULT_JIRA_OVERLAP_MS = 5 * 60_000;
export const DEFAULT_JIRA_FULL_READ_INTERVAL_MS = 24 * 60 * 60_000;

/**
 * Locate a trailing top-level ORDER BY without interpreting/reformatting the
 * predicate. Quotes, escaped quotes and nested function arguments are honored.
 * Uncertain syntax fails closed rather than broadening the configured scope.
 */
export function jiraScopePredicate(jql: string): string {
  let quote: string | undefined;
  let depth = 0;
  let bracket = 0;
  let orderAt = -1;
  for (let i = 0; i < jql.length; i++) {
    const char = jql[i]!;
    if (quote !== undefined) {
      if (char === '\\') { if (++i >= jql.length) throw invalidScope(); }
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '\\' || char === ';' || (char === '/' && ['/', '*'].includes(jql[i + 1] ?? ''))) throw invalidScope();
    if (char === '(') depth++;
    if (char === ')' && --depth < 0) throw invalidScope();
    if (char === '[') bracket++;
    if (char === ']' && --bracket < 0) throw invalidScope();
    if (!depth && !bracket && /[A-Za-z]/.test(char) && (i === 0 || !/[A-Za-z0-9_]/.test(jql[i - 1]!))) {
      const match = /^ORDER\s+BY\b/iu.exec(jql.slice(i));
      if (match) {
        if (orderAt >= 0) throw invalidScope();
        orderAt = i;
        i += match[0].length - 1;
      }
    }
  }
  if (quote !== undefined || depth !== 0 || bracket !== 0) throw invalidScope();
  const predicate = (orderAt < 0 ? jql : jql.slice(0, orderAt)).trim();
  if (!predicate) throw invalidScope();
  if (orderAt >= 0) {
    const order = jql.slice(orderAt).replace(/^ORDER\s+BY\s*/iu, '');
    const field = String.raw`(?:[A-Za-z][A-Za-z0-9_.]*|cf\[\d+\]|"(?:[^"\\\r\n]|\\.)+"|'(?:[^'\\\r\n]|\\.)+')`;
    if (!new RegExp(`^${field}(?:\\s+(?:ASC|DESC))?(?:\\s*,\\s*${field}(?:\\s+(?:ASC|DESC))?)*\\s*$`, 'iu').test(order)) throw invalidScope();
  }
  return predicate;
}
const invalidScope = () => fail('jira-incremental-jql', 'The configured JQL cannot be safely bounded for incremental discovery. Use a supported predicate with an optional trailing ORDER BY, or perform a full read.');

export function jiraUpdatedSinceJql(scope: string, since: ChangeCheckpoint, overlapMs: number): string {
  if (since.kind !== 'updated-since' || !isTimestamp(since.value)) throw fail('jira-change-checkpoint', 'Jira incremental discovery requires an ISO updated-since checkpoint.');
  if (!Number.isSafeInteger(overlapMs) || overlapMs < 60_000 || overlapMs > DEFAULT_JIRA_FULL_READ_INTERVAL_MS) throw fail('jira-change-overlap', 'Jira overlap must be from one minute to twenty-four hours.');
  // Atlassian documents unquoted date numbers as milliseconds since epoch.
  // This avoids depending on the account/server timezone or minute precision.
  const lowerBound = Math.max(0, Date.parse(since.value) - overlapMs);
  return `(${jiraScopePredicate(scope)}) AND updated >= ${lowerBound} ORDER BY updated ASC, key ASC`;
}
