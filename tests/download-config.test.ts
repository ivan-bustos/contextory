import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG_FILE } from '../src/config/index.js';
import { downloadAdapterConfig, downloadBinding, loadDownloadConfig, validateDownloadConfig } from '../src/download/config.js';
import { createDownloadSource } from '../src/download/provider.js';

const input = { schemaVersion: 2, provider: { name: 'storyboard-fixture', instance: 'synthetic-team', scope: { kind: 'project', value: 'demo' } }, downloadDirectory: 'downloads/jira' };
const jiraInput = { ...input, provider: { name: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', scope: { kind: 'project', value: 'DEMO' }, credentialReference: 'env:WORK_JIRA', acceptanceCriteriaField: 'customfield_12345' } };
function temporaryProject(run: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-config2-')));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function writeConfig(root: string, value: unknown = input, name = DEFAULT_CONFIG_FILE): void {
  writeFileSync(join(root, name), `${JSON.stringify(value, null, 2)}\n`);
}

test('download configuration requires an explicit JSON directory and supplies only limit defaults', () => {
  const config = validateDownloadConfig(input);
  assert.equal(config.downloadDirectory, 'downloads/jira');
  assert.equal(Object.hasOwn(config, 'output'), false);
  assert.deepEqual(config.limits, { pageSize: 50, maxTickets: 10000000, maxDurationSeconds: 604800 });
  assert.deepEqual(validateDownloadConfig({ ...input, limits: { pageSize: 10 } }).limits,
    { pageSize: 10, maxTickets: 10000000, maxDurationSeconds: 604800 });
  assert.deepEqual(validateDownloadConfig({ ...input, limits: { pageSize: 100, maxTickets: 42, maxDurationSeconds: 60 } }).limits,
    { pageSize: 100, maxTickets: 42, maxDurationSeconds: 60 });
  const { downloadDirectory: _directory, ...missingDirectory } = input;
  for (const value of [missingDirectory, { ...missingDirectory, output: 'knowledge' }, { ...input, output: input.downloadDirectory }]) {
    assert.throws(() => validateDownloadConfig(value));
  }
});

test('download configuration retains Jira scope, field selection and external credential references', () => {
  const config = validateDownloadConfig(jiraInput);
  assert.deepEqual(config.provider, jiraInput.provider);
  const adapter = downloadAdapterConfig(config);
  assert.deepEqual(adapter.source, { connector: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', scope: { kind: 'project', value: 'DEMO' } });
  assert.deepEqual(adapter.authentication, { method: 'api-token', state: 'external-reference', credentialReference: 'env:WORK_JIRA' });
  assert.deepEqual(adapter.fields, { acceptanceCriteria: 'customfield_12345' });
  assert.equal(adapter.limits.batchSize, config.limits.pageSize);
  assert.equal(validateDownloadConfig({ ...jiraInput, provider: { ...jiraInput.provider, scope: { kind: 'jql', value: 'project = DEMO\nAND status != Done' } } }).provider.scope.kind, 'jql');
});

test('download binding tracks provider scope, field mapping and JSON location but not operational settings', () => {
  const config = validateDownloadConfig(jiraInput);
  const binding = downloadBinding(config);
  assert.equal(binding, downloadBinding({ ...config, provider: { acceptanceCriteriaField: config.provider.acceptanceCriteriaField!, scope: config.provider.scope, siteUrl: 'https://example.atlassian.net/', credentialReference: 'env:ROTATED_JIRA', instance: config.provider.instance, name: config.provider.name }, limits: { pageSize: 1, maxTickets: 1, maxDurationSeconds: 1 } }));
  for (const changed of [
    { ...config, downloadDirectory: 'other-downloads' },
    { ...config, provider: { ...config.provider, instance: 'other-cloud' } },
    { ...config, provider: { ...config.provider, siteUrl: 'https://other.atlassian.net' } },
    { ...config, provider: { ...config.provider, scope: { kind: 'project' as const, value: 'OTHER' } } },
    { ...config, provider: { ...config.provider, scope: { kind: 'jql' as const, value: 'project = DEMO' } } },
    { ...config, provider: { ...config.provider, acceptanceCriteriaField: 'customfield_67890' } },
  ]) assert.notEqual(binding, downloadBinding(changed));
});

test('download configuration rejects unknown fields, inline credentials and malformed providers without disclosing values', () => {
  const secret = 'credential-value-that-must-not-be-displayed';
  for (const value of [
    null, [], 'text', { ...input, schemaVersion: 1 }, { ...input, schemaVersion: '2' },
    { ...input, token: secret }, { ...input, authentication: { apiToken: secret } },
    { ...input, provider: { ...input.provider, apiToken: secret } },
    { ...input, provider: { ...input.provider, email: secret } },
    { ...input, provider: { ...input.provider, credentials: { token: secret } } },
    { ...input, provider: { ...input.provider, name: 'unsupported' } },
    { ...input, provider: { ...input.provider, instance: ' ' } },
    { ...input, provider: { ...input.provider, scope: { kind: 'project' } } },
    { ...input, provider: { ...input.provider, scope: { kind: 'project', value: 'demo', extra: secret } } },
    { ...input, provider: { ...input.provider, scope: { kind: { toString: () => 'project' }, value: 'demo' } } },
    { ...input, provider: { ...input.provider, credentialReference: 'env:BAD' } },
    { ...jiraInput, provider: { ...jiraInput.provider, credentialReference: secret } },
    { ...jiraInput, provider: { ...jiraInput.provider, siteUrl: 'http://example.atlassian.net' } },
    { ...jiraInput, provider: { ...jiraInput.provider, siteUrl: `https://user:${secret}@example.atlassian.net` } },
    { ...jiraInput, provider: { ...jiraInput.provider, acceptanceCriteriaField: 'arbitrary' } },
    { ...jiraInput, provider: { ...jiraInput.provider, scope: { kind: 'project', value: 'project = DEMO' } } },
  ]) {
    assert.throws(() => validateDownloadConfig(value), error => error instanceof Error && !error.message.includes(secret) && !/legacy/iu.test(error.message));
  }
});

test('download configuration rejects unsafe or implicit JSON directories', () => {
  for (const downloadDirectory of [
    undefined, null, 123, '', ' ', '.', '..', '../outside', 'downloads/../outside', '/absolute',
    'C:/absolute', 'C:\\absolute', '\\\\host\\share', 'downloads\\jira', './downloads', 'downloads//jira', 'downloads/',
    '.git', '.GIT/objects', 'downloads/.git/objects', '.contextory', '.contextory/download/inbox',
    'downloads/.CONTEXTORY', '.contextory-init.lock', 'downloads/CON', 'downloads/name.', 'downloads/name ',
    'downloads/name\u0000', 'downloads/name\n', 'downloads/*', 'x'.repeat(1025),
  ]) assert.throws(() => validateDownloadConfig({ ...input, downloadDirectory }));
});

test('download configuration rejects invalid and unknown limits', () => {
  for (const limits of [
    null, [], { pageSize: 0 }, { pageSize: null }, { pageSize: 101 }, { pageSize: 1.5 }, { pageSize: '50' },
    { maxTickets: -1 }, { maxTickets: 10000001 }, { maxTickets: Number.NaN },
    { maxDurationSeconds: 0 }, { maxDurationSeconds: 604801 }, { maxDurationSeconds: Number.POSITIVE_INFINITY },
    { repetitions: 1 },
  ]) assert.throws(() => validateDownloadConfig({ ...input, limits }));
});

test('loader defaults to the project configuration without creating or changing any files', () => {
  temporaryProject(root => {
    writeConfig(root);
    const before = readFileSync(join(root, DEFAULT_CONFIG_FILE), 'utf8');
    const { config, root: loadedRoot } = loadDownloadConfig(undefined, root);
    assert.equal(loadedRoot, root);
    assert.equal(config.downloadDirectory, input.downloadDirectory);
    assert.equal(readFileSync(join(root, DEFAULT_CONFIG_FILE), 'utf8'), before);
    assert.deepEqual(readdirSync(root), [DEFAULT_CONFIG_FILE]);
    assert.equal(existsSync(join(root, input.downloadDirectory)), false);
  });
});

test('loader anchors JSON downloads beside the selected configuration for internal callers', () => {
  temporaryProject(root => {
    mkdirSync(join(root, 'project'));
    writeConfig(join(root, 'project'), input, 'custom.json');
    assert.equal(loadDownloadConfig('project/custom.json', root).root, join(root, 'project'));
  });
});

test('loader rejects JSON directory collisions with the configuration file', () => {
  temporaryProject(root => {
    for (const downloadDirectory of [DEFAULT_CONFIG_FILE, `${DEFAULT_CONFIG_FILE}/tickets`, DEFAULT_CONFIG_FILE.toUpperCase()]) {
      writeConfig(root, { ...input, downloadDirectory });
      assert.throws(() => loadDownloadConfig(undefined, root), /collides/u);
    }
  });
});

test('loader rejects symlinked configurations and every symlinked download path component', () => {
  temporaryProject(root => {
    writeConfig(root);
    symlinkSync(join(root, DEFAULT_CONFIG_FILE), join(root, 'link.json'), 'file');
    assert.throws(() => loadDownloadConfig('link.json', root), /Symbolic links/u);
    mkdirSync(join(root, 'actual'));
    writeConfig(join(root, 'actual'));
    symlinkSync(join(root, 'actual'), join(root, 'alias'), 'junction');
    assert.throws(() => loadDownloadConfig(`alias/${DEFAULT_CONFIG_FILE}`, root), /Symbolic links/u);
    for (const downloadDirectory of ['alias', 'alias/tickets']) {
      writeConfig(root, { ...input, downloadDirectory });
      assert.throws(() => loadDownloadConfig(undefined, root), /Symbolic links/u);
    }
  });
});

test('loader rejects multiply linked configuration and file entries in the JSON directory path', () => {
  temporaryProject(root => {
    writeConfig(root);
    linkSync(join(root, DEFAULT_CONFIG_FILE), join(root, 'linked.json'));
    assert.throws(() => loadDownloadConfig(undefined, root), /multiply linked|single-link/u);
    assert.throws(() => loadDownloadConfig('linked.json', root), /multiply linked|single-link/u);
    writeFileSync(join(root, 'file'), 'unrelated content');
    linkSync(join(root, 'file'), join(root, 'hardlinked-directory'));
    for (const downloadDirectory of ['file', 'file/tickets', 'hardlinked-directory']) {
      writeConfig(root, { ...input, downloadDirectory }, 'safe.json');
      assert.throws(() => loadDownloadConfig('safe.json', root), /incompatible|multiply linked/u);
    }
    assert.equal(readFileSync(join(root, 'file'), 'utf8'), 'unrelated content');
  });
});

test('loader refuses private configuration paths, oversized files and malformed JSON without echoing content', () => {
  temporaryProject(root => {
    for (const directory of ['.git', '.contextory']) {
      mkdirSync(join(root, directory));
      writeConfig(join(root, directory));
      assert.throws(() => loadDownloadConfig(`${directory}/${DEFAULT_CONFIG_FILE}`, root));
    }
    writeFileSync(join(root, 'bad.json'), '{"secret-token":');
    assert.throws(() => loadDownloadConfig('bad.json', root), error => error instanceof Error && !error.message.includes('secret-token'));
    writeFileSync(join(root, 'large.json'), ' '.repeat(1024 * 1024 + 1));
    assert.throws(() => loadDownloadConfig('large.json', root), /1 MiB/u);
    assert.throws(() => loadDownloadConfig('missing.json', root));
  });
});

test('fixture source never reads credentials or accesses network', async () => {
  const source = await createDownloadSource(validateDownloadConfig(input), {
    environment: new Proxy({}, { get() { throw new Error('Credentials accessed'); } }),
    fetch: async () => { throw new Error('Network accessed'); },
  });
  assert.equal(source.id, 'storyboard-fixture');
  assert.ok((await source.discover({ pageSize: 1 })).items.length > 0);
});
