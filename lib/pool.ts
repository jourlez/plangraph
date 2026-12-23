// lib/pool.ts: run a bounded number of async jobs at once, with the answers in the order of the items.

/** At most `size` of the calls handed to the returned function run at a time; the rest wait their turn, first come first served. */
export function limiter(size: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (running >= size) await new Promise<void>((r) => waiting.push(r));
    else running++;
    try { return await fn(); } finally { const next = waiting.shift(); if (next) next(); else running--; }
  };
}

/** `fn` over `items`, at most `size` running at a time. The first rejection rejects the whole call; jobs already started still finish. */
export async function pool<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => { while (next < items.length) { const i = next++; out[i] = await fn(items[i] as T); } };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, size), items.length) }, worker));
  return out;
}
