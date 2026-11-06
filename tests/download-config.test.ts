import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadBinding, loadDownloadConfig, validateDownloadConfig } from '../src/download/config.js';
import { createDownloadSource } from '../src/download/provider.js';
const input = { schemaVersion: 2, provider: { name: 'storyboard-fixture', instance: 'synthetic-team', scope: { kind: 'project', value: 'demo' } } };
test('download configuration supplies full-run defaults and stable canonical bindings', () => {
  const config = validateDownloadConfig(input);
  assert.equal(config.output, 'knowledge/contextory');
  assert.deepEqual(config.limits, { pageSize: 50, maxTickets: 10000000, maxDurationSeconds: 604800 });
  assert.equal(downloadBinding(config), downloadBinding({ ...config, provider: { scope: config.provider.scope, instance: config.provider.instance, name: config.provider.name }, limits: { ...config.limits, pageSize: 1 } }));
  assert.notEqual(downloadBinding(config), downloadBinding({ ...config, provider: { ...config.provider, scope: { kind: 'project', value: 'other' } } }));
});
test('download configuration rejects credential payloads, malformed scopes, limits and unsafe paths', () => {
  for (const value of [
    { ...input, token: 'secret' }, { ...input, provider: { ...input.provider, apiToken: 'secret' } },
    { ...input, provider: { ...input.provider, scope: { kind: 'project' } } },
    { ...input, provider: { ...input.provider, credentialReference: 'env:BAD' } },
    { ...input, output: '../outside' }, { ...input, output: null },
    { ...input, limits: { pageSize: 0 } }, { ...input, limits: { pageSize: null } },
    { ...input, limits: { maxTickets: 10000001 } }, { ...input, schemaVersion: 1 },
  ]) assert.throws(() => validateDownloadConfig(value));
});
test('loader anchors output beside config, rejects symlinks and does not echo malformed JSON', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-config2-')));
  try {
    writeFileSync(join(root, 'custom.json'), JSON.stringify(input));
    assert.equal(loadDownloadConfig('custom.json', root).root, root);
    symlinkSync(join(root, 'custom.json'), join(root, 'link.json'));
    assert.throws(() => loadDownloadConfig('link.json', root));
    writeFileSync(join(root, 'bad.json'), '{"secret-token":');
    assert.throws(() => loadDownloadConfig('bad.json', root), error => error instanceof Error && !error.message.includes('secret-token'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('fixture source never reads credentials or accesses network', async () => {
  const source = await createDownloadSource(validateDownloadConfig(input), {
    environment: new Proxy({}, { get() { throw new Error('Credentials accessed'); } }),
    fetch: async () => { throw new Error('Network accessed'); },
  });
  assert.equal(source.id, 'storyboard-fixture');
  assert.ok((await source.discover({ pageSize: 1 })).items.length > 0);
});
