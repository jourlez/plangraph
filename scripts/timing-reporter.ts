// A node:test reporter that writes the seconds each test file took as one JSON object, for scripts/refresh-timings.ts.
// Use it beside the normal reporter: --test-reporter=spec --test-reporter-destination=stdout
//   --test-reporter=./scripts/timing-reporter.ts --test-reporter-destination=timings.json
import path from 'node:path';

export interface TestEvent { type: string; data: { file?: string; duration_ms?: number } }

/** Seconds (rounded up) per test file from the per-file `test:summary` events, keyed by POSIX path relative to `root`, keys sorted.
 *  With process isolation Node emits one summary per file and a final cumulative one, which has no `file`. */
export function collect(events: Iterable<TestEvent>, root: string): Record<string, number> {
  const ms = new Map<string, number>();
  for (const { type, data } of events) {
    if (type !== 'test:summary' || data.file === undefined) continue;
    const key = path.relative(root, data.file).split(path.sep).join('/');
    ms.set(key, (ms.get(key) ?? 0) + (data.duration_ms ?? 0));
  }
  return Object.fromEntries([...ms].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, Math.ceil(v / 1000)]));
}

export default async function* timingReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const events: TestEvent[] = [];
  for await (const e of source) if (e.type === 'test:summary') events.push(e);
  yield `${JSON.stringify(collect(events, process.cwd()), null, 1)}\n`;
}
