// Bounded worker pool for scripts/mutate.ts: runs fn over items with at most `jobs` calls in flight and returns the results in input order,
// so the report does not depend on which mutant finished first. Worker w (0 <= w < jobs) runs one item at a time, which lets each worker own
// one repository copy. The first error stops new work and rejects (calls already in flight are left to finish).

/**
 * @template T, R
 * @param {T[]} items @param {number} jobs @param {(item: T, index: number, worker: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function pool<T, R>(items: T[], jobs: number, fn: (item: T, index: number, worker: number) => Promise<R>): Promise<R[]> {
  const n = Math.max(1, Math.min(Math.trunc(jobs) || 1, items.length));
  /** @type {R[]} */ const out = new Array(items.length);
  let next = 0, failed = false;
  await Promise.all(Array.from({ length: items.length ? n : 0 }, async (_, w) => {
    while (!failed && next < items.length) {
      const k = next++;
      try { out[k] = await fn(items[k], k, w); } catch (e) { failed = true; throw e; }
    }
  }));
  return out;
}

/** `--jobs N` from argv (a positive integer), else `dflt`. @param {string[]} argv @param {number} dflt @returns {number} */
export function parseJobs(argv: string[], dflt: number): number {
  const k = argv.indexOf('--jobs');
  if (k < 0) return dflt;
  const v = argv[k + 1];
  if (v === undefined || !/^[1-9]\d*$/.test(v)) throw new Error(`--jobs needs a positive integer, got ${JSON.stringify(v ?? null)}`);
  return Number(v);
}

/** The default number of workers: `MUTATE_JOBS` when set, else one per two processors and at least min(cores, 4), at most 16. Measured on 32 processors: with 16 workers the same test kills
 * every mutant as with 4, and a `--control` run fails no test; 24 workers were hardly faster. A 4-core CI runner keeps its 4 workers. */
export function defaultJobs(cores: number, env: string | undefined): number {
  if (env !== undefined && env !== '') { if (!/^[1-9]\d*$/.test(env)) throw new Error(`MUTATE_JOBS needs a positive integer, got ${JSON.stringify(env)}`); return Number(env); }
  return Math.max(Math.min(cores, 4), Math.min(16, Math.floor(cores / 2)));
}

type Mutant = readonly [file: string, from: string, to: string, tests: readonly string[]];

/** `--files a,b` and `--shard I/N` from argv; null when absent, an Error for a bad value. */
export function parseSelect(argv: string[]): { files: string[] | null; shard: { index: number; total: number } | null } {
  const f = argv.indexOf('--files'), s = argv.indexOf('--shard');
  let files: string[] | null = null, shard: { index: number; total: number } | null = null;
  if (f >= 0) {
    const v = argv[f + 1];
    if (v === undefined || v.startsWith('--') || !v.trim()) throw new Error('--files needs a comma-separated list of source files');
    files = v.split(',').map((x) => x.trim()).filter(Boolean);
  }
  if (s >= 0) {
    const m = /^(\d+)\/(\d+)$/.exec(argv[s + 1] ?? '');
    if (!m || Number(m[1]) < 1 || Number(m[2]) < 1 || Number(m[1]) > Number(m[2])) throw new Error(`--shard needs I/N with 1 <= I <= N, got ${JSON.stringify(argv[s + 1] ?? null)}`);
    shard = { index: Number(m[1]), total: Number(m[2]) };
  }
  return { files, shard };
}

/**
 * The mutants one run executes: those on `files` when given, then one balanced slice when `shard` is given. A mutant weighs the recorded duration of its test files (a
 * mutant with no recorded time weighs the median), longest first onto the lightest shard, so the slices take about equal time; deterministic, so every runner computes the
 * same slices and together they are exactly the mutants of the full run. Input order is kept within a slice.
 */
export function selectMutants<M extends Mutant>(all: readonly M[], opts: { files?: readonly string[] | null; shard?: { index: number; total: number } | null; timings?: Readonly<Record<string, number>> }): M[] {
  let list = opts.files ? all.filter((m) => opts.files?.includes(m[0])) : [...all];
  const sh = opts.shard;
  if (!sh || sh.total <= 1) return list;
  const t = opts.timings ?? {}, known = list.flatMap((m) => m[3].map((x) => t[x])).filter((w): w is number => typeof w === 'number' && Number.isFinite(w)).sort((a, b) => a - b);
  const median = known.length ? (known[Math.floor((known.length - 1) / 2)] as number) : 1;
  const weight = (m: M): number => m[3].reduce((a, x) => a + (typeof t[x] === 'number' && Number.isFinite(t[x]) ? (t[x] as number) : median), 0) + 1; // +1: a mutant always costs one process start
  const order = list.map((m, i) => ({ m, i, w: weight(m) })).sort((a, b) => b.w - a.w || a.i - b.i);
  const load = new Array<number>(sh.total).fill(0), bins: number[][] = Array.from({ length: sh.total }, () => []);
  for (const o of order) { let at = 0; for (let k = 1; k < sh.total; k++) if ((load[k] as number) < (load[at] as number)) at = k; (bins[at] as number[]).push(o.i); load[at] = (load[at] as number) + o.w; }
  const mine = new Set(bins[sh.index - 1]);
  list = list.filter((_, i) => mine.has(i));
  return list;
}
