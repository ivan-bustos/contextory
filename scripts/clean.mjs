import { rmSync } from 'node:fs';
const target = process.argv[2];
if (!['dist', 'dist-tests'].includes(target)) throw new Error('Only generated output directories may be cleaned');
rmSync(target, { recursive: true, force: true });
