import { normalizeJiraIssue, normalizeJiraComment } from '../src/connectors/jira/normalize.js';
import type { NormalizedTicket, Relationship, SourceIdentity } from '../src/core/model.js';
export const snapshotAt = '2026-10-09T14:00:00Z';
export const options = { instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', observedAt: snapshotAt, acceptanceCriteriaField: 'customfield_10042' };
export const exportOptions = { snapshotAt };
export function ticket(id = '10001', project = '100', instance = options.instance): NormalizedTicket {
  return { ...normalizeJiraIssue({ id, key: `DEMO-${id}`, fields: { summary: `Requirement ${id}`, description: 'Keep the imported requirement.', customfield_10042: 'All source links survive.', created: '2026-10-01T08:00:00Z', updated: '2026-10-08T09:00:00Z', status: { id: '1', name: 'Done' }, project: { id: project, key: `P${project}`, name: `Project ${project}` }, attachment: [] } }, { ...options, instance }), comments: { state: 'complete', items: [] }, relationships: { state: 'complete', items: [] } };
}
export function edge(source: SourceIdentity, target: Relationship['target'], direction: Relationship['direction'] = 'outbound'): Relationship {
  return { source, target, kind: 'issue-link', sourceType: 'Blocks', label: direction === 'inbound' ? 'is blocked by' : 'blocks', direction, sourceUrls: [{ url: 'https://example.atlassian.net/rest/api/3/issue/10001' }], vendorMetadata: { typeId: '10' } };
}
export function fixture(): NormalizedTicket[] {
  const first = ticket(); const second = ticket('10002', '101');
  const comment = normalizeJiraComment({ id: '900', body: 'Preserve this original comment.', author: { accountId: 'author-1', displayName: 'Synthetic author' }, created: '2026-10-08T10:00:00Z', updated: '2026-10-08T10:00:00Z' }, { ...options, ticket: first.identity });
  return [{ ...first, comments: { state: 'complete', items: [comment] }, relationships: { state: 'complete', items: [edge(first.identity, second.identity)] } }, { ...second, relationships: { state: 'complete', items: [edge(second.identity, first.identity, 'inbound')] } }];
}
