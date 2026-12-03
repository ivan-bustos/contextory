import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import type { SyncSource } from '../src/sync/source.js';
import { available } from '../src/core/model.js';
import type { NormalizedTicket } from '../src/core/model.js';
import { createEvidence } from '../src/core/evidence.js';
import { validateDownloadConfig } from '../src/download/config.js';
import { runDownload, readDownloadStatus } from '../src/download/engine.js';
import { sanitizeDownloadTicket } from '../src/download/sanitize.js';
import { convertedSourcePath, downloadDirectory, readDownloadState, ticketPath } from '../src/download/store.js';
import { convertDownloads } from '../src/conversion/engine.js';
import { parsePortablePack } from '../src/retrieval/archive.js';
import { conceptPath, parseConcept } from '../src/export/okf.js';
import { RunLock } from '../src/state/files.js';

const config = validateDownloadConfig({ schemaVersion: 2, downloadDirectory: 'downloads', provider: { name: 'jira-cloud', instance: 'sample-cloud', siteUrl: 'https://example.atlassian.net', scope: { kind: 'project', value: 'DEMO' } } });
function ticket(id = '10001', provider = config.provider.name): NormalizedTicket {
  const { ticket: sample } = JSON.parse(readFileSync('schemas/examples/downloaded-ticket.json', 'utf8')) as { ticket: NormalizedTicket };
  const isGithub = provider === 'github';
  const identity = { ...sample.identity, connector: provider, instance: isGithub ? 'sample-stories' : 'sample-cloud', immutableId: isGithub ? `10:${id}` : id };
  const target = { ...identity, immutableId: isGithub ? (id === '10001' ? '10:10002' : '10:10001') : (id === '10001' ? '10002' : '10001') };
  const sourceUrls = isGithub ? [{ url: `https://github.com/example/stories/issues/${id}` }] : sample.sourceUrls;
  const description = { state: 'available' as const, value: { format: 'markdown' as const, text: 'Keep the imported requirement.' } };
  const acceptanceCriteria = { state: 'available' as const, value: { format: 'markdown' as const, text: '- [ ] Conservar SVG.' } };
  const sampleComment = 'items' in sample.comments ? sample.comments.items[0]! : assert.fail('Missing sample comment');
  const comments = id === '10001' ? [{ ...sampleComment, ticket: identity, sourceUrls, evidence: createEvidence({
    subject: { kind: 'comment', identity, immutableId: sampleComment.immutableId }, observedAt: sampleComment.evidence.observedAt,
    sourceVersion: sampleComment.evidence.sourceVersion, content: sampleComment.body, sourceUrls,
  }) }] : [];
  const edge = 'items' in sample.relationships ? sample.relationships.items[0]! : assert.fail('Missing sample relationship');
  return { ...sample, identity, sourceUrls, description, acceptanceCriteria,
    title: { state: 'available', value: `Requirement ${id}` },
    displayKey: { state: 'available', value: isGithub ? `#${id}` : `DEMO-${id}` },
    comments: { state: 'complete', items: comments }, relationships: { state: 'complete', items: [{ ...edge, source: identity, target, sourceUrls }] },
    evidence: createEvidence({ subject: { kind: 'ticket', identity }, observedAt: sample.evidence.observedAt,
      sourceVersion: sample.evidence.sourceVersion, content: { description, acceptanceCriteria }, sourceUrls }),
  };
}
const githubConfig = validateDownloadConfig({ schemaVersion: 2, downloadDirectory: 'knowledge', provider: { name: 'github', instance: 'sample-stories', scope: { kind: 'repository', value: 'example/stories' } } });
async function setup(selected = config) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-conversion-')));
  const tickets = [ticket('10001', selected.provider.name), ticket('10002', selected.provider.name)];
  const source: SyncSource = { id: selected.provider.name, instance: selected.provider.instance, discover: async () => ({ items: tickets.map(item => ({ identity: item.identity })), nextCursor: null, complete: true }), read: async identity => tickets.find(item => item.identity.immutableId === identity.immutableId)! };
  await runDownload({ root, config: selected, source, mode: 'start' });
  return { root, tickets, source, options: { root, config: selected, output: selected.provider.name === 'github' ? 'contextory-okf' : 'knowledge', itemsPerIteration: 1, iterations: 1 } };
}
function tree(directory: string): Record<string, string> {
  return Object.fromEntries(readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? Object.entries(tree(join(directory, entry.name))).map(([path, content]) => [`${entry.name}/${path}`, content])
    : [[entry.name, readFileSync(join(directory, entry.name), 'utf8')]]));
}
test('bounded iterations connect tickets across batches, preserve provenance, and expose converted status to downloader', async () => {
  const { root, tickets, source, options } = await setup();
  try {
    const events: number[] = [];
    const first = convertDownloads({ ...options, onIteration: event => events.push(event.converted) });
    assert.deepEqual(first, { status: 'paused', iterations: 1, converted: 1, remaining: 1, output: 'knowledge/generated' });
    assert.deepEqual(events, [1]); assert.equal(readdirSync(join(root, 'downloads')).length, 1);
    assert.equal(readDownloadStatus(root, config).pending, 1);
    const second = convertDownloads(options);
    assert.equal(second.status, 'complete'); assert.equal(second.converted, 1);
    assert.equal(readDownloadStatus(root, config).pending, 0);
    const files = tree(join(root, 'knowledge/generated')); parsePortablePack(files);
    for (const ticket of tickets) {
      const concept = parseConcept(files[conceptPath(ticket.identity)]!);
      const extension = concept.metadata.x_contextory as Record<string, unknown>;
      assert.match(String(extension.download_revision), /^[0-9a-f]{64}$/u);
      assert.equal(concept.metadata.verified, undefined);
      assert.match(concept.body, /c-[0-9a-f]{64}\.md/u);
    }
    const stable = JSON.stringify(tree(root));
    assert.equal(convertDownloads(options).converted, 0);
    assert.equal(JSON.stringify(tree(root)), stable);
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).unchanged, 2);
    assert.equal(readDownloadStatus(root, config).pending, 0);
    assert.equal(readdirSync(join(root, 'downloads')).length, 0);
    tickets[0] = { ...tickets[0]!, title: { state: 'available', value: 'Updated source fact' } };
    assert.equal((await runDownload({ root, config, source, mode: 'start' })).downloaded, 1);
    assert.equal(readDownloadStatus(root, config).pending, 1);
    assert.equal(convertDownloads(options).converted, 1);
    assert.equal(readDownloadStatus(root, config).pending, 0);
    assert.match(readFileSync(join(root, 'knowledge/generated', conceptPath(tickets[0]!.identity)), 'utf8'), /Updated source fact/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('one item per iteration and two iterations process exactly two source items', async () => {
  const { root, options } = await setup();
  try { const result = convertDownloads({ ...options, iterations: 2 }); assert.equal(result.iterations, 2); assert.equal(result.converted, 2); }
  finally { rmSync(root, { recursive: true, force: true }); }
});
for (const point of ['after-output', 'after-archive', 'after-receipt', 'before-remove', 'after-remove'] as const) {
  test(`safe restart after ${point}`, async () => {
    const { root, options } = await setup();
    try {
      let hit = false;
      assert.throws(() => convertDownloads({ ...options, fault: at => { if (at === point && !hit) { hit = true; throw new Error('simulated crash'); } } }));
      assert.equal(hit, true);
      const state = readDownloadState(root, config);
      for (const [id, record] of Object.entries(state.tickets)) {
        assert.ok(existsSync(ticketPath(root, config, id)) || existsSync(convertedSourcePath(root, id, record.fingerprint)));
      }
      convertDownloads({ ...options, iterations: 2 });
      assert.equal(readDownloadStatus(root, config).pending, 0);
      parsePortablePack(tree(join(root, 'knowledge/generated')));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
for (const point of ['after-journal', 'after-replace', 'after-manifest'] as const) {
  test(`output journal recovers ${point} before any source removal`, async () => {
    const { root, options } = await setup();
    try {
      let hit = false;
      assert.throws(() => convertDownloads({ ...options, outputFault: at => { if (at === point && !hit) { hit = true; throw new Error('simulated disk failure'); } } }));
      assert.equal(readdirSync(join(root, 'downloads')).length, 2);
      convertDownloads({ ...options, iterations: 2 });
      assert.equal(readDownloadStatus(root, config).pending, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
test('edited generated output and human notes remain untouched; pending inputs survive failure', async () => {
  const { root, options } = await setup();
  try {
    convertDownloads(options);
    const index = join(root, 'knowledge/generated/index.md'); writeFileSync(index, 'human edit\n');
    const note = join(root, 'knowledge/notes/decision.md'); writeFileSync(note, 'human decision\n');
    const pending = JSON.stringify(tree(join(root, 'downloads')));
    assert.throws(() => convertDownloads(options));
    assert.equal(JSON.stringify(tree(join(root, 'downloads'))), pending);
    assert.equal(readFileSync(index, 'utf8'), 'human edit\n'); assert.equal(readFileSync(note, 'utf8'), 'human decision\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('active downloads, corrupt inputs and unsafe output never remove source JSON', async () => {
  const { root, options } = await setup();
  try {
    const lock = new RunLock(join(downloadDirectory(root), 'run.lock'));
    try { assert.throws(() => convertDownloads(options)); } finally { lock.close(); }
    assert.equal(readdirSync(join(root, 'downloads')).length, 2);
    for (const output of ['downloads', 'downloads/child', '..', '.contextory/data', 'contextory.config.json']) assert.throws(() => convertDownloads({ ...options, output }));
    for (const value of [0, -1, 1.5, 10001, NaN]) {
      assert.throws(() => convertDownloads({ ...options, iterations: value }));
      assert.throws(() => convertDownloads({ ...options, itemsPerIteration: value }));
    }
    const path = join(root, 'downloads', readdirSync(join(root, 'downloads'))[0]!); writeFileSync(path, '{ corrupt private-marker');
    assert.throws(() => convertDownloads(options)); assert.equal(readFileSync(path, 'utf8'), '{ corrupt private-marker');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('changed source during cleanup is preserved', async () => {
  const { root, options } = await setup();
  try {
    assert.throws(() => convertDownloads({ ...options, fault: point => {
      if (point === 'before-remove') for (const file of readdirSync(join(root, 'downloads'))) writeFileSync(join(root, 'downloads', file), '{ modified');
    } }));
    assert.equal(readdirSync(join(root, 'downloads')).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('offline helper requires both counts, uses no network and rejects extra flags without leaking inputs', async () => {
  const { root } = await setup();
  try {
    writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(config));
    const helper = join(process.cwd(), 'skills/contextory/scripts/run.mjs');
    const preloader = join(root, 'no network #guard.mjs'); writeFileSync(preloader, `globalThis.fetch = () => { throw new Error('Network forbidden'); };\n`);
    const run = (args: string[]) => spawnSync(process.execPath, ['--import', pathToFileURL(preloader).href, helper, '--runtime', process.cwd(), ...args], { cwd: root, encoding: 'utf8' });
    for (const args of [[], ['--items-per-iteration', '1'], ['--items-per-iteration', '1', '--iterations', '1', '--private-marker', 'secret']]) {
      const result = run(args); assert.equal(result.status, 2, result.stderr); assert.doesNotMatch(result.stderr, /private-marker|secret/);
    }
    const result = run(['--items-per-iteration', '1', '--iterations', '1']);
    assert.equal(result.status, 3, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status: 'paused', iterations: 1, converted: 1, remaining: 1, output: 'downloads/okf/generated' });
    assert.ok(existsSync(join(root, 'downloads/okf/generated/index.md')));
    assert.equal(readdirSync(join(root, 'downloads')).filter(name => name.endsWith('.json')).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('skill explicitly requests both limits and keeps /contextory separate from source connectors', () => {
  const skill = readFileSync('skills/contextory/SKILL.md', 'utf8');
  assert.match(skill, /name: contextory\n/); assert.match(skill, /`\/contextory`/);
  assert.match(skill, /How many items/); assert.match(skill, /How many loop iterations/);
  assert.match(skill, /must not call source providers/); assert.match(skill, /Do not assume defaults/);
});

test('SIGINT stops the helper before all requested iterations finish', { skip: process.platform === 'win32' }, async () => {
  const { root, tickets, source } = await setup();
  try {
    for (let index = 3; index <= 12; index++) tickets.push(ticket(String(index)));
    await runDownload({ root, config, source, mode: 'start' });
    writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(config));
    const child = spawn(process.execPath, [join(process.cwd(), 'skills/contextory/scripts/run.mjs'), '--runtime', process.cwd(), '--items-per-iteration', '1', '--iterations', '12'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let signaled = false;
    child.stdout.on('data', data => { stdout += String(data); });
    child.stderr.on('data', data => { if (!signaled && String(data).includes('Iteration')) { signaled = true; child.kill('SIGINT'); } });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => { child.on('exit', resolve); child.on('error', reject); });
      assert.equal(code, 3); const result = JSON.parse(stdout);
      assert.ok(result.iterations >= 1 && result.iterations < 12); assert.ok(result.remaining > 0);
      assert.equal(readDownloadStatus(root, config).pending, result.remaining);
    } finally { clearTimeout(timer); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('GitHub workspaces convert local queue JSON while a fresh download awaits retry', async () => {
  const { root, tickets, source, options } = await setup(githubConfig);
  try {
    const initial = { ...source, read: async () => { throw new Error('synthetic read failure'); } };
    assert.equal((await runDownload({ root, config: githubConfig, source: initial, mode: 'start' })).status, 'incomplete');
    const discoveryOffline = { ...source, discover: async () => { throw new Error('synthetic discovery failure'); } };
    assert.equal((await runDownload({ root, config: githubConfig, source: discoveryOffline, mode: 'start' })).status, 'incomplete');
    assert.equal(readDownloadState(root, githubConfig).scan?.previousPending?.length, 2);
    const checkpoint = join(downloadDirectory(root), 'state.json');
    const before = readFileSync(checkpoint, 'utf8');
    const originalDownloads = tree(join(root, 'knowledge'));
    const moved = validateDownloadConfig({ ...githubConfig, downloadDirectory: 'other-knowledge' });
    assert.throws(() => convertDownloads({ ...options, config: moved }), /differs from this configuration/);
    assert.deepEqual(tree(join(root, 'knowledge')), originalDownloads);
    assert.equal(existsSync(join(root, 'knowledge/generated')), false);
    const { output: legacyOutput, ...defaults } = options;
    assert.throws(() => convertDownloads({ ...defaults, output: 'knowledge' }));
    assert.throws(() => convertDownloads({ ...defaults, output: 'knowledge/other' }));
    const first = convertDownloads(defaults);
    assert.equal(first.output, 'knowledge/okf/generated');
    assert.equal(first.remaining, 1);
    const pending = readdirSync(join(root, 'knowledge')).filter(name => name.endsWith('.json'));
    assert.equal(pending.length, 1);
    assert.equal(readFileSync(join(root, 'knowledge', pending[0]!), 'utf8'), originalDownloads[pending[0]!]);
    assert.equal(convertDownloads(defaults).converted, 1);
    assert.equal(existsSync(join(root, legacyOutput)), false);
    assert.equal(readFileSync(checkpoint, 'utf8'), before);
    const output = tree(join(root, 'knowledge/okf/generated'));
    parsePortablePack(output);
    for (const ticket of tickets) {
      const concept = parseConcept(output[conceptPath(ticket.identity)]!);
      assert.match(concept.body, /Conservar SVG/u);
      assert.match(concept.body, /https:\/\/github\.com\/example\/stories\/issues\//u);
    }
    assert.match(Object.values(output).join('\n'), /Preserve this original comment\./u);
    assert.equal((await runDownload({ root, config: githubConfig, source, mode: 'start' })).unchanged, 2);
    assert.equal(readDownloadStatus(root, githubConfig).pending, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('upgraded helper resumes an existing contextory-okf bundle without moving it or losing contents', async () => {
  const { root, tickets, options } = await setup(githubConfig);
  try {
    const first = convertDownloads(options);
    assert.equal(first.output, 'contextory-okf/generated');
    const before = tree(join(root, first.output));
    parsePortablePack(before);
    const note = join(root, 'contextory-okf/notes/decision.md');
    writeFileSync(note, 'Keep this note.\n');
    assert.throws(() => convertDownloads({ ...options, output: 'knowledge/okf' }));
    assert.deepEqual(tree(join(root, first.output)), before);
    assert.equal(readDownloadStatus(root, githubConfig).pending, 1);

    writeFileSync(join(root, 'contextory.config.json'), JSON.stringify(githubConfig));
    const helper = join(process.cwd(), 'skills/contextory/scripts/run.mjs');
    const resumed = spawnSync(process.execPath, [helper, '--runtime', process.cwd(), '--items-per-iteration', '1', '--iterations', '1'], { cwd: root, encoding: 'utf8' });
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.deepEqual(JSON.parse(resumed.stdout), { status: 'complete', iterations: 1, converted: 1, remaining: 0, output: first.output });
    const after = tree(join(root, first.output));
    parsePortablePack(after);
    for (const ticket of tickets) assert.ok(after[conceptPath(ticket.identity)]);
    assert.equal(readFileSync(note, 'utf8'), 'Keep this note.\n');
    assert.equal(existsSync(join(root, 'knowledge/okf')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('download redacts new patterns before queue, portable evidence and conversion recovery writes', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-private-fixture-')));
  try {
    const secret = 'sk-proj-' + 'FAKEfixtureOnly0123456789'.repeat(2);
    const phone = '+57 321 555 0135';
    const cedula = '91.234.567';
    const original = ticket();
    assert.ok('items' in original.comments);
    const comment = original.comments.items[0]!;
    const input: NormalizedTicket = {
      ...original,
      description: { state: 'available', value: { format: 'markdown', text: `DEMO-3126. **Teléfono:** ${phone}\n${secret}` } },
      comments: { state: 'complete', items: [{ ...comment, body: { state: 'available', value: { format: 'plain', text: `Cédula: ${cedula}. El pedido sigue abierto.` } } }] },
    };
    const source: SyncSource = {
      id: config.provider.name, instance: config.provider.instance,
      discover: async () => ({ items: [{ identity: input.identity }], nextCursor: null, complete: true }),
      read: async () => input,
    };
    const assertClean = (value: string) => {
      for (const sensitive of [secret, phone, cedula]) assert.ok(!value.includes(sensitive));
      for (const retained of ['[redacted]', 'DEMO-3126', 'El pedido sigue abierto']) assert.ok(value.includes(retained));
    };
    await runDownload({ root, config, source, mode: 'start' });
    assertClean(Object.values(tree(join(root, 'downloads'))).join('\n'));
    const converted = convertDownloads({ root, config, itemsPerIteration: 1, iterations: 1 });
    assert.equal(converted.converted, 1);
    const files = tree(join(root, converted.output!));
    assertClean(Object.entries(files).filter(([path]) => path.endsWith('.md')).map(([, value]) => value).join('\n'));
    assertClean(Object.entries(files).filter(([path]) => path.startsWith('evidence/')).map(([, value]) => Buffer.from(JSON.parse(value).content, 'base64').toString('utf8')).join('\n'));
    assertClean(Object.values(tree(downloadDirectory(root))).join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('local detectors mask labeled Colombian data and newer credential formats without masking ordinary identifiers', () => {
  const apiKey = 'sk-proj-' + 'FAKEfixtureOnly0123456789'.repeat(2);
  const anthroKey = 'sk-ant-api03-' + 'FakeExample4567'.repeat(3);
  const stripeKey = 'sk_test_' + 'FakeExample4567'.repeat(2);
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'ZmljdGlvbmFs', 'fake_signature'].join('.');
  const sensitive = [apiKey, anthroKey, stripeKey, jwt, '+57 321 555 0135', '320 555 0136', '91.234.567', '4111 1111 1111 1111'];
  const controls = ['Order ID: 321 555 0135', 'Build ID: 91234567', 'Reference: 4111111111111111', 'DEMO-3126', 'version 2026.11.27', 'Basic authentication is supported.'];
  const text = [
    '🧪 ' + [apiKey, anthroKey, stripeKey, jwt].join(' '),
    '**Teléfono:** +57 321 555 0135',
    'Mobile number: 320 555 0136',
    'Cédula de ciudadanía nro. 91.234.567',
    'Tarjeta de crédito: 4111 1111 1111 1111',
    ...controls,
  ].join('\n');
  const clean = sanitizeDownloadTicket({ ...ticket(), description: available({ format: 'markdown' as const, text }) });
  assert.equal(clean.description.state, 'partial');
  assert.equal(clean.vendorMetadata.downloadSanitization, 'known-patterns-v2');
  assert.ok('value' in clean.description);
  const retained = clean.description.value.text;
  for (const span of sensitive) assert.ok(!retained.includes(span));
  for (const control of controls) assert.ok(retained.includes(control));
  assert.equal(retained.match(/\[redacted\]/gu)?.length, sensitive.length);
  assert.deepEqual(sanitizeDownloadTicket(clean), clean);
});

test('new credential detectors drop sensitive links and block unsafe structural identities without exposing values', () => {
  const key = 'sk-proj-' + 'FAKEfixtureOnly0123456789'.repeat(2);
  const url = 'https://example.com/export/%73' + key.slice(1);
  const safe = 'https://example.com/releases/2026.11.27';
  const source = { ...ticket(), sourceUrls: [{ url }, { url: safe }], description: available({ format: 'plain' as const, text: url }) };
  const clean = sanitizeDownloadTicket(source);
  assert.deepEqual(clean.sourceUrls, [{ url: safe }]);
  assert.ok(!JSON.stringify(clean).includes(url));
  assert.throws(() => sanitizeDownloadTicket(ticket(key)), error => error instanceof Error && /unsafe identity or content/.test(error.message) && !error.message.includes(key));
});

test('redaction scan limits reject oversized fields instead of accepting partly scanned content', () => {
  const description = available({ format: 'plain' as const, text: 'x'.repeat(1_000_001) });
  assert.throws(() => sanitizeDownloadTicket({ ...ticket(), description }), /unsafe identity or content/);
});

test('download masks labeled cédulas with Markdown escapes and preserves ordinary dotted identifiers', () => {
  const text = 'Cédula: 91\\.234\\.567\\. Cédula nro\\. \\# 81\\.234\\.567\\. Pedido: 71\\.234\\.567\\.';
  const clean = sanitizeDownloadTicket({ ...ticket(), description: available({ format: 'markdown' as const, text }) });
  assert.ok('value' in clean.description);
  assert.equal(clean.description.value.text, 'Cédula: [redacted]\\. Cédula nro\\. \\# [redacted]\\. Pedido: 71\\.234\\.567\\.');
});
