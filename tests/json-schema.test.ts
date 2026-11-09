import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { fullFormats } from 'ajv-formats/dist/formats.js';
import { ConfigError } from '../src/config/index.js';
import { assertNormalizedTicket } from '../src/core/validation.js';
import type { NormalizedTicket } from '../src/core/model.js';
import { validateDownloadConfig } from '../src/download/config.js';
import { runDownload } from '../src/download/engine.js';
import { sanitizeDownloadTicket } from '../src/download/sanitize.js';
import { downloadDirectory, hashTicket, persistDownloadedEnvelope, readDownloadState, readEnvelope, ticketId, ticketPath, withDownloadLock, writeDownloadState } from '../src/download/store.js';
import type { DownloadEnvelope } from '../src/download/store.js';
import { assertConfigSchema, assertDownloadSchema, SchemaValidationError } from '../src/schema/validation.js';
import type { SyncSource } from '../src/sync/source.js';
import { fixture, ticket } from './normalized-fixture.js';

const executable = process.env.CONTEXTORY_TEST_CLI ?? resolve('dist/cli/main.js');
const { run } = await import(pathToFileURL(executable).href) as typeof import('../src/cli/main.js');
const schemas = {
  config: JSON.parse(readFileSync(resolve('schemas/contextory.config.schema.json'), 'utf8')),
  download: JSON.parse(readFileSync(resolve('schemas/contextory.download.schema.json'), 'utf8')),
};
const ajv = new Ajv2020({ strict: true, formats: fullFormats });
const validate = { config: ajv.compile(schemas.config), download: ajv.compile(schemas.download) };
const guards = { config: assertConfigSchema, download: assertDownloadSchema };
const fixtureConfig = { schemaVersion: 2, provider: { name: 'storyboard-fixture', instance: 'synthetic-team', scope: { kind: 'project', value: 'demo' } }, downloadDirectory: 'downloads/fixture' };
const jiraConfig = { schemaVersion: 2, provider: { name: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', scope: { kind: 'project', value: 'DEMO' } }, downloadDirectory: 'downloads/jira' };
const diagnostic = { code: 'source-unavailable', message: 'Synthetic source is unavailable.', retryable: true };
const timestamp = '2026-11-09T12:00:00.000Z';
const secret = 'private-schema-value-must-not-be-displayed';

/** Mutate JSON test data without weakening the production model's readonly types. */
function changed(value: unknown, path: readonly (string | number)[], replacement: unknown, remove = false): unknown {
  const copy: unknown = structuredClone(value);
  let parent = copy as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
  const key = path.at(-1)!;
  if (remove) delete parent[key];
  else parent[key] = replacement;
  return copy;
}
function parity(kind: keyof typeof schemas, value: unknown, valid: boolean, label: string): void {
  const before = structuredClone(value);
  assert.equal(validate[kind](value), valid, `${label}: ${ajv.errorsText(validate[kind].errors)}`);
  if (valid) assert.doesNotThrow(() => guards[kind](value), label);
  else assert.throws(() => guards[kind](value), error => error instanceof SchemaValidationError
    && !error.message.includes(secret) && !error.stack?.includes(secret), label);
  assert.deepEqual(value, before, `${label}: validation must not mutate data`);
}
function envelope(raw: NormalizedTicket = fixture()[0]!): DownloadEnvelope {
  const clean = sanitizeDownloadTicket({ ...raw, attachments: { state: 'complete', items: [{
    immutableId: 'attachment-1', filename: { state: 'available', value: 'requirements.txt' },
    mediaType: { state: 'available', value: 'text/plain' }, sizeBytes: { state: 'available', value: 42 },
    sourceUrls: [{ url: 'https://example.atlassian.net/attachment/1' }], vendorMetadata: {},
  }] } });
  return { schemaVersion: 2, id: ticketId(clean.identity), revision: hashTicket(clean), downloadedAt: timestamp,
    conversion: { status: 'awaiting-conversion', reason: 'new' }, ticket: clean };
}
function directory(): string { return realpathSync(mkdtempSync(join(tmpdir(), 'contextory-json-schema-'))); }
function files(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (path: string, prefix: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(join(path, entry.name), relative);
      else result[relative] = readFileSync(join(path, entry.name), 'utf8');
    }
  };
  visit(root, ''); return result;
}
function source(raw: NormalizedTicket, checkpoint = 'checkpoint-before'): SyncSource {
  return { id: raw.identity.connector, instance: raw.identity.instance,
    discover: async () => ({ items: [{ identity: raw.identity }], nextCursor: null, checkpoint, complete: true }),
    read: async () => raw };
}

test('both published schemas are standalone Draft 2020-12 schemas with valid examples', () => {
  for (const kind of ['config', 'download'] as const) {
    assert.equal(schemas[kind].$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.equal(ajv.validateSchema(schemas[kind]), true);
    assert.equal(typeof schemas[kind].$id, 'string');
  }
  const config = JSON.parse(readFileSync(resolve('schemas/examples/contextory.config.json'), 'utf8'));
  const download = JSON.parse(readFileSync(resolve('schemas/examples/downloaded-ticket.json'), 'utf8'));
  parity('config', config, true, 'documented configuration');
  assert.doesNotThrow(() => validateDownloadConfig(config));
  parity('download', download, true, 'documented download');
  assert.doesNotThrow(() => assertNormalizedTicket(download.ticket));
  assert.equal(download.id, ticketId(download.ticket.identity));
  assert.equal(download.revision, hashTicket(download.ticket));
});

test('configuration schema and runtime accept providers, bounds and optional defaults without changing input', () => {
  const values = [fixtureConfig, jiraConfig,
    { ...fixtureConfig, limits: {} },
    { ...fixtureConfig, limits: { pageSize: 1, maxTickets: 1, maxDurationSeconds: 1 } },
    { ...jiraConfig, limits: { pageSize: 100, maxTickets: 10000000, maxDurationSeconds: 604800 } },
    { ...jiraConfig, provider: { ...jiraConfig.provider, credentialReference: 'env:WORK_JIRA', acceptanceCriteriaField: 'customfield_12345' } },
    { ...jiraConfig, provider: { ...jiraConfig.provider, scope: { kind: 'jql', value: 'project = DEMO\nAND status != Done' } } },
    { ...fixtureConfig, provider: { ...fixtureConfig.provider, acceptanceCriteriaField: 'story.acceptance', scope: { kind: 'project', value: 'Synthetic project with spaces' } } },
  ];
  for (const value of values) {
    parity('config', value, true, 'supported configuration');
    const before = structuredClone(value);
    assert.doesNotThrow(() => validateDownloadConfig(value));
    assert.deepEqual(value, before);
  }
  assert.equal(Object.hasOwn(fixtureConfig, 'limits'), false);
  assert.deepEqual(validateDownloadConfig(fixtureConfig).limits, { pageSize: 50, maxTickets: 10000000, maxDurationSeconds: 604800 });
});

test('configuration schema rejects required fields, wrong types, bounds and unknown fields without echoing data', () => {
  const invalid: unknown[] = [null, [], 'configuration',
    changed(fixtureConfig, ['schemaVersion'], 1), changed(fixtureConfig, ['schemaVersion'], '2'),
    changed(fixtureConfig, ['provider'], undefined, true), changed(fixtureConfig, ['downloadDirectory'], undefined, true),
    changed(fixtureConfig, ['provider', 'instance'], ' '), changed(fixtureConfig, ['provider', 'scope', 'value'], undefined, true),
    changed(fixtureConfig, ['provider', 'name'], 'unsupported-provider'),
    changed(fixtureConfig, ['provider', 'credentialReference'], 'env:WORK_JIRA'),
    changed(fixtureConfig, ['provider', 'scope', 'kind'], 'jql'),
    changed(jiraConfig, ['provider', 'siteUrl'], undefined, true),
    changed(jiraConfig, ['provider', 'credentialReference'], secret),
    changed(jiraConfig, ['provider', 'acceptanceCriteriaField'], 'arbitrary'),
    changed(jiraConfig, ['provider', 'scope', 'value'], 'project = DEMO'),
  ];
  for (const path of [[secret], ['provider', secret], ['provider', 'scope', secret], ['limits', secret]]) {
    const base = path[0] === 'limits' ? { ...fixtureConfig, limits: {} } : fixtureConfig;
    invalid.push(changed(base, path, secret));
  }
  for (const downloadDirectory of ['', '.', '../outside', '/absolute', 'downloads\\jira', 'downloads//jira', '.git/data', 'downloads/CON', 'x'.repeat(1025)]) {
    invalid.push(changed(fixtureConfig, ['downloadDirectory'], downloadDirectory));
  }
  for (const limits of [null, [], { pageSize: 0 }, { pageSize: 101 }, { pageSize: '50' }, { pageSize: 1.5 },
    { maxTickets: 0 }, { maxTickets: 10000001 }, { maxDurationSeconds: 0 }, { maxDurationSeconds: 604801 }]) invalid.push({ ...fixtureConfig, limits });
  for (const [index, value] of invalid.entries()) {
    parity('config', value, false, `invalid configuration ${index}`);
    assert.throws(() => validateDownloadConfig(value), error => error instanceof ConfigError
      && /contextory\.config\.schema\.json/u.test(error.message) && !error.message.includes(secret));
  }
});

test('download schema accepts normalized field and collection states, provider-neutral identities and metadata', () => {
  const value = envelope();
  parity('download', value, true, 'sanitized download with comments, relationships and attachments');
  for (const state of ['missing', 'unconfigured', 'inaccessible', 'unsupported']) {
    parity('download', changed(value, ['ticket', 'title'], { state, diagnostic }), true, `field ${state}`);
  }
  parity('download', changed(value, ['ticket', 'title'], { state: 'partial', value: '', diagnostics: [diagnostic] }), true, 'partial field');
  parity('download', changed(value, ['ticket', 'title'], { state: 'available', value: '' }), true, 'empty available text');
  for (const collection of ['comments', 'relationships', 'attachments']) {
    for (const state of ['unsupported', 'inaccessible', 'unavailable', 'not-requested']) {
      parity('download', changed(value, ['ticket', collection], { state, diagnostic }), true, `${collection} ${state}`);
    }
    parity('download', changed(value, ['ticket', collection], { state: 'complete', items: [] }), true, `known-empty ${collection}`);
    parity('download', changed(value, ['ticket', collection], { state: 'partial', items: [], diagnostics: [diagnostic] }), true, `partial ${collection}`);
  }
  const neutral = JSON.parse(JSON.stringify(value).replaceAll('jira-cloud', 'custom-provider'));
  parity('download', neutral, true, 'connector identities are not restricted to Jira');
  assert.doesNotThrow(() => assertNormalizedTicket(neutral.ticket));
  parity('download', changed(value, ['ticket', 'relationships', 'items', 0, 'target'], {
    state: 'unresolved', connector: 'other-provider', instance: 'other-instance', displayKey: 'FOREIGN-1', diagnostic,
  }), true, 'unresolved relationship');
  parity('download', changed(value, ['ticket', 'vendorMetadata'], { custom: { flags: [true, null, 3, 'value'] } }), true, 'portable extension metadata');
  const extended = changed(value, ['ticket', 'title'], { state: 'available', value: 'text', extension: { enabled: true } });
  parity('download', extended, true, 'existing normalized extension allowance');
  assert.doesNotThrow(() => assertNormalizedTicket((extended as DownloadEnvelope).ticket));
  parity('download', changed(value, ['ticket', 'comments', 'items', 0, 'author'], {
    state: 'available', value: { id: 'synthetic-author', displayName: 'Synthetic Author' },
  }), true, 'schema describes author shape without replacing sanitization');
  parity('download', changed(value, ['conversion'], { status: 'converted', reason: 'updated' }), true, 'external conversion consumer status');
  parity('download', changed(value, ['ticket', 'updatedAt'], { state: 'available', value: '2026-11-09T07:00:00-05:00' }), true, 'source timestamp offset');
});

test('download schema requires the complete nested contract and correct state payloads', () => {
  const value = envelope();
  const required: (string | number)[][] = [
    ['schemaVersion'], ['id'], ['revision'], ['downloadedAt'], ['conversion'], ['ticket'],
    ['conversion', 'status'], ['conversion', 'reason'],
    ...['identity', 'displayKey', 'title', 'description', 'acceptanceCriteria', 'status', 'createdAt', 'updatedAt', 'sourceUrls', 'comments', 'relationships', 'attachments', 'vendorMetadata', 'evidence'].map(key => ['ticket', key]),
    ['ticket', 'identity', 'immutableId'], ['ticket', 'title', 'state'], ['ticket', 'title', 'value'],
    ['ticket', 'comments', 'items', 0, 'body'], ['ticket', 'comments', 'items', 0, 'author'],
    ['ticket', 'comments', 'items', 0, 'evidence'], ['ticket', 'relationships', 'items', 0, 'target'],
    ['ticket', 'attachments', 'items', 0, 'sizeBytes'], ['ticket', 'evidence', 'subject'],
    ['ticket', 'evidence', 'contentHash'], ['ticket', 'evidence', 'observedAt'], ['ticket', 'evidence', 'sourceVersion'],
  ];
  for (const path of required) parity('download', changed(value, path, undefined, true), false, `missing ${path.join('.')}`);
  for (const title of [null, { state: 'available' }, { state: 'available', value: 'text', diagnostic },
    { state: 'missing' }, { state: 'missing', value: 'text', diagnostic },
    { state: 'partial', value: 'text' }, { state: 'partial', value: 'text', diagnostics: [] },
    { state: 'unknown', value: 'text' }]) parity('download', changed(value, ['ticket', 'title'], title), false, 'invalid field state');
  for (const comments of [{ state: 'complete' }, { state: 'complete', items: [], diagnostics: [diagnostic] },
    { state: 'partial', items: [], diagnostics: [] }, { state: 'unavailable', items: [], diagnostic },
    { state: 'not-requested' }, { state: 'complete', items: [null] }]) {
    parity('download', changed(value, ['ticket', 'comments'], comments), false, 'invalid collection state');
  }
});

test('download schema rejects invalid timestamps, hashes, nested content types and envelope extensions safely', () => {
  const value = envelope();
  const invalid: [readonly (string | number)[], unknown][] = [
    [['schemaVersion'], '2'], [['id'], 'not-a-hash'], [['revision'], 'A'.repeat(64)],
    [['conversion', 'status'], 'queued'], [['conversion', 'reason'], 'unchanged'], [[secret], secret], [['conversion', secret], secret],
    [['ticket', 'identity', 'connector'], ' '], [['ticket', 'identity', 'immutableId'], 42],
    [['ticket', 'description', 'value', 'format'], 'html'], [['ticket', 'status', 'value', 'category'], 'verified'],
    [['ticket', 'comments', 'items', 0, 'body'], { state: 'available', value: 'not structured text' }],
    [['ticket', 'relationships', 'items', 0, 'direction'], 'sideways'],
    [['ticket', 'relationships', 'items', 0, 'target'], { state: 'unresolved', connector: 'jira-cloud', instance: 'sample-cloud', immutableId: '1', diagnostic }],
    [['ticket', 'attachments', 'items', 0, 'sizeBytes'], { state: 'available', value: -1 }],
    [['ticket', 'attachments', 'items', 0, 'sizeBytes'], { state: 'available', value: 1.5 }],
    [['ticket', 'attachments', 'items', 0, 'sizeBytes'], { state: 'available', value: Number.MAX_SAFE_INTEGER + 1 }],
    [['ticket', 'evidence', 'contentHash', 'algorithm'], 'md5'],
    [['ticket', 'evidence', 'contentHash', 'value'], secret],
    [['ticket', 'evidence', 'sourceVersion'], { state: 'available', value: ' ' }],
  ];
  for (const date of ['not-a-date', '2026-02-30T12:00:00Z', '2026-11-09', '2026-11-09T12:00:00']) {
    for (const path of [['downloadedAt'], ['ticket', 'createdAt', 'value'], ['ticket', 'evidence', 'observedAt'], ['ticket', 'comments', 'items', 0, 'createdAt', 'value']]) invalid.push([path, date]);
  }
  for (const [path, replacement] of invalid) parity('download', changed(value, path, replacement), false, `invalid ${path.join('.')}`);
});

test('validate-config runs schema validation on every invocation without credentials, network or filesystem writes', async () => {
  const root = directory(); const path = join(root, 'contextory.config.json');
  const offline = { environment: new Proxy({}, { get() { throw new Error('Credentials must not be accessed'); } }),
    fetch: async () => { throw new Error('Network must not be accessed'); } };
  try {
    for (const value of [fixtureConfig, changed(fixtureConfig, [secret], secret), jiraConfig, changed(jiraConfig, ['limits'], { pageSize: '50' })]) {
      writeFileSync(path, `${JSON.stringify(value)}\n`); const before = files(root);
      const result = await run(['validate-config', '--json'], root, offline);
      if (validate.config(value)) {
        assert.equal(result.code, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout), { valid: true });
      } else {
        assert.equal(result.code, 2); assert.equal(result.stdout, '');
        assert.match(result.stderr, /contextory\.config\.schema\.json/u); assert.ok(!result.stderr.includes(secret));
      }
      assert.deepEqual(files(root), before);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('invalid envelopes cannot create or replace JSON, mutate pending state, or write a persistence journal', async () => {
  const root = directory(); const config = validateDownloadConfig(jiraConfig);
  try {
    assert.equal((await runDownload({ root, config, source: source(ticket('1')), mode: 'start' })).downloaded, 1);
    for (const raw of [ticket('1'), ticket('2')]) {
      const valid = envelope(raw); const path = ticketPath(root, config, valid.id);
      for (const invalid of [changed(valid, ['downloadedAt'], secret), changed(valid, [secret], secret), changed(valid, ['ticket', 'title'], { state: 'partial', value: 'text', diagnostics: [] })]) {
        const state = readDownloadState(root, config);
        state.scan = { done: true, coverage: true, candidateCheckpoint: 'checkpoint-after', pending: [{ identity: raw.identity }], seen: [valid.id], cursors: [] };
        withDownloadLock(root, () => writeDownloadState(root, state));
        const before = files(root); const stateBefore = structuredClone(state);
        assert.throws(() => withDownloadLock(root, () => persistDownloadedEnvelope(root, config, state, invalid as DownloadEnvelope, timestamp)),
          error => error instanceof SchemaValidationError && !error.message.includes(secret));
        assert.deepEqual(state, stateBefore); assert.deepEqual(files(root), before);
        assert.equal(readDownloadState(root, config).checkpoint, 'checkpoint-before');
        assert.equal(readDownloadState(root, config).write, undefined);
        assert.equal(existsSync(path), raw.identity.immutableId === '1');
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('saved downloads validate against the published schema and rejected updates preserve checkpoint and prior JSON', async () => {
  const root = directory(); const config = validateDownloadConfig(jiraConfig); const original = ticket('1');
  try {
    assert.equal((await runDownload({ root, config, source: source(original), mode: 'start' })).status, 'complete');
    const path = ticketPath(root, config, ticketId(original.identity)); const before = readFileSync(path, 'utf8');
    parity('download', JSON.parse(before), true, 'actual saved download');
    const invalid = changed(original, ['createdAt'], { state: 'available', value: secret }) as NormalizedTicket;
    const result = await runDownload({ root, config, source: source(invalid, 'checkpoint-after'), mode: 'start' });
    assert.equal(result.status, 'incomplete'); assert.equal(result.failed, 1); assert.equal(result.downloaded, 0);
    assert.equal(readFileSync(path, 'utf8'), before); assert.equal(readDownloadState(root, config).checkpoint, 'checkpoint-before');
    assert.equal(readDownloadState(root, config).write, undefined);
    assert.ok(!readFileSync(join(downloadDirectory(root), 'state.json'), 'utf8').includes(secret));
    const unknown = changed(JSON.parse(before), [secret], secret);
    writeFileSync(path, JSON.stringify(unknown));
    assert.throws(() => readEnvelope(path), error => error instanceof Error && !error.message.includes(secret));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
