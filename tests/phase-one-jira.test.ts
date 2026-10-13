import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, initialize } from '../src/config/index.js';
import { JiraConnector } from '../src/connectors/jira/connector.js';
import { JiraSyncSource } from '../src/connectors/jira/sync-source.js';
import type { JiraRequest, JiraResponse } from '../src/connectors/jira/transport.js';
import { conceptPath } from '../src/export/okf.js';
import { runSync } from '../src/sync/index.js';

/** Complete scheduler/adapter/output exercise, entirely synthetic and without credentials. */
test('synthetic Jira full → incremental → compensating read → out-of-scope retention works end to end', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-jira-phase-one-')));
  const config = createConfig({ connector: 'jira-cloud', instance: 'synthetic-cloud', siteUrl: 'https://fixture.atlassian.net', jql: 'project = DEMO ORDER BY key ASC', output: 'knowledge', batchSize: 1, repetitions: 10 });
  initialize(config, undefined, root);
  let clock = '2026-10-13T14:00:00.000Z'; let title = 'Initial Jira requirement'; let comment = 'Initial Jira comment';
  let issueUpdated = clock;
  let allIds = ['1', '2']; let changedIds = ['1', '2'];
  const requests: JiraRequest[] = []; const reads: string[] = [];
  const transport = async (request: JiraRequest): Promise<JiraResponse> => {
    requests.push(request);
    if (request.path === '/rest/api/3/search/jql') {
      const ids = String(request.body?.jql).includes('updated >=') ? changedIds : allIds;
      const offset = Number(request.body?.nextPageToken ?? '0'); const size = Number(request.body?.maxResults);
      const end = Math.min(ids.length, offset + size);
      return { status: 200, body: { issues: ids.slice(offset, end).map(id => ({ id })), isLast: end === ids.length, ...(end < ids.length ? { nextPageToken: String(end) } : {}) } };
    }
    const commentMatch = /^\/rest\/api\/3\/issue\/(\d+)\/comment$/.exec(request.path);
    if (commentMatch) {
      const comments = commentMatch[1] === '1' ? [{ id: '900', body: comment, created: '2026-10-01T12:00:00Z' }] : [];
      return { status: 200, body: { startAt: 0, maxResults: 50, total: comments.length, comments } };
    }
    const issue = /^\/rest\/api\/3\/issue\/(\d+)$/.exec(request.path);
    assert.ok(issue, `Unexpected synthetic route: ${request.path}`); const id = issue[1]!;
    if (String(request.query?.fields).includes('parent')) return { status: 200, body: { id, fields: { parent: null, subtasks: [], issuelinks: [] } } };
    reads.push(id);
    return { status: 200, body: { id, key: `DEMO-${id}`, fields: { summary: id === '1' ? title : 'Historical requirement', description: 'Synthetic requirements', created: '2026-10-01T12:00:00Z', updated: id === '1' ? issueUpdated : '2026-10-13T14:00:00Z', status: { id: '1', name: 'Open' }, project: { id: '10', key: 'DEMO', name: 'Synthetic project' }, attachment: [] } } };
  };
  const execute = (mode: 'sync' | 'resume' = 'sync', repetitions = 10, reconcile = false) => {
    const connector = new JiraConnector({ instance: config.source.instance, siteUrl: 'https://fixture.atlassian.net', scope: config.source.scope, transport, now: () => clock, retry: { maxAttempts: 1 } });
    return runSync({ root, config, source: new JiraSyncSource(connector, { now: () => clock }), mode, limits: { repetitions }, reconcile, now: () => clock });
  };
  const path = (id: string) => join(root, config.output.generated, conceptPath({ connector: 'jira-cloud', instance: 'synthetic-cloud', immutableId: id }));
  try {
    writeFileSync(join(root, config.output.notes, 'human.md'), 'Keep human judgment separate.\n');
    assert.equal((await execute('sync', 1)).status, 'incomplete');
    assert.equal((await execute('resume')).status, 'complete'); assert.match(readFileSync(path('1'), 'utf8'), /Initial Jira requirement/);
    requests.length = 0; reads.length = 0; clock = '2026-10-13T14:02:00.000Z'; issueUpdated = clock; title = 'Changed through incremental discovery'; changedIds = ['1'];
    assert.equal((await execute()).status, 'complete'); assert.deepEqual(reads, ['1']); assert.match(readFileSync(path('1'), 'utf8'), /Changed through incremental discovery/);
    assert.ok(requests.some(request => String(request.body?.jql).includes('updated >=')));
    const conceptDirectory = join(root, config.output.generated, 'concepts');
    const beforeTimestampOnly = readdirSync(conceptDirectory).map(name => ({ name, content: readFileSync(join(conceptDirectory, name), 'utf8'), mtime: statSync(join(conceptDirectory, name)).mtimeMs }));
    clock = '2026-10-13T14:03:00.000Z'; issueUpdated = clock; reads.length = 0;
    assert.equal((await execute()).status, 'complete'); assert.deepEqual(reads, ['1']);
    for (const previous of beforeTimestampOnly) {
      assert.equal(readFileSync(join(conceptDirectory, previous.name), 'utf8'), previous.content);
      assert.equal(statSync(join(conceptDirectory, previous.name)).mtimeMs, previous.mtime, `Timestamp-only read rewrote ${previous.name}`);
    }
    // The API does not promise issue updated detects every comment edit. Explicit full read compensates.
    comment = 'Edited comment discovered by compensating read'; changedIds = []; reads.length = 0;
    assert.equal((await execute('sync', 10, true)).status, 'complete'); assert.deepEqual([...reads].sort(), ['1', '2']);
    const concepts = readdirSync(join(root, config.output.generated, 'concepts')).map(name => readFileSync(join(root, config.output.generated, 'concepts', name), 'utf8'));
    assert.ok(concepts.some(content => content.includes(comment)));
    // Advancing the invocation clock alone does not advance Jira's issue timestamp.
    // A normal sync still schedules the required daily complete read automatically.
    clock = '2026-10-14T14:04:00.000Z'; comment = 'Edited comment found by automatic daily full read'; reads.length = 0; requests.length = 0;
    assert.equal((await execute()).status, 'complete'); assert.deepEqual([...reads].sort(), ['1', '2']);
    assert.ok(requests.filter(request => request.path === '/rest/api/3/search/jql').every(request => !String(request.body?.jql).includes('updated >=')));
    assert.ok(readdirSync(conceptDirectory).some(name => readFileSync(join(conceptDirectory, name), 'utf8').includes(comment)));
    allIds = ['1']; const historical = readFileSync(path('2'), 'utf8');
    const missing = await execute('sync', 10, true); assert.equal(missing.status, 'incomplete'); assert.equal(readFileSync(path('2'), 'utf8'), historical);
    assert.equal(readFileSync(join(root, config.output.notes, 'human.md'), 'utf8'), 'Keep human judgment separate.\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('real Jira discovery revision hints requeue newer failed work without resetting an unchanged exhausted revision', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-jira-retry-')));
  const config = createConfig({ connector: 'jira-cloud', instance: 'synthetic-cloud', siteUrl: 'https://fixture.atlassian.net', jql: 'project = DEMO', output: 'knowledge', batchSize: 1, repetitions: 10 });
  initialize(config, undefined, root);
  let clock = '2026-10-13T14:00:00.000Z'; let updated = clock; let failDetail = true; let detailReads = 0;
  const transport = async (request: JiraRequest): Promise<JiraResponse> => {
    if (request.path === '/rest/api/3/search/jql') {
      assert.deepEqual(request.body?.fields, ['id', 'updated']);
      return { status: 200, body: { issues: [{ id: '1', fields: { updated } }], isLast: true } };
    }
    if (request.path.endsWith('/comment')) return { status: 200, body: { startAt: 0, total: 0, comments: [] } };
    assert.equal(request.path, '/rest/api/3/issue/1');
    if (String(request.query?.fields).includes('parent')) return { status: 200, body: { id: '1', fields: { subtasks: [], issuelinks: [] } } };
    detailReads++;
    return failDetail ? { status: 500, body: {} } : { status: 200, body: { id: '1', key: 'DEMO-1', fields: { summary: 'Recovered newer requirement', description: '', created: '2026-10-01T00:00:00Z', updated, status: { id: '1', name: 'Open' }, attachment: [] } } };
  };
  const execute = () => runSync({ root, config, mode: 'sync', retry: { maxAttempts: 1, delaySeconds: 0 }, now: () => clock,
    source: new JiraSyncSource(new JiraConnector({ instance: config.source.instance, siteUrl: 'https://fixture.atlassian.net', scope: config.source.scope, transport, now: () => clock, retry: { maxAttempts: 1 } }), { now: () => clock }) });
  try {
    assert.equal((await execute()).counts.failed, 1); assert.equal(detailReads, 1);
    clock = '2026-10-13T14:01:00.000Z'; failDetail = false;
    assert.equal((await execute()).counts.failed, 1); assert.equal(detailReads, 1);
    // Equivalent offset spelling and stale search metadata are not newer revisions.
    clock = '2026-10-13T14:02:00.000Z'; updated = '2026-10-13T14:00:00.000+0000';
    assert.equal((await execute()).counts.failed, 1); assert.equal(detailReads, 1);
    clock = '2026-10-13T14:03:00.000Z'; updated = '2026-10-13T13:59:00.000Z';
    assert.equal((await execute()).counts.failed, 1); assert.equal(detailReads, 1);
    clock = '2026-10-13T14:04:00.000Z'; updated = clock;
    const recovered = await execute();
    assert.equal(recovered.status, 'complete'); assert.equal(recovered.counts.failed, 0); assert.equal(detailReads, 2);
    const output = join(root, config.output.generated, conceptPath({ connector: 'jira-cloud', instance: 'synthetic-cloud', immutableId: '1' }));
    assert.match(readFileSync(output, 'utf8'), /Recovered newer requirement/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
