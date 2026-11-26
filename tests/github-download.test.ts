import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
const { run } = await import(pathToFileURL(resolve('dist/cli/main.js')).href) as typeof import('../src/cli/main.js');
import { extractAcceptanceCriteria } from '../src/connectors/github/source.js';

const repo = 'example/stories';
const endpoint = '/repos/' + repo;
const clock = '2026-11-25T12:00:00Z';
const newer = '2026-11-25T12:30:00Z';
const original = 'Una marca para café.\n\n## Acceptance criteria\n- [ ] Conservar SVG.\n- [x] Probar PDF.\n\n## Notes\nNot criteria.';
const story = (number: number, time = clock) => ({
  number, title: 'Mi marca ' + number, body: original, state: number === 1 ? 'open' : 'closed',
  created_at: clock, updated_at: time, comments: number === 1 ? 2 : 0,
});
const comment = (id: number) => ({ id, body: 'Réponse de prueba', created_at: clock, updated_at: clock, user: { email: 'owner@example.test' } });

test('criteria heading excludes fences, preserves Markdown and ends before a sibling section', () => {
  assert.equal(extractAcceptanceCriteria('~~~md\n## Acceptance criteria\nwrong\n~~~\n## Criterios de aceptación\n- [ ] Ñ\n\n## Next\nnot criteria'), '- [ ] Ñ');
  assert.equal(extractAcceptanceCriteria('No criteria.'), undefined);
});

test('CLI downloads paginated issue bodies and comments, skips PRs, preserves resume and retries', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'contextory-gh-'));
  try {
    const config = { schemaVersion: 2, provider: { name: 'github', instance: 'example-stories',
      scope: { kind: 'repository', value: repo }, credentialReference: 'env:TEST_GH' }, downloadDirectory: 'issues',
    limits: { pageSize: 2, maxTickets: 1 } };
    const configure = () => writeFileSync(join(cwd, 'contextory.config.json'), JSON.stringify(config));
    configure();
    let edited = false;
    let badComments = false;
    let calls = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      calls++;
      const u = new URL(String(input));
      assert.equal(u.origin, 'https://api.github.com');
      assert.equal(init?.method, 'GET');
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fake-token');
      const response = (data: unknown, next?: number) => Response.json(data, next === undefined ? {} : {
        headers: { Link: '<https://api.github.com' + u.pathname + '?page=' + next + '>; rel="next"' },
      });
      const page = u.searchParams.get('page');
      if (u.pathname === endpoint) return response({ id: 10, full_name: repo });
      if (u.pathname === endpoint + '/issues') {
        assert.equal(u.searchParams.get('state'), 'all');
        return page === '1' ? response([story(1, edited ? newer : clock), { number: 2, pull_request: {} }], 2) : response([story(3)]);
      }
      if (u.pathname === endpoint + '/issues/1') return response(story(1, edited ? newer : clock));
      if (u.pathname === endpoint + '/issues/3') return response(story(3));
      if (u.pathname === endpoint + '/issues/1/comments') return page === '1' ? response([comment(11)], 2) :
        badComments ? response([comment(11)]) : response([comment(12)]);
      if (u.pathname === endpoint + '/issues/3/comments') return response([]);
      throw new Error('Unexpected HTTP request');
    };
    const cli = (action: string, ...flags: string[]) => run([action, '--json', ...flags], cwd, { environment: { TEST_GH_TOKEN: 'fake-token' }, fetch });
    assert.equal((await cli('validate-config')).code, 0);
    assert.equal(calls, 0);
    assert.equal((await cli('start')).code, 3);
    assert.equal((await cli('resume')).code, 0);
    const dir = join(cwd, 'issues');
    const files = () => readdirSync(dir).map(name => [name, readFileSync(join(dir, name), 'utf8')] as const);
    const before = files();
    assert.equal(before.length, 2);
    const first = before.map(([, bytes]) => JSON.parse(bytes)).find(record => record.ticket.identity.immutableId === '10:1');
    assert.equal(first.ticket.description.value.text, original);
    assert.equal(first.ticket.acceptanceCriteria.value.text, '- [ ] Conservar SVG.\n- [x] Probar PDF.');
    assert.equal(first.ticket.comments.items.length, 2);
    assert.ok(!before.some(([, bytes]) => bytes.includes('owner@example.test') || bytes.includes('fake-token')));
    config.limits.maxTickets = 20;
    configure();
    assert.equal((await cli('start')).code, 0);
    assert.deepEqual(files(), before);
    edited = true;
    badComments = true;
    const failed = await cli('start', '--verbose');
    assert.equal(failed.code, 3);
    assert.match(failed.stderr, /Validating GitHub access/);
    assert.match(failed.stderr, /reading comments|reading-comments/i);
    assert.match(failed.stderr, /retrieval-failed/);
    assert.doesNotMatch(failed.stderr, /example\/stories|fake-token|Mi marca|Jira access/);
    assert.deepEqual(files(), before);
    badComments = false;
    assert.equal((await cli('resume')).code, 0);
    assert.equal(files().map(([, bytes]) => JSON.parse(bytes)).find(record => record.ticket.identity.immutableId === '10:1').conversion.reason, 'updated');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('CLI rejects a foreign pagination link without sending credentials there', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'contextory-gh-'));
  try {
    writeFileSync(join(cwd, 'contextory.config.json'), JSON.stringify({ schemaVersion: 2, provider: {
      name: 'github', instance: 'fixture', scope: { kind: 'repository', value: repo },
    }, downloadDirectory: 'issues' }));
    const calls: string[] = [];
    const outcome = await run(['start', '--json'], cwd, { environment: { CONTEXTORY_GITHUB_TOKEN: 'fake-token' },
      fetch: async input => {
        const url = new URL(String(input)); calls.push(url.origin);
        if (url.pathname === endpoint) return Response.json({ id: 10, full_name: repo });
        return Response.json([story(1)], { headers: { Link: '<https://outside.example/issues?page=2>; rel="next"' } });
      } });
    assert.equal(outcome.code, 3);
    assert.deepEqual(calls, ['https://api.github.com', 'https://api.github.com']);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
