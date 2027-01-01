// `node --test` with one difference: the files with the longest recorded duration (scripts/test-timings.json) start first. The command line runner sorts its files by name,
// so a long file late in the alphabet started last and ran on alone while the other processors sat idle; `run()` of node:test keeps the order it is given.
// Usage: node [node flags] scripts/run-tests.ts [--timings FILE] FILE...   (node flags such as --expose-gc, --import or --test-timeout reach every test process;
//        --timings also writes the seconds of each file there, as scripts/timing-reporter.ts does, for scripts/refresh-timings.ts)
// A test run is a gate, so this fails closed: exit 2 with no file (run() would then search for tests itself), exit 1 unless the run's own final summary says it passed.
import fs from 'node:fs';
import path from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { collect, type TestEvent } from './timing-reporter.ts';

/** Longest recorded first; a file with no recorded time goes before them all (it is new, and may be long); ties by name. */
export function longestFirst(files: readonly string[], timings: Readonly<Record<string, number>>): string[] {
  const weight = (f: string): number => timings[f] ?? Number.MAX_VALUE;
  return [...files].sort((a, b) => (weight(a) === weight(b) ? (a < b ? -1 : 1) : weight(b) - weight(a)));
}

function main(argv: string[]): void {
  const at = argv.indexOf('--timings'), out = at >= 0 ? argv[at + 1] : undefined;
  const files = at >= 0 ? [...argv.slice(0, at), ...argv.slice(at + 2)] : argv;
  if (!files.length || (at >= 0 && !out) || files.some((f) => f.startsWith('--'))) { process.stderr.write('usage: node scripts/run-tests.ts [--timings FILE] FILE...\n'); process.exitCode = 2; return; }
  const timings = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'test-timings.json'), 'utf8')) as Record<string, number>;
  process.exitCode = 1; // until the final summary says otherwise
  let failed = false;
  const events: TestEvent[] = [];
  const stream = run({ files: longestFirst(files, timings), concurrency: true, execArgv: process.execArgv });
  stream.on('test:fail', (d) => { if (!d.todo) failed = true; });
  stream.on('test:summary', (d) => {
    events.push({ type: 'test:summary', data: d as TestEvent['data'] });
    if (d.file !== undefined) return;
    if (out) fs.writeFileSync(out, `${JSON.stringify(collect(events, process.cwd()), null, 1)}\n`);
    if (d.success && !failed) process.exitCode = 0;
  });
  stream.compose(spec).pipe(process.stdout);
}

if (import.meta.main) main(process.argv.slice(2));
