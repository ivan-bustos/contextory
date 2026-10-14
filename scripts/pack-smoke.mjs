import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateBundle } from '../dist/export/okf.js';
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Run this check through npm run pack:check');
const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'contextory-pack-')));
function run(args, cwd = process.cwd(), expectedStatus = 0) {
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== expectedStatus) throw new Error(`${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
  return result.stdout;
}
try {
  const data = JSON.parse(run(['pack', '--ignore-scripts', '--json', '--pack-destination', temporary]));
  const files = data[0].files.map(item => item.path);
  if (!files.includes('dist/cli/main.js')) throw new Error('Packed CLI missing');
  for (const path of files) {
    if (!/^(?:dist\/[\w./-]+\.(?:js|d\.ts)|docs\/[\w./-]+\.md|README\.md|package\.json)$/.test(path)) throw new Error(`Unexpected package file: ${path}`);
    if (/(?:^|\/)(?:\.env|\.contextory|fixtures|tests|node_modules)(?:\/|$)/.test(path)) throw new Error(`Private/dev file packaged: ${path}`);
  }
  const archive = resolve(temporary, data[0].filename);
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const common = ['exec', '--yes', '--ignore-scripts', '--package', archive, '--', 'contextory'];
  if (run([...common, '--version'], temporary).trim() !== pkg.version) throw new Error('Tarball version mismatch');
  if (!run([...common, '--help'], temporary).includes('Usage: contextory')) throw new Error('Tarball help missing');
  const workspace = join(temporary, 'clean-workspace'); mkdirSync(workspace);
  run([...common, 'init', '--connector', 'storyboard-fixture', '--output', 'knowledge', '--batch-size', '1'], workspace);
  const partial = JSON.parse(run([...common, 'sync', '--json'], workspace, 3));
  if (partial.status !== 'incomplete' || partial.counts.current !== 1) throw new Error('Packed bounded sync did not checkpoint one item');
  const resumed = JSON.parse(run([...common, 'resume', '--repetitions', '10', '--json'], workspace));
  if (resumed.status !== 'complete' || resumed.counts.current !== 3) throw new Error('Packed resume did not finish fixture export');
  const status = JSON.parse(run([...common, 'status', '--json'], workspace));
  if (status.status !== 'complete' || status.counts.current !== 3) throw new Error('Packed status did not report durable completed work');
  if (!readFileSync(join(workspace, 'knowledge/generated/index.md'), 'utf8').includes('okf_version')) throw new Error('Packed export did not produce an OKF bundle');
  if (readdirSync(join(workspace, 'knowledge/generated/concepts')).filter(path => path.endsWith('.md')).length !== 4) throw new Error('Packed export produced missing or duplicate concepts');
  const bundle = {};
  const collect = (directory, prefix = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) collect(join(directory, entry.name), name);
      else if (name.endsWith('.md') && name !== 'README.md') bundle[name] = readFileSync(join(directory, entry.name), 'utf8');
    }
  };
  collect(join(workspace, 'knowledge/generated'));
  const validation = validateBundle(bundle, { profile: true });
  if (!validation.valid || validation.diagnostics.length) throw new Error('Packed CLI produced a bundle that failed pinned profile/link validation');
  const retrieved = JSON.parse(run([...common, 'retrieve', '--pack', 'knowledge/generated', '--query', 'source', '--json'], workspace));
  if (!retrieved.matches.length || retrieved.remoteFreshness !== 'unknown') throw new Error('Packed local retrieval did not return honest versioned evidence');
  const reference = retrieved.matches[0].reference;
  const exact = JSON.parse(run([...common, 'evidence', '--pack', 'knowledge/generated', '--passage', reference.passageId, '--json'], workspace));
  if (exact.state !== 'resolved' || exact.passage.reference.documentDigest !== reference.documentDigest) throw new Error('Packed evidence did not resolve the exact archived version');
  console.log(`Verified local npx-compatible tarball: ${files.length} allowlisted files; help/version and clean init, bounded sync, resume, status/export and exact local retrieval/evidence passed.`);
} finally { rmSync(temporary, { recursive: true, force: true }); }
