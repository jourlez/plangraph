// A node:test reporter for scripts/mutate-run.ts: one JSON line per failed test, written the moment the test completes. It listens to
// `test:complete`, which Node emits in the order the tests finish; the usual reporters print in file order, so a failure in the second file
// of a run stays hidden until the first file ends. Skipped and todo tests never fail a run, so they are left out.

/** one failed test: its file, its name, Node's failure type, the first line of the message and, for a test file whose process ended badly, how it ended (Node reports that under the name of the file) */
export interface Failure { file: string; name: string; type: string; message: string; exitCode: number | null; signal: string | null }
interface TestEvent { type: string; data: { name?: string; file?: string; skip?: unknown; todo?: unknown; details?: { passed?: boolean; error?: Error & { failureType?: string; exitCode?: number | null; signal?: string | null } } } }

/** The failure an event reports, or null. */
export function failureOf(e: TestEvent): Failure | null {
  const d = e.data;
  if (e.type !== 'test:complete' || d.details?.passed !== false || (d.todo !== undefined && d.todo !== false) || (d.skip !== undefined && d.skip !== false)) return null;
  const err = d.details.error, cause = err?.cause;
  const text = cause instanceof Error || (typeof cause === 'object' && cause !== null && 'message' in cause) ? String((cause as Error).message) : String(cause ?? err?.message ?? '');
  return { file: d.file ?? '', name: d.name ?? '', type: err?.failureType ?? '', message: (text.split('\n')[0] ?? '').slice(0, 200), exitCode: err?.exitCode ?? null, signal: err?.signal ?? null };
}

export default async function* mutateReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  for await (const e of source) { const f = failureOf(e); if (f) yield `${JSON.stringify(f)}\n`; }
}
