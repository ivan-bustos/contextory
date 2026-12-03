import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, createConfig, DEFAULT_JIRA_CREDENTIAL_REFERENCE, initialize, inspectConfig, jiraCredentialReference, loadConfig, setCredentialReference, validateConfig, validateRelativePath } from '../src/config/index.js';

const fixture = () => createConfig({ connector: 'storyboard-fixture', output: 'knowledge/contextory' });
function directory(run: (root: string) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-config-')));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function invalid(value: unknown) { assert.throws(() => validateConfig(value), ConfigError); }

test('Jira initialization preserves exact scope and separates source identity from URL', () => {
  const jql = '  project = "A B"\nAND summary ~ "keep OR change" ORDER BY created DESC  ';
  const config = createConfig({ connector: 'jira-cloud', instance: 'cloud-123', siteUrl: 'https://tenant.atlassian.net/', jql, output: 'knowledge/source', outputMode: 'knowledge-repository' });
  assert.deepEqual(config.source, { connector: 'jira-cloud', instance: 'cloud-123', siteUrl: 'https://tenant.atlassian.net/', scope: { kind: 'jql', value: jql } });
  assert.deepEqual(config.authentication, { method: 'api-token', state: 'pending' });
  assert.equal(jiraCredentialReference(config.authentication), 'env:CONTEXTORY_JIRA');
  assert.match(JSON.stringify(inspectConfig(config)), /default-environment-unverified/u);
  assert.equal(config.output.mode, 'knowledge-repository');
  assert.equal(config.output.generated, 'knowledge/source/generated');
  assert.equal(config.output.notes, 'knowledge/source/notes');
  assert.equal(config.runtime.directory, '.contextory');
});
test('strict connector, scope and authentication compatibility', () => {
  assert.throws(() => createConfig({ connector: 'storyboard-fixture', output: 'knowledge', instance: ' padded ' }));
  assert.throws(() => createConfig({ connector: 'jira-cloud', output: 'knowledge', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', project: 'project name' }));
  assert.throws(() => createConfig({ connector: 'jira-cloud', output: 'knowledge', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', project: 'ABC', acceptanceCriteriaField: 'display name' }));
  assert.throws(() => createConfig({ connector: 'other', output: 'knowledge' }));
  assert.throws(() => createConfig({ connector: 'jira-cloud', output: 'knowledge' }));
  assert.throws(() => createConfig({ connector: 'storyboard-fixture', output: 'knowledge', project: 'demo', jql: 'anything' }));
  assert.throws(() => createConfig({ connector: 'storyboard-fixture', output: 'knowledge', jql: 'anything' }));
  assert.throws(() => createConfig({ connector: 'storyboard-fixture', output: 'knowledge', credentialReference: 'ref:fixture' }));
  assert.throws(() => createConfig({ connector: 'storyboard-fixture', output: 'knowledge', siteUrl: 'https://example.com' }));
  const config = createConfig({ connector: 'jira-cloud', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', project: 'EXACT_Project', credentialReference: 'env:WORK_PROFILE', output: 'knowledge' });
  assert.equal(config.source.scope.value, 'EXACT_Project');
  assert.deepEqual(config.authentication, { method: 'api-token', state: 'external-reference', credentialReference: 'env:WORK_PROFILE' });
  assert.equal(jiraCredentialReference(config.authentication), 'env:WORK_PROFILE');
  invalid({ ...config, authentication: { state: 'not-required' } });
});
test('default Jira reference is selected without modifying pending or legacy configuration', () => directory(root => {
  const config = createConfig({ connector: 'jira-cloud', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', project: 'DEMO', output: 'knowledge' });
  initialize(config, undefined, root);
  const path = join(root, 'contextory.config.json');
  for (const authentication of [config.authentication, { state: 'pending' }, { method: 'oauth2-3lo', state: 'external-reference', credentialReference: 'ref:old-profile' }]) {
    const bytes = JSON.stringify({ ...config, authentication }, null, 2); writeFileSync(path, bytes);
    const loaded = loadConfig(undefined, root);
    assert.equal(jiraCredentialReference(loaded.authentication), DEFAULT_JIRA_CREDENTIAL_REFERENCE);
    assert.equal(initialize(config, undefined, root).state, 'unchanged');
    assert.equal(readFileSync(path, 'utf8'), bytes);
  }
  assert.throws(() => jiraCredentialReference(fixture().authentication), ConfigError);
}));
test('schema refuses secrets and unsupported or future fields without echoing them', () => {
  const config = fixture();
  for (const value of [{ ...config, token: 'secret-value' }, { ...config, schemaVersion: 2 }, { ...config, source: { ...config.source, headers: { Authorization: 'secret-value' } } }, { ...config, authentication: { state: 'token', token: 'secret-value' } }, { ...config, fields: { password: 'secret-value' } }]) {
    assert.throws(() => validateConfig(value), error => error instanceof ConfigError && !error.message.includes('secret-value'));
  }
  for (const reference of ['secret-value', 'ref:with/slash', 'ref:with space', 'https://user:pass@example.com', 'ref:']) {
    invalid({ ...config, authentication: { state: 'external-reference', credentialReference: reference } });
  }
});
test('source site URL rejects non-HTTPS, credentials, query, fragments and paths', () => {
  for (const siteUrl of ['http://tenant.atlassian.net', 'https://user:secret@tenant.atlassian.net', 'https://tenant.atlassian.net/rest', 'https://tenant.atlassian.net?token=secret', 'https://tenant.atlassian.net?', 'https://tenant.atlassian.net#', 'https://tenant.atlassian.net:8443', ' https://tenant.atlassian.net']) {
    assert.throws(() => createConfig({ connector: 'jira-cloud', instance: 'cloud', siteUrl, project: 'ABC', output: 'knowledge' }));
  }
});
test('all limit boundaries are finite positive integers', () => {
  const config = fixture();
  for (const key of ['batchSize', 'repetitions', 'maxTickets', 'maxDurationSeconds']) {
    for (const number of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) invalid({ ...config, limits: { ...config.limits, [key]: number } });
  }
  assert.equal(createConfig({ connector: 'storyboard-fixture', output: 'knowledge', batchSize: 100, repetitions: 10000, maxTickets: 10000000, maxDurationSeconds: 604800 }).limits.batchSize, 100);
});
test('portable output paths and all managed path overlaps are rejected', () => {
  for (const path of ['', '.', '..', '/', '../outside', 'a/../outside', '/tmp/output', 'C:/output', 'a\\b', 'a//b', 'a/', 'a/./b', '.git/data', '.contextory/cache', 'a/.CONTEXTORY/data', 'a/NUL.md', 'a/COM1', 'a/end.', 'a/end ', 'a/question?', 'a:drive', 'a\u0000b']) assert.throws(() => validateRelativePath(path), ConfigError, path);
  const config = fixture();
  for (const notes of [config.output.generated, 'knowledge', 'KNOWLEDGE/CONTEXTORY/GENERATED/notes']) invalid({ ...config, output: { ...config.output, notes } });
  invalid({ ...config, runtime: { directory: 'knowledge/runtime' } });
  invalid({ ...config, attachments: 'download' });
});
test('redacted inspection does not reveal source strings, paths, field IDs or credential labels', () => {
  const config = createConfig({ connector: 'jira-cloud', instance: 'private-cloud', siteUrl: 'https://private-tenant.atlassian.net', jql: 'summary ~ "private-query"', output: 'private-output', credentialReference: 'env:PRIVATE_PROFILE', acceptanceCriteriaField: 'customfield_123' });
  const report = JSON.stringify(inspectConfig(config));
  const visible = JSON.stringify(inspectConfig(config, { showValues: true }));
  assert.match(visible, /private-query/u); assert.match(visible, /private-output/u); assert.doesNotMatch(visible, /PRIVATE_PROFILE/u);
  assert.doesNotMatch(report, /private-/u); assert.match(report, /redacted/u); assert.match(report, /api-token/u); assert.match(report, /external-reference-unverified/u); assert.doesNotMatch(report, /owner-decision/u);
});
test('fresh init creates private runtime plus generated and human notes; exact rerun preserves all files', () => directory(root => {
  const config = fixture();
  assert.equal(initialize(config, undefined, root).state, 'created');
  assert.deepEqual(loadConfig(undefined, root), config);
  assert.equal(readFileSync(join(root, '.contextory/.gitignore'), 'utf8'), '*\n');
  writeFileSync(join(root, config.output.notes, 'README.md'), 'Human edits\n');
  writeFileSync(join(root, config.output.generated, 'record.md'), 'Source snapshot\n');
  writeFileSync(join(root, '.contextory/state/checkpoint.json'), '{"checkpoint":"keep"}');
  assert.equal(initialize(config, undefined, root).state, 'unchanged');
  assert.equal(readFileSync(join(root, config.output.notes, 'README.md'), 'utf8'), 'Human edits\n');
  assert.equal(readFileSync(join(root, '.contextory/state/checkpoint.json'), 'utf8'), '{"checkpoint":"keep"}');
  assert.ok(!existsSync(join(root, '.contextory-init.lock')));
}));
test('explicit config controls root independently of caller cwd and does not touch existing repository files', () => directory(root => {
  const repository = join(root, 'standalone'); mkdirSync(repository);
  writeFileSync(join(repository, 'README.md'), 'Existing repo\n'); writeFileSync(join(repository, '.gitignore'), 'existing-rule\n');
  const config = createConfig({ connector: 'storyboard-fixture', output: 'docs/knowledge', outputMode: 'knowledge-repository' });
  initialize(config, join(repository, 'custom.json'), root);
  assert.deepEqual(loadConfig(join(repository, 'custom.json'), root), config);
  assert.ok(!existsSync(join(root, '.contextory')));
  assert.equal(readFileSync(join(repository, 'README.md'), 'utf8'), 'Existing repo\n');
  assert.equal(readFileSync(join(repository, '.gitignore'), 'utf8'), 'existing-rule\n');
}));
test('conflicting existing configuration or unowned managed paths fail before writes', () => directory(root => {
  const config = fixture();
  mkdirSync(join(root, config.output.generated), { recursive: true }); writeFileSync(join(root, config.output.generated, 'keep'), 'keep');
  assert.throws(() => initialize(config, undefined, root), /already exists/u);
  assert.ok(!existsSync(join(root, 'contextory.config.json'))); assert.ok(!existsSync(join(root, '.contextory')));
  rmSync(join(root, 'knowledge'), { recursive: true }); initialize(config, undefined, root);
  assert.throws(() => initialize({ ...config, limits: { ...config.limits, batchSize: 1 } }, undefined, root), /differs/u);
  assert.deepEqual(loadConfig(undefined, root), config);
}));
test('invalid JSON and corrupt layout are not reset and errors do not echo input', () => directory(root => {
  writeFileSync(join(root, 'bad.json'), '{"secret-value": broken');
  assert.throws(() => loadConfig('bad.json', root), error => error instanceof ConfigError && !error.message.includes('secret-value'));
  const config = fixture(); initialize(config, undefined, root);
  rmSync(join(root, config.output.notes), { recursive: true });
  assert.throws(() => initialize(config, undefined, root), /incomplete/u);
  assert.ok(!existsSync(join(root, config.output.notes)));
}));
test('configuration filenames cannot collide with output, Git metadata or runtime', () => directory(root => {
  const config = { ...fixture(), output: { ...fixture().output, generated: 'settings.json/generated' } };
  assert.throws(() => initialize(config, 'settings.json', root), /collides/u);
  mkdirSync(join(root, '.git'));
  assert.throws(() => initialize(fixture(), '.git/settings.json', root), /Git metadata/u);
  assert.throws(() => initialize(fixture(), '.gitignore', root));
}));
test('filesystem collisions, hard-linked configs and stale locks fail closed', () => directory(root => {
  writeFileSync(join(root, 'knowledge'), 'keep');
  assert.throws(() => initialize(fixture(), undefined, root), /collides/u);
  rmSync(join(root, 'knowledge')); writeFileSync(join(root, 'first.json'), JSON.stringify(fixture())); linkSync(join(root, 'first.json'), join(root, 'second.json'));
  assert.throws(() => loadConfig('second.json', root), /linked/u);
  writeFileSync(join(root, '.contextory-init.lock'), 'another initializer');
  assert.throws(() => initialize(fixture(), undefined, root), /locked/u);
  assert.equal(readFileSync(join(root, '.contextory-init.lock'), 'utf8'), 'another initializer');
}));
test('symlinks in config or output ancestry cannot redirect initialization or inspection', () => directory(root => {
  const outside = join(root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'config.json'), JSON.stringify(fixture()));
  symlinkSync(join(outside, 'config.json'), join(root, 'link.json'), 'file');
  assert.throws(() => loadConfig('link.json', root), /Symbolic links/u);
  symlinkSync(outside, join(root, 'knowledge'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => initialize(fixture(), undefined, root), /Symbolic links/u);
  assert.ok(!existsSync(join(outside, 'contextory'))); assert.ok(!existsSync(join(root, '.contextory')));
}));

test('changed runtime ignore protection fails closed without rewriting it', () => directory(root => {
  const config = fixture(); initialize(config, undefined, root);
  writeFileSync(join(root, '.contextory/.gitignore'), '!state/\n');
  assert.throws(() => initialize(config, undefined, root), /ignore protection/u);
  assert.equal(readFileSync(join(root, '.contextory/.gitignore'), 'utf8'), '!state/\n');
}));
test('configuration filenames must be portable, and invalid configurations create nothing', () => directory(root => {
  for (const filename of ['NUL.json', 'COM1.json', 'bad:name.json']) assert.throws(() => initialize(fixture(), filename, root));
  assert.throws(() => initialize({ ...fixture(), limits: { ...fixture().limits, repetitions: 0 } }, undefined, root));
  assert.ok(!existsSync(join(root, '.contextory'))); assert.ok(!existsSync(join(root, '.contextory-init.lock')));
}));

test('legacy OAuth references normalize to pending without resolving or reinterpreting labels', () => {
  const config = createConfig({ connector: 'jira-cloud', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', project: 'DEMO', output: 'knowledge' });
  for (const method of [undefined, 'oauth2-3lo']) {
    for (const auth of [{ state: 'pending' }, { state: 'external-reference', credentialReference: 'ref:work-profile' }]) {
      const legacy = { ...config, authentication: { ...auth, ...(method ? { method } : {}) } };
      assert.deepEqual(validateConfig(legacy), config);
    }
  }
  assert.deepEqual(fixture().authentication, { state: 'not-required' });
});
test('authentication rejects alternative methods, secret fields and incompatible setup states', () => {
  const config = createConfig({ connector: 'jira-cloud', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', project: 'DEMO', output: 'knowledge' });
  for (const method of ['basic', 'oauth2', 'secret-value', null, 123]) {
    assert.throws(() => validateConfig({ ...config, authentication: { method, state: 'pending' } }), error => error instanceof ConfigError && !error.message.includes('secret-value'));
  }
  for (const field of ['accessToken', 'refreshToken', 'clientSecret', 'clientId', 'token', 'password', 'headers', 'environmentVariable', 'tokenFile', 'scopes', 'redirectUri']) {
    assert.throws(() => validateConfig({ ...config, authentication: { ...config.authentication, [field]: 'secret-value' } }), error => error instanceof ConfigError && !error.message.includes('secret-value'));
  }
  invalid({ ...config, authentication: { method: 'api-token', state: 'pending', credentialReference: 'ref:work' } });
  invalid({ ...config, authentication: { method: 'api-token', state: 'external-reference' } });
  for (const credentialReference of ['secret-value', 'ref:TOKEN', 'ref:with/slash', 'ref:with space', 'ref:', `ref:A${'a'.repeat(64)}`]) {
    invalid({ ...config, authentication: { method: 'api-token', state: 'external-reference', credentialReference } });
  }
  invalid({ ...config, authentication: { method: 'api-token', state: 'authenticated' } });
  for (const method of ['api-token', null]) invalid({ ...fixture(), authentication: { method, state: 'not-required' } });
});
test('loading legacy configuration never rewrites OAuth labels', () => directory(root => {
  const config = createConfig({ connector: 'jira-cloud', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', project: 'DEMO', output: 'knowledge' });
  initialize(config, undefined, root);
  const legacy = JSON.stringify({ ...config, authentication: { method: 'oauth2-3lo', state: 'external-reference', credentialReference: 'ref:work-profile' } }, null, 2);
  const path = join(root, 'contextory.config.json');
  writeFileSync(path, legacy);
  assert.deepEqual(loadConfig(undefined, root), config);
  assert.equal(initialize(config, undefined, root).state, 'unchanged');
  assert.equal(readFileSync(path, 'utf8'), legacy);
}));

test('explicit reference migration changes only authentication and preserves managed contents', () => directory(root => {
  const config = createConfig({ connector: 'jira-cloud', instance: 'cloud', siteUrl: 'https://tenant.atlassian.net', jql: 'project = DEMO ORDER BY created DESC', output: 'knowledge', acceptanceCriteriaField: 'customfield_123' });
  initialize(config, undefined, root);
  const path = join(root, 'contextory.config.json');
  writeFileSync(path, JSON.stringify({ ...config, authentication: { method: 'oauth2-3lo', state: 'external-reference', credentialReference: 'ref:legacy' } }));
  const note = join(root, config.output.notes, 'human.md'); writeFileSync(note, 'Keep notes');
  const state = join(root, '.contextory/state/keep.json'); writeFileSync(state, 'Keep state');
  const updated = setCredentialReference('env:WORK', undefined, root);
  assert.deepEqual(updated, { ...config, authentication: { method: 'api-token', state: 'external-reference', credentialReference: 'env:WORK' } });
  assert.deepEqual(loadConfig(undefined, root), updated);
  assert.equal(readFileSync(note, 'utf8'), 'Keep notes'); assert.equal(readFileSync(state, 'utf8'), 'Keep state');
  const bytes = readFileSync(path, 'utf8');
  assert.throws(() => setCredentialReference('literal-secret', undefined, root), ConfigError);
  assert.equal(readFileSync(path, 'utf8'), bytes);
  writeFileSync(join(root, '.contextory-init.lock'), 'Another writer');
  assert.throws(() => setCredentialReference('env:OTHER', undefined, root), /locked/);
  assert.equal(readFileSync(path, 'utf8'), bytes);
}));
