import assert from 'node:assert/strict';
import { FixtureConnector } from '../src/connectors/fixture.js';
import type { FixtureOptions, FixtureTicket } from '../src/connectors/fixture.js';
import { JiraConnector } from '../src/connectors/jira/connector.js';
import type { JiraRequest, JiraResponse } from '../src/connectors/jira/transport.js';
import type { ConnectorConformanceFixture } from './connector-conformance.js';

const observedAt = '2026-10-08T14:00:00Z';
const limited = { code: 'synthetic-limited', message: 'Synthetic source coverage is incomplete.' };
const unknownType = 'future:unfamiliar/type';
const storyboardRecords: readonly FixtureTicket[] = [
  {
    id: 'work-a', scopeId: 'design-board', key: 'DESIGN-1', title: 'Retain the source',
    description: 'Keep this requirement.', fields: { criteria_v1: 'Source evidence stays available.' },
    revision: '4', createdAt: '2026-10-01T00:00:00Z', updatedAt: observedAt,
    comments: [{ id: 'note-a', body: 'First source comment.', revision: '1' }, { id: 'note-b', body: 'Second source comment.', revision: '2' }, { id: 'note-c', body: 'Third source comment.', revision: '3' }],
    relationships: [{ targetId: 'work-b', type: unknownType, direction: 'inbound', metadata: { customTypeId: 'future-17' } }, { targetId: 'work-c', type: 'related' }],
    attachments: [], metadata: { futureField: ['preserved', false, 0] },
  },
  { id: 'work-b', scopeId: 'design-board', key: 'DESIGN-2', title: 'Known empty', description: '', comments: [], relationships: [], attachments: [] },
  { id: 'work-c', scopeId: 'design-board', key: 'DESIGN-3', title: 'Another ticket', comments: [], relationships: [], attachments: [] },
  { id: 'other-scope-ticket', scopeId: 'another-board', title: 'Outside selected scope', comments: [], relationships: [] },
];
function storyboard(variant?: 'renamed' | 'other-instance', options: FixtureOptions = {}): FixtureConnector {
  return new FixtureConnector({ instance: variant === 'other-instance' ? 'another-storyboard-team' : 'synthetic-storyboard-team',
    observedAt, acceptanceCriteriaField: 'criteria_v1',
    tickets: storyboardRecords.map(record => variant === 'renamed' ? { ...record, key: `MOVED-${record.id}` } : record), ...options });
}

export const storyboardConformance: ConnectorConformanceFixture = {
  name: 'Storyboard connector', create: storyboard, scopeId: 'design-board', scopeIds: ['design-board', 'another-board'], scopeCoverage: 'complete',
  capabilities: { authentication: 'none', scopeDiscovery: 'supported', tickets: 'supported', comments: 'supported', relationships: 'supported', changes: 'unsupported', changeModes: [] },
  authentication: { result: { state: 'authenticated', mode: 'not-required' }, rejectedRequest: { credentialReference: 'ref:synthetic-unused' }, rejectedState: 'unsupported' },
  ticketIds: ['work-a', 'work-b', 'work-c'], populatedId: 'work-a', emptyId: 'work-b', commentIds: ['note-a', 'note-b', 'note-c'],
  unknownRelationship: { kind: unknownType, sourceType: unknownType, direction: 'inbound', targetId: 'work-b', vendorMetadata: { customTypeId: 'future-17' } },
  changeCheckpoints: {}, changeIds: [],
  scenarios: [
    { name: 'partial listing and nested collections, including empty partial comments', create: () => storyboard(undefined, { partial: { tickets: limited, comments: limited, relationships: limited } }), tickets: { state: 'partial', count: 3 }, comments: { state: 'partial', count: 3 }, relationships: { state: 'partial', count: 2 }, emptyComments: { state: 'partial', count: 0 } },
    { name: 'unsupported nested capabilities', create: () => storyboard(undefined, { gaps: { comments: { state: 'unsupported', diagnostic: limited }, relationships: { state: 'unsupported', diagnostic: limited } } }), tickets: { state: 'complete', count: 3 }, comments: { state: 'unsupported' }, relationships: { state: 'unsupported' } },
    ...(['unsupported', 'inaccessible', 'unavailable'] as const).map(state => ({ name: `${state} ticket listing`, create: () => storyboard(undefined, { gaps: { tickets: { state, diagnostic: limited } } }), tickets: { state } })),
    ...(['inaccessible', 'unavailable'] as const).map(state => ({ name: `${state} nested retrieval`, create: () => storyboard(undefined, { gaps: { comments: { state, diagnostic: limited }, relationships: { state, diagnostic: limited } } }), tickets: { state: 'complete' as const, count: 3 }, comments: { state }, relationships: { state } })),
  ],
};

/** The full shared suite also runs when optional data families do not exist. */
export const storyboardWithoutOptionalCapabilities: ConnectorConformanceFixture = {
  ...storyboardConformance,
  name: 'Storyboard connector (unsupported comments and relationships)',
  create: variant => storyboard(variant, { gaps: { comments: { state: 'unsupported', diagnostic: limited }, relationships: { state: 'unsupported', diagnostic: limited } } }),
  capabilities: { ...storyboardConformance.capabilities, comments: 'unsupported', relationships: 'unsupported' },
  commentIds: [], scenarios: [],
};

type JiraScenario = 'complete' | 'partial-tickets' | 'partial-nested' | 'denied-tickets' | 'unavailable-tickets' | 'denied-nested' | 'unavailable-nested' | 'later-ticket-failure';
const jiraIds = ['101', '102'];
const jiraCommentIds = ['501', '502'];
const jiraIssue = (id: string, renamed: boolean) => ({ id, key: `${renamed ? 'MOVED' : 'SPEC'}-${id}`, fields: {
  summary: `Requirement ${id}`, description: id === '101' ? 'Keep the Jira source requirement.' : '',
  customfield_123: id === '101' ? 'Keep source evidence.' : '', status: { id: '1', name: 'Open' },
  created: '2026-10-01T00:00:00.000+0000', updated: '2026-10-08T14:00:00.000+0000',
  attachment: [], project: { id: '800', key: 'SPEC', name: 'Synthetic specifications' }, issuetype: { id: '3', name: 'Story', hierarchyLevel: 0 },
} });
const ok = (body: unknown): JiraResponse => ({ status: 200, body });

/** Runs the real adapter and its normalizers/retry boundary using inert responses only. */
function jira(variant?: 'renamed' | 'other-instance', scenario: JiraScenario = 'complete'): JiraConnector {
  const transport = async (request: JiraRequest): Promise<JiraResponse> => {
    request.signal.throwIfAborted();
    if (request.path === '/rest/api/3/search/jql') {
      assert.equal(request.method, 'POST');
      if (scenario === 'denied-tickets') return { status: 403, body: {} };
      if (scenario === 'unavailable-tickets') return { status: 503, body: {} };
      const offset = request.body?.nextPageToken === undefined ? 0 : Number(String(request.body.nextPageToken).replace('synthetic-page-', ''));
      assert.ok(Number.isSafeInteger(offset) && offset >= 0 && offset < jiraIds.length);
      if (scenario === 'later-ticket-failure' && offset > 0) return { status: 403, body: {} };
      const size = Number(request.body?.maxResults); assert.ok(Number.isSafeInteger(size) && size > 0);
      const end = Math.min(offset + size, jiraIds.length);
      const issues = jiraIds.slice(offset, end).map(id => scenario === 'partial-tickets' && id === '102' ? {} : { id, fields: { updated: observedAt } });
      return ok({ issues, isLast: end === jiraIds.length, ...(end === jiraIds.length ? {} : { nextPageToken: `synthetic-page-${end}` }) });
    }
    const commentMatch = /^\/rest\/api\/3\/issue\/(101|102)\/comment$/.exec(request.path);
    if (commentMatch) {
      assert.equal(request.method, 'GET');
      if (scenario === 'denied-nested') return { status: 403, body: {} };
      if (scenario === 'unavailable-nested') return { status: 503, body: {} };
      const ids = commentMatch[1] === '101' ? jiraCommentIds : [];
      const startAt = Number(request.query?.startAt); const size = Number(request.query?.maxResults);
      assert.ok(Number.isSafeInteger(startAt) && startAt >= 0); assert.ok(Number.isSafeInteger(size) && size > 0);
      const comments = ids.slice(startAt, startAt + size).map(id => scenario === 'partial-nested' && id === '502' ? {} : {
        id, body: `Source comment ${id}`, created: '2026-10-01T00:00:00.000+0000', updated: observedAt,
        author: { accountId: 'synthetic-person', displayName: 'Example Person' },
      });
      return ok({ comments, startAt, total: ids.length });
    }
    const issueMatch = /^\/rest\/api\/3\/issue\/(101|102)$/.exec(request.path);
    assert.ok(issueMatch, `Unexpected synthetic Jira route: ${request.path}`); assert.equal(request.method, 'GET');
    const id = issueMatch[1]!;
    if (request.query?.fields === 'parent,subtasks,issuelinks') {
      if (scenario === 'denied-nested') return { status: 403, body: {} };
      if (scenario === 'unavailable-nested') return { status: 503, body: {} };
      return ok({ id, fields: {
        parent: null, ...(scenario === 'partial-nested' ? {} : { subtasks: [] }),
        issuelinks: id === '101' ? [{ id: '701', type: { id: 'future-17', name: unknownType, inward: 'is illustrated by', outward: 'illustrates' }, inwardIssue: { id: '102', key: 'SPEC-102' } }] : [],
      } });
    }
    return ok(jiraIssue(id, variant === 'renamed'));
  };
  return new JiraConnector({ instance: variant === 'other-instance' ? 'another-synthetic-cloud' : 'synthetic-cloud',
    siteUrl: 'https://conformance.example', scope: { kind: 'jql', value: 'project = SPEC ORDER BY created ASC' },
    acceptanceCriteriaField: 'customfield_123', now: () => observedAt, retry: { maxAttempts: 1 }, transport,
    authentication: async request => request?.credentialReference === 'ref:synthetic-session'
      ? { state: 'authenticated', mode: 'external' }
      : { state: 'unauthenticated', diagnostic: { code: 'synthetic-session-missing', message: 'The synthetic session reference did not match.' } },
  });
}

export const jiraConformance: ConnectorConformanceFixture = {
  name: 'Jira connector (synthetic transport)', create: jira, scopeId: 'configured', scopeIds: ['configured'], scopeCoverage: 'complete',
  capabilities: { authentication: 'credential-reference', scopeDiscovery: 'partial', tickets: 'supported', comments: 'supported', relationships: 'supported', changes: 'partial', changeModes: ['updated-since'] },
  authentication: { request: { credentialReference: 'ref:synthetic-session' }, result: { state: 'authenticated', mode: 'external' }, rejectedRequest: { credentialReference: 'ref:synthetic-wrong-session' }, rejectedState: 'unauthenticated' },
  ticketIds: jiraIds, populatedId: '101', emptyId: '102', commentIds: jiraCommentIds,
  unknownRelationship: { kind: 'issue-link', sourceType: unknownType, direction: 'inbound', targetId: '102', vendorMetadata: { field: 'issuelinks', targetDisplayKey: 'SPEC-102', end: 'inwardIssue', linkType: { id: 'future-17', name: unknownType, inward: 'is illustrated by', outward: 'illustrates' } } },
  changeCheckpoints: { 'updated-since': { kind: 'updated-since', value: '2026-10-07T14:00:00Z' } }, changeIds: jiraIds,
  scenarios: [
    { name: 'malformed discovery row remains partial', create: () => jira(undefined, 'partial-tickets'), tickets: { state: 'partial', count: 1 }, changes: { state: 'partial', count: 1 } },
    { name: 'partial comments and missing relationship fields', create: () => jira(undefined, 'partial-nested'), tickets: { state: 'complete', count: 2 }, comments: { state: 'partial', count: 1 }, relationships: { state: 'partial', count: 1 } },
    { name: 'denied ticket listing', create: () => jira(undefined, 'denied-tickets'), tickets: { state: 'inaccessible' }, changes: { state: 'inaccessible' } },
    { name: 'failed ticket listing', create: () => jira(undefined, 'unavailable-tickets'), tickets: { state: 'unavailable' }, changes: { state: 'unavailable' } },
    { name: 'denied nested retrieval', create: () => jira(undefined, 'denied-nested'), tickets: { state: 'complete', count: 2 }, comments: { state: 'inaccessible' }, relationships: { state: 'inaccessible' } },
    { name: 'failed nested retrieval', create: () => jira(undefined, 'unavailable-nested'), tickets: { state: 'complete', count: 2 }, comments: { state: 'unavailable' }, relationships: { state: 'unavailable' } },
    { name: 'a later page denial retains earlier tickets as partial', create: () => jira(undefined, 'later-ticket-failure'), tickets: { state: 'partial', count: 1 }, changes: { state: 'partial', count: 1 } },
  ],
};
