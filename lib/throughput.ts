// lib/throughput.ts: the forecast for a plan whose history is too short for the plan-graph model (one to four finished sprints, or five identical ones),
// and for a pace the owner gives with `forecast --velocity LO,HI`. Pure, no I/O. It resamples the points delivered per sprint until the open points are
// done (monteCarlo in lib/backtest.ts), with a log-scale jitter because four numbers are not a distribution. See docs/FORECAST.md, "Low confidence".
import { monteCarlo } from './backtest.ts';

/** Fewer finished sprints than this (or all alike) get the throughput forecast; plain `forecast` needs five. */
export const LOW_CONFIDENCE_BELOW = 5;
export const THROUGHPUT_RUNS = 4000;
export const THROUGHPUT_HORIZON = 200;
const JITTER_FLOOR = 0.3, JITTER_PRIOR = 0.35;

/** The pace a forecast runs on: points per finished sprint (history) or an owner-given range. */
export interface Pace { source: 'history' | 'owner-range'; n: number; lo: number; hi: number; median: number; lastDone: number | null; throughput: readonly number[]; range: readonly [number, number] | null }
/** What the plan asks of the coming sprints: the open points and the sprints they are placed in. */
export interface LoadFacts { points: number; first: number; last: number }

const median = (a: readonly number[]): number => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2; };
const num = (x: number): string => String(Math.round(x * 10) / 10);

/** The pace of the finished sprints `done` (points per sprint, in sprint order); lastDone is the number of the last one. */
export function paceOf(done: readonly number[], lastDone: number | null): Pace {
  return { source: 'history', n: done.length, lo: Math.min(...done), hi: Math.max(...done), median: median(done), lastDone, throughput: done, range: null };
}
/** A pace given by the owner: points per sprint between lo and hi, every value equally likely. */
export function paceFromRange(lo: number, hi: number): Pace {
  return { source: 'owner-range', n: 0, lo, hi, median: (lo + hi) / 2, lastDone: null, throughput: [], range: [lo, hi] };
}
/** `--velocity LO,HI` as [lo, hi]; throws an Error whose message is the usage text. */
export function parseVelocity(s: string): [number, number] {
  const m = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(String(s).trim()), usage = '--velocity: expected LO,HI points per sprint, such as 300,500 (0 < LO <= HI <= 1000000)';
  if (!m) throw new Error(usage);
  const lo = Number(m[1]), hi = Number(m[2]);
  if (!(lo > 0) || lo > hi || hi > 1_000_000) throw new Error(usage);
  return [lo, hi];
}
/** The log-scale jitter of a history: Silverman's bandwidth 1.06 * s * n^(-1/5) of ln(points) over the sprints that delivered, s = 0.35 when fewer than two did (an assumption),
 * never below 0.3 (the sprint-to-sprint spread of a small team, an assumption: with identical rows there is no data to say it is smaller). */
export function jitterOf(throughput: readonly number[]): number {
  const ln = throughput.filter((x) => x > 0).map(Math.log);
  let s = JITTER_PRIOR;
  if (ln.length >= 2) { const m = ln.reduce((a, v) => a + v, 0) / ln.length; s = Math.sqrt(ln.reduce((a, v) => a + (v - m) ** 2, 0) / (ln.length - 1)); }
  return Math.max(JITTER_FLOOR, 1.06 * s * throughput.length ** -0.2);
}

/** The finish of the open points at the delivered pace alone (resampled from the finished sprints, no plan schedule): P50 and P85 in sprints from now; null when the model gives no answer. */
export function paceFinish(pace: Pace, remaining: number, seed: number, growth?: readonly number[]): { p50: number; p85: number } | null {
  const r = monteCarlo(pace.throughput, remaining, { runs: THROUGHPUT_RUNS, seed, horizon: THROUGHPUT_HORIZON, jitter: pace.range ? 0 : jitterOf(pace.throughput), ...(pace.range ? { range: pace.range } : {}), ...(growth ? { growth } : {}) });
  return r.ok ? { p50: r.p50, p85: r.p85 } : null;
}

const sprintsText = (k: number): string => (Number.isFinite(k) ? String(k) : `>${THROUGHPUT_HORIZON}`);
/** The forecast as lines. `load` adds the planned-against-delivered line and, when the plan asks more than 20% above the delivered median, the warning. */
export function throughputLines(o: { pace: Pace; remaining: number; seed: number; load: LoadFacts | null; growth?: readonly number[] }): string[] {
  const { pace, remaining, seed } = o, out: string[] = [];
  const jitter = pace.range ? 0 : jitterOf(pace.throughput);
  const r = monteCarlo(pace.throughput, remaining, { runs: THROUGHPUT_RUNS, seed, horizon: THROUGHPUT_HORIZON, jitter, ...(pace.range ? { range: pace.range } : {}), ...(o.growth ? { growth: o.growth } : {}) });
  if (!r.ok) return [`FORECAST [REFUSED n=${pace.n}] plan ${num(remaining)} pts: no probability: ${r.reason}`];
  const from = (k: number): string => (pace.lastDone !== null && Number.isFinite(k) ? `S${pace.lastDone + k}` : '');
  const sp = (a: number, b: number, c: number): string => (pace.lastDone !== null && [a, b, c].every(Number.isFinite) ? ` (${from(a)} | ${from(b)} | ${from(c)})` : '');
  const pct = `P50 ${sprintsText(r.p50)} | P85 ${sprintsText(r.p85)} | P95 ${sprintsText(r.p95)} sprints from now${sp(r.p50, r.p85, r.p95)}, model-conditional, not a prediction`;
  const pace_ = pace.lo === pace.hi ? `${num(pace.lo)} per sprint` : `${num(pace.lo)} to ${num(pace.hi)} per sprint, median ${num(pace.median)}`;
  out.push(pace.range
    ? `FORECAST [OWNER-RANGE] remaining ${num(remaining)} pts at ${num(pace.lo)} to ${num(pace.hi)} points per sprint (given with --velocity, uniform): ${pct}`
    : `FORECAST [LOW-CONFIDENCE n=${pace.n}] remaining ${num(remaining)} pts, resampled from ${pace.n} finished sprint${pace.n === 1 ? '' : 's'} (${pace_}): ${pct}`);
  const a = Math.round(remaining / pace.hi), b = Math.round(remaining / pace.lo);
  if (pace.lo < pace.hi && a < b) { // a range of paces that rounds to one number of sprints is not a range
    const s = pace.lastDone !== null ? ` (S${pace.lastDone + a} to S${pace.lastDone + b})` : '';
    out.push(`range if every coming sprint is as fast as the fastest and as slow as the slowest ${pace.range ? 'pace given' : 'finished sprint'}: ${a} to ${b} sprints from now${s}`);
  }
  if (!pace.range) {
    out.push(pace.lo === pace.hi && pace.n > 1
      ? `note: all ${pace.n} finished sprints delivered ${num(pace.lo)} points: the spread above is an assumed log-sd of ${jitter.toFixed(2)}, not a measurement`
      : `note: ${pace.n} finished sprint${pace.n === 1 ? ' gives' : 's give'} a wide range from resampling with an assumed spread (log-sd ${jitter.toFixed(2)}), not a calibrated probability; plangraph record history --write adds finished sprints`);
  }
  if (o.load) out.push(...loadLines(o.load, pace.median, pace.range ? `the middle of --velocity ${num(pace.lo)},${num(pace.hi)}` : `${pace.n} finished sprint${pace.n === 1 ? '' : 's'}`, r.p50, pace.lastDone));
  if (!pace.range && pace.n < PRIOR_ONLY_BELOW) out.push(`unreliable: prior only (${pace.n} finished sprint${pace.n === 1 ? '' : 's'}; the spread is an assumption, give a pace with --velocity LO,HI or record more history)`);
  if (o.load && pace.median > 0) { const ratio = o.load.points / Math.max(1, o.load.last - o.load.first + 1) / pace.median; if (ratio > PROMISE_RATIO) out.push(`not a promise: the plan asks ${num(ratio)}x the delivered pace, so no sprint above is a finish date`); }
  return out;
}

/** The delivered median against the heaviest planned sprint; null when there is no finished sprint, no open plan, or a delivered median of zero. `planned` maps a sprint number to its open points. */
export function paceGapOf(done: readonly number[], planned: ReadonlyMap<number, number>): { delivered_median: number; planned_max: number; ratio: number; sprints: number } | null {
  const m = done.length ? median(done) : 0, max = Math.max(0, ...planned.values());
  return m > 0 && max > 0 ? { delivered_median: m, planned_max: max, ratio: max / m, sprints: done.length } : null;
}
/** Above this ratio of planned to delivered no finish sprint is printed as an answer. */
export const PROMISE_RATIO = 1.5;
/** Fewer delivered sprints than this back no estimate of their own: it rests on the prior. */
export const PRIOR_ONLY_BELOW = 3;

/** `planned load P per sprint (Sa to Sb) against delivered median M (basis)` and, when P is more than 20% above M, the warning that says what the delivered pace implies. */
export function loadLines(load: LoadFacts, delivered: number, basis: string, p50: number | null, lastDone: number | null, p85: number | null = null): string[] {
  const sprints = Math.max(1, load.last - load.first + 1), planned = load.points / sprints;
  const out = [`planned load ${num(planned)} per sprint (S${load.first} to S${load.last}) against delivered median ${num(delivered)} (${basis})`];
  if (delivered > 0 && planned > delivered * 1.2) {
    const more = Math.round((planned / delivered - 1) * 100), at = (k: number): string => (lastDone !== null ? `S${lastDone + k}` : `${k} sprints from now`), ends = p50 !== null && Number.isFinite(p50) ? `; at the delivered pace the open work ends near ${at(p50)}${p85 !== null && Number.isFinite(p85) ? ` (P85 ${at(p85)})` : ''}, not S${load.last}` : '';
    out.push(`warning: the plan asks ${more}% more per sprint than was delivered${ends}`);
  }
  return out;
}
