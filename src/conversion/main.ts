/** Skill helper only. This entry point never imports a connector, authentication, or network client. */
import { loadDownloadConfig } from '../download/config.js';
import { convertDownloads } from './engine.js';
import type { ConversionResult } from './engine.js';
import { setImmediate } from 'node:timers/promises';

const args = process.argv.slice(2);
const help = 'Offline /contextory helper: --items-per-iteration <1..10000> --iterations <1..10000> [--output <relative-directory>]';
try {
  if (args.length === 1 && args[0] === '--help') process.stdout.write(`${help}\n`);
  else {
    const values = new Map<string, string>();
    for (let index = 0; index < args.length; index += 2) {
      const key = args[index]!; const value = args[index + 1];
      if (!['--items-per-iteration', '--iterations', '--output'].includes(key) || values.has(key) || !value || value.startsWith('--')) throw new Error();
      values.set(key, value);
    }
    const parseCount = (key: string): number => { const value = values.get(key); if (!value || !/^[1-9][0-9]{0,4}$/u.test(value)) throw new Error(); return Number(value); };
    const itemsPerIteration = parseCount('--items-per-iteration'); const iterations = parseCount('--iterations');
    if (itemsPerIteration > 10000 || iterations > 10000) throw new Error();
    const { root, config } = loadDownloadConfig();
    const output = values.get('--output');
    const controller = new AbortController();
    const stop = (): void => controller.abort();
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    try {
      let result: ConversionResult | undefined;
      for (let iteration = 0; iteration < iterations; iteration++) {
        // Yield between durable batches so Node can dispatch SIGINT/SIGTERM.
        // Each batch reacquires both locks and revalidates all inputs.
        await setImmediate();
        if (controller.signal.aborted && result) break;
        const batch = convertDownloads({ root, config, itemsPerIteration, iterations: 1, ...(output === undefined ? {} : { output }), signal: controller.signal });
        result = { ...batch, converted: (result?.converted ?? 0) + batch.converted, iterations: (result?.iterations ?? 0) + batch.iterations };
        process.stderr.write(`Iteration ${result.iterations}: ${result.converted} converted; ${result.remaining} remaining.\n`);
        if (batch.status === 'complete' || controller.signal.aborted) break;
      }
      if (!result) throw new Error();
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = result.status === 'complete' ? 0 : 3;
    } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
  }
} catch {
  // Source text, paths from filesystem errors, and parser excerpts must not reach logs.
  process.stderr.write(`Offline conversion did not complete. Keep the downloaded JSON and private recovery files. Check the arguments, running downloads, source integrity and edited output before retrying. ${help}\n`);
  process.exitCode = 2;
}
