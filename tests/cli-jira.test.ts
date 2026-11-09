import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const { run } = await import(pathToFileURL(executable).href) as typeof import('../src/cli/main.js');
const config = { schemaVersion: 2, provider: { name: 'jira-cloud', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', scope: { kind: 'jql', value: 'project = DEMO ORDER BY created DESC' } }, downloadDirectory: 'downloads', limits: { pageSize: 1, maxTickets: 1 } };
const environment = { WORK_EMAIL: 'synthetic@example.invalid', WORK_API_TOKEN: 'synthetic-token-not-real' };
const defaultEnvironment = { CONTEXTORY_JIRA_EMAIL: environment.WORK_EMAIL, CONTEXTORY_JIRA_API_TOKEN: environment.WORK_API_TOKEN };
const rootDirectory = () => realpathSync(mkdtempSync(join(tmpdir(), 'contextory-live-cli-')));
const allFiles = (root: string): string => readdirSync(root, { withFileTypes: true }).map(entry => entry.isDirectory() ? allFiles(join(root, entry.name)) : readFileSync(join(root, entry.name), 'utf8')).join('\n');
function writeConfig(root: string, custom = false) { writeFileSync(join(root, 'contextory.config.json'), JSON.stringify({ ...config, provider: { ...config.provider, ...(custom ? { credentialReference: 'env:WORK' } : {}) } })); }

for (const custom of [false, true]) test(`Jira start authenticates and resumes bounded downloads without persisting credentials (custom=${custom})`, async () => {
  const root = rootDirectory(); const urls: string[] = [];
  const authorization = `Basic ${Buffer.from(`${environment.WORK_EMAIL}:${environment.WORK_API_TOKEN}`).toString('base64')}`;
  const mockFetch: typeof fetch = async (input, options) => {
    const url = new URL(String(input)); urls.push(url.href);
    assert.equal(options?.redirect, 'error'); assert.equal(options?.credentials, 'omit');
    if (url.pathname === '/_edge/tenant_info') {
      assert.equal(new Headers(options?.headers).get('authorization'), null);
      return Response.json({ cloudId: 'cloud' });
    }
    assert.equal(url.origin, 'https://api.atlassian.com'); assert.equal(new Headers(options?.headers).get('authorization'), authorization);
    if (url.pathname.endsWith('/serverInfo')) return Response.json({ baseUrl: 'https://tenant.atlassian.net' });
    if (url.pathname.endsWith('/myself')) return Response.json({ accountId: 'synthetic-account' });
    if (url.pathname.endsWith('/search/jql')) {
      const body = JSON.parse(String(options?.body)); assert.equal(body.jql, config.provider.scope.value);
      return Response.json(body.nextPageToken ? { issues: [{ id: '2', fields: { updated: '2026-10-01T00:00:00Z' } }], isLast: true } : { issues: [{ id: '1', fields: { updated: '2026-10-01T00:00:00Z' } }], isLast: false, nextPageToken: 'page2' });
    }
    if (url.pathname.endsWith('/comment')) return Response.json({ startAt: 0, maxResults: 100, total: 0, comments: [] });
    const id = url.pathname.split('/').at(-1)!;
    if (url.searchParams.get('fields')?.includes('issuelinks')) return Response.json({ id, fields: { subtasks: [], issuelinks: [] } });
    return Response.json({ id, key: `DEMO-${id}`, fields: { summary: `Synthetic requirement ${id}`, description: 'Requirement body', created: '2026-10-01T00:00:00Z', updated: '2026-10-01T00:00:00Z', status: { id: '1', name: 'Open' }, project: { id: '10', key: 'DEMO', name: 'Demo' }, issuetype: { id: '1', name: 'Story' }, attachment: [] } });
  };
  try {
    writeConfig(root, custom); const path = join(root, 'contextory.config.json'); const configBytes = readFileSync(path, 'utf8');
    const selectedEnvironment = custom ? { ...environment, CONTEXTORY_JIRA_EMAIL: 'unused@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'unused-default-token' } : defaultEnvironment;
    const first = await run(['start', '--json'], root, { environment: selectedEnvironment, fetch: mockFetch });
    assert.equal(first.code, 3, first.stderr); assert.equal(JSON.parse(first.stdout).downloaded, 1);
    const second = await run(['resume', '--json'], root, { environment: selectedEnvironment, fetch: mockFetch });
    assert.equal(second.code, 0, second.stderr); assert.equal(JSON.parse(second.stdout).pending, 2);
    assert.ok(urls.some(url => url.includes('/search/jql'))); assert.equal(readFileSync(path, 'utf8'), configBytes);
    const downloads = readdirSync(join(root, 'downloads')); assert.equal(downloads.length, 2);
    for (const filename of downloads) {
      const item = JSON.parse(readFileSync(join(root, 'downloads', filename), 'utf8'));
      assert.equal(item.schemaVersion, 2); assert.equal(filename, `${item.id}.json`); assert.ok(Number.isFinite(Date.parse(item.downloadedAt)));
      assert.deepEqual(item.conversion, { status: 'awaiting-conversion', reason: 'new' }); assert.ok(item.ticket);
    }
    for (const secret of [...Object.values(selectedEnvironment), authorization]) {
      assert.ok(!allFiles(root).includes(secret)); assert.ok(!(first.stdout + first.stderr + second.stdout + second.stderr).includes(secret));
    }
    const before = allFiles(root); const callCount = urls.length;
    const complete = await run(['resume', '--json'], root, { environment: new Proxy({}, { get() { throw new Error('Credentials read'); } }), fetch: mockFetch });
    assert.equal(complete.code, 0, complete.stderr); assert.equal(JSON.parse(complete.stdout).status, 'complete');
    assert.equal(urls.length, callCount); assert.equal(allFiles(root), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const custom of [false, true]) test(`credential errors and invalid arguments fail before network or initialization (custom=${custom})`, async () => {
  const root = rootDirectory(); let calls = 0;
  const fetch: typeof globalThis.fetch = async () => { calls++; throw new Error('synthetic-secret'); };
  try {
    writeConfig(root, custom);
    const noCredentials = new Proxy({}, { get() { throw new Error('Credentials read'); } });
    for (const values of [{}, custom ? { WORK_EMAIL: environment.WORK_EMAIL } : { CONTEXTORY_JIRA_EMAIL: environment.WORK_EMAIL }, custom ? { WORK_API_TOKEN: environment.WORK_API_TOKEN } : { CONTEXTORY_JIRA_API_TOKEN: environment.WORK_API_TOKEN }]) {
      const result = await run(['start'], root, { environment: values, fetch }); assert.equal(result.code, 2); assert.match(result.stderr, /credentials are missing/);
      assert.match(result.stderr, custom ? /configured env:NAME/ : /CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN/);
      assert.doesNotMatch(result.stderr, /synthetic@example|synthetic-token|set-credential-reference/);
    }
    for (const args of [['validate-config'], ['--help'], ['--version']]) assert.equal((await run(args, root, { environment: noCredentials, fetch })).code, 0);
    for (const args of [['start', '--max-tickets', '1'], ['start', '--recover-locks'], ['resume']]) {
      const result = await run(args, root, { environment: noCredentials, fetch }); assert.equal(result.code, 2); assert.doesNotMatch(result.stderr, /Credentials read/);
    }
    const invalid = await run(['start'], root, { environment: custom ? { WORK_EMAIL: environment.WORK_EMAIL, WORK_API_TOKEN: 'secret\nvalue' } : { CONTEXTORY_JIRA_EMAIL: environment.WORK_EMAIL, CONTEXTORY_JIRA_API_TOKEN: 'secret\nvalue' }, fetch });
    assert.equal(invalid.code, 2); assert.doesNotMatch(invalid.stderr, /synthetic@|secret\nvalue/); assert.equal(calls, 0);
    assert.equal(existsSync(join(root, '.contextory')), false); assert.equal(existsSync(join(root, 'downloads')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('explicit custom reference never reads or falls back to the default environment pair', async () => {
  const root = rootDirectory(); let calls = 0;
  const fetch: typeof globalThis.fetch = async () => { calls++; throw new Error('Unexpected fetch'); };
  try {
    writeConfig(root, true);
    for (const partial of [{}, { WORK_EMAIL: environment.WORK_EMAIL }, { WORK_API_TOKEN: environment.WORK_API_TOKEN }, { WORK_EMAIL: '', WORK_API_TOKEN: '' }]) {
      const reads: string[] = [];
      const values = new Proxy({ ...defaultEnvironment, ...partial } as Record<string, string>, { get(target, key: string) { reads.push(key); return target[key]; } });
      const result = await run(['start'], root, { environment: values, fetch });
      assert.equal(result.code, 2); assert.match(result.stderr, /Custom references never fall back to defaults/);
      assert.deepEqual(reads, ['WORK_EMAIL', 'WORK_API_TOKEN']);
    }
    assert.equal(calls, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const status of [401, 403]) test(`CLI reports safe Jira rejection (${status}) without remote bodies or injected credentials`, async () => {
  const root = rootDirectory();
  try {
    writeConfig(root, true);
    const fetch: typeof globalThis.fetch = async input => String(input).endsWith('/_edge/tenant_info') ? Response.json({ cloudId: 'cloud' }) : new Response('private-remote-secret', { status });
    const result = await run(['start'], root, { environment, fetch });
    assert.equal(result.code, 2); assert.match(result.stderr, /Jira authentication failed/);
    assert.doesNotMatch(result.stderr, /private-remote-secret|synthetic@example|synthetic-token/); assert.equal(existsSync(join(root, '.contextory')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
