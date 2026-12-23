// The coverage group split over CI jobs. Node's own coverage cannot be merged between processes (an lcov report only holds the ranges its process compiled), so a shard
// collects raw V8 coverage and merges it range by range with @bcoe/v8-coverage, and the last job reports the merged ranges with c8. Neither is a dependency of the package:
// the CI job installs the pinned versions into a folder of its own and names it in COVERAGE_TOOLS.
//   node scripts/coverage-shard.ts run I/N     run shard I of N of the coverage group; write coverage/shard-I.json (lib, src and mcp only)
//   node scripts/coverage-shard.ts merge DIR   report every shard-*.json of DIR, then apply the floors below and the per-file floor
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { groups, shardOf } from './ci-tests.ts';
import { belowFloor, formatBelowFloor, FLOOR } from './coverage-floor.ts';

/** Floors in c8's counting, measured on 2026-12-22 from a full merged run (lines 99.76, branches 94.35, functions 99.02). c8 counts V8 branch ranges, not Node's, so the branch floors sit below the
 * single-process ones of scripts/test-coverage.ts (95, and 85 per file): raise them when coverage rises, never lower. */
export const FLOORS = { lines: 99, branches: 94, functions: 98 };
export const FILE_FLOORS = { lines: FLOOR.lines, branches: 80 };
const ROOT = path.resolve(import.meta.dirname, '..');
const DIRS = ['lib', 'src', 'mcp'];
const BATCH = 200;

const tools = (): string => {
  const d = process.env.COVERAGE_TOOLS;
  if (!d) throw new Error('coverage-shard: set COVERAGE_TOOLS to a folder holding c8 and @bcoe/v8-coverage (npm install --prefix DIR c8@12.0.0 @bcoe/v8-coverage@1.0.2)');
  return path.join(path.resolve(d), 'node_modules');
};
type Merge = (covs: Proc[]) => Proc;
type Script = { url: string };
type Proc = { result: Script[] };

/** Merges the raw coverage files of `dir`, keeping only the scripts under lib, src and mcp; files are read in batches so memory stays small. */
export async function mergeRaw(dir: string, root: string = ROOT): Promise<Proc> {
  const lib = (await import(pathToFileURL(path.join(tools(), '@bcoe', 'v8-coverage', 'src', 'lib', 'index.js')).href)) as { mergeProcessCovs?: Merge; default?: { mergeProcessCovs: Merge } };
  const mergeProcessCovs = (lib.mergeProcessCovs ?? lib.default?.mergeProcessCovs) as Merge;
  const keep = DIRS.map((d) => `${pathToFileURL(path.join(root, d)).href}/`);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  let merged: Proc = { result: [] };
  for (let i = 0; i < files.length; i += BATCH) {
    const batch: Proc[] = [merged];
    for (const f of files.slice(i, i + BATCH)) {
      let j: Proc;
      try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Proc; } catch { continue; } // a killed child leaves a torn file
      batch.push({ result: j.result.filter((s) => keep.some((k) => s.url.startsWith(k))) });
    }
    merged = mergeProcessCovs(batch);
  }
  return merged;
}

/** Totals of an lcov report. */
export function totalsOf(lcov: string): { lines: number; branches: number; functions: number } {
  const sum = (k: string): number => [...lcov.matchAll(new RegExp(`^${k}:(\\d+)`, 'gm'))].reduce((a, m) => a + Number(m[1]), 0);
  const pct = (h: number, f: number): number => (f === 0 ? 100 : (100 * h) / f);
  return { lines: pct(sum('LH'), sum('LF')), branches: pct(sum('BRH'), sum('BRF')), functions: pct(sum('FNH'), sum('FNF')) };
}

async function run(spec: string): Promise<number> {
  const m = /^(\d+)\/(\d+)$/.exec(spec);
  if (!m) return usage();
  const all = fs.readdirSync(path.join(ROOT, 'test')).filter((f) => /\.test\.(mjs|ts)$/.test(f)).map((f) => `test/${f}`);
  const timings = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'test-timings.json'), 'utf8')) as Record<string, number>;
  const files = shardOf(groups(all).coverage, timings, Number(m[1]), Number(m[2]));
  const raw = path.join(ROOT, 'coverage', 'raw');
  fs.rmSync(raw, { recursive: true, force: true }); fs.mkdirSync(raw, { recursive: true });
  // TIMINGS_OUT: also write the seconds of each file there (scripts/timing-reporter.ts), for scripts/refresh-timings.ts
  const out = process.env.TIMINGS_OUT;
  const report = out ? ['--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=./scripts/timing-reporter.ts', `--test-reporter-destination=${out}`] : [];
  const r = spawnSync(process.execPath, ['--test', ...report, ...files], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, NODE_V8_COVERAGE: raw } });
  if (r.status !== 0) return r.status ?? 1;
  fs.writeFileSync(path.join(ROOT, 'coverage', `shard-${m[1]}.json`), JSON.stringify(await mergeRaw(raw)));
  fs.rmSync(raw, { recursive: true, force: true });
  return 0;
}

function merge(dir: string): number {
  const tmp = path.join(ROOT, 'coverage', 'merged'), out = path.join(ROOT, 'coverage');
  const shards = fs.readdirSync(dir).filter((f) => /^shard-\d+\.json$/.test(f));
  if (!shards.length) { process.stderr.write(`coverage-shard: no shard-*.json in ${dir}\n`); return 2; }
  fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
  for (const f of shards) fs.copyFileSync(path.join(dir, f), path.join(tmp, f));
  const c8 = spawnSync(process.execPath, [path.join(tools(), 'c8', 'bin', 'c8.js'), 'report', `--temp-directory=${tmp}`, ...DIRS.map((d) => `--include=${d}/**`), '--reporter=lcovonly', `--reports-dir=${out}`], { cwd: ROOT, stdio: 'inherit' });
  if (c8.status !== 0) return c8.status ?? 1;
  const lcov = fs.readFileSync(path.join(out, 'lcov.info'), 'utf8'), t = totalsOf(lcov);
  process.stdout.write(`merged coverage of ${shards.length} shard(s): lines ${t.lines.toFixed(2)}% (floor ${FLOORS.lines}), branches ${t.branches.toFixed(2)}% (floor ${FLOORS.branches}), functions ${t.functions.toFixed(2)}% (floor ${FLOORS.functions})\n`);
  const tracked = execFileSync('git', ['ls-files', ...DIRS], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter((f) => /\.(mjs|ts)$/.test(f) || /^src\/[^/]+\.js$/.test(f));
  const rows = belowFloor(lcov, FILE_FLOORS, tracked, ROOT);
  if (rows.length) process.stderr.write(`${formatBelowFloor(rows, FILE_FLOORS)}\n`);
  const low = (['lines', 'branches', 'functions'] as const).filter((k) => t[k] < FLOORS[k]);
  if (low.length) process.stderr.write(`coverage threshold failed: ${low.map((k) => `${k} ${t[k].toFixed(2)} < ${FLOORS[k]}`).join('; ')}\n`);
  return rows.length || low.length ? 1 : 0;
}

function usage(): number { process.stderr.write('usage: node scripts/coverage-shard.ts run I/N | merge DIR\n'); return 2; }

export async function main(argv: string[]): Promise<number> {
  if (argv[0] === 'run' && argv.length === 2) return run(argv[1] as string);
  if (argv[0] === 'merge' && argv.length === 2) return merge(argv[1] as string);
  return usage();
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
