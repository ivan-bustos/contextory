import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const { run } = await import(pathToFileURL(executable).href) as typeof import('../src/cli/main.js');
const fixture = { schemaVersion: 2, provider: { name: 'storyboard-fixture', instance: 'synthetic-team', scope: { kind: 'project', value: 'demo' } } };
const jira = { schemaVersion: 2, provider: { name: 'jira-cloud', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', scope: { kind: 'jql', value: 'project = DEMO ORDER BY created DESC' } } };
const environment = { CONTEXTORY_JIRA_EMAIL: 'synthetic@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'synthetic-token-not-real' };
function directory() { return realpathSync(mkdtempSync(join(tmpdir(), 'contextory-download-cli-'))); }
test('simple fixture init/start/status/resume preserve the supplied config and stay offline', async () => {
  const root = directory();
  const configPath = join(root, 'contextory.config.json');
  const original = JSON.stringify(fixture); writeFileSync(configPath, original);
  const dependencies = { environment: new Proxy({}, { get() { throw new Error('Credentials accessed'); } }), fetch: async () => { throw new Error('Network accessed'); } };
  try {
    for (const args of [['init', '--provider', 'storyboard-fixture'], ['start'], ['status'], ['resume'], ['inbox', 'list', '--limit', '2']]) {
      const result = await run([...args, '--json'], root, dependencies);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(JSON.parse(result.stdout));
    }
    assert.equal(readFileSync(configPath, 'utf8'), original);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
for (const denyScope of [false, true]) test(`Jira init validates authentication and actual scope before writes (scope denied=${denyScope})`, async () => {
  const root = directory(); const paths: string[] = [];
  const configPath = join(root, 'contextory.config.json'); const original = JSON.stringify(jira); writeFileSync(configPath, original);
  const mockFetch: typeof fetch = async (input, options) => {
    const url = new URL(String(input)); paths.push(url.pathname);
    if (url.pathname === '/_edge/tenant_info') return Response.json({ cloudId: 'cloud' });
    if (url.pathname.endsWith('/serverInfo')) return Response.json({ baseUrl: 'https://tenant.atlassian.net' });
    if (url.pathname.endsWith('/myself')) return Response.json({ accountId: 'synthetic-account' });
    assert.ok(url.pathname.endsWith('/search/jql'));
    assert.equal(JSON.parse(String(options?.body)).jql, jira.provider.scope.value);
    return denyScope ? Response.json({ secret: environment.CONTEXTORY_JIRA_API_TOKEN }, { status: 403 }) : Response.json({ issues: [], isLast: true });
  };
  try {
    const result = await run(['init', '--provider', 'jira-cloud', '--json'], root, { environment, fetch: mockFetch });
    assert.equal(result.code, denyScope ? 2 : 0, result.stderr);
    assert.ok(paths.some(path => path.endsWith('/search/jql')));
    assert.equal(existsSync(join(root, '.contextory')), !denyScope);
    if (!denyScope) {
      const offline = await run(['status', '--json'], root, {
        environment: new Proxy({}, { get() { throw new Error('Credentials accessed'); } }),
        fetch: async () => { throw new Error('Network accessed'); },
      });
      assert.equal(offline.code, 0, offline.stderr);
    }
    assert.equal(readFileSync(configPath, 'utf8'), original);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-token|synthetic@example/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('simple init fails safely with missing credentials or mismatched provider', async () => {
  const root = directory(); writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(jira));
  let calls = 0;
  try {
    for (const provider of ['jira-cloud', 'storyboard-fixture']) {
      const result = await run(['init', '--provider', provider], root, { environment: {}, fetch: async () => { calls++; throw new Error(); } });
      assert.equal(result.code, 2); assert.equal(existsSync(join(root, '.contextory')), false);
    }
    assert.equal(calls, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('start rejects an uninitialized schema2 workspace before reading credentials', async () => {
  const root = directory(); writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(jira));
  let reads = 0;
  try {
    const result = await run(['start', '--json'], root, {
      environment: new Proxy({}, { get() { reads++; throw new Error('Credentials accessed'); } }),
      fetch: async () => { throw new Error('Network accessed'); },
    });
    assert.equal(result.code, 2); assert.equal(reads, 0);
    assert.equal(existsSync(join(root, '.contextory')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('mocked Jira simple workflow downloads complete JSON, discovers incrementally and keeps conversion offline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-06T12:00:00Z') });
  const root = directory();
  writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(jira));
  const searches: string[] = []; const reads: string[] = [];
  let comment = 'Initial comment evidence.';
  const authorization = `Basic ${Buffer.from(`${environment.CONTEXTORY_JIRA_EMAIL}:${environment.CONTEXTORY_JIRA_API_TOKEN}`).toString('base64')}`;
  const mockFetch: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(options?.redirect, 'error'); assert.equal(options?.credentials, 'omit');
    if (url.pathname === '/_edge/tenant_info') {
      assert.equal(new Headers(options?.headers).has('authorization'), false);
      return Response.json({ cloudId: 'cloud' });
    }
    assert.equal(url.origin, 'https://api.atlassian.com');
    assert.equal(new Headers(options?.headers).get('authorization'), authorization);
    if (url.pathname.endsWith('/serverInfo')) return Response.json({ baseUrl: jira.provider.siteUrl });
    if (url.pathname.endsWith('/myself')) return Response.json({ accountId: 'synthetic-account' });
    if (url.pathname.endsWith('/search/jql')) {
      assert.equal(options?.method, 'POST');
      const body = JSON.parse(String(options?.body)) as { jql: string };
      searches.push(body.jql);
      assert.doesNotMatch(body.jql, /issuetype|issueType|type =/);
      return Response.json({ issues: [{ id: '1', fields: { updated: '2026-11-06T11:59:00Z' } }], isLast: true });
    }
    assert.equal(options?.method, 'GET');
    if (url.pathname.endsWith('/issue/1/comment')) {
      reads.push('comments');
      return Response.json({ startAt: 0, maxResults: 100, total: 1, comments: [{ id: '900', body: comment,
        author: { accountId: 'private-author-id', displayName: 'Private Author', emailAddress: 'private@example.invalid' },
        created: '2026-11-06T11:00:00Z', updated: '2026-11-06T11:59:00Z' }] });
    }
    assert.ok(url.pathname.endsWith('/issue/1'), `Unexpected operation: ${url.pathname}`);
    if (url.searchParams.get('fields')?.includes('parent')) {
      reads.push('relationships');
      return Response.json({ id: '1', fields: { parent: null, subtasks: [], issuelinks: [{ id: '77',
        type: { id: '100', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, outwardIssue: { id: '2', key: 'DEMO-2' } }] } });
    }
    reads.push('ticket');
    return Response.json({ id: '1', key: 'DEMO-1', fields: { summary: 'Synthetic task evidence', description: 'Complete description.',
      created: '2026-11-06T10:00:00Z', updated: '2026-11-06T11:59:00Z', status: { id: '1', name: 'Open' },
      project: { id: '10', key: 'DEMO', name: 'Demo' }, issuetype: { id: '3', name: 'Task' }, attachment: [] } });
  };
  const offline = { environment: new Proxy({}, { get() { throw new Error('Offline command read credentials'); } }),
    fetch: async () => { throw new Error('Offline command used network'); } };
  const invoke = async (args: string[], dependencies: import('../src/cli/main.js').CliDependencies = { environment, fetch: mockFetch }) => {
    const result = await run([...args, '--json'], root, dependencies);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-token-not-real|synthetic@example|private@example|private-author-id/);
    return JSON.parse(result.stdout);
  };
  try {
    await invoke(['init', '--provider', 'jira-cloud']);
    assert.deepEqual(searches, [jira.provider.scope.value]); assert.deepEqual(reads, []);
    const first = await invoke(['start']);
    assert.equal(first.downloaded, 1); assert.equal(first.status, 'complete');
    assert.deepEqual(reads, ['ticket', 'comments', 'relationships']);
    const initial = await invoke(['inbox', 'list', '--limit', '1'], offline);
    assert.equal(initial.items.length, 1);
    const envelope = initial.items[0];
    assert.equal(envelope.ticket.identity.immutableId, '1');
    assert.equal(envelope.ticket.vendorMetadata.issueType.name, 'Task');
    assert.equal(envelope.ticket.description.value.text, 'Complete description.');
    assert.equal(envelope.ticket.comments.items[0].body.value.text, comment);
    assert.equal(envelope.ticket.relationships.items[0].target.immutableId, '2');
    const repeated = await invoke(['start']);
    assert.equal(repeated.downloaded, 0); assert.equal(repeated.unchanged, 1);
    assert.equal(searches[2], '(project = DEMO) AND updated >= 1793966100000 ORDER BY updated ASC, key ASC');
    comment = 'Updated comment evidence without changing issue timestamp.';
    const updated = await invoke(['start']);
    assert.equal(updated.downloaded, 1);
    const latest = await invoke(['inbox', 'list'], offline);
    assert.equal(latest.items.length, 1);
    assert.notEqual(latest.items[0].revision, envelope.revision);
    assert.equal(latest.items[0].ticket.comments.items[0].body.value.text, comment);
    assert.match(searches[3]!, /AND updated >= [0-9]+ ORDER BY updated ASC, key ASC$/);
    const discoveryCount = searches.length; const readCount = reads.length;
    const resumed = await invoke(['resume']);
    assert.equal(resumed.downloaded, 0); assert.equal(searches.length, discoveryCount); assert.equal(reads.length, readCount);
    assert.deepEqual(readdirSync(join(root, 'knowledge/contextory/generated')), []);
    assert.deepEqual(readdirSync(join(root, 'knowledge/contextory/notes')), []);
    const files = (path: string): string => readdirSync(path, { withFileTypes: true }).map(entry => entry.isDirectory()
      ? files(join(path, entry.name)) : readFileSync(join(path, entry.name), 'utf8')).join('\n');
    assert.doesNotMatch(files(root), /synthetic-token-not-real|synthetic@example|private@example|private-author-id|Private Author/);
    assert.ok(!files(root).includes(authorization));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('inbox list recovers a verified abandoned lock explicitly without credentials', async () => {
  const root = directory(); writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(fixture));
  const offline = { environment: new Proxy({}, { get() { throw new Error('Credentials accessed'); } }), fetch: async () => { throw new Error('Network accessed'); } };
  try {
    assert.equal((await run(['init', '--provider', 'storyboard-fixture'], root, offline)).code, 0);
    const path = join(root, '.contextory/download/state.lock');
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, pid: 2147483647, hostname: hostname(), nonce: 'abandoned-cli-test' }));
    assert.equal((await run(['inbox', 'list', '--json'], root, offline)).code, 2);
    assert.equal(existsSync(path), true);
    const recovered = await run(['inbox', 'list', '--json', '--recover-locks'], root, offline);
    assert.equal(recovered.code, 0, recovered.stderr); assert.equal(existsSync(path), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
