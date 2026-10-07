import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
let bad = false;
function walk(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) walk(path);
    else if (/\.(ts|mjs)$/.test(path)) {
      const text = readFileSync(path, 'utf8');
      if (/\r|[\t ]+$/m.test(text) || !text.endsWith('\n')) { console.error(`${path}: require LF, final newline, no trailing whitespace`); bad = true; }
    }
  }
}
for (const dir of ['src', 'tests', 'scripts']) walk(dir);
process.exitCode = bad ? 1 : 0;
