import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const { run } = await import(pathToFileURL(executable).href) as typeof import('../src/cli/main.js');
const fixture = { schemaVersion: 2, provider: { name: 'storyboard-fixture', instance: 'synthetic-team', scope: { kind: 'project', value: 'demo' } }, downloadDirectory: 'tickets' };
const jira = { schemaVersion: 2, provider: { name: 'jira-cloud', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', scope: { kind: 'jql', value: 'project = NSA ORDER BY created DESC' } }, downloadDirectory: 'downloads/jira' };
const environment = { CONTEXTORY_JIRA_EMAIL: 'synthetic@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'synthetic-token-not-real' };
function directory() { return realpathSync(mkdtempSync(join(tmpdir(), 'contextory-download-cli-'))); }
const offline = { environment: new Proxy({}, { get() { throw new Error('Credentials accessed'); } }), fetch: async () => { throw new Error('Network accessed'); } };
function files(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(join(directory, entry.name), path);
      else result[path] = readFileSync(join(directory, entry.name), 'utf8');
    }
  };
  visit(root, ''); return result;
}
function envelopes(root: string, location: string) {
  return readdirSync(join(root, location)).filter(name => name.endsWith('.json')).map(name => ({
    path: join(root, location, name), value: JSON.parse(readFileSync(join(root, location, name), 'utf8')),
  }));
}

test('validation is read-only and first start creates downloads without setup commands', async () => {
  const root = directory(); const original = JSON.stringify(fixture); writeFileSync(join(root, 'contextory.config.json'), original);
  try {
    const before = files(root);
    assert.deepEqual(JSON.parse((await run(['validate-config', '--json'], root, offline)).stdout), { valid: true });
    assert.deepEqual(files(root), before);
    const resume = await run(['resume'], root, offline); assert.equal(resume.code, 2); assert.match(resume.stderr, /start/);
    assert.deepEqual(files(root), before);
    const start = await run(['start', '--json'], root, offline);
    assert.equal(start.code, 0, start.stderr); assert.equal(JSON.parse(start.stdout).downloaded, 3);
    const downloaded = envelopes(root, fixture.downloadDirectory); assert.equal(downloaded.length, 3);
    for (const { path, value } of downloaded) {
      assert.ok(path.endsWith(`${value.id}.json`)); assert.equal(value.schemaVersion, 2);
      assert.ok(Number.isFinite(Date.parse(value.downloadedAt)));
      assert.deepEqual(value.conversion, { status: 'awaiting-conversion', reason: 'new' });
    }
    const complete = files(root);
    assert.equal((await run(['resume', '--json'], root, offline)).code, 0);
    assert.deepEqual(files(root), complete);
    assert.equal(readFileSync(join(root, 'contextory.config.json'), 'utf8'), original);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('bounded start/resume keeps completed files and earlier user data untouched', async () => {
  const root = directory();
  writeFileSync(join(root, 'contextory.config.json'), JSON.stringify({ ...fixture, limits: { maxTickets: 1 } }));
  mkdirSync(join(root, '.contextory/download/inbox'), { recursive: true });
  writeFileSync(join(root, '.contextory/.gitignore'), '*\n');
  writeFileSync(join(root, '.contextory/download/inbox/previous.json'), '{"keep":"previous download"}\n');
  mkdirSync(join(root, 'tickets')); writeFileSync(join(root, 'tickets/notes.txt'), 'Keep this note.\n');
  try {
    const first = await run(['start', '--json'], root, offline); assert.equal(first.code, 3, first.stderr);
    const initial = envelopes(root, 'tickets')[0]!; const bytes = readFileSync(initial.path, 'utf8');
    const second = await run(['resume', '--json'], root, offline); assert.equal(second.code, 3, second.stderr);
    const third = await run(['resume', '--json'], root, offline); assert.equal(third.code, 0, third.stderr);
    assert.equal(envelopes(root, 'tickets').length, 3); assert.equal(readFileSync(initial.path, 'utf8'), bytes);
    assert.equal(readFileSync(join(root, '.contextory/download/inbox/previous.json'), 'utf8'), '{"keep":"previous download"}\n');
    assert.equal(readFileSync(join(root, 'tickets/notes.txt'), 'utf8'), 'Keep this note.\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('changed source or download directory is rejected locally without touching saved files', async () => {
  const root = directory(); const path = join(root, 'contextory.config.json');
  writeFileSync(path, JSON.stringify(fixture));
  try {
    assert.equal((await run(['start'], root, offline)).code, 0);
    const initial = envelopes(root, 'tickets').map(item => readFileSync(item.path, 'utf8'));
    for (const config of [{ ...fixture, downloadDirectory: 'other-tickets' }, { ...fixture, provider: { ...fixture.provider, scope: { kind: 'project', value: 'other' } } }]) {
      writeFileSync(path, JSON.stringify(config));
      let accessed = false;
      const result = await run(['start'], root, { environment: new Proxy({}, { get() { accessed = true; throw new Error(); } }), fetch: async () => { accessed = true; throw new Error(); } });
      assert.equal(result.code, 2); assert.equal(accessed, false); assert.equal(existsSync(join(root, 'other-tickets')), false);
      assert.deepEqual(envelopes(root, 'tickets').map(item => readFileSync(item.path, 'utf8')), initial);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Jira download timestamps, changed content and conversion status survive real CLI start/resume wiring', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-09T12:00:00Z') });
  const root = directory(); writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(jira));
  const searches: string[] = []; const reads: string[] = []; const progress: string[] = [];
  let title = 'Initial task'; let comment = 'Initial evidence'; let updated: string | undefined = '2026-11-09T11:59:00Z';
  const authorization = `Basic ${Buffer.from(`${environment.CONTEXTORY_JIRA_EMAIL}:${environment.CONTEXTORY_JIRA_API_TOKEN}`).toString('base64')}`;
  const mockFetch: typeof fetch = async (input, options) => {
    const url = new URL(String(input)); assert.equal(options?.redirect, 'error'); assert.equal(options?.credentials, 'omit');
    if (url.pathname === '/_edge/tenant_info') { assert.equal(new Headers(options?.headers).has('authorization'), false); return Response.json({ cloudId: 'cloud' }); }
    assert.equal(url.origin, 'https://api.atlassian.com'); assert.equal(new Headers(options?.headers).get('authorization'), authorization);
    if (url.pathname.endsWith('/serverInfo')) return Response.json({ baseUrl: jira.provider.siteUrl });
    if (url.pathname.endsWith('/myself')) return Response.json({ accountId: 'private-account' });
    if (url.pathname.endsWith('/search/jql')) {
      const body = JSON.parse(String(options?.body)); searches.push(body.jql); assert.doesNotMatch(body.jql, /issuetype|issueType|type =/);
      return Response.json({ issues: [{ id: '1', fields: updated === undefined ? {} : { updated } }], isLast: true });
    }
    if (url.pathname.endsWith('/issue/1/comment')) { reads.push('comments'); return Response.json({ startAt: 0, maxResults: 100, total: 1, comments: [{ id: '900', body: comment, author: { accountId: 'private-author-id', displayName: 'Private Author', emailAddress: 'private@example.invalid' }, created: '2026-11-09T10:00:00Z' }] }); }
    assert.ok(url.pathname.endsWith('/issue/1'));
    if (url.searchParams.get('fields')?.includes('parent')) { reads.push('relationships'); return Response.json({ id: '1', fields: { parent: null, subtasks: [], issuelinks: [] } }); }
    reads.push('ticket');
    return Response.json({ id: '1', key: 'NSA-1', fields: { summary: title, description: 'A complete task description.', created: '2026-11-09T10:00:00Z', ...(updated === undefined ? {} : { updated }), status: { id: '1', name: 'Open' }, project: { id: '10', key: 'NSA', name: 'Synthetic' }, issuetype: { id: '3', name: 'Task' }, attachment: [] } });
  };
  const invoke = async (command = 'start') => {
    const result = await run([command, '--json'], root, { environment, fetch: mockFetch, writeProgress: text => progress.push(text) });
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr + progress.join(''), /synthetic-token-not-real|synthetic@example|private@example|private-author-id/);
    return JSON.parse(result.stdout);
  };
  try {
    assert.equal((await invoke()).downloaded, 1);
    let item = envelopes(root, jira.downloadDirectory)[0]!; const original = item.value;
    assert.equal(original.downloadedAt, '2026-11-09T12:00:00.000Z'); assert.equal(original.ticket.identity.immutableId, '1');
    assert.equal(original.ticket.comments.items[0].body.value.text, comment);
    assert.deepEqual(original.conversion, { status: 'awaiting-conversion', reason: 'new' });
    original.conversion.status = 'converted'; writeFileSync(item.path, `${JSON.stringify(original)}\n`);
    const convertedBytes = readFileSync(item.path, 'utf8');
    t.mock.timers.setTime(new Date('2026-11-09T12:01:00Z').getTime());
    const repeat = await invoke(); assert.equal(repeat.downloaded, 0); assert.equal(repeat.pending, 0);
    assert.equal(readFileSync(item.path, 'utf8'), convertedBytes);
    assert.ok(searches.some(query => query.includes('updated >=')), 'completed baselines use bulk incremental discovery');
    title = 'Updated task'; updated = '2026-11-09T12:01:30Z';
    t.mock.timers.setTime(new Date('2026-11-09T12:02:00Z').getTime());
    assert.equal((await invoke()).downloaded, 1);
    item = envelopes(root, jira.downloadDirectory)[0]!; assert.equal(envelopes(root, jira.downloadDirectory).length, 1);
    assert.equal(item.value.id, original.id); assert.notEqual(item.value.revision, original.revision);
    assert.equal(item.value.downloadedAt, '2026-11-09T12:02:00.000Z');
    assert.deepEqual(item.value.conversion, { status: 'awaiting-conversion', reason: 'updated' });
    item.value.conversion.status = 'converted'; writeFileSync(item.path, `${JSON.stringify(item.value)}\n`);
    comment = 'Changed comment without a parent timestamp change.';
    t.mock.timers.setTime(new Date('2026-11-09T12:03:00Z').getTime());
    assert.equal((await invoke()).downloaded, 1);
    item = envelopes(root, jira.downloadDirectory)[0]!;
    assert.equal(item.value.ticket.comments.items[0].body.value.text, comment);
    assert.deepEqual(item.value.conversion, { status: 'awaiting-conversion', reason: 'updated' });
    const noOp = files(root); const seen = reads.length;
    assert.equal((await run(['resume', '--json'], root, offline)).code, 0);
    assert.deepEqual(files(root), noOp); assert.equal(reads.length, seen);
    const all = Object.values(files(root)).join('\n');
    for (const secret of [...Object.values(environment), authorization, 'private-author-id', 'private@example.invalid']) assert.ok(!all.includes(secret));
    assert.ok(progress.some(line => /awaiting conversion/.test(line)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('Ctrl-C during authentication reports interruption without creating downloads', async () => {
  const root = directory(); writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(jira));
  try {
    const before = files(root);
    const result = await run(['start', '--json'], root, { environment, fetch: async () => {
      process.emit('SIGINT'); throw new Error('private-authentication-body');
    } });
    assert.equal(result.code, 3); assert.deepEqual(JSON.parse(result.stdout), { status: 'paused', reason: 'interrupted' });
    assert.equal(result.stderr, ''); assert.deepEqual(files(root), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('verbose identifies failed tickets safely, fresh start rechecks successes, and resume retries only unfinished work', async () => {
  const root = directory(); writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(jira));
  const secret = 'private-response-token-must-not-appear';
  const denied = new Set(['2']); const missing = new Set(['3']);
  const reads: string[] = []; let discoveries = 0;
  const mockFetch: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === '/_edge/tenant_info') return Response.json({ cloudId: 'cloud' });
    if (url.pathname.endsWith('/serverInfo')) return Response.json({ baseUrl: jira.provider.siteUrl });
    if (url.pathname.endsWith('/myself')) return Response.json({ accountId: secret });
    if (url.pathname.endsWith('/search/jql')) {
      discoveries++;
      return Response.json({ issues: ['1', '2', '3'].map(id => ({ id, key: `NSA-${id}`, fields: { updated: '2026-11-09T10:00:00Z' } })), isLast: true });
    }
    const match = /\/issue\/([123])(?:\/comment)?$/u.exec(url.pathname); assert.ok(match);
    const id = match[1]!;
    if (url.pathname.endsWith('/comment')) {
      if (denied.has(id)) return new Response(secret, { status: 403 });
      return Response.json({ startAt: 0, total: 1, comments: [{ id: '900', body: 'Retained comment.', created: '2026-11-09T09:00:00Z' }] });
    }
    if (url.searchParams.get('fields')?.includes('parent')) return Response.json({ id, fields: { parent: null, subtasks: [], issuelinks: [] } });
    reads.push(id);
    if (missing.has(id)) return new Response(secret, { status: 404 });
    return Response.json({ id, key: `NSA-${id}`, fields: { summary: `Task ${id}`, description: 'Synthetic description.',
      created: '2026-11-09T09:00:00Z', updated: '2026-11-09T10:00:00Z', status: { id: '1', name: 'Open' }, attachment: [] } });
  };
  const invoke = (args: string[]) => run(args, root, { environment, fetch: mockFetch });
  try {
    const first = await invoke(['start', '--verbose', '--json']);
    assert.equal(first.code, 3, first.stderr);
    assert.deepEqual([JSON.parse(first.stdout).downloaded, JSON.parse(first.stdout).failed, JSON.parse(first.stdout).retryPending], [1, 2, 2]);
    assert.match(first.stderr, /reading comments/u); assert.match(first.stderr, /NSA-2/u);
    assert.match(first.stderr, /jira-permission/u); assert.match(first.stderr, /jira-not-found-or-inaccessible/u);
    assert.match(first.stderr, /contextory resume --verbose/u);
    const saved = envelopes(root, jira.downloadDirectory)[0]!;
    saved.value.conversion.status = 'converted'; writeFileSync(saved.path, `${JSON.stringify(saved.value)}\n`);
    const savedBytes = readFileSync(saved.path, 'utf8');
    missing.clear(); reads.length = 0;
    const second = await invoke(['start', '--json']);
    assert.equal(second.code, 3, second.stderr);
    const result = JSON.parse(second.stdout);
    assert.deepEqual([result.downloaded, result.unchanged, result.failed, result.retryPending, result.pending], [1, 1, 1, 1, 1]);
    assert.equal(discoveries, 2); assert.deepEqual([...reads].sort(), ['1', '2', '3']);
    assert.equal(readFileSync(saved.path, 'utf8'), savedBytes);
    assert.match(second.stderr, /jira-permission/u, 'ordinary runs must explain individual failures too');
    assert.doesNotMatch(second.stderr, /Download: reading ticket/u);
    denied.clear(); reads.length = 0;
    const resumed = await invoke(['resume', '--json', '--verbose']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.deepEqual(reads, ['2']); assert.equal(discoveries, 2);
    assert.equal(JSON.parse(resumed.stdout).retryPending, 0);
    assert.equal(readFileSync(saved.path, 'utf8'), savedBytes);
    for (const output of [first, second, resumed]) {
      assert.doesNotMatch(output.stdout + output.stderr, /private-response-token|synthetic-token-not-real|synthetic@example|project = NSA|api\.atlassian\.com/u);
    }
    const noOp = await run(['resume', '--verbose', '--json'], root, offline);
    assert.equal(noOp.code, 0); assert.match(noOp.stderr, /No unfinished scan/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
