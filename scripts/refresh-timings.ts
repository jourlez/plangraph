// Rewrites scripts/test-timings.json from the timings CI recorded.
//   node scripts/refresh-timings.ts RUN_ID            download the timings-* artifacts of that GitHub Actions run
//   node scripts/refresh-timings.ts --dir DIR        read every *.json under DIR (a local run of the timing reporter)
// Exit 2 when there is nothing to read.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..');
type Timings = Record<string, number>;

/** The largest value of the runs for each file; a file no run reported (it crashed) keeps its old value; a file that is gone is dropped. */
export function mergeTimings(old: Readonly<Timings>, runs: readonly Timings[], exists: (f: string) => boolean): Timings {
  const seen: Timings = {};
  for (const run of runs) for (const [f, s] of Object.entries(run)) seen[f] = Math.max(seen[f] ?? 0, s);
  return Object.fromEntries(Object.entries({ ...old, ...seen }).filter(([f]) => exists(f)).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function main(argv: string[]): number {
  let dir = argv[0] === '--dir' ? argv[1] : undefined;
  if (dir === undefined) {
    if (argv.length !== 1 || !/^\d+$/.test(argv[0] as string)) { console.error('usage: node scripts/refresh-timings.ts RUN_ID | --dir DIR'); return 2; }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timings-'));
    if (spawnSync('gh', ['run', 'download', argv[0] as string, '--pattern', 'timings-*', '--dir', dir], { cwd: ROOT, stdio: 'inherit' }).status !== 0) return 2;
  }
  const runs = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Timings);
  if (!runs.length) { console.error(`no timings in ${dir}`); return 2; }
  const file = path.join(import.meta.dirname, 'test-timings.json');
  const old = JSON.parse(fs.readFileSync(file, 'utf8')) as Timings;
  const next = mergeTimings(old, runs, (f) => fs.existsSync(path.join(ROOT, f)));
  fs.writeFileSync(file, `${JSON.stringify(next, null, 1)}\n`);
  console.log(`${Object.keys(next).filter((f) => next[f] !== old[f]).length} entries changed`);
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
