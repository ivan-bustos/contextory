import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeOutputContent, OutputError } from '../src/output/policy.js';
import { normalizeJiraRichText } from '../src/connectors/jira/rich-text.js';
import { normalizeJiraComment } from '../src/connectors/jira/normalize.js';
import { renderNormalizedBundle } from '../src/export/normalized.js';
import { available } from '../src/core/model.js';
import { fixture, ticket, exportOptions, options } from './normalized-fixture.js';

const richText = (text: string) => normalizeJiraRichText({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
function unsafe(content: string, reason = 'unsafe-link'): void {
  assert.throws(() => assertSafeOutputContent(content), error => error instanceof OutputError && error.code === 'unsafe-content' && error.reason === reason && error.field === 'generated-document');
}

test('Jira unlinked HTTPS prose exports without treating Markdown escapes as actual URL backslashes', () => {
  for (const text of ['See https://example.invalid/path', 'See https://example.invalid/a_b-c?q=hello&mode=full', 'See www.example.invalid/path', '中文 😀 https://example.invalid/path']) {
    const description = richText(text);
    assert.ok('value' in description);
    assert.doesNotThrow(() => assertSafeOutputContent(description.value!.text));
    const rendered = renderNormalizedBundle([{ ...ticket(), description }], exportOptions);
    assert.ok(Object.values(rendered.files).some(content => content.includes(description.value!.text)), 'Source Markdown bytes are preserved, not rewritten');
  }
  const description = normalizeJiraRichText({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Reference', marks: [{ type: 'link', attrs: { href: 'https://example.invalid/path' } }] }] }] });
  assert.doesNotThrow(() => renderNormalizedBundle([{ ...ticket(), description }], exportOptions));
  assert.doesNotThrow(() => assertSafeOutputContent('| Left | Right |\n| ---- | ---- |\n|www.example.com|other|'));
});

test('Jira wiki-style links followed by prose retain safe escaped closing brackets', () => {
  for (const url of [
    'https://example.invalid',
    'https://example.invalid:443',
    'https://example.invalid/browse/DEMO-7',
    'https://example.invalid/browse/DEMO-7?focusedCommentId=100&page=comment-tabpanel#comment-100',
    'https://example.invalid/a_b-c?q=hello&view=full',
    'www.example.invalid/browse/DEMO-7',
  ]) {
    const source = `Context [DEMO-7|${url}] (follow-up).`;
    for (const description of [normalizeJiraRichText(source), richText(source)]) {
      assert.ok('value' in description);
      const before = JSON.stringify(description);
      const rendered = renderNormalizedBundle([{ ...ticket(), description }], exportOptions);
      assert.equal(JSON.stringify(description), before, 'Source field is not rewritten');
      if (description.value!.format === 'markdown') {
        assert.doesNotThrow(() => assertSafeOutputContent(description.value!.text));
        assert.ok(Object.values(rendered.files).some(content => content.includes(description.value!.text)), 'Source Markdown bytes survive the export');
      }
    }
  }
});

test('wiki-style URL boundaries retain literal backslash, credential and raw-context protection', () => {
  for (const url of [
    'https://example.invalid/private\\',
    String.raw`https://example.invalid/\private`,
    'https://example.invalid/%5cprivate',
    'https://name:pass@example.invalid/path',
    'https://example.invalid/path?sig=x',
    'https://example.invalid/path]?sig=x',
    'https://example.invalid/path?access_token=short',
    'www.example.invalid/path?sig=x',
    'https://example.invalid/&bsol;',
    'https://example.invalid/&copy;',
  ]) {
    const source = `Context [DEMO-7|${url}] (follow-up).`;
    for (const description of [normalizeJiraRichText(source), richText(source)]) {
      assert.throws(() => renderNormalizedBundle([{ ...ticket(), description }], exportOptions), error => error instanceof OutputError && error.reason === 'unsafe-link' && error.field === 'description');
    }
  }
  const escaped = String.raw`https://example\.invalid/path\]`;
  for (const source of [
    `\`\`\`text\n${escaped}\n\`\`\``,
    `---\nresource: ${escaped}\n---\nBody`,
    `[label](<${escaped}>)`,
    `<a href="${escaped}">label</a>`,
    `[label](safe.md "${escaped}")`,
    `[label][reference]\n\n[reference]: <${escaped}>`,
  ]) unsafe(source);
});

test('actual backslashes, unsafe schemes, credentials and signed URLs remain rejected', () => {
  for (const text of [String.raw`See https://example.invalid\private`, String.raw`See https://example.invalid\.private`, 'See https://example.invalid/%5cprivate', 'See https://example.invalid/?access_token=example', 'See www.example.invalid/?sig=example']) {
    const description = richText(text);
    assert.ok('value' in description); unsafe(description.value!.text);
  }
  for (const content of ['[x](file:///tmp/example)', '[x](javascript:example)', '[x](data:text/plain,example)', '[x](https://name:example@example.invalid)', String.raw`[x](https://example.invalid\private)`, '[x](../../outside)', '<https://example.invalid/?sig=example>', '<a href="file:///tmp/example">x</a>']) unsafe(content);
  for (const url of ['https://example.com/path(foo)?sig=short', "https://example.com/a'b?sig=short", 'https://example.com/a]b?sig=short', 'www.example.com/path(foo)?sig=short']) {
    unsafe(url);
    const description = richText(url); assert.ok('value' in description); unsafe(description.value!.text);
  }
  unsafe('password = "synthetic-example"', 'credential-shaped-text');
  unsafe('-----BEGIN PRIVATE KEY-----', 'credential-shaped-text');
  unsafe('Authorization: Bearer synthetic-example', 'credential-shaped-text');
  unsafe('text\u0000text', 'invalid-text');
});

test('raw coverage remains for code, metadata, alt text, titles, reference labels and code info', () => {
  for (const content of [
    '```js\nconst password = "example-value";\n```',
  ]) unsafe(content, 'credential-shaped-text');
  for (const content of [
    '```yaml\nurl: file:///tmp/example\n```',
    '```text\nhttps://example.invalid/?sig=example\n```',
    '![https://example.invalid/?sig=example](image.png)',
    '[ok](safe.md "https://example.invalid/?sig=example")',
    String.raw`[https://example\.com/a(b)?sig=example](safe.md)`,
    String.raw`[https://example\.com/a(b)?sig=example][reference]

[reference]: safe.md`,
    '[ok][https://example.invalid/?sig=example]\n\n[https://example.invalid/?sig=example]: safe.md',
    '```https://example.invalid/?sig=example\nexample\n```',
    '```text https://example.invalid/?sig=example\nexample\n```',
    String.raw`---
resource: https://example\.invalid/path
---
Body`,
    String.raw`---
resource: https://example\.invalid/path`,
    '---\nresource: file:///tmp/example\n---\nBody',
    '---\nresource: www.example.com/?sig=example\n---\nBody',
    "---\nresource: https://example.com/a'b?sig=example\n---\nBody",
    '---\nresource: https://example.com/a(b)?sig=example\n---\nBody',
    '\uFEFF---\r\nresource: https://example.invalid/?sig=example\r\n---  \r\nBody',
  ]) unsafe(content);
  assert.doesNotThrow(() => assertSafeOutputContent('```html\n<img src="file:///tmp/example">\n```'));
  assert.doesNotThrow(() => assertSafeOutputContent('Example: `file:///tmp/cache`'));
  assert.doesNotThrow(() => assertSafeOutputContent('```text\nhttps://example.invalid/path\n```'));
});

test('safe reason and field categories use exporter-owned boundaries, including Unicode offsets', () => {
  const bad = available({ format: 'markdown' as const, text: '中文 😀\n\n## Comment\n\nurl: file:///tmp/example' });
  for (const field of ['description', 'acceptanceCriteria'] as const) {
    assert.throws(() => renderNormalizedBundle([{ ...ticket(), [field]: bad }], exportOptions), error => error instanceof OutputError && error.reason === 'unsafe-link' && error.field === (field === 'description' ? 'description' : 'acceptance-criteria'));
  }
  const first = fixture()[0]!;
  assert.ok('items' in first.comments);
  const comments = { state: 'complete' as const, items: first.comments.items!.map(comment => ({ ...comment, body: bad })) };
  assert.throws(() => renderNormalizedBundle([{ ...first, title: available('中文 😀'), comments }], exportOptions), error => error instanceof OutputError && error.reason === 'unsafe-link' && error.field === 'comment');
  assert.throws(() => renderNormalizedBundle([{ ...ticket(), description: available({ format: 'markdown', text: 'password = "synthetic-example"' }) }], exportOptions), error => error instanceof OutputError && error.reason === 'credential-shaped-text' && error.field === 'description');
  assert.throws(() => renderNormalizedBundle([{ ...ticket(), title: available('password = "synthetic-example"') }], exportOptions), error => error instanceof OutputError && error.reason === 'credential-shaped-text' && error.field === 'generated-document');
  assert.throws(() => assertSafeOutputContent('url: file:///tmp/example', 'index.md', [{ start: 1, end: 5, field: 'comment' }]), error => error instanceof OutputError && error.field === 'generated-document');
});

const commentDocument = (node: unknown) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [node] }] });
function exportComment(body: unknown) {
  const first = ticket();
  const comment = normalizeJiraComment({ id: 'synthetic-comment', body }, { ...options, ticket: first.identity });
  return renderNormalizedBundle([{ ...first, comments: { state: 'complete', items: [comment] } }], exportOptions);
}

test('Jira smart links, whole URL labels and formatted URLs export from comments without rewriting source', () => {
  for (const url of ['https://example.invalid/path', 'https://example.invalid/a_b-c?page=1&view=full', 'https://example.invalid/a(b)']) {
    const nodes: unknown[] = [{ type: 'inlineCard', attrs: { url } }];
    for (const marks of [[{ type: 'link', attrs: { href: url } }], [{ type: 'link', attrs: { href: 'https://other.invalid/reference' } }], [{ type: 'strong' }], [{ type: 'em' }], [{ type: 'strike' }], [{ type: 'strong' }, { type: 'em' }]]) nodes.push({ type: 'text', text: url, marks });
    for (const node of nodes) {
      const body = commentDocument(node); const normalized = normalizeJiraRichText(body);
      assert.ok('value' in normalized);
      const rendered = exportComment(body);
      assert.ok(Object.values(rendered.files).some(content => content.includes(normalized.value!.text)), 'Normalized comment bytes are preserved');
    }
  }
});

test('full URL labels and formatting boundaries retain unsafe-link checks with safe comment attribution', () => {
  for (const url of ['https://example.invalid/a(b)?sig=x', "https://example.invalid/a'b?sig=x", 'https://example.invalid/a]b?sig=x', 'https://example.invalid/a"b?sig=x', 'https://example.invalid/a|b?sig=x', 'https://example.invalid/%5cprivate', 'https://name:pass@example.invalid/path', String.raw`https://example.invalid\private`]) {
    for (const marks of [[{ type: 'link', attrs: { href: 'https://safe.invalid/path' } }], [{ type: 'strong' }], [{ type: 'em' }], [{ type: 'strong' }, { type: 'em' }]]) {
      assert.throws(() => exportComment(commentDocument({ type: 'text', text: url, marks })), error => error instanceof OutputError && error.reason === 'unsafe-link' && error.field === 'comment');
    }
  }
  for (const source of [
    String.raw`**https://example\.invalid/path**?sig=x`,
    String.raw`**https://example\.invalid/path**` + '`' + String.raw`https://code.invalid/\private)` + '`',
    String.raw`*https://example\.invalid/path*` + '`https://code.invalid/?sig=x`',
    String.raw`[https://example\.invalid/path][reference]` + '\n\n[reference]: safe.md',
    String.raw`[See https://example\.invalid/a(b)?sig=x](safe.md)`,
    '[`https://example.invalid/?sig=x`](safe.md)',
    String.raw`[https://example\.invalid/path](safe.md "https://other.invalid/?sig=x")`,
    String.raw`[https://example\.invalid/path](file:///tmp/example)`,
  ]) unsafe(source);
  for (const entity of ['&#0;', '&#x0;', '&#x110000;', '&#10;', '&#x1f;', '&#x7f;', '&copy;', '&bsol;', '&amp;amp;#0;', '&amp;amp;#92;', '&amp;amp;amp;#0;']) {
    unsafe(`[https://example.invalid/${entity}](safe.md)`);
    unsafe(`**https://example\\.invalid/${entity}**`);
  }
});
