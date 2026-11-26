// Synthetic HTTP boundary. Never contacts GitHub.
import assert from 'node:assert/strict';
const repo = '/repos/example/stories';
const date = '2026-11-25T12:00:00Z';
const issue = number => ({ number, title: `Example story ${number}`, body: 'Una marca para café.\n\n## Criterios de aceptación\n- [ ] Conservar SVG.', state: number === 1 ? 'open' : 'closed', created_at: date, updated_at: date, comments: 1 });
globalThis.fetch = async (input, options) => {
  const url = new URL(String(input));
  assert.equal(url.origin, 'https://api.github.com');
  assert.equal(options.method, 'GET');
  assert.equal(options.redirect, 'error');
  assert.equal(new Headers(options.headers).get('authorization'), 'Bearer packed-github-token');
  if (url.pathname === repo) return Response.json({ id: 10, full_name: 'example/stories' });
  if (url.pathname === repo + '/issues') {
    assert.equal(url.searchParams.get('state'), 'all');
    return Response.json([issue(1), { number: 2, pull_request: {} }, issue(3)]);
  }
  if (/\/issues\/[13]$/.test(url.pathname)) return Response.json(issue(Number(url.pathname.at(-1))));
  if (/\/issues\/[13]\/comments$/.test(url.pathname)) return Response.json([{ id: 11, body: 'Revisión de prueba.', created_at: date, updated_at: date }]);
  assert.fail('Unexpected packed GitHub operation');
};
