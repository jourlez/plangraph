// Runs the test suite under Node's built-in V8 coverage with the project's floors (the playbook's `test:coverage`).
//   node scripts/test-coverage.ts [--group all|coverage] [--shard I/N]
//   node scripts/test-coverage.ts --merge FILE...
//     all       the non-timing files under coverage, then the timing files serially (--test-concurrency=1) without coverage (default; what
//               `npm run test:coverage` runs). The floors, coverage/lcov.info and the per-file floor apply to the non-timing run only.
//     coverage  the files of scripts/ci-tests.ts's coverage group (what the CI `unit` job runs; the slow files that reach no lib/ or src/ code
//               the rest of the suite does not are left to the `slow` job)
//   --shard   one balanced slice (scripts/ci-tests.ts shardOf, by recorded duration) of the coverage group, run in parallel CI jobs. It writes coverage/lcov-I.info and checks no
//             threshold: a slice alone covers less than the whole, so the floors are checked once, on the merged report.
//   --merge   merges the lcov reports of every shard (scripts/lcov-merge.ts) into coverage/lcov.info and applies the global thresholds and the per-file floor to the result.
// After a passing run the per-file floor (scripts/coverage-floor.ts) applies to every tracked source file under lib, src and mcp.
// Coverage covers lib/**, src/** and mcp/**. The floors live here once. Besides the `spec` reporter on stdout it writes coverage/lcov.info.
// Exit code: the test run's, or 2 on a bad argument or when no test file is found.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { groups, shardOf } from './ci-tests.ts';
import { mergeLcov, totalsOf } from './lcov-merge.ts';
import { belowFloor, formatBelowFloor, FLOOR } from './coverage-floor.ts';

const LINES = 99;
const BRANCHES = 95;
const FUNCTIONS = 98;
const ROOT = path.resolve(import.meta.dirname, '..');
const INCLUDES = ['lib/**', 'src/**', 'mcp/**'];
const LCOV = 'coverage/lcov.info';

/** The `node` arguments of one coverage run over the given test files. */
export function coverageArgs(files: string[]): string[] {
  return [
    '--test', '--experimental-test-coverage',
    ...INCLUDES.map((g) => `--test-coverage-include=${g}`),
    `--test-coverage-lines=${LINES}`, `--test-coverage-branches=${BRANCHES}`, `--test-coverage-functions=${FUNCTIONS}`,
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=lcov', `--test-reporter-destination=${LCOV}`,
    ...files,
  ];
}

/** The per-file floor over coverage/lcov.info for every tracked source file under lib, src and mcp; prints the failing files; 0 when none fails. */
function checkPerFileFloor(): number {
  const tracked = execFileSync('git', ['ls-files', 'lib', 'src', 'mcp'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter((f) => /\.(mjs|ts)$/.test(f) || /^src\/[^/]+\.js$/.test(f));
  const rows = belowFloor(fs.readFileSync(path.join(ROOT, LCOV), 'utf8'), FLOOR, tracked, ROOT);
  if (!rows.length) return 0;
  process.stderr.write(`${formatBelowFloor(rows, FLOOR)}\n`);
  return 1;
}

const USAGE = 'usage: node scripts/test-coverage.ts [--group all|coverage] [--shard I/N] | --merge FILE...\n';

/** The merged report of shard files, then the global thresholds and the per-file floor on it. 0 when all hold. */
function mergeAndCheck(inputs: string[]): number {
  if (!inputs.length) { process.stderr.write('test-coverage: --merge needs at least one lcov file\n'); return 2; }
  const merged = mergeLcov(inputs.map((f) => fs.readFileSync(path.resolve(f), 'utf8')));
  fs.mkdirSync(path.join(ROOT, 'coverage'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, LCOV), merged);
  const t = totalsOf(merged);
  process.stdout.write(`merged coverage of ${inputs.length} shard(s): lines ${t.lines.toFixed(2)}% (floor ${LINES}), branches ${t.branches.toFixed(2)}% (floor ${BRANCHES}), functions ${t.functions.toFixed(2)}% (floor ${FUNCTIONS})\n`);
  const low: string[] = [];
  if (t.lines < LINES) low.push(`lines ${t.lines.toFixed(2)} < ${LINES}`);
  if (t.branches < BRANCHES) low.push(`branches ${t.branches.toFixed(2)} < ${BRANCHES}`);
  if (t.functions < FUNCTIONS) low.push(`functions ${t.functions.toFixed(2)} < ${FUNCTIONS}`);
  if (low.length) { process.stderr.write(`coverage threshold failed: ${low.join('; ')}\n`); return 1; }
  return checkPerFileFloor();
}

export async function main(argv: string[]): Promise<number> {
  let group = 'all', shard: { index: number; total: number } | null = null;
  if (argv[0] === '--merge') return mergeAndCheck(argv.slice(1));
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--group' && i + 1 < argv.length) group = argv[++i] ?? '';
    else if (argv[i] === '--shard' && i + 1 < argv.length) {
      const m = /^(\d+)\/(\d+)$/.exec(argv[++i] ?? '');
      if (!m) { process.stderr.write(USAGE); return 2; }
      shard = { index: Number(m[1]), total: Number(m[2]) };
    } else { process.stderr.write(USAGE); return 2; }
  }
  if (group !== 'all' && group !== 'coverage') { process.stderr.write(USAGE); return 2; }
  if (shard && group !== 'coverage') { process.stderr.write('test-coverage: --shard goes with --group coverage\n'); return 2; }
  const all = fs.readdirSync(path.join(ROOT, 'test')).filter((f) => /\.test\.(mjs|ts)$/.test(f)).map((f) => `test/${f}`);
  const g = groups(all);
  let files = group === 'all' ? g.nontiming : g.coverage;
  if (shard) {
    const timings = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'test-timings.json'), 'utf8')) as Record<string, number>;
    try { files = shardOf(files, timings, shard.index, shard.total); } catch (e) { process.stderr.write(`${(e as Error).message}\n`); return 2; }
  }
  if (!files.length) { process.stderr.write('test-coverage: no test files found\n'); return 2; }
  fs.mkdirSync(path.join(ROOT, 'coverage'), { recursive: true });
  if (shard) { // a slice: no thresholds (they hold for the whole), one report per shard for --merge
    const out = `coverage/lcov-${shard.index}.info`;
    const args = coverageArgs(files).filter((a) => !/^--test-coverage-(lines|branches|functions)=/.test(a)).map((a) => (a === `--test-reporter-destination=${LCOV}` ? `--test-reporter-destination=${out}` : a));
    return spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' }).status ?? 1;
  }
  const r = spawnSync(process.execPath, coverageArgs(files), { cwd: ROOT, stdio: 'inherit' });
  let status = r.status ?? 1;
  if (status === 0) status = checkPerFileFloor();
  if (status !== 0 || group !== 'all' || !g.timing.length) return status;
  // timing files never run in parallel with the rest, and carry no coverage flags
  return spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...g.timing], { cwd: ROOT, stdio: 'inherit' }).status ?? 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
