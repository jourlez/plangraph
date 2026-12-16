// Where an adapter remembers what it has read, so the next load reads only what is new. The caller owns the storage (a file of the graph, a table);
// the adapters only get and set a short opaque text per key. No store given means every load reads everything.
export interface Watermarks {
  get(key: string): string | undefined | Promise<string | undefined>;
  set(key: string, value: string): void | Promise<void>;
}
/** A store that lives as long as the process. */
export function memoryWatermarks(initial: Iterable<[string, string]> = []): Watermarks & { entries(): [string, string][] } {
  const m = new Map<string, string>(initial);
  return { get: (k) => m.get(k), set: (k, v) => { m.set(k, v); }, entries: () => [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)) };
}
