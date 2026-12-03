import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeDownloadTicket } from '../src/download/sanitize.js';
import { available } from '../src/core/model.js';
import { assertNormalizedTicket } from '../src/core/validation.js';
import { contentHash } from '../src/core/evidence.js';
import { fixture, ticket } from './normalized-fixture.js';

test('download removes authors and unallowlisted nested metadata without mutating the input', () => {
  const source = { ...fixture()[0]!, vendorMetadata: { project: { id: '100', name: 'Project', email: 'private@example.com', extra: { password: 'SECRET' } }, accountId: 'person-123', phone: '555-5555', arbitrary: { nested: 'private' } } };
  const before = structuredClone(source);
  const clean = sanitizeDownloadTicket(source);
  assert.deepEqual(source, before);
  assertNormalizedTicket(clean);
  assert.ok('items' in clean.comments);
  assert.deepEqual(clean.comments.items[0]!.author, { state: 'missing', diagnostic: { code: 'download-redacted', message: 'Known sensitive fields or credential patterns were removed before download.' } });
  assert.equal(clean.comments.state, 'partial');
  assert.deepEqual(clean.vendorMetadata.project, { id: '100', name: 'Project' });
  assert.doesNotMatch(JSON.stringify(clean), /private@example|person-123|author-1|Synthetic author|SECRET|555-5555/);
  assert.deepEqual(sanitizeDownloadTicket(clean), clean);
});

test('download redacts known secret and email patterns in fields and recalculates evidence', () => {
  const source = { ...ticket(), title: available('Notify alice@example.com'), description: available({ format: 'plain' as const, text: 'password=hunter22 Authorization: Basic dXNlcjpwYXNz Bearer abcdefghijkl ghp_12345678901234567890123\n-----BEGIN PRIVATE KEY-----\nprivate body\n-----END PRIVATE KEY-----' }) };
  const clean = sanitizeDownloadTicket(source);
  assert.equal(clean.title.state, 'partial');
  assert.equal(clean.description.state, 'partial');
  assert.doesNotMatch(JSON.stringify(clean), /alice@example|hunter22|dXNlcjpwYXNz|abcdefghijkl|private body|ghp_/);
  const { evidence, ...facts } = clean;
  assert.deepEqual(evidence.contentHash, contentHash(facts));
  assert.notDeepEqual(evidence.contentHash, source.evidence.contentHash);
});

test('download drops sensitive provenance links and filters encoded URL credentials in text', () => {
  const clean = sanitizeDownloadTicket({ ...ticket(), sourceUrls: [{ url: 'https://example.com/a?access_token=secret-value' }], description: available({ format: 'plain' as const, text: 'https://example.com/a?%61ccess_token=secret-value https://example.com/alice%40example.com' }) });
  assert.deepEqual(clean.sourceUrls, []);
  assert.doesNotMatch(JSON.stringify(clean), /secret-value|alice%40/);
});

test('download preserves ordinary Basic prose and safe escaped smart links', () => {
  const text = 'Basic authentication is supported. [https://example.com/my\\_path](https://example.com/my_path)';
  const clean = sanitizeDownloadTicket({ ...ticket(), description: available({ format: 'markdown' as const, text }) });
  assert.ok('value' in clean.description);
  assert.equal(clean.description.value.text, text);
  assert.equal(clean.description.state, 'available');
});

test('download fails closed for credential-shaped structural identities and unsupported unsafe syntax', () => {
  assert.throws(() => sanitizeDownloadTicket(ticket('Bearer abcdefghijkl')), /unsafe identity/);
  assert.throws(() => sanitizeDownloadTicket(ticket('alice@example.com')), /unsafe identity/);
  assert.throws(() => sanitizeDownloadTicket({ ...ticket(), description: available({ format: 'markdown' as const, text: '[unsafe](javascript:alert)' }) }));
  assert.throws(() => sanitizeDownloadTicket({ ...ticket(), description: available({ format: 'markdown' as const, text: '`Basic authentication`' }) }), /authentication material/);
});
