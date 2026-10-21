import test from 'node:test';
import assert from 'node:assert/strict';
import { available } from '../src/core/model.js';
import { normalizeJiraRichText } from '../src/connectors/jira/rich-text.js';
import { renderNormalizedBundle } from '../src/export/normalized.js';
import { OutputError } from '../src/output/policy.js';
import { ticket, fixture, exportOptions } from './normalized-fixture.js';

const rich = (text: string) => normalizeJiraRichText({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const blocked = (action: () => unknown): void => { assert.throws(action, error => error instanceof OutputError && error.code === 'unsafe-content' && error.reason === 'credential-shaped-text'); };

test('ordinary Basic-auth discussion exports from known source prose without rewriting it', () => {
  for (const text of ['Basic credential', 'HTTP Basic credentials are never logged.', 'Basic authentication', 'Basic\ncredential', '| Scheme | Meaning |\n| --- | --- |\n| Basic credential | A protocol description |']) {
    for (const description of [available({ format: 'plain' as const, text }), available({ format: 'markdown' as const, text }), rich(text)]) {
      assert.doesNotThrow(() => renderNormalizedBundle([{ ...ticket(), description }], exportOptions));
      assert.doesNotThrow(() => renderNormalizedBundle([{ ...ticket(), acceptanceCriteria: description }], exportOptions));
      const source = fixture()[0]!; const comments = source.comments; assert.ok('items' in comments);
      assert.doesNotThrow(() => renderNormalizedBundle([{ ...source, comments: { state: 'complete', items: comments.items.map(comment => ({ ...comment, body: description })) } }], exportOptions));
    }
  }
  const description = available({ format: 'markdown' as const, text: '**Basic credential** describes a scheme, not a value.' });
  assert.ok('value' in description);
  const bundle = renderNormalizedBundle([{ ...ticket(), description }], exportOptions);
  assert.ok(Object.values(bundle.files).some(content => content.includes(description.value.text)));
});

test('actual encoded Basic credentials remain blocked in prose, code, comments and metadata', () => {
  for (const payload of ['synthetic-user:synthetic-password', ':synthetic-password', 'synthetic-user:', 'synthetic-user:pa\u00ff\u00ff', 'synthetic>>>user:synthetic-password', 'synthetic???user:synthetic-password']) {
    const encoded = Buffer.from(payload).toString('base64');
    for (const token of [encoded, encoded.replace(/=+$/u, ''), encoded.replace(/\+/gu, '-').replace(/\//gu, '_')]) {
      for (const text of [`Basic ${token}`, `basic ${token}`, `Basic\n${token}`, `Authorization: Basic ${token}`, `**Basic ${token}**`, `\`Basic ${token}\``]) {
        for (const body of [available({ format: 'plain' as const, text }), available({ format: 'markdown' as const, text }), rich(text)]) {
          blocked(() => renderNormalizedBundle([{ ...ticket(), description: body }], exportOptions));
          const source = fixture()[0]!; const comments = source.comments; assert.ok('items' in comments);
          blocked(() => renderNormalizedBundle([{ ...source, comments: { state: 'complete', items: comments.items.map(comment => ({ ...comment, body })) } }], exportOptions));
        }
        blocked(() => renderNormalizedBundle([{ ...ticket(), vendorMetadata: { note: text } }], exportOptions));
      }
    }
  }
});

test('explicit malformed headers and opaque Bearer values retain fail-closed behavior', () => {
  for (const text of ['Authorization: Basic credentials', 'Authorization = "Basic credentials"', '"Authorization": "Basic credentials"', 'Authorization:\nBasic credentials', '**Authorization:** Basic credentials', 'Authorization&#58; Basic credentials', 'Authorization\\: Basic credentials', '**Authorization**: **Basic credentials**', 'Bearer credentials', 'Bearer synthetic-opaque-token', '-----BEGIN PRIVATE KEY-----']) {
    for (const format of ['plain', 'markdown'] as const) blocked(() => renderNormalizedBundle([{ ...ticket(), description: available({ format, text }) }], exportOptions));
  }
});

test('Basic prose exception cannot be applied to literal code, HTML, destinations or metadata', () => {
  for (const text of ['`Basic credential`', '```text\nBasic credential\n```', '<span>Basic credential</span>', '[reference](<Basic credential>)', '[reference](https://example.invalid "Basic credential")']) {
    blocked(() => renderNormalizedBundle([{ ...ticket(), description: available({ format: 'markdown', text }) }], exportOptions));
  }
  for (const vendorMetadata of [{ note: 'Basic credential' }, { description: { value: { format: 'plain', text: 'Basic credential' } } }, { 'description.value.text': 'Basic credential' }, { password: '[redacted]' }, { authorization: null }]) {
    blocked(() => renderNormalizedBundle([{ ...ticket(), vendorMetadata }], exportOptions));
  }
  const description = available({ format: 'plain' as const, text: 'Basic credential' });
  assert.ok('value' in description);
  blocked(() => renderNormalizedBundle([{ ...ticket(), description, vendorMetadata: { sameObject: description.value } }], exportOptions));
  blocked(() => renderNormalizedBundle([{ ...ticket(), title: available('Basic credential') }], exportOptions));
});


test('source formatting cannot split a real Basic payload or disguise an explicit header', () => {
  const encoded = Buffer.from('synthetic>>>user:synthetic-password').toString('base64');
  const split = encoded.indexOf('+'); assert.ok(split >= 8);
  for (const text of [
    `Basic ${encoded.replace('+', '&#43;')}`,
    `Basic ${encoded.slice(0, split)}**${encoded.slice(split)}**`,
    `Basic ${encoded.slice(0, split)}_${encoded.slice(split)}_`,
    'Authorization: **Basic credentials**',
    String.raw`\"Authorization\": \"Basic credentials\"`,
  ]) blocked(() => renderNormalizedBundle([{ ...ticket(), description: available({ format: 'markdown', text }) }], exportOptions));
});
