import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { available, sourceIdentityKey } from '../src/core/model.js';
import type { Field, NormalizedTicket, TextContent } from '../src/core/model.js';
import { assertNormalizedTicket } from '../src/core/validation.js';
import { normalizeJiraComment, normalizeJiraIssue, normalizeJiraTimestamp } from '../src/connectors/jira/normalize.js';
import { normalizeJiraRichText, safeJiraHttpUrl } from '../src/connectors/jira/rich-text.js';

const options = { instance: 'stable-cloud-id', siteUrl: 'https://example.atlassian.net', observedAt: '2026-10-08T10:00:00Z', acceptanceCriteriaField: 'customfield_10042' };
const ticket = { connector: 'jira-cloud', instance: options.instance, immutableId: '10001' };
const issue = (): Record<string, unknown> => JSON.parse(readFileSync('fixtures/jira/issue.json', 'utf8')) as Record<string, unknown>;
const comment = (): Record<string, unknown> => JSON.parse(readFileSync('fixtures/jira/comment.json', 'utf8')) as Record<string, unknown>;
const fields = (value: Record<string, unknown>): Record<string, unknown> => value.fields as Record<string, unknown>;
const text = (value: Field<TextContent>): string => {
  assert.ok(value.state === 'available' || value.state === 'partial', `Expected text, received ${value.state}`);
  return value.value.text;
};
const doc = (...content: unknown[]) => ({ version: 1, type: 'doc', content });
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content });
const leaf = (value: string, marks?: unknown[]) => ({ type: 'text', text: value, ...(marks ? { marks } : {}) });
const item = (value: string) => ({ type: 'listItem', content: [paragraph(leaf(value))] });
function assertPartial(value: Field<TextContent>, code?: string): void {
  assert.equal(value.state, 'partial');
  if (value.state !== 'partial') return;
  assert.match(value.value.text, /Partial Jira content/);
  if (code) assert.ok(value.diagnostics.some(entry => entry.code === code), `Expected ${code}, received ${JSON.stringify(value.diagnostics)}`);
}

function visit(value: unknown, fn: (node: Record<string, unknown>) => void): void {
  if (!value || typeof value !== 'object') return;
  if (!Array.isArray(value)) fn(value as Record<string, unknown>);
  for (const child of Object.values(value)) if (typeof child === 'object') visit(child, fn);
}

test('Jira fixture normalizes to a complete portable record with stable identity and source links', () => {
  const normalized = normalizeJiraIssue(issue(), options);
  assertNormalizedTicket(normalized);
  assert.deepEqual(normalized.identity, ticket);
  assert.deepEqual(normalized.displayKey, available('DEMO-7'));
  assert.deepEqual(normalized.title, available('Retain requirements, 日本語 and 🐙'));
  assert.deepEqual(normalized.createdAt, available('2026-10-01T08:30:00.000+00:00'));
  assert.deepEqual(normalized.updatedAt, available('2026-10-07T17:45:12.123-04:30'));
  assert.deepEqual(normalized.evidence.sourceVersion, normalized.updatedAt);
  assert.equal(normalized.evidence.observedAt, options.observedAt);
  assert.equal(normalized.sourceUrls[0]?.url, `${options.siteUrl}/rest/api/3/issue/10001`);
  assert.equal(normalized.description.state, 'available');
  assert.match(text(normalized.description), /日本語 \/ 🐙/);
  assert.equal(normalized.vendorMetadata.acceptanceCriteriaField, 'customfield_10042');
  assert.deepEqual(normalized.vendorMetadata.project, { id: '10100', key: 'DEMO', name: 'Synthetic demo' });
  assert.deepEqual(normalized.vendorMetadata.issueType, { id: '10002', name: 'Story', subtask: false });
});

test('the description golden preserves meaningful structure and Unicode in standard Markdown', () => {
  const output = text(normalizeJiraIssue(issue(), options).description);
  assert.equal(output, readFileSync('fixtures/jira/description.md', 'utf8').replace(/\n$/, ''));
  const root = unified().use(remarkParse).use(remarkGfm).parse(output);
  const types: string[] = [];
  visit(root, node => { if (typeof node.type === 'string') types.push(node.type); });
  for (const type of ['heading', 'paragraph', 'list', 'listItem', 'table', 'tableRow', 'tableCell', 'code', 'link', 'blockquote', 'strong']) assert.ok(types.includes(type), type);
  assert.equal(types.includes('html'), false);
});

test('mutable keys and URLs are not identity, while different cloud instances remain distinct', () => {
  const raw = issue();
  const first = normalizeJiraIssue(raw, options);
  raw.key = 'RENAMED-999';
  const renamed = normalizeJiraIssue(raw, { ...options, siteUrl: 'https://renamed.atlassian.net' });
  assert.equal(sourceIdentityKey(first.identity), sourceIdentityKey(renamed.identity));
  assert.notEqual(sourceIdentityKey(first.identity), sourceIdentityKey(normalizeJiraIssue(raw, { ...options, instance: 'second-cloud' }).identity));
  assert.equal(renamed.sourceUrls[0]?.url, 'https://renamed.atlassian.net/rest/api/3/issue/10001');
});

test('acceptance criteria mapping distinguishes unconfigured, absent, unsupported and known empty', () => {
  const raw = issue();
  const { acceptanceCriteriaField: _ignored, ...unconfigured } = options;
  assert.equal(normalizeJiraIssue(raw, unconfigured).acceptanceCriteria.state, 'unconfigured');
  assert.equal(normalizeJiraIssue(raw, { ...options, acceptanceCriteriaField: 'customfield_999' }).acceptanceCriteria.state, 'missing');
  fields(raw).customfield_10042 = { value: 'An option is not acceptance-criteria prose' };
  assert.equal(normalizeJiraIssue(raw, options).acceptanceCriteria.state, 'unsupported');
  for (const empty of ['', null, doc()]) {
    fields(raw).customfield_10042 = empty;
    assert.equal(normalizeJiraIssue(raw, options).acceptanceCriteria.state, 'available');
    assert.equal(text(normalizeJiraIssue(raw, options).acceptanceCriteria), '');
  }
  fields(raw).customfield_10042 = 'Do not guess a heading in the description';
  assert.equal(text(normalizeJiraIssue(raw, options).acceptanceCriteria), fields(raw).customfield_10042);
  assert.throws(() => normalizeJiraIssue(raw, { ...options, acceptanceCriteriaField: 'Acceptance Criteria' }), /customfield/);
  assert.throws(() => normalizeJiraIssue(raw, { ...options, acceptanceCriteriaField: '' }), /customfield/);
});

test('missing optional fields never become fake empty data or fabricated source versions', () => {
  const normalized = normalizeJiraIssue({ id: '10001' }, options);
  assertNormalizedTicket(normalized);
  for (const value of [normalized.title, normalized.displayKey, normalized.description, normalized.status, normalized.createdAt, normalized.updatedAt, normalized.evidence.sourceVersion]) assert.equal(value.state, 'missing');
  assert.equal(normalized.attachments.state, 'unavailable');
  assert.equal(normalized.comments.state, 'not-requested');
  assert.equal(normalized.relationships.state, 'not-requested');
});

test('embedded complete or partial comment pages never replace independent retrieval', () => {
  for (const embedded of [{ comments: [], total: 0 }, { comments: [{ id: '1' }], total: 2 }, []]) {
    const raw = issue();
    fields(raw).comment = embedded;
    assert.equal(normalizeJiraIssue(raw, options).comments.state, 'not-requested');
  }
});

for (const [key, expected] of [['new', 'planned'], ['indeterminate', 'active'], ['done', 'done'], ['unknown-future-category', 'unknown']] as const) {
  test(`Jira status category ${key} maps to ${expected} without becoming a verification claim`, () => {
    const raw = issue();
    fields(raw).status = { id: '777', name: 'Locally configured status', statusCategory: { id: '88', name: 'Original category', key } };
    const normalized = normalizeJiraIssue(raw, options);
    assert.deepEqual(normalized.status, available({ id: '777', label: 'Locally configured status', category: expected }));
    assert.equal('verified' in normalized, false);
    assert.deepEqual(normalized.vendorMetadata.statusCategory, { id: '88', name: 'Original category', key });
  });
}

test('malformed optional fields are explicit unsupported values', () => {
  const raw = issue();
  Object.assign(fields(raw), { summary: 123, status: { name: 'No immutable status ID' }, created: 'yesterday', updated: false, description: [1], customfield_10042: false });
  const normalized = normalizeJiraIssue(raw, options);
  for (const field of [normalized.title, normalized.status, normalized.createdAt, normalized.updatedAt, normalized.description, normalized.acceptanceCriteria, normalized.evidence.sourceVersion]) assert.equal(field.state, 'unsupported');
  assertNormalizedTicket(normalized);
});

test('valid Jira timestamp offsets normalize while invalid dates and missing timezones remain unsupported', () => {
  for (const [input, output] of [['2026-10-01T08:30:00.000+0000', '2026-10-01T08:30:00.000+00:00'], ['2026-10-01T08:30:00-0530', '2026-10-01T08:30:00-05:30'], ['2026-10-01T08:30:00Z', '2026-10-01T08:30:00Z'], ['2026-10-01T08:30:00+05:30', '2026-10-01T08:30:00+05:30']]) assert.deepEqual(normalizeJiraTimestamp(input), available(output));
  for (const value of ['2026-02-30T00:00:00Z', '2026-10-01T25:00:00+0000', '2026-10-01', '2026-10-01T10:00:00', '2026-10-01T10:00:00+2560', 123, 'credential-sentinel']) assert.equal(normalizeJiraTimestamp(value).state, 'unsupported');
  assert.equal(normalizeJiraTimestamp(undefined).state, 'missing');
  assert.equal(normalizeJiraTimestamp(null).state, 'missing');
});

test('required malformed IDs and unsafe normalization configuration fail without echoing source secrets', () => {
  for (const id of [undefined, '', ' ', '\n1', '.', '..', '\ud800', Number.MAX_SAFE_INTEGER + 1, {}, []]) assert.throws(() => normalizeJiraIssue({ id }, options), /immutable issue ID/);
  for (const siteUrl of ['http://example.test', 'https://user:credential-sentinel@example.test', 'https://example.test/path', 'https://example.test?token=credential-sentinel', 'https://example.test#fragment', ' https://example.test', 'https://exam\nple.test']) {
    assert.throws(() => normalizeJiraIssue(issue(), { ...options, siteUrl }), error => error instanceof Error && !error.message.includes('credential-sentinel'));
  }
  assert.throws(() => normalizeJiraIssue(issue(), { ...options, instance: ' ' }), /instance/);
  assert.throws(() => normalizeJiraIssue(issue(), { ...options, observedAt: 'yesterday' }), /observation/);
  assert.throws(() => normalizeJiraIssue({ id: '1', fields: [] }, options), /fields payload/);
  assert.deepEqual(normalizeJiraIssue({ id: 10001 }, options).identity, ticket);
});

test('attachment records contain safe canonical links and metadata only, without copied signed URLs or binaries', () => {
  const raw = issue();
  fields(raw).attachment = [{ id: 20001, filename: 'file.pdf', mimeType: 'application/pdf', size: 0, created: '2026-10-01T00:00:00+0000', content: 'https://user:credential-sentinel@example.test?token=credential-sentinel', thumbnail: 'data:binary-sentinel', data: 'binary-sentinel', headers: { Authorization: 'credential-sentinel' } }];
  const normalized = normalizeJiraIssue(raw, options);
  assert.equal(normalized.attachments.state, 'complete');
  if (normalized.attachments.state !== 'complete') return;
  assert.equal(normalized.attachments.items[0]?.immutableId, '20001');
  assert.deepEqual(normalized.attachments.items[0]?.sizeBytes, available(0));
  assert.equal(normalized.attachments.items[0]?.sourceUrls[1]?.url, `${options.siteUrl}/rest/api/3/attachment/content/20001`);
  assert.deepEqual(normalized.attachments.items[0]?.vendorMetadata, { createdAt: '2026-10-01T00:00:00+00:00' });
  assert.doesNotMatch(JSON.stringify(normalized), /credential-sentinel|binary-sentinel/);
});

test('attachment empty, absent, malformed, duplicate and malformed field cases remain distinguishable', () => {
  const raw = issue();
  fields(raw).attachment = [];
  assert.deepEqual(normalizeJiraIssue(raw, options).attachments, { state: 'complete', items: [] });
  fields(raw).attachment = null;
  assert.equal(normalizeJiraIssue(raw, options).attachments.state, 'unavailable');
  fields(raw).attachment = {};
  assert.equal(normalizeJiraIssue(raw, options).attachments.state, 'unavailable');
  fields(raw).attachment = [{ id: '1', filename: 99, mimeType: {}, size: -1 }, null, { filename: 'No ID' }, { id: '1' }, { id: '2', size: Number.MAX_SAFE_INTEGER + 1 }];
  const normalized = normalizeJiraIssue(raw, options);
  assert.equal(normalized.attachments.state, 'partial');
  if (normalized.attachments.state !== 'partial') return;
  assert.equal(normalized.attachments.items.length, 2);
  for (const value of [normalized.attachments.items[0]!.filename, normalized.attachments.items[0]!.mediaType, normalized.attachments.items[0]!.sizeBytes, normalized.attachments.items[1]!.sizeBytes]) assert.equal(value.state, 'unsupported');
  assertNormalizedTicket(normalized);
});

test('metadata is allowlisted and never copies response headers, credentials, user email, arbitrary custom fields or raw self URLs', () => {
  const raw = issue();
  Object.assign(raw, { headers: { authorization: 'credential-sentinel' }, cookies: 'credential-sentinel', token: 'credential-sentinel', self: 'https://credential-sentinel@example.test' });
  Object.assign(fields(raw), { customfield_123: 'credential-sentinel', credentials: 'credential-sentinel', project: { id: '1', name: 'Project', authorization: 'credential-sentinel' } });
  assert.doesNotMatch(JSON.stringify(normalizeJiraIssue(raw, options)), /credential-sentinel/);
  assert.doesNotMatch(JSON.stringify(normalizeJiraComment(comment(), { ...options, ticket })), /excluded@example|excluded-editor@example/);
});

test('comment source IDs, parent subject, author, edited timestamps and revision are preserved', () => {
  const normalized = normalizeJiraComment(comment(), { ...options, ticket, displayKey: 'DEMO-7' });
  assert.equal(normalized.immutableId, '30001');
  assert.deepEqual(normalized.ticket, ticket);
  assert.deepEqual(normalized.evidence.subject, { kind: 'comment', identity: ticket, immutableId: '30001' });
  assert.deepEqual(normalized.author, available({ id: 'account-one', displayName: 'Example Person' }));
  assert.deepEqual(normalized.createdAt, available('2026-10-06T09:00:00.000+00:00'));
  assert.deepEqual(normalized.updatedAt, available('2026-10-07T11:15:00.000+00:00'));
  assert.deepEqual(normalized.evidence.sourceVersion, normalized.updatedAt);
  assert.deepEqual(normalized.vendorMetadata, { authorActive: false, edited: true, updateAuthor: { accountId: 'account-two', displayName: 'Example Editor' } });
  assert.equal(normalized.sourceUrls[0]?.url, `${options.siteUrl}/rest/api/3/issue/10001/comment/30001`);
  const hydrated: NormalizedTicket = { ...normalizeJiraIssue(issue(), options), comments: { state: 'complete', items: [normalized] } };
  assertNormalizedTicket(hydrated);
});

test('comments never infer deletion from an absent body, inactive author, or arbitrary deleted flag', () => {
  const normalized = normalizeJiraComment({ id: '30001', deleted: true, author: { accountId: 'account', displayName: 'Former user', active: false } }, { ...options, ticket });
  assert.equal(normalized.body.state, 'missing');
  assert.equal(normalized.updatedAt.state, 'missing');
  assert.equal('deleted' in normalized.vendorMetadata, false);
  assert.equal('edited' in normalized.vendorMetadata, false);
  assert.deepEqual(normalizeJiraComment({ id: '30001', body: null }, { ...options, ticket }).body, available({ format: 'plain', text: '' }));
});

test('partial or unknown comment authors do not fabricate identities', () => {
  assert.equal(normalizeJiraComment({ id: '1' }, { ...options, ticket }).author.state, 'missing');
  assert.equal(normalizeJiraComment({ id: '1', author: { displayName: 'Name alone is not ID' } }, { ...options, ticket }).author.state, 'unsupported');
  const partial = normalizeJiraComment({ id: '1', author: { accountId: 'account' } }, { ...options, ticket }).author;
  assert.equal(partial.state, 'partial');
  if (partial.state === 'partial') assert.deepEqual(partial.value, { id: 'account', displayName: '' });
  assert.throws(() => normalizeJiraComment({ body: 'No id' }, { ...options, ticket }), /immutable comment ID/);
  assert.throws(() => normalizeJiraComment({ id: '1' }, { ...options, ticket: { ...ticket, instance: 'different' } }), /configured connector and instance/);
  assert.throws(() => normalizeJiraComment({ id: '1' }, { ...options, ticket: { ...ticket, connector: 'other' } }), /configured connector and instance/);
});

test('evidence is deterministic across key order and observations and changes for changed source content', () => {
  const raw = issue();
  const first = normalizeJiraIssue(raw, options);
  const reordered = Object.fromEntries(Object.entries(raw).reverse());
  const second = normalizeJiraIssue(reordered, { ...options, observedAt: '2026-10-09T10:00:00Z' });
  assert.deepEqual(first.evidence.contentHash, second.evidence.contentHash);
  const updated = comment();
  const before = normalizeJiraComment(updated, { ...options, ticket });
  updated.body = 'The edited source body';
  const after = normalizeJiraComment(updated, { ...options, ticket });
  assert.notDeepEqual(before.evidence.contentHash, after.evidence.contentHash);
  assert.equal(before.immutableId, after.immutableId);
  const otherTicket = normalizeJiraComment(updated, { ...options, ticket: { ...ticket, immutableId: '10002' } });
  assert.notDeepEqual(otherTicket.evidence.subject, after.evidence.subject);
});

test('normalization does not mutate or retain mutable references into source data/options', () => {
  const raw = issue();
  const before = JSON.stringify(raw);
  const normalized = normalizeJiraIssue(raw, options);
  assert.equal(JSON.stringify(raw), before);
  (fields(raw).project as Record<string, unknown>).name = 'Changed later';
  assert.deepEqual(normalized.vendorMetadata.project, { id: '10100', key: 'DEMO', name: 'Synthetic demo' });
  const originalTicket = { ...ticket };
  const normalizedComment = normalizeJiraComment(comment(), { ...options, ticket: originalTicket });
  originalTicket.immutableId = 'CHANGED';
  assert.equal(normalizedComment.ticket.immutableId, '10001');
  assert.equal(normalizedComment.evidence.subject.identity.immutableId, '10001');
});

test('text representation distinguishes missing, null, string, empty ADF and unsupported root data', () => {
  assert.equal(normalizeJiraRichText(undefined).state, 'missing');
  assert.deepEqual(normalizeJiraRichText(null), available({ format: 'plain', text: '' }));
  const literal = '<script>alert("x")</script> **literal plain text**';
  assert.deepEqual(normalizeJiraRichText(literal), available({ format: 'plain', text: literal }));
  assert.deepEqual(normalizeJiraRichText(doc()), available({ format: 'markdown', text: '' }));
  for (const value of [1, false, [], {}, { type: 'doc', version: 2, content: [] }, { type: 'doc', version: 1 }]) assert.equal(normalizeJiraRichText(value).state, 'unsupported');
});

test('ADF lists retain nesting, multiline items and ordered-list starting numbers', () => {
  const rich = normalizeJiraRichText(doc({ type: 'orderedList', attrs: { order: 4 }, content: [item('first'), { type: 'listItem', content: [paragraph(leaf('second')), { type: 'bulletList', content: [item('nested')] }, paragraph(leaf('continued'))] }] }));
  assert.equal(rich.state, 'available');
  assert.equal(text(rich), '4. first\n5. second\n   \n   - nested\n   \n   continued');
});

test('ADF headings, breaks, rules, quote, panels, expand and inline labels retain readable content', () => {
  const rich = normalizeJiraRichText(doc(
    { type: 'heading', attrs: { level: 3 }, content: [leaf('Heading')] },
    paragraph(leaf('line 1'), { type: 'hardBreak' }, leaf('line 2'), { type: 'mention', attrs: { id: 'ignored', text: '@Person' } }, { type: 'emoji', attrs: { shortName: ':octopus:', text: '🐙' } }, { type: 'status', attrs: { text: 'Ready', color: 'green' } }, { type: 'date', attrs: { timestamp: '0' } }),
    { type: 'rule' }, { type: 'panel', attrs: { panelType: 'warning' }, content: [paragraph(leaf('Check'))] },
    { type: 'expand', attrs: { title: 'Details' }, content: [paragraph(leaf('Expanded text'))] },
  ));
  assert.equal(rich.state, 'available');
  assert.match(text(rich), /### Heading/);
  assert.match(text(rich), /line 1  \nline 2@Person🐙Ready1970-01-01/);
  assert.match(text(rich), /> warning:\n> Check/);
  assert.match(text(rich), /\*\*Details\*\*\n\nExpanded text/);
});

test('ADF code blocks and code marks safely preserve delimiters, Unicode and literal HTML', () => {
  const body = '```\n<script>doNotExecute()</script>\n  日本語 🐙\n```';
  const rich = normalizeJiraRichText(doc({ type: 'codeBlock', attrs: { language: 'html' }, content: [leaf(body)] }, paragraph(leaf('a`b``c', [{ type: 'code' }, { type: 'strong' }]))));
  assert.equal(rich.state, 'available');
  const root = unified().use(remarkParse).parse(text(rich));
  const codes: unknown[] = [];
  let html = 0;
  visit(root, node => { if (node.type === 'code') codes.push(node.value); if (node.type === 'html') html++; });
  assert.deepEqual(codes, [body]);
  assert.equal(html, 0);
  assert.match(text(rich), /\*\*``` a`b``c ```\*\*/);
});

test('ADF ordinary text cannot inject HTML, Markdown links or images', () => {
  const value = '<img src=x onerror=alert(1)> [click](javascript:alert(1)) ![remote](https://example.test) &copy;';
  const rich = normalizeJiraRichText(doc(paragraph(leaf(value))));
  assert.equal(rich.state, 'available');
  const root = unified().use(remarkParse).parse(text(rich));
  visit(root, node => assert.ok(!['html', 'link', 'image'].includes(String(node.type)), String(node.type)));
});

for (const url of ['javascript:alert(1)', 'data:text/html,<script>x</script>', 'file:///etc/passwd', '/relative/path', '//example.test', 'https://user:password@example.test', 'https://example.test/a\nb', 'https://example.test/?token=credential-sentinel', 'https://example.test?X-Amz-Signature=credential-sentinel', 'https://example.test#access_token=credential-sentinel', 'https://example.test/#state=ok&access_token=credential-sentinel', 'https://example.test/#access%5Ftoken=credential-sentinel', 'https://example.test/#/page?state=ok&access_token=credential-sentinel']) {
  test(`unsafe ADF URL is omitted: ${url.replace(/\n/g, '[newline]')}`, () => {
    assert.equal(safeJiraHttpUrl(url), undefined);
    const rich = normalizeJiraRichText(doc(paragraph(leaf('Readable label', [{ type: 'link', attrs: { href: url } }]), { type: 'inlineCard', attrs: { url } })));
    assertPartial(rich, 'jira-adf-link-omitted');
    assert.match(text(rich), /Readable label/);
    assert.doesNotMatch(text(rich), /credential-sentinel|javascript:|data:text|file:/);
  });
}

test('safe ADF links encode delimiter characters and retain ordinary query parameters', () => {
  const url = 'https://example.test/a(b)?page=one&next=two';
  const rich = normalizeJiraRichText(doc(paragraph(leaf('a[b] 🐙', [{ type: 'link', attrs: { href: url } }]))));
  assert.equal(rich.state, 'available');
  const root = unified().use(remarkParse).parse(text(rich));
  const urls: unknown[] = [];
  visit(root, node => { if (node.type === 'link') urls.push(node.url); });
  assert.deepEqual(urls, ['https://example.test/a%28b%29?page=one&next=two']);
});

test('unknown ADF nodes retain readable descendants and advertise partial output without raw attributes', () => {
  const rich = normalizeJiraRichText(doc({ type: 'futureNode', attrs: { token: 'credential-sentinel' }, content: [paragraph(leaf('Readable child'))] }));
  assertPartial(rich, 'jira-adf-node-unsupported');
  assert.match(text(rich), /Readable child/);
  assert.doesNotMatch(text(rich), /credential-sentinel/);
});

test('unsupported marks and embedded media are visibly partial and never fetch or decode media', () => {
  const rich = normalizeJiraRichText(doc(paragraph(leaf('Text', [{ type: 'underline' }])), { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'file-id', type: 'file', collection: 'private', alt: 'diagram.png', data: 'binary-sentinel' } }] }));
  assertPartial(rich, 'jira-adf-mark-unsupported');
  assertPartial(rich, 'jira-adf-media-unsupported');
  assert.match(text(rich), /diagram\\.png/);
  assert.doesNotMatch(text(rich), /binary-sentinel|private/);
});

test('table rows without headers retain first-row data instead of inventing a source heading', () => {
  const cell = (value: string) => ({ type: 'tableCell', content: [paragraph(leaf(value))] });
  const rich = normalizeJiraRichText(doc({ type: 'table', content: [{ type: 'tableRow', content: [cell('first'), cell('second')] }] }));
  assert.equal(rich.state, 'available');
  assert.equal(text(rich), '|  |  |\n| --- | --- |\n| first | second |');
});

test('merged and ragged tables preserve available content with visible partial diagnostics', () => {
  const rich = normalizeJiraRichText(doc({ type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', attrs: { colspan: 2 }, content: [paragraph(leaf('merged'))] }] }, { type: 'tableRow', content: [{ type: 'tableCell', content: [] }, { type: 'tableCell', content: [] }] }] }));
  assertPartial(rich, 'jira-adf-table-span-unsupported');
  assertPartial(rich, 'jira-adf-table-ragged');
  assert.match(text(rich), /merged/);
});

test('malformed ADF components are partial rather than silent empty strings or crashes', () => {
  for (const node of [null, 1, { type: 'text' }, { type: 'paragraph', content: {} }, { type: 'heading', attrs: { level: 10 }, content: [leaf('Heading')] }, { type: 'mention', attrs: {} }, { type: 'date', attrs: { timestamp: 'invalid' } }, { type: 'table', content: [null] }, paragraph(leaf('text', [null]))]) assertPartial(normalizeJiraRichText(doc(node)), 'jira-adf-malformed');
});

test('ADF cycle, depth, node, mark and character limits produce bounded visible partial content', () => {
  const cycle: Record<string, unknown> = { type: 'paragraph' };
  cycle.content = [cycle];
  assertPartial(normalizeJiraRichText(doc(cycle)), 'jira-adf-cycle');
  assertPartial(normalizeJiraRichText(doc(paragraph(paragraph(leaf('deep')))), { maxDepth: 1 }), 'jira-adf-truncated');
  assertPartial(normalizeJiraRichText(doc(paragraph(leaf('one')), paragraph(leaf('two'))), { maxNodes: 2 }), 'jira-adf-truncated');
  assertPartial(normalizeJiraRichText(doc(paragraph(leaf('x', Array.from({ length: 65 }, () => ({ type: 'strong' })))))), 'jira-adf-truncated');
  const truncated = normalizeJiraRichText('ab🐙cd', { maxCharacters: 3 });
  assertPartial(truncated, 'jira-text-truncated');
  assert.equal(text(truncated).startsWith('ab\n'), true);
  assertPartial(normalizeJiraRichText(doc(paragraph(leaf('a'.repeat(100)))), { maxCharacters: 10 }), 'jira-text-truncated');
  assertPartial(normalizeJiraRichText(doc({ type: 'table', content: Array.from({ length: 100 }, () => null) }), { maxNodes: 5 }), 'jira-adf-truncated');
  assertPartial(normalizeJiraRichText(doc({ type: 'table', content: [{ type: 'tableRow', content: Array.from({ length: 100 }, () => null) }] }), { maxNodes: 5 }), 'jira-adf-truncated');
});

test('invalid resource limits are rejected rather than disabling bounds', () => {
  for (const maxNodes of [0, -1, Infinity, NaN, 1.5, 10_001]) assert.throws(() => normalizeJiraRichText(doc(), { maxNodes }), /limits/);
  assert.throws(() => normalizeJiraRichText(doc(), { maxDepth: 65 }), /limits/);
  assert.throws(() => normalizeJiraRichText(doc(), { maxCharacters: 200_001 }), /limits/);
});

test('large sparse tables cannot multiply a bounded source into unbounded rectangular output', () => {
  const cell = { type: 'tableCell', content: [] };
  const rows = [{ type: 'tableRow', content: Array.from({ length: 20 }, () => cell) }, ...Array.from({ length: 20 }, () => ({ type: 'tableRow', content: [cell] }))];
  const rich = normalizeJiraRichText(doc({ type: 'table', content: rows }), { maxNodes: 100 });
  assertPartial(rich, 'jira-adf-table-truncated');
  assert.ok(text(rich).length < 1_000);
});

test('source null descriptions stay known empty and explicit empty titles remain available', () => {
  const normalized = normalizeJiraIssue({ id: '1', key: '', fields: { summary: '', description: null } }, options);
  assert.deepEqual(normalized.title, available(''));
  assert.deepEqual(normalized.displayKey, available(''));
  assert.deepEqual(normalized.description, available({ format: 'plain', text: '' }));
  assertNormalizedTicket(normalized);
});

test('different timezone representations of the same comment time do not imply an edit', () => {
  const normalized = normalizeJiraComment({ id: '1', created: '2026-10-01T12:00:00+0200', updated: '2026-10-01T10:00:00Z' }, { ...options, ticket });
  assert.equal(normalized.vendorMetadata.edited, false);
});

test('future or invalid code language labels cannot break out of a fenced code block', () => {
  const rich = normalizeJiraRichText(doc({ type: 'codeBlock', attrs: { language: 'html\n```\n<script>bad</script>' }, content: [leaf('<script>literal</script>')] }));
  assertPartial(rich, 'jira-adf-format-loss');
  const root = unified().use(remarkParse).parse(text(rich));
  visit(root, node => assert.notEqual(node.type, 'html'));
  assert.doesNotMatch(text(rich), /<script>bad/);
});


test('table syntax and padding honor low character limits before constructing rectangular Markdown', () => {
  const cell = { type: 'tableCell', content: [] };
  const rows = [{ type: 'tableRow', content: Array.from({ length: 100 }, () => cell) }, ...Array.from({ length: 50 }, () => ({ type: 'tableRow', content: [cell] }))];
  const rich = normalizeJiraRichText(doc({ type: 'table', content: rows }), { maxCharacters: 20 });
  assertPartial(rich, 'jira-adf-table-truncated');
  assert.ok(text(rich).length < 120);
  const adversarial = normalizeJiraRichText(doc({ type: 'table', content: [{ type: 'tableRow', content: Array.from({ length: 5_000 }, () => cell) }, ...Array.from({ length: 2_000 }, () => ({ type: 'tableRow', content: [cell] }))] }));
  assertPartial(adversarial, 'jira-adf-table-truncated');
  assert.ok(text(adversarial).length < 200_100);
});
