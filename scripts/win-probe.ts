// TEMPORARY (Windows debugging): runs each test of one file on its own with a short limit, to name the one that does not finish. Removed once the output is read.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const file = process.argv[2] as string;
const names = [...fs.readFileSync(file, 'utf8').matchAll(/^test\((['"`])(.*?)\1\s*,/gm)].map((m) => m[2] as string);
for (const n of names) {
  const t = Date.now();
  const r = spawnSync(process.execPath, ['--test', '--test-timeout=40000', '--test-name-pattern', `^${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, file], { encoding: 'utf8', timeout: 60000, stdin: 'ignore' } as never);
  console.log(`WPROBE ${r.error ? 'HUNG' : r.status === 0 ? 'ok  ' : 'FAIL'} ${Math.round((Date.now() - t) / 1000)}s ${n.slice(0, 90)}`);
}
