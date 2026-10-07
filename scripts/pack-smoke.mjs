import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Run this check through npm run pack:check');
const temporary = mkdtempSync(join(tmpdir(), 'contextory-pack-'));
function run(args, cwd = process.cwd()) {
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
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
  console.log(`Verified local npx-compatible tarball: ${files.length} allowlisted files, help/version passed.`);
} finally { rmSync(temporary, { recursive: true, force: true }); }
