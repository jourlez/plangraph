// Splits test/*.test.mjs and test/*.test.ts (both, during the .mjs to .ts migration) into the groups the parallel CI jobs run (.github/workflows/ci.yml), one file per line:
//   coverage    every test file but NO_COVERAGE and the timing files: the unit job runs these with the coverage floors
//   nocoverage  NO_COVERAGE: the slow job runs these without coverage, in parallel with the unit job
//   portable    every test file but the solver one (it needs uv) and the timing files: the macOS job runs these, sharded
//   windows     portable minus POSIX_ONLY: the full Windows job (windows.yml: releases, weekly, on demand) runs these, sharded
//   windows-smoke  WINDOWS_SMOKE: the files that reach platform-specific code (file identity, links, rename, launchers, credentials, trust): the one Windows job of every push and pull request
//   timing      test/*-timing.test.* : ratio checks between input sizes that read a clock; they run serially (--test-concurrency=1), never in
//               parallel with other files, and `npm test` runs them after everything else (the slow job runs them on one Python leg)
//   nontiming   every other test file (what `npm test` runs first, in parallel)
//   slow        every test file that reads process.env.CI_SLOW (found by content): the large-input and wall-clock tests that skip without it. It overlaps the groups above
//               and runs on its own, serially, with CI_SLOW=1 and no coverage (`npm run test:slow`, the CI slow job); the parallel groups never set CI_SLOW
// A new test file joins the coverage group by default. A file is added to NO_COVERAGE only after measuring that the coverage group alone
// still reaches the same lib/ and src/ coverage (test/ci-tests.test.ts pins the list and the measurement).
// Usage: node scripts/ci-tests.ts coverage|nocoverage|portable|windows|windows-smoke|timing|nontiming|slow. Exit 2 on a bad argument.
import fs from 'node:fs';
import path from 'node:path';

/** slow files that reach no lib/ or src/ code the rest of the suite does not: the solver is Python, the icon and evals code lives elsewhere */
export const NO_COVERAGE = Object.freeze([
  'test/solver.test.ts', 'test/icon.test.ts',
  'test/evals-bashwrite.test.ts', 'test/evals-native.test.ts', 'test/evals-real.test.ts', 'test/evals-report.test.ts',
  'test/evals-runp.test.ts', 'test/evals-schema.test.ts',
  'test/evals-truth-1.test.ts', 'test/evals-truth-2.test.ts', 'test/evals-truth-3.test.ts', 'test/evals-truth-4.test.ts',
]);
const SOLVER = 'test/solver.test.ts';
/** test files whose subject is a POSIX-only program (each needs a reason); every other portable file runs on Windows too */
export const POSIX_ONLY: Readonly<Record<string, string>> = Object.freeze({
  'test/mcp-consent-stdio.test.ts': 'starts the real MCP server with a minimal environment and a temporary HOME as the account home (test/helpers/account-home.ts maps HOME only); the approval tools have not been run on Windows, see docs/INTEGRATIONS.md',
  'test/evals-truth-1.test.ts': 'the cross-check builds the workspace of each case with its own POSIX shell script (scaffold.sh) and compares the generated truth with the answers of the CLI: the truth is platform-independent logic, so Linux and macOS prove it and Windows would only add about 800 billed seconds',
  'test/evals-truth-2.test.ts': 'the cross-check builds the workspace of each case with its own POSIX shell script (scaffold.sh) and compares the generated truth with the answers of the CLI: the truth is platform-independent logic, so Linux and macOS prove it and Windows would only add about 800 billed seconds',
  'test/evals-truth-3.test.ts': 'the cross-check builds the workspace of each case with its own POSIX shell script (scaffold.sh) and compares the generated truth with the answers of the CLI: the truth is platform-independent logic, so Linux and macOS prove it and Windows would only add about 800 billed seconds',
  'test/evals-truth-4.test.ts': 'the cross-check builds the workspace of each case with its own POSIX shell script (scaffold.sh) and compares the generated truth with the answers of the CLI: the truth is platform-independent logic, so Linux and macOS prove it and Windows would only add about 800 billed seconds',
  'test/mutate-run.test.ts': 'the runner of the listed mutants stops a run by signalling its process group, which Windows does not have; `npm run mutate` runs on Linux only (the CI mutation job)',
  'test/solver-launcher.test.ts': 'tests the POSIX sh launcher bin/plangraph-solve-run (exec, signals, umask); its Windows twin is tested by test/solver-launcher-node.test.ts',
});

/** the test files that reach code which differs by platform; each is quick, and together they run in a few minutes on one Windows runner (every push and pull request; the full portable group runs at release) */
export const WINDOWS_SMOKE: readonly string[] = Object.freeze([
  'test/jira-windows-vault.test.ts', 'test/platform-fs.test.ts', 'test/solver-launcher-node.test.ts', 'test/child-env.test.ts', 'test/fetch-allowlist.test.ts', 'test/fetch-trust.test.ts',
  'test/store.test.ts', 'test/lock-bound.test.ts', 'test/store2-txn.test.ts', 'test/store2-batches.test.ts', 'test/jsonl-read.test.ts', 'test/config-read.test.ts',
  'test/consent-token.test.ts', 'test/consent-hook.test.ts', 'test/jira.test.ts', 'test/trust-kills-jira-credentials.test.ts', 'test/trust-kills-jsonl.test.ts',
  'test/mutation-kills-fsafe.test.ts', 'test/state-paths.test.ts', 'test/launchers.test.ts', 'test/githooks-install.test.ts', 'test/install-path.test.ts',
  'test/trust-boundary.test.ts', 'test/key-resolution.test.ts', 'test/security-sec2.test.ts', 'test/index-incremental.test.ts', 'test/surface-commands.test.ts',
  'test/plan-dir.test.ts',
]);
export const TIMING = /^test\/[^/]+-timing\.test\.(mjs|ts)$/;
export type GroupName = 'coverage' | 'nocoverage' | 'portable' | 'windows' | 'windows-smoke' | 'timing' | 'nontiming' | 'slow';
export const GROUP_NAMES: readonly GroupName[] = ['coverage', 'nocoverage', 'portable', 'windows', 'windows-smoke', 'timing', 'nontiming', 'slow'];
const ROOT = path.join(import.meta.dirname, '..');
const readText = (f: string): string => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return ''; } };

/** Splits test file paths (test/*.test.mjs or .ts) into the groups above; each list is sorted. */
export function groups(files: string[], read: (f: string) => string = readText): Record<GroupName, string[]> {
  const s = [...files].sort();
  const nontiming = s.filter((f) => !TIMING.test(f));
  return {
    coverage: nontiming.filter((f) => !NO_COVERAGE.includes(f)),
    nocoverage: nontiming.filter((f) => NO_COVERAGE.includes(f)),
    portable: nontiming.filter((f) => f !== SOLVER),
    windows: nontiming.filter((f) => f !== SOLVER && !Object.hasOwn(POSIX_ONLY, f)),
    'windows-smoke': nontiming.filter((f) => WINDOWS_SMOKE.includes(f) && !Object.hasOwn(POSIX_ONLY, f)),
    timing: s.filter((f) => TIMING.test(f)),
    nontiming,
    slow: s.filter((f) => /process\.env\.CI_SLOW/.test(read(f))), // an overlay, not a partition: found by content, run alone with CI_SLOW=1 (npm run test:slow)
  };
}

/**
 * One shard of `files`, balanced by recorded duration: the longest files first, each onto the shard with the least load so far (longest-processing-time first).
 * Splitting by file count (`node --test --test-shard`) gave one macOS shard twice the minutes of the other. A file with no recorded time weighs the median,
 * so a new test file never lands as free. `overhead` is added to every file's weight. Deterministic: the same files and timings give the same shards on every runner.
 */
export function shardOf(files: readonly string[], timings: Readonly<Record<string, number>>, index: number, total: number, overhead = 0): string[] {
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 1 || index > total) throw new RangeError(`shard ${index}/${total}: index and total are whole numbers with 1 <= index <= total`);
  const known = files.map((f) => timings[f]).filter((w): w is number => typeof w === 'number' && Number.isFinite(w)).sort((a, b) => a - b);
  const median = known.length ? (known[Math.floor((known.length - 1) / 2)] as number) : 1;
  // `overhead`: the fixed cost of starting one test file in the units of the timings (a Windows runner spawns slowly: a shard of 198 tiny files took 3x the minutes of one of 52 larger files of the same recorded total)
  const weight = (f: string): number => { const w = timings[f]; return (typeof w === 'number' && Number.isFinite(w) ? w : median) + overhead; };
  const order = [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : 1));
  const load = new Array<number>(total).fill(0), bins: string[][] = Array.from({ length: total }, () => []);
  for (const f of order) {
    let at = 0;
    for (let i = 1; i < total; i++) if ((load[i] as number) < (load[at] as number)) at = i;
    (bins[at] as string[]).push(f); load[at] = (load[at] as number) + weight(f);
  }
  return (bins[index - 1] as string[]).sort();
}

type Timings = Readonly<Record<string, number>>;
/**
 * The weights of the Windows shards. With no usable Windows timings (no file, not an object of numbers, or fewer than half of `files` recorded) the Linux timings and the
 * overhead come back unchanged. Otherwise each file weighs its Windows seconds, one with none its Linux seconds times the typical Windows/Linux ratio, and the overhead is
 * scaled by the same ratio: a recorded time covers the tests only, not starting the process and loading its modules, so the fixed cost per file stays.
 */
export function windowsWeights(files: readonly string[], linux: Timings, windows: unknown, overhead: number): { timings: Timings; overhead: number } {
  const plain = { timings: linux, overhead };
  if (typeof windows !== 'object' || windows === null) return plain;
  const win = Object.fromEntries(Object.entries(windows).filter(([, s]) => typeof s === 'number' && Number.isFinite(s) && s > 0)) as Timings;
  if (!files.length || files.filter((f) => win[f] !== undefined).length * 2 < files.length) return plain;
  const ratios = files.flatMap((f) => ((linux[f] ?? 0) > 0 && win[f] !== undefined ? [(win[f] as number) / (linux[f] as number)] : [])).sort((a, b) => a - b);
  if (!ratios.length) return plain;
  const ratio = ratios[Math.floor((ratios.length - 1) / 2)] as number;
  const timings = Object.fromEntries(files.flatMap((f) => { const s = win[f] ?? (linux[f] === undefined ? undefined : (linux[f] as number) * ratio); return s === undefined ? [] : [[f, s]]; }));
  return { timings, overhead: Math.round(overhead * ratio) };
}

/** scripts/test-timings-windows.json (written by scripts/refresh-timings.ts), or null: it only balances shards, so its absence or damage never fails a run. */
const windowsTimings = (): unknown => { try { return JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'test-timings-windows.json'), 'utf8')); } catch { return null; } };

if (import.meta.main) {
  const args = process.argv.slice(2);
  const sh = args.indexOf('--shard'), shardArg = sh >= 0 ? args.splice(sh, 2)[1] : undefined;
  const oh = args.indexOf('--overhead'), overheadArg = oh >= 0 ? args.splice(oh, 2)[1] : undefined, overhead = overheadArg === undefined ? 0 : Number(overheadArg);
  if (oh >= 0 && (!/^\d+$/.test(overheadArg ?? '') || !shardArg)) { console.error('--overhead N (a whole number) goes with --shard I/N'); process.exit(2); }
  const shard = shardArg === undefined ? null : /^(\d+)\/(\d+)$/.exec(shardArg);
  if (args.length !== 1 || !GROUP_NAMES.includes(args[0] as GroupName) || (sh >= 0 && !shard)) {
    console.error('usage: node scripts/ci-tests.ts coverage|nocoverage|portable|windows|windows-smoke|timing|nontiming|slow [--shard I/N [--overhead N]]');
    process.exit(2);
  }
  const root = ROOT;
  const ls = (d: string) => (fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d)) : []).filter((f) => /\.test\.(mjs|ts)$/.test(f)).map((f) => `${d}/${f}`);
  const files = [...ls('test'), ...ls('test/differential')]; // test/differential/*.test.ts: the brute-force oracle tests (Task 7C)
  let g = groups(files)[args[0] as GroupName]; // args[0] was checked against the group names above
  if (shard) {
    const timings = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'test-timings.json'), 'utf8')) as Record<string, number>;
    const w = args[0] === 'windows' ? windowsWeights(g, timings, windowsTimings(), overhead) : { timings, overhead };
    try { g = shardOf(g, w.timings, Number(shard[1]), Number(shard[2]), w.overhead); } catch (e) { console.error((e as Error).message); process.exit(2); }
  }
  process.stdout.write(`${g.join('\n')}\n`);
}
