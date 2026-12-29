// The process behind test/assure/slices.ts `inProcesses`: receives one call, runs it and sends the result, or the error text with the counterexample, back.
// A last argument of the shape { index, total } becomes the Slice the function takes its instances from, and its numbers travel back with the counts.
import { Slice } from './slices.ts';
import type { Part } from './slices.ts';

interface Call { module: string; fn: string; args: unknown[] }
process.once('message', async (m) => {
  const { module, fn, args } = m as Call; // sent by inProcesses only
  let reply: { value?: unknown; error?: string };
  try {
    const f = ((await import(module)) as Record<string, (...a: unknown[]) => unknown>)[fn];
    const last = args.at(-1) as { index?: number; total?: number } | undefined;
    if (last && typeof last === 'object' && last.index !== undefined && last.total !== undefined) {
      const slice = new Slice(last.index, last.total), counts = await f(...args.slice(0, -1), slice);
      reply = { value: { counts, walked: slice.walked, taken: slice.taken, sum: slice.sum } satisfies Part<unknown> };
    } else reply = { value: await f(...args) };
  } catch (e) { reply = { error: String((e as Error).stack ?? e) }; }
  process.send?.(reply);
});
