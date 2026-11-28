// Synthetic HTTP boundary for the installed-package smoke test. Never contacts Jira.
import assert from 'node:assert/strict';
const site = 'https://packed-fixture.atlassian.net';
const gateway = 'https://api.atlassian.com/ex/jira/packed-cloud';
const redactionFixture = process.env.CTY_PACK_JIRA_REDACTION === '1';
const adfText = text => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const authorization = `Basic ${Buffer.from('packed-user@example.invalid:packed-token-sentinel').toString('base64')}`;
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  assert.equal(options.redirect, 'error');
  assert.equal(options.credentials, 'omit');
  const headers = new Headers(options.headers);
  const response = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.href === `${site}/_edge/tenant_info`) {
    assert.equal(headers.has('authorization'), false);
    return response({ cloudId: 'packed-cloud' });
  }
  assert.equal(url.origin, 'https://api.atlassian.com');
  assert.ok(url.pathname.startsWith('/ex/jira/packed-cloud/rest/api/3/'));
  assert.equal(headers.get('authorization'), authorization);
  if (process.env.CTY_PACK_FAILURE) return new Response('opaque remote body', { status: Number(process.env.CTY_PACK_FAILURE) });
  const path = url.href.slice(gateway.length).split('?')[0];
  if (path === '/rest/api/3/serverInfo') return response({ baseUrl: site });
  if (path === '/rest/api/3/project/DEMO') return response({ id: '10', key: 'DEMO' });
  if (path === '/rest/api/3/myself') return response({ accountId: 'packed-account', active: true });
  if (path === '/rest/api/3/search/jql') {
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body); const offset = Number(body.nextPageToken ?? 0);
    const all = ['1', '2']; const end = Math.min(all.length, offset + body.maxResults);
    return response({ issues: all.slice(offset, end).map(id => ({ id, fields: { updated: '2026-10-01T00:00:00Z' } })), isLast: end === all.length, ...(end < all.length ? { nextPageToken: String(end) } : {}) });
  }
  assert.equal(options.method, 'GET');
  if (process.env.CTY_PACK_COMMENT_PERMISSION === '1' && path === '/rest/api/3/issue/2/comment') return new Response('private-comment-error-body', { status: 403 });
  if (process.env.CTY_PACK_UNSAFE_COMMENT === '1' && path === '/rest/api/3/issue/1/comment') return response({ startAt: 0, total: 1, comments: [{ id: '900', body: 'https://blocked-user:blocked-private-marker@blocked.invalid/path', created: '2026-10-01T00:00:00Z' }] });
  if (redactionFixture && /^\/rest\/api\/3\/issue\/[12]\/comment$/.test(path)) return response({ startAt: 0, total: 1, comments: [{ id: '900', body: adfText('Cédula nro. # 81.234.567. Comment remains.'), created: '2026-10-01T00:00:00Z' }] });
  if (/^\/rest\/api\/3\/issue\/[12]\/comment$/.test(path)) return response({ startAt: 0, total: 1, comments: [{ id: '900', body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Synthetic comment evidence. ' }, { type: 'inlineCard', attrs: { url: 'https://example.invalid/comment' } }, { type: 'text', text: ' ' }, { type: 'text', text: 'https://example.invalid/formatted', marks: [{ type: 'strong' }] }] }] }, created: '2026-10-01T00:00:00Z' }] });
  const match = /^\/rest\/api\/3\/issue\/([12])$/.exec(path);
  assert.ok(match, 'Unexpected HTTP operation in packed Jira smoke');
  const id = match[1];
  if (String(url.searchParams.get('fields')).includes('parent')) return response({ id, fields: { parent: null, subtasks: [], issuelinks: [] } });
  return response({ id, key: `DEMO-${id}`, fields: { summary: `Packed synthetic requirement ${id}`, description: adfText(redactionFixture ? 'Cédula: 91.234.567. Pedido: 71.234.567.' : 'Bounded export reference: https://example.invalid/path'), created: '2026-10-01T00:00:00Z', updated: '2026-10-01T00:00:00Z', status: { id: '1', name: 'Open' }, project: { id: '10', key: 'DEMO', name: 'Synthetic project' }, attachment: [] } });
};
