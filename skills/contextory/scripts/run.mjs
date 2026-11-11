import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Copied skills use an explicit installed/built Contextory package directory.
// Never use npx, discover credentials, install software, or fetch a runtime.
const args = process.argv.slice(2);
const index = args.indexOf('--runtime');
let runtime = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
if (index !== -1) {
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error('Supply the installed Contextory package directory.');
  runtime = resolve(args[index + 1]); args.splice(index, 2);
}
const entry = resolve(runtime, 'dist/conversion/main.js');
if (!existsSync(entry)) throw new Error('Use --runtime with the installed or built Contextory package directory. No software was downloaded.');
process.argv = [process.execPath, entry, ...args];
await import(pathToFileURL(entry).href);
