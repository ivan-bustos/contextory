import { run } from './cli-fixture.js';
const result = await run(process.argv.slice(2), process.cwd(), { writeProgress: text => { process.stderr.write(text); } });
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
