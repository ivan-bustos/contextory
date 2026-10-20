import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Exercise the exact distributed entrypoint, with fetch injected only inside this test process.
const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const { run } = await import(pathToFileURL(executable).href) as typeof import('../src/cli/main.js');
const defaultConfigArgs = ['init', '--connector', 'jira-cloud', '--instance', 'cloud', '--site-url', 'https://tenant.atlassian.net', '--jql', 'project = DEMO ORDER BY created DESC', '--output', 'knowledge'];
const configArgs = [...defaultConfigArgs, '--credential-reference', 'env:WORK'];
const environment = { WORK_EMAIL: 'synthetic@example.invalid', WORK_API_TOKEN: 'synthetic-token-not-real' };
const defaultEnvironment = { CONTEXTORY_JIRA_EMAIL: environment.WORK_EMAIL, CONTEXTORY_JIRA_API_TOKEN: environment.WORK_API_TOKEN };
const rootDirectory = () => realpathSync(mkdtempSync(join(tmpdir(), 'contextory-live-cli-')));
const allFiles = (root: string): string => readdirSync(root, { withFileTypes: true }).map(entry => entry.isDirectory() ? allFiles(join(root, entry.name)) : readFileSync(join(root, entry.name), 'utf8')).join('\n');

for (const variant of ['default', 'custom', 'legacy OAuth', 'methodless'] as const) test(`real CLI Jira wiring (${variant}) performs mocked bounded sync/resume without persisting credentials`, async () => {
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
    assert.equal((await run(variant === 'custom' ? configArgs : defaultConfigArgs, root)).code, 0);
    const path = join(root, 'contextory.config.json');
    if (variant === 'legacy OAuth' || variant === 'methodless') {
      const config = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...config, authentication: { ...(variant === 'legacy OAuth' ? { method: 'oauth2-3lo' } : {}), state: 'external-reference', credentialReference: 'ref:old-profile' } }));
    }
    const configBytes = readFileSync(path, 'utf8');
    // The custom pair must win even when a different, valid default pair is present.
    const selectedEnvironment = variant === 'custom' ? { ...environment, CONTEXTORY_JIRA_EMAIL: 'unused@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'unused-default-token' } : defaultEnvironment;
    const note = join(root, 'knowledge/notes/human.md'); writeFileSync(note, 'Keep human notes');
    const first = await run(['sync', '--batch-size', '1', '--json'], root, { environment: selectedEnvironment, fetch: mockFetch });
    assert.equal(first.code, 3, first.stderr); assert.equal(JSON.parse(first.stdout).counts.current, 1);
    const second = await run(['resume', '--batch-size', '1', '--repetitions', '5', '--json'], root, { environment: selectedEnvironment, fetch: mockFetch });
    assert.equal(second.code, 0, second.stderr); assert.equal(JSON.parse(second.stdout).counts.current, 2);
    assert.ok(urls.some(url => url.includes('/search/jql'))); assert.equal(readFileSync(note, 'utf8'), 'Keep human notes');
    assert.equal(readFileSync(path, 'utf8'), configBytes);
    for (const secret of [...Object.values(selectedEnvironment), authorization]) {
      assert.ok(!allFiles(root).includes(secret)); assert.ok(!(first.stdout + first.stderr + second.stdout + second.stderr).includes(secret));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const custom of [false, true]) test(`missing credentials, invalid flags and offline commands never read credentials or call fetch (custom=${custom})`, async () => {
  const root = rootDirectory(); let calls = 0;
  const fetch: typeof globalThis.fetch = async () => { calls++; throw new Error('synthetic-secret'); };
  try {
    const noCredentials = new Proxy({}, { get() { throw new Error('Credentials read'); } });
    assert.equal((await run(custom ? configArgs : defaultConfigArgs, root, { environment: noCredentials, fetch })).code, 0);
    for (const args of [['sync'], ['resume']]) {
      for (const values of [{}, custom ? { WORK_EMAIL: environment.WORK_EMAIL } : { CONTEXTORY_JIRA_EMAIL: environment.WORK_EMAIL }, custom ? { WORK_API_TOKEN: environment.WORK_API_TOKEN } : { CONTEXTORY_JIRA_API_TOKEN: environment.WORK_API_TOKEN }]) {
        const result = await run(args, root, { environment: values, fetch }); assert.equal(result.code, 2); assert.match(result.stderr, /credentials are missing/);
        assert.match(result.stderr, custom ? /configured custom env:NAME/ : /CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN/);
        assert.doesNotMatch(result.stderr, /synthetic@example|synthetic-token|set-credential-reference/);
      }
    }
    for (const args of [['config', 'inspect'], ['config', 'validate'], ['status'], ['pause'], ['--help'], ['--version']]) {
      const result = await run(args, root, { environment: noCredentials, fetch }); assert.equal(result.code, 0, result.stderr);
    }
    for (const args of [['sync', '--batch-size', '101'], ['sync', '--max-attempts', '0'], ['sync', '--retry-delay-seconds', '86401']]) {
      const result = await run(args, root, { environment: noCredentials, fetch });
      assert.equal(result.code, 2); assert.match(result.stderr, /limit/i);
    }
    assert.equal(calls, 0);
    const invalid = await run(['sync'], root, { environment: custom ? { WORK_EMAIL: environment.WORK_EMAIL, WORK_API_TOKEN: 'secret\nvalue' } : { CONTEXTORY_JIRA_EMAIL: environment.WORK_EMAIL, CONTEXTORY_JIRA_API_TOKEN: 'secret\nvalue' }, fetch });
    assert.equal(invalid.code, 2); assert.doesNotMatch(invalid.stderr, /synthetic@|secret\nvalue/); assert.equal(calls, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('explicit custom reference never reads or falls back to the default environment pair', async () => {
  const root = rootDirectory(); let calls = 0;
  const fetch: typeof globalThis.fetch = async () => { calls++; throw new Error('Unexpected fetch'); };
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    for (const partial of [{}, { WORK_EMAIL: environment.WORK_EMAIL }, { WORK_API_TOKEN: environment.WORK_API_TOKEN }, { WORK_EMAIL: '', WORK_API_TOKEN: '' }]) {
      const reads: string[] = [];
      const values = new Proxy({ ...defaultEnvironment, ...partial } as Record<string, string>, { get(target, key: string) { reads.push(key); return target[key]; } });
      const result = await run(['sync'], root, { environment: values, fetch });
      assert.equal(result.code, 2); assert.match(result.stderr, /default variables are not used with a custom reference/);
      assert.deepEqual(reads, ['WORK_EMAIL', 'WORK_API_TOKEN']);
    }
    assert.equal(calls, 0);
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
    assert.equal(pending.code, 2); assert.match(pending.stderr, /CONTEXTORY_JIRA_EMAIL and CONTEXTORY_JIRA_API_TOKEN/); assert.equal(readFileSync(path, 'utf8'), legacy);
    const update = await run(['config', 'set-credential-reference', '--credential-reference', 'env:WORK'], root);
    assert.equal(update.code, 0, update.stderr); assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), prior);
    assert.doesNotMatch(update.stdout, /legacy-profile|env:WORK|synthetic@example/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
