import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Exercise the exact distributed entrypoint, with fetch injected only inside this test process.
const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const { run } = await import(pathToFileURL(executable).href) as typeof import('../src/cli/main.js');
const configArgs = ['init', '--connector', 'jira-cloud', '--instance', 'cloud', '--site-url', 'https://tenant.atlassian.net', '--jql', 'project = DEMO ORDER BY created DESC', '--output', 'knowledge', '--credential-reference', 'env:WORK'];
const environment = { WORK_EMAIL: 'synthetic@example.invalid', WORK_API_TOKEN: 'synthetic-token-not-real' };
const rootDirectory = () => realpathSync(mkdtempSync(join(tmpdir(), 'contextory-live-cli-')));
const allFiles = (root: string): string => readdirSync(root, { withFileTypes: true }).map(entry => entry.isDirectory() ? allFiles(join(root, entry.name)) : readFileSync(join(root, entry.name), 'utf8')).join('\n');

test('real CLI Jira wiring performs bounded sync and resume through mocked Atlassian endpoints without persisting credentials', async () => {
  const root = rootDirectory(); const urls: string[] = [];
  const authorization = `Basic ${Buffer.from(`${environment.WORK_EMAIL}:${environment.WORK_API_TOKEN}`).toString('base64')}`;
  const mockFetch: typeof fetch = async (input, options) => {
    const url = new URL(String(input)); urls.push(url.href);
    assert.equal(options?.redirect, 'error');
    if (url.pathname === '/_edge/tenant_info') {
      assert.equal(new Headers(options?.headers).get('authorization'), null);
      return Response.json({ cloudId: 'cloud' });
    }
    assert.equal(url.origin, 'https://api.atlassian.com'); assert.equal(new Headers(options?.headers).get('authorization'), authorization);
    if (url.pathname.endsWith('/serverInfo')) return Response.json({ baseUrl: 'https://tenant.atlassian.net' });
    if (url.pathname.endsWith('/myself')) return Response.json({ accountId: 'synthetic-account' });
    if (url.pathname.endsWith('/search/jql')) {
      const body = JSON.parse(String(options?.body)); assert.equal(body.jql, 'project = DEMO ORDER BY created DESC');
      return Response.json(body.nextPageToken ? { issues: [{ id: '2' }], isLast: true } : { issues: [{ id: '1' }], isLast: false, nextPageToken: 'page2' });
    }
    if (url.pathname.endsWith('/comment')) return Response.json({ startAt: 0, maxResults: 100, total: 0, comments: [] });
    const id = url.pathname.split('/').at(-1)!;
    if (url.searchParams.get('fields')?.includes('issuelinks')) return Response.json({ id, fields: { subtasks: [], issuelinks: [] } });
    return Response.json({ id, key: `DEMO-${id}`, fields: { summary: `Synthetic requirement ${id}`, description: 'Requirement body', created: '2026-10-01T00:00:00Z', updated: '2026-10-01T00:00:00Z', status: { id: '1', name: 'Open' }, project: { id: '10', key: 'DEMO', name: 'Demo' }, issuetype: { id: '1', name: 'Story' }, attachment: [] } });
  };
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    const note = join(root, 'knowledge/notes/human.md'); writeFileSync(note, 'Keep human notes');
    const first = await run(['sync', '--batch-size', '1', '--json'], root, { environment, fetch: mockFetch });
    assert.equal(first.code, 3, first.stderr); assert.equal(JSON.parse(first.stdout).counts.current, 1);
    const second = await run(['resume', '--batch-size', '1', '--repetitions', '5', '--json'], root, { environment, fetch: mockFetch });
    assert.equal(second.code, 0, second.stderr); assert.equal(JSON.parse(second.stdout).counts.current, 2);
    assert.ok(urls.some(url => url.includes('/search/jql'))); assert.equal(readFileSync(note, 'utf8'), 'Keep human notes');
    for (const secret of [environment.WORK_EMAIL, environment.WORK_API_TOKEN, authorization]) {
      assert.ok(!allFiles(root).includes(secret)); assert.ok(!(first.stdout + first.stderr + second.stdout + second.stderr).includes(secret));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('missing credentials, invalid runtime flags and offline commands never call fetch or expose secrets', async () => {
  const root = rootDirectory(); let calls = 0;
  const fetch: typeof globalThis.fetch = async () => { calls++; throw new Error('synthetic-secret'); };
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    for (const args of [['sync'], ['resume']]) {
      const result = await run(args, root, { environment: {}, fetch }); assert.equal(result.code, 2); assert.match(result.stderr, /credentials are missing/);
    }
    for (const args of [['config', 'inspect'], ['config', 'validate'], ['status'], ['pause'], ['--help'], ['--version']]) {
      const result = await run(args, root, { environment: new Proxy({}, { get() { throw new Error('Credentials read'); } }), fetch }); assert.equal(result.code, 0, result.stderr);
    }
    for (const args of [['sync', '--batch-size', '101'], ['sync', '--max-attempts', '0'], ['sync', '--retry-delay-seconds', '86401']]) {
      assert.equal((await run(args, root, { environment, fetch })).code, 2);
    }
    assert.equal(calls, 0);
    const invalid = await run(['sync'], root, { environment: { WORK_EMAIL: environment.WORK_EMAIL, WORK_API_TOKEN: 'secret\nvalue' }, fetch });
    assert.equal(invalid.code, 2); assert.doesNotMatch(invalid.stderr, /synthetic@|secret\nvalue/); assert.equal(calls, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('CLI reports safe authentication rejection without logging remote bodies or injected credentials', async () => {
  const root = rootDirectory();
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    const fetch: typeof globalThis.fetch = async input => String(input).endsWith('/_edge/tenant_info') ? Response.json({ cloudId: 'cloud' }) : new Response('private-remote-secret', { status: 401 });
    const result = await run(['sync'], root, { environment, fetch });
    assert.equal(result.code, 2); assert.match(result.stderr, /jira-authentication/); assert.doesNotMatch(result.stderr, /private-remote-secret|synthetic@example|synthetic-token/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('CLI safely upgrades an existing OAuth config through an explicit environment-reference command', async () => {
  const root = rootDirectory();
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    const path = join(root, 'contextory.config.json'); const prior = JSON.parse(readFileSync(path, 'utf8'));
    const legacy = JSON.stringify({ ...prior, authentication: { method: 'oauth2-3lo', state: 'external-reference', credentialReference: 'ref:legacy-profile' } });
    writeFileSync(path, legacy);
    const pending = await run(['sync'], root, { environment, fetch: async () => { throw new Error('Unexpected network'); } });
    assert.equal(pending.code, 2); assert.match(pending.stderr, /setup is pending/); assert.equal(readFileSync(path, 'utf8'), legacy);
    const update = await run(['config', 'set-credential-reference', '--credential-reference', 'env:WORK'], root);
    assert.equal(update.code, 0, update.stderr); assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), prior);
    assert.doesNotMatch(update.stdout, /legacy-profile|env:WORK|synthetic@example/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
