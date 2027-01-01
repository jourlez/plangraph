// Rewrites scripts/test-timings.json (Linux) and scripts/test-timings-windows.json from the timings CI recorded. The two scales are never mixed.
//   node scripts/refresh-timings.ts RUN_ID            download the timings-* and wintimings-* artifacts of that GitHub Actions run
//   node scripts/refresh-timings.ts --dir DIR        read every *.json under DIR (a local run of the timing reporter); a folder named wintimings-* holds Windows times
// A kind the run does not have leaves its file alone. Exit 2 when there is nothing to read.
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
    // one download per kind: gh fails when a pattern matches nothing, and a run may hold only one of the two
    const got = ['timings-*', 'wintimings-*'].map((p) => spawnSync('gh', ['run', 'download', argv[0] as string, '--pattern', p, '--dir', dir as string], { cwd: ROOT, stdio: 'inherit' }).status === 0);
    if (!got.includes(true)) return 2;
  }
  const found = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.json'));
  if (!found.length) { console.error(`no timings in ${dir}`); return 2; }
  for (const [name, windows] of [['test-timings.json', false], ['test-timings-windows.json', true]] as const) {
    const runs = found.filter((f) => isWindows(f) === windows).map((f) => JSON.parse(fs.readFileSync(path.join(dir as string, f), 'utf8')) as Timings);
    if (!runs.length) continue;
    const file = path.join(import.meta.dirname, name);
    const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Timings : {};
    const next = mergeTimings(old, runs, (f) => fs.existsSync(path.join(ROOT, f)));
    fs.writeFileSync(file, `${JSON.stringify(next, null, 1)}\n`);
    console.log(`${name}: ${Object.keys(next).filter((f) => next[f] !== old[f]).length} entries changed`);
  }
  return 0;
}

/** A timings file of the Windows jobs: it came from a wintimings-* artifact (gh puts each artifact in a folder of its name). */
export const isWindows = (f: string): boolean => /(^|[\\/])wintimings-/.test(f);

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
