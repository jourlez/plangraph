// Splits one exhaustive family over several processes, so its wall time follows the processors and not its length. Every slice walks the WHOLE enumeration (`product` of enum.ts takes the slice) and
// checks only the instances whose position falls to it, so a slice can neither skip nor repeat an instance without the sums below going wrong.
// What is asserted after the slices end (`joined`): every slice walked the same number of positions, the positions taken add up to exactly that number, and so does
// the sum of their indices (an instance checked twice in place of another changes it). At the full bounds the caller also compares the counts with the pinned ones (`pinned`).
// ASSURE_SLICES=N overrides the number of slices; 1 runs the family inside the test process, as the quick bounds always do.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { Level } from './enum.ts';

/** which slice of how many; the walker counts every position and the ones it takes */
export class Slice {
  readonly index: number; readonly total: number;
  walked = 0; taken = 0; sum = 0;
  constructor(index = 0, total = 1) { this.index = index; this.total = total; }
  /** Call once per instance: true when this slice checks it. The position is scrambled first, or a stride equal to a dimension of the product would give one slice all the slow instances. */
  take(): boolean {
    const at = this.walked++;
    if (this.total > 1) { let h = Math.imul(at ^ (at >>> 16), 0x45d9f3b); h ^= h >>> 15; if ((h >>> 0) % this.total !== this.index) return false; }
    this.taken++; this.sum += at;
    return true;
  }
}
export interface Part<R> { counts: R; walked: number; taken: number; sum: number }
/** the shape of a family's counts: numbers, or one level of nested numbers */
export type Counts = Record<string, number | Record<string, number>>;

/** Add up the counts of all slices, after checking that together they took every position exactly once. */
export function joined<R extends object>(parts: Array<Part<R>>): R {
  const walked = parts[0].walked;
  for (const p of parts) assert.equal(p.walked, walked, 'every slice walks the whole enumeration');
  assert.equal(parts.reduce((n, p) => n + p.taken, 0), walked, 'the slices together check as many instances as there are');
  assert.equal(parts.reduce((n, p) => n + p.sum, 0), (walked * (walked - 1)) / 2, 'the slices together check each instance once');
  return addUp(parts.map((p) => p.counts));
}
function addUp<R extends object>(all: R[]): R {
  const add = (a: Counts, b: Counts): Counts => {
    const out: Counts = { ...a };
    for (const [k, v] of Object.entries(b)) { const x = out[k]; out[k] = typeof v === 'number' ? ((x as number | undefined) ?? 0) + v : (add((x as Counts | undefined) ?? {}, v) as Record<string, number>); }
    return out;
  };
  return (all as unknown as Counts[]).reduce(add) as unknown as R; // every family returns plain counts
}

/** The number of slices: 1 at the quick bounds, else ASSURE_SLICES or one per four processors, at most 8: node --test runs the other files beside this one, and on 32 processors 16 slices were slower than 8. */
export function sliceCount(lvl: Level, cores = os.availableParallelism(), env = process.env.ASSURE_SLICES): number {
  if (env !== undefined && !/^[1-9]\d*$/.test(env)) throw new Error(`ASSURE_SLICES needs a positive integer, got ${JSON.stringify(env)}`);
  if (lvl === 'quick') return 1;
  return env !== undefined ? Number(env) : Math.max(1, Math.min(8, Math.floor(cores / 4)));
}

/** Run `fn(...args)` of `module` (a file of this directory) once per entry of `calls`, each in its own process, and return the results in order. The first failure stops the others and is thrown with its counterexample. */
export async function inProcesses<R>(module: string, fn: string, calls: unknown[][]): Promise<R[]> {
  const live: ChildProcess[] = [];
  try {
    return await Promise.all(calls.map((args) => new Promise<R>((resolve, reject) => {
      const c = fork(path.join(import.meta.dirname, 'slice-child.ts'), [], { serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      live.push(c);
      let got: { value?: R; error?: string } | null = null;
      c.on('message', (m) => { got = m as { value?: R; error?: string }; c.disconnect(); });
      c.on('error', reject);
      c.on('exit', (code, signal) => { if (got && got.error === undefined && code === 0) resolve(got.value as R); else reject(new Error(got?.error ?? `a slice of ${fn} ended without a result (exit ${code ?? signal})`)); });
      c.send({ module, fn, args });
    })));
  } finally { for (const c of live) if (c.exitCode === null) c.kill('SIGKILL'); }
}

/** One family over `sliceCount` processes: `fn(lvl, ...args, slice)` must take every instance through `slice.take()`. */
export async function sliced<R extends object>(module: string, fn: string, lvl: Level, args: unknown[] = [], total = sliceCount(lvl)): Promise<R> {
  if (total === 1) {
    const slice = new Slice(), f = ((await import(module)) as Record<string, (...a: unknown[]) => R | Promise<R>>)[fn];
    return joined([{ counts: await f(lvl, ...args, slice), walked: slice.walked, taken: slice.taken, sum: slice.sum }]);
  }
  return joined(await inProcesses<Part<R>>(module, fn, Array.from({ length: total }, (_, i) => [lvl, ...args, { index: i, total }])));
}

/** Run `fn(list)` of `module` over `total` processes, each with every total-th entry, and add up the counts; `total` 1 runs it in this process. For the CLI strata, where one run costs file writes and not computing. */
export async function spread<T, R extends object>(module: string, fn: string, list: T[], total: number): Promise<R> {
  if (total === 1) return ((await import(module)) as Record<string, (l: T[]) => Promise<R>>)[fn](list);
  const lists = Array.from({ length: Math.min(total, list.length) }, (_, i) => list.filter((_x, k) => k % total === i));
  assert.equal(lists.reduce((n, l) => n + l.length, 0), list.length, 'the processes together get every entry');
  return addUp(await inProcesses<R>(module, fn, lists.map((l) => [l])));
}

/** At the full bounds the counts are the pinned ones: a change of the bounds or of an enumerator is then a visible edit here, never a silent loss of instances. */
export function pinned<R>(lvl: Level, counts: R, full: R): R {
  if (lvl === 'full') assert.deepEqual(counts, full, 'the number of instances changed: if the bounds were changed on purpose, update the pinned counts');
  return counts;
}
