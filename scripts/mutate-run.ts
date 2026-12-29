// Runs the tests of one mutant for scripts/mutate.ts and says how the run ended:
//   killed    a test failed by itself; `by` names it. The run stops there (the whole process group is killed), so a mutant costs the time to its first failure
//   timeout   no test failed by itself, but the run passed its limit or a test passed its own `timeout`: a hang or a slow machine, not a proof
//   error     the run ended badly and no test failed: it could not start, a test file did not load, or its process crashed or was killed (out of memory). Not a proof either;
//             `by` is the file and how its process ended, when there is one
//   survived  every test passed
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Failure } from './mutate-reporter.ts';

export type Verdict = 'killed' | 'timeout' | 'error' | 'survived';
export interface Outcome { verdict: Verdict; by: Failure | null; ms: number }
const REPORTER = path.join(import.meta.dirname, 'mutate-reporter.ts');

/** 'fail' for a test that failed by itself, 'timeout' for one stopped by a time limit, 'echo' for a parent that only repeats the failure of its subtests, 'crash' for a test
 *  file whose process ended badly with no failed test in it (`f.file` and `f.name` are then the same file, and the error holds the exit code or the signal). */
export function kindOf(f: Failure): 'fail' | 'timeout' | 'echo' | 'crash' {
  if (f.type === 'subtestsFailed') return 'echo';
  if (f.exitCode !== null || f.signal !== null || f.name === f.file) return 'crash';
  if (f.type === 'testTimeoutFailure') return 'timeout';
  // a promise that can never settle is a failure of the code; any other cancellation follows a parent that ended or ran out of time
  if (f.type === 'cancelledByParent') return /event loop/.test(f.message) ? 'fail' : 'echo';
  return 'fail';
}

/** The limit of one mutant's run: three times the recorded seconds of its test files, at least 180 s. A file recorded near the old fixed 180 s would else "time out" on a slow runner. */
export const limitMs = (tests: readonly string[], timings: Readonly<Record<string, number>>): number => Math.max(180, 3 * tests.reduce((n, f) => n + (timings[f] ?? 0), 0)) * 1000;

const GROUP = process.platform !== 'win32'; // Windows has no process groups to signal
const live = new Set<ChildProcess>();
const kill = (c: ChildProcess): void => { try { if (GROUP && c.pid) process.kill(-c.pid, 'SIGKILL'); else c.kill('SIGKILL'); } catch { /* already gone */ } };
/** Kills the runs in flight: they lead their own process groups, so a Ctrl-C on the terminal does not reach them. */
export const killAll = (): void => { for (const c of live) kill(c); };

/** Run `node --test files` in `cwd` until the first test that fails by itself, the end, or `timeout` milliseconds. The fixtures go to `tmp`: a killed run leaves them behind, and the caller removes them. */
export function runTests(cwd: string, files: readonly string[], timeout: number, tmp: string): Promise<Outcome> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
    delete env.NODE_TEST_CONTEXT; // set when this runs inside a test: the child would report to that run instead
    const t0 = performance.now();
    const child = spawn(process.execPath, ['--test', `--test-reporter=${pathToFileURL(REPORTER).href}`, '--test-reporter-destination=stdout', ...files], { cwd, env, detached: GROUP, stdio: ['ignore', 'pipe', 'ignore'] });
    live.add(child);
    let out: Outcome | null = null, buf = '', timedOut: Failure | null = null, crashed: Failure | null = null;
    // the first verdict counts; the promise settles when the killed run is really gone, so nothing of it still reads the copy when the next mutant is applied
    const decide = (verdict: Verdict, by: Failure | null): void => { out ??= { verdict, by, ms: Math.round(performance.now() - t0) }; clearTimeout(timer); };
    const end = (verdict: Verdict): void => { decide(verdict, verdict === 'error' ? crashed : timedOut); live.delete(child); kill(child); resolve(out as Outcome); }; // decide has set it
    const timer = setTimeout(() => { decide('timeout', timedOut); kill(child); }, timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      const lines = (buf + d).split('\n'); buf = lines.pop() ?? '';
      for (const l of lines) {
        if (out || !l.startsWith('{')) continue;
        const f = JSON.parse(l) as Failure, rel = (p: string): string => path.relative(cwd, path.resolve(cwd, p)).split(path.sep).join('/');
        if (rel(f.name) === rel(f.file)) f.name = rel(f.name);
        f.file = rel(f.file);
        const k = kindOf(f);
        if (k === 'fail') { decide('killed', f); kill(child); } else if (k === 'timeout') timedOut ??= f; else if (k === 'crash') crashed ??= { ...f, message: f.signal !== null ? `the process of the file was ended by ${f.signal}` : `the process of the file ended with exit code ${f.exitCode ?? 'unknown'} and no failed test` };
      }
    });
    child.on('close', (code) => end(code === 0 ? 'survived' : crashed || !timedOut ? 'error' : 'timeout'));
    child.on('error', () => end('error'));
  });
}
