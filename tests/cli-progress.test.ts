import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Import the distributed entrypoint, including when pack:check selects an installed package.
const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const { run } = await import(pathToFileURL(executable).href) as typeof import('../src/cli/main.js');
const { OutputError, RecoverableOutputWriter } = await import(pathToFileURL(resolve(dirname(executable), '../output/index.js')).href) as typeof import('../src/output/index.js');
const configArgs = ['init', '--connector', 'jira-cloud', '--instance', 'cloud', '--site-url', 'https://tenant.atlassian.net', '--jql', 'project = DEMO ORDER BY created DESC', '--output', 'knowledge'];
const environment = { CONTEXTORY_JIRA_EMAIL: 'synthetic@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'synthetic-token-not-real' };
const initialRevision = '2026-10-01T00:00:00Z';
const rejectedBody = 'https://rejected-private-user:rejected-private-marker@private.invalid/unsafe';
const forbidden = /rejected-private|private\.invalid|synthetic@example|synthetic-token-not-real|private-remote-marker/;
const rootDirectory = () => realpathSync(mkdtempSync(join(tmpdir(), 'contextory-cli-progress-')));

interface Ticket {
  id: string;
  key?: string;
  discoveryKey?: string | null;
  description?: string;
  comments?: string[];
  updated?: string;
  commentFailureAt?: number;
}
interface Request {
  kind: 'authentication' | 'discovery' | 'ticket' | 'comments' | 'relationships';
  id?: string;
  startAt?: number;
}
function jira(tickets: Ticket[], beforeRequest?: (request: Request) => Promise<void> | void) {
  const requests: Request[] = [];
  const record = async (request: Request): Promise<void> => { requests.push(request); await beforeRequest?.(request); };
  const fetch: typeof globalThis.fetch = async (input, options) => {
    const url = new URL(String(input));
    if (url.pathname === '/_edge/tenant_info') { await record({ kind: 'authentication' }); return Response.json({ cloudId: 'cloud' }); }
    if (url.pathname.endsWith('/serverInfo')) return Response.json({ baseUrl: 'https://tenant.atlassian.net' });
    if (url.pathname.endsWith('/myself')) return Response.json({ accountId: 'synthetic-account' });
    if (url.pathname.endsWith('/search/jql')) {
      await record({ kind: 'discovery' });
      const body = JSON.parse(String(options?.body)) as { maxResults: number; nextPageToken?: string };
      const offset = Number(body.nextPageToken ?? 0); const next = offset + body.maxResults;
      return Response.json({ issues: tickets.slice(offset, next).map(ticket => ({ id: ticket.id, ...(ticket.discoveryKey === null ? {} : { key: ticket.discoveryKey ?? ticket.key ?? `DEMO-${ticket.id}` }), fields: { updated: ticket.updated ?? initialRevision } })),
        isLast: next >= tickets.length, ...(next < tickets.length ? { nextPageToken: String(next) } : {}) });
    }
    const match = /\/issue\/([^/]+)(\/comment)?$/.exec(url.pathname);
    assert.ok(match, 'Unexpected mocked Jira endpoint');
    const id = decodeURIComponent(match[1]!); const ticket = tickets.find(item => item.id === id);
    assert.ok(ticket, 'Unexpected mocked Jira ticket');
    if (match[2]) {
      const startAt = Number(url.searchParams.get('startAt') ?? 0);
      await record({ kind: 'comments', id, startAt });
      if (ticket.commentFailureAt === startAt) return new Response('private-remote-marker', { status: 403 });
      const comments = ticket.comments ?? [];
      // One item per page deliberately exercises the complete pagination contract.
      return Response.json({ startAt, maxResults: 1, total: comments.length, comments: comments.slice(startAt, startAt + 1).map((body, index) => ({
        id: String(startAt + index + 1), body, created: initialRevision, updated: ticket.updated ?? initialRevision,
      })) });
    }
    if (url.searchParams.get('fields')?.includes('issuelinks')) {
      await record({ kind: 'relationships', id });
      return Response.json({ id, fields: { subtasks: [], issuelinks: [] } });
    }
    await record({ kind: 'ticket', id });
    return Response.json({ id, key: ticket.key ?? `DEMO-${id}`, fields: {
      summary: `Synthetic ticket ${id}`, description: ticket.description ?? `Safe requirement ${id}`,
      created: initialRevision, updated: ticket.updated ?? initialRevision, status: { id: '1', name: 'Open' },
      project: { id: '10', key: 'DEMO', name: 'Demo' }, issuetype: { id: '1', name: 'Story' }, attachment: [],
    } });
  };
  return { fetch, requests };
}
function tree(root: string, prefix = ''): Record<string, string> {
  if (!existsSync(root)) return {};
  return Object.fromEntries(readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const path = join(root, entry.name); const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? Object.entries(tree(path, relative)) : [[relative, readFileSync(path, 'utf8')]];
  }));
}
function capture() {
  const messages: string[] = [];
  return { messages, writeProgress: (text: string): void => { messages.push(text); } };
}
function summary(stdout: string) {
  const parsed = JSON.parse(stdout) as { schemaVersion: number; status: string; reason: string; processed: number; safetyBlocked: number;
    counts: { current: number; failed: number }; discovery: { complete: boolean }; failures: Array<{ code: string; retryable: boolean }> };
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(stdout.trim().split('\n').length, 1, 'stdout remains one final JSON document, without progress lines');
  assert.doesNotMatch(stdout, /DEMO-|Synthetic ticket|rejected-private|private-remote-marker/);
  return parsed;
}

// Assertions run while fetch is outstanding: a buffered post-run transcript cannot pass.
test('CLI streams authentication, discovery, ticket and paginated comment work before requests finish', { timeout: 15_000 }, async () => {
  const root = rootDirectory(); const progress = capture();
  const observations: Array<{ request: Request; text: string }> = [];
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void; const waiting = new Promise<void>(resolve => { reached = resolve; });
  const remote = jira([{ id: '1', comments: ['First complete comment', 'Second complete comment'] }], async request => {
    observations.push({ request, text: progress.messages.join('') });
    if (request.kind === 'comments' && request.startAt === 1) { reached(); await gate; }
  });
  let pending: ReturnType<typeof run> | undefined;
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    let finished = false;
    pending = run(['sync', '--json'], root, { environment, fetch: remote.fetch, writeProgress: progress.writeProgress });
    void pending.then(() => { finished = true; });
    await Promise.race([waiting, pending.then(() => { throw new Error('Sync finished before the delayed comment request'); })]);
    assert.equal(finished, false);
    assert.match(progress.messages.join(''), /comments.*DEMO-1|DEMO-1.*comments/i);
    for (const { request, text } of observations) {
      if (request.kind === 'authentication') assert.match(text, /authenticat|connect/i);
      if (request.kind === 'discovery') assert.match(text, /discover|search/i);
      if (request.kind === 'ticket') assert.match(text, /ticket.*DEMO-1|DEMO-1.*ticket/i);
      if (request.kind === 'comments') assert.match(text, /comments.*DEMO-1|DEMO-1.*comments/i);
    }
    release();
    const result = await pending;
    assert.equal(result.code, 0, result.stderr); assert.equal(summary(result.stdout).counts.current, 1);
    assert.equal(result.stderr, '');
    assert.deepEqual(remote.requests.filter(request => request.kind === 'comments').map(request => request.startAt), [0, 1]);
    const generated = Object.values(tree(join(root, 'knowledge/generated'))).join('\n');
    assert.match(generated, /First complete comment/); assert.match(generated, /Second complete comment/);
    assert.doesNotMatch(progress.messages.join(''), forbidden);
  } finally { release(); await pending; rmSync(root, { recursive: true, force: true }); }
});

test('a missing discovery key stays unavailable until the detail response supplies a validated ticket key', async () => {
  const root = rootDirectory(); const progress = capture();
  const observations: Array<{ request: Request; text: string }> = [];
  const remote = jira([{ id: '4', discoveryKey: null, comments: ['Comment with detail key'] }], request => {
    observations.push({ request, text: progress.messages.at(-1) ?? '' });
  });
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    const result = await run(['sync', '--json'], root, { environment, fetch: remote.fetch, writeProgress: progress.writeProgress });
    assert.equal(result.code, 0, result.stderr); assert.equal(summary(result.stdout).counts.current, 1);
    const detail = observations.find(item => item.request.kind === 'ticket');
    assert.ok(detail); assert.match(detail.text, /reading ticket.*Ticket not available\./i);
    assert.doesNotMatch(detail.text, /DEMO-4|Ticket 4\./);
    const comment = observations.find(item => item.request.kind === 'comments');
    assert.ok(comment); assert.match(comment.text, /reading comments.*Ticket DEMO-4\./i);
    assert.doesNotMatch(progress.messages.join(''), forbidden);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('CLI warns and skips an unsafe ticket between healthy siblings without persisting its content', async () => {
  const root = rootDirectory(); const progress = capture();
  const remote = jira([{ id: '1', comments: ['Healthy first comment'] }, { id: '2', description: rejectedBody }, { id: '3', comments: ['Healthy last comment'] }]);
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    const note = join(root, 'knowledge/notes/human.md'); writeFileSync(note, 'Keep this human note byte for byte.\n');
    const result = await run(['sync', '--json'], root, { environment, fetch: remote.fetch, writeProgress: progress.writeProgress });
    assert.equal(result.code, 0, result.stderr);
    const value = summary(result.stdout);
    assert.equal(value.status, 'incomplete'); assert.equal(value.reason, 'safety-blocked'); assert.equal(value.safetyBlocked, 1);
    assert.equal(value.counts.current, 2); assert.equal(value.counts.failed, 1); assert.equal(value.processed, 3);
    assert.deepEqual(value.failures.map(failure => ({ code: failure.code, retryable: failure.retryable })), [{ code: 'safety-blocked', retryable: false }]);
    const warning = progress.messages.find(message => /Warning \[safety-blocked\]/.test(message));
    assert.ok(warning); assert.match(warning, /Ticket DEMO-2\./); assert.match(warning, /Reason: unsafe-link\. Field: description\./);
    assert.deepEqual(remote.requests.filter(request => request.kind === 'ticket').map(request => request.id), ['1', '2', '3']);
    const generated = Object.values(tree(join(root, 'knowledge/generated'))).join('\n');
    assert.match(generated, /Synthetic ticket 1/); assert.match(generated, /Synthetic ticket 3/); assert.doesNotMatch(generated, /Synthetic ticket 2/);
    assert.match(generated, /Healthy first comment/); assert.match(generated, /Healthy last comment/);
    assert.doesNotMatch(Object.values(tree(root)).join('\n'), forbidden);
    assert.doesNotMatch(progress.messages.join('') + result.stderr, forbidden);
    assert.equal(readFileSync(note, 'utf8'), 'Keep this human note byte for byte.\n');
    assert.equal(existsSync(join(root, '.contextory/state/output/pending.json')), false);
    const status = await run(['status', '--json'], root);
    assert.equal(status.code, 0); assert.equal(summary(status.stdout).safetyBlocked, 1);
    assert.equal(summary(status.stdout).reason, 'safety-blocked');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const recovery of ['new revision', 'explicit retry'] as const) test(`later-page unsafe comment preserves prior export and stays blocked until ${recovery}`, async () => {
  const root = rootDirectory(); const progress = capture();
  const ticket: Ticket = { id: '1', comments: ['Original first comment', 'Original later comment'] };
  const remote = jira([ticket]);
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    const dependencies = { environment, fetch: remote.fetch, writeProgress: progress.writeProgress };
    const baseline = await run(['sync', '--json'], root, dependencies); assert.equal(baseline.code, 0, baseline.stderr);
    const generated = tree(join(root, 'knowledge/generated')); const cache = tree(join(root, '.contextory/cache'));
    assert.ok(Object.entries(generated).some(([path, body]) => path.startsWith('concepts/') && body.includes('Original later comment')));
    ticket.comments = ['Uncommitted first-page replacement', rejectedBody]; ticket.updated = '2026-10-02T00:00:00Z';
    remote.requests.length = 0; progress.messages.length = 0;
    const rejected = await run(['sync', '--json'], root, dependencies);
    assert.equal(rejected.code, 0, rejected.stderr); assert.equal(summary(rejected.stdout).safetyBlocked, 1);
    assert.deepEqual(remote.requests.filter(request => request.kind === 'comments').map(request => request.startAt), [0, 1]);
    const warning = progress.messages.find(message => /Warning \[safety-blocked\]/.test(message));
    assert.ok(warning); assert.match(warning, /Ticket DEMO-1\./); assert.match(warning, /Field: comment\./);
    assert.deepEqual(tree(join(root, 'knowledge/generated')), generated, 'the prior ticket and every comment remain byte-identical');
    assert.deepEqual(tree(join(root, '.contextory/cache')), cache, 'neither unsafe content nor partial replacement enters the private cache');
    assert.doesNotMatch(Object.values(tree(root)).join('\n'), /rejected-private|Uncommitted first-page replacement/);
    for (const command of ['resume', 'sync']) {
      remote.requests.length = 0;
      const unchanged = await run([command, '--json'], root, dependencies);
      assert.equal(unchanged.code, 0, unchanged.stderr); assert.equal(summary(unchanged.stdout).safetyBlocked, 1);
      assert.equal(summary(unchanged.stdout).processed, 0);
      assert.equal(remote.requests.filter(request => ['ticket', 'comments', 'relationships'].includes(request.kind)).length, 0, 'blocked unchanged work is not automatically fetched again');
      assert.deepEqual(tree(join(root, 'knowledge/generated')), generated);
    }
    ticket.comments = ['Repaired first comment', 'Repaired later comment'];
    if (recovery === 'new revision') ticket.updated = '2026-10-03T00:00:00Z';
    remote.requests.length = 0;
    const recovered = await run(recovery === 'new revision' ? ['sync', '--json'] : ['resume', '--retry-failed', '--json'], root, dependencies);
    assert.equal(recovered.code, 0, recovered.stderr); assert.equal(summary(recovered.stdout).safetyBlocked, 0);
    assert.equal(summary(recovered.stdout).counts.current, 1); assert.equal(summary(recovered.stdout).status, 'complete');
    assert.deepEqual(remote.requests.filter(request => request.kind === 'comments').map(request => request.startAt), [0, 1]);
    assert.match(Object.values(tree(join(root, 'knowledge/generated'))).join('\n'), /Repaired later comment/);
    assert.doesNotMatch(progress.messages.join('') + recovered.stderr, forbidden);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('safety warnings do not turn a bounded unfinished scan into a successful exit', async () => {
  const root = rootDirectory(); const remote = jira([{ id: '1' }, { id: '2', description: rejectedBody }, { id: '3' }]);
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    const result = await run(['sync', '--batch-size', '2', '--repetitions', '1', '--json'], root, { environment, fetch: remote.fetch, writeProgress: () => {} });
    assert.equal(result.code, 3, result.stderr);
    const value = summary(result.stdout); assert.equal(value.safetyBlocked, 1); assert.equal(value.discovery.complete, false);
    assert.equal(value.reason, 'limits'); assert.equal(value.status, 'incomplete');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('comment retrieval failures identify the ticket and remain failures alongside safety warnings', async () => {
  const root = rootDirectory(); const progress = capture();
  const remote = jira([{ id: '1', description: rejectedBody }, { id: '2', comments: ['Incomplete first page', 'Unreachable later page'], commentFailureAt: 1 }, { id: '3' }]);
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    const result = await run(['sync', '--json'], root, { environment, fetch: remote.fetch, writeProgress: progress.writeProgress });
    assert.equal(result.code, 3, result.stderr);
    const value = summary(result.stdout); assert.equal(value.safetyBlocked, 1); assert.equal(value.counts.current, 1); assert.equal(value.counts.failed, 2);
    assert.equal(value.reason, 'failures');
    assert.ok(progress.messages.some(message => /DEMO-2/.test(message) && /access-denied|retrieval-failed/i.test(message)));
    assert.doesNotMatch(Object.values(tree(join(root, 'knowledge/generated'))).join('\n'), /Incomplete first page|Unreachable later page/);
    assert.doesNotMatch(progress.messages.join('') + result.stdout + result.stderr, forbidden);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a real output failure remains fatal after a safety warning and never echoes arbitrary error payloads', async () => {
  const root = rootDirectory(); const progress = capture(); const remote = jira([{ id: '1', description: rejectedBody }, { id: '2' }]);
  const write = RecoverableOutputWriter.prototype.write;
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    RecoverableOutputWriter.prototype.write = function () { throw new OutputError('disk-full', 'private-remote-marker'); };
    const result = await run(['sync', '--json'], root, { environment, fetch: remote.fetch, writeProgress: progress.writeProgress });
    assert.equal(result.code, 2); assert.equal(result.stdout, ''); assert.match(result.stderr, /Output error \[disk-full\]/);
    assert.match(progress.messages.join(''), /Warning \[safety-blocked\]/);
    assert.doesNotMatch(progress.messages.join('') + result.stderr, forbidden);
  } finally { RecoverableOutputWriter.prototype.write = write; rmSync(root, { recursive: true, force: true }); }
});

for (const key of ['DEMO-1\nprivate-key-marker', 'private-key-marker', 'https://private-key-marker.invalid/ticket']) test(`untrusted ticket display key is not rendered in CLI progress (${JSON.stringify(key)})`, async () => {
  const root = rootDirectory(); const progress = capture(); const remote = jira([{ id: '1', key, description: rejectedBody }]);
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    const result = await run(['sync', '--json'], root, { environment, fetch: remote.fetch, writeProgress: progress.writeProgress });
    if (key.includes('\n')) {
      // Invalid state metadata is still fatal; the warning policy does not weaken structural validation.
      assert.equal(result.code, 2); assert.equal(result.stdout, ''); assert.match(result.stderr, /invalid or unsupported metadata/);
    } else {
      assert.equal(result.code, 0, result.stderr); assert.equal(summary(result.stdout).safetyBlocked, 1);
      assert.match(progress.messages.join(''), /safety-blocked/);
    }
    assert.doesNotMatch(progress.messages.join('') + result.stdout + result.stderr, /private-key-marker|\u001b/);
    assert.doesNotMatch(progress.messages.join('') + result.stderr, forbidden);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const id of ['private-id-marker', '1\nprivate-id-marker', 'https://private-id-marker.invalid/ticket']) test(`invalid immutable Jira ID is not echoed by progress (${JSON.stringify(id)})`, async () => {
  const root = rootDirectory(); const progress = capture(); const remote = jira([{ id }]);
  try {
    assert.equal((await run(configArgs, root)).code, 0);
    const result = await run(['sync', '--json'], root, { environment, fetch: remote.fetch, writeProgress: progress.writeProgress });
    assert.equal(result.code, 3, result.stderr); assert.equal(summary(result.stdout).processed, 0);
    assert.equal(summary(result.stdout).safetyBlocked, 0);
    assert.equal(remote.requests.filter(request => ['ticket', 'comments', 'relationships'].includes(request.kind)).length, 0);
    assert.doesNotMatch(progress.messages.join('') + result.stdout + result.stderr, /private-id-marker|\u001b/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('distributed executable sends live progress to stderr while stdout remains JSON only', () => {
  const root = rootDirectory();
  try {
    const initialized = spawnSync(process.execPath, [executable, 'init', '--connector', 'storyboard-fixture', '--output', 'knowledge'], { cwd: root, encoding: 'utf8' });
    assert.equal(initialized.status, 0, initialized.stderr);
    const result = spawnSync(process.execPath, [executable, 'sync', '--json'], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); assert.equal(summary(result.stdout).counts.current, 3);
    assert.match(result.stderr, /discover|ticket|export/i); assert.match(result.stderr, /DEMO-/);
    assert.doesNotMatch(result.stderr, forbidden);
    const status = spawnSync(process.execPath, [executable, 'status', '--json'], { cwd: root, encoding: 'utf8' });
    assert.equal(status.status, 0, status.stderr); assert.equal(status.stderr, ''); summary(status.stdout);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
