import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bindConnector } from './cli-fixture.js';
import { validateDownloadConfig } from '../src/download/config.js';

const secret = 'synthetic-private-token https://private.invalid/?cursor=private-cursor /private/path person@example.invalid';

test('Jira provider retains trusted authentication diagnostics instead of collapsing rejection reasons', async () => {
  const config = validateDownloadConfig({ schemaVersion: 2, provider: { name: 'jira-cloud', instance: 'cloud', siteUrl: 'https://fixture.atlassian.net', scope: { kind: 'project', value: 'TEST' } }, downloadDirectory: 'downloads' });
  const built = await import(pathToFileURL(resolve('dist/download/diagnostics.js')).href) as typeof import('../src/download/diagnostics.js');
  const connect = await bindConnector(config);
  for (const [status, code] of [[401, 'jira-authentication'], [403, 'jira-permission'], [429, 'jira-rate-limit'], [503, 'jira-unavailable']] as const) {
    await assert.rejects(connect({
      environment: { CONTEXTORY_JIRA_EMAIL: 'synthetic@example.invalid', CONTEXTORY_JIRA_API_TOKEN: 'synthetic-token' },
      fetch: async input => String(input).endsWith('/_edge/tenant_info') ? Response.json({ cloudId: 'cloud' }) : new Response(secret, { status }),
    }), error => {
      assert.ok(error instanceof Error); assert.match(error.message, /Jira authentication failed/u);
      assert.equal(built.downloadDiagnostic(error).code, code);
      assert.doesNotMatch(JSON.stringify(built.downloadDiagnostic(error)), /synthetic-private|synthetic-token|synthetic@|private-cursor/u);
      return true;
    });
  }
});
