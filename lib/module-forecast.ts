// ETA per product module and for the project: each module resamples its own points per finished sprint when it has enough history, else the project pace
// scaled by the module's share of the open points (and says so). The project ETA is the slowest module (modules work in parallel), never the sum.
// Pure and deterministic (seeded). Sprint numbers are the tracker's; "periods" are finished sprints.
import { monteCarlo } from './backtest.ts';
import { THROUGHPUT_HORIZON, THROUGHPUT_RUNS, jitterOf } from './throughput.ts';

type PaceBasis = 'MODULE' | 'THIN' | 'PROJECT-PACE';
export interface ModuleEta { module: string; remaining: number; n: number; basis: PaceBasis; p50: number | null; p85: number | null; p95: number | null; lastDone: number | null; refused: boolean }
export const MODULE_MIN_PERIODS = 5, MODULE_FULL_PERIODS = 8;

export interface ModuleForecastInput {
  remaining: ReadonlyMap<string, number>; throughput: ReadonlyMap<string, readonly number[]>; projectPace: readonly number[]; growth?: readonly number[]; lastDone: number | null; seed: number;
}
export interface ProjectEta { p50: number | null; p85: number | null; p95: number | null; bottleneck: string }

/** Points closed per sprint per module, from the first to the last sprint the module closed anything in (a sprint with no row inside that span counts as 0, so a quiet
 *  sprint slows the pace); `last` (the last finished sprint of the plan's own numbering) extends the span with quiet sprints at its end. */
export function moduleThroughput(closed: ReadonlyArray<{ sprint: number; module: string; pts: number }>, last?: number): Map<string, number[]> {
  const by = new Map<string, Map<number, number>>();
  for (const r of closed) {
    if (r.module === '' || !Number.isInteger(r.sprint) || !Number.isFinite(r.pts) || r.pts < 0) continue;
    const m = by.get(r.module) ?? new Map<number, number>();
    m.set(r.sprint, (m.get(r.sprint) ?? 0) + r.pts);
    by.set(r.module, m);
  }
  const out = new Map<string, number[]>();
  for (const [module, m] of by) {
    const sprints = [...m.keys()], first = Math.min(...sprints), end = Math.max(...sprints, last ?? -Infinity);
    out.set(module, Array.from({ length: end - first + 1 }, (_, i) => m.get(first + i) ?? 0));
  }
  return out;
}

const finite = (x: number): number | null => (Number.isFinite(x) ? x : null);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function forecastByModule(i: ModuleForecastInput): { modules: ModuleEta[]; project: ProjectEta } {
  const ids = [...i.remaining.keys()].sort(cmp), total = ids.reduce((s, m) => s + (i.remaining.get(m) ?? 0), 0), pace = i.projectPace.filter((x) => Number.isFinite(x) && x >= 0);
  const modules = ids.map((module, idx): ModuleEta => {
    const remaining = i.remaining.get(module) ?? 0, own = (i.throughput.get(module) ?? []).filter((x) => Number.isFinite(x) && x >= 0), n = own.length;
    const basis: PaceBasis = n >= MODULE_FULL_PERIODS ? 'MODULE' : n >= MODULE_MIN_PERIODS ? 'THIN' : 'PROJECT-PACE';
    const share = total > 0 ? remaining / total : 0, mine = basis !== 'PROJECT-PACE';
    const series = mine ? own : pace.map((x) => x * share), growth = (i.growth ?? []).map((g) => g * share);
    const r = monteCarlo(series, remaining, { runs: THROUGHPUT_RUNS, seed: i.seed + idx, horizon: THROUGHPUT_HORIZON, jitter: jitterOf(mine ? own : pace), growth });
    if (!r.ok) return { module, remaining, n, basis, p50: null, p85: null, p95: null, lastDone: i.lastDone, refused: true };
    return { module, remaining, n, basis, p50: finite(r.p50), p85: finite(r.p85), p95: finite(r.p95), lastDone: i.lastDone, refused: false };
  });
  const answered = modules.filter((m) => !m.refused);
  const slow = (pick: (m: ModuleEta) => number | null): number | null => {
    if (!answered.length) return null;
    let worst = 0;
    for (const m of answered) { const v = pick(m); if (v === null) return null; worst = Math.max(worst, v); }
    return worst;
  };
  let bottleneck = '', top = -1;
  for (const m of answered) { const v = m.p85 ?? Number.POSITIVE_INFINITY; if (v > top) { top = v; bottleneck = m.module; } }
  return { modules, project: { p50: slow((m) => m.p50), p85: slow((m) => m.p85), p95: slow((m) => m.p95), bottleneck } };
}

