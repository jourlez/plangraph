// The owner's real questions for the Task 12b benchmark, over a BUILT workspace (a graph copy under the temp directory after `plangraph maintain build`).
// Ground truth is never typed: it is computed by the library (lib/progress.ts, lib/module-forecast.ts, lib/scope.ts, lib/ready.ts, lib/model.ts) on the same index the CLI
// reads, and test/evals-size.test.ts compares each answer with the real CLI output. Kinds: how long until everything is done (project finish range), percent done per
// module, what changed in scope, who owns X, what blocks X, can X start. X is drawn deterministically: tickets with 0, 1, 2 and 3 or more open blockers in turn,
// so the multi-blocker failure of the benchmark ruling is covered. A kind with no data in the graph (no modules, no scope history) gives no question.
import { makeContext } from '../../src/context.ts';
import { modelFromDb } from '../../src/commands/shared.ts';
import { moduleForecastFacts, progressRows } from '../../src/commands/progress-view.ts';
import { progressByModule } from '../../lib/progress.ts';
import { forecastByModule } from '../../lib/module-forecast.ts';
import { readScope } from '../../lib/scope.ts';
import { readiness } from '../../lib/ready.ts';

type OwnerKind = 'finish' | 'module-percent' | 'scope' | 'owner' | 'blocker' | 'start';
/** `golden` is the argv after `plangraph` of the command that answers it; `blockers` is the open-blocker count of X (owner, blocker and start questions). */
export type OwnerQuestion = { id: string; kind: OwnerKind; ref: string; text: string; answer: string; golden: string[]; blockers?: number };

const pick = <T>(xs: readonly T[], n: number): T[] => (xs.length <= n ? [...xs] : Array.from({ length: n }, (_, i) => xs[Math.floor((i * xs.length) / n)] as T));

/** The questions of the built workspace `ws`, at most `perKind` per kind (the finish range gives its three percentiles). */
export function ownerQuestions(ws: string, o: { perKind?: number } = {}): OwnerQuestion[] {
  const perKind = o.perKind ?? 8, ctx = makeContext({ cwd: ws }), model = modelFromDb(ctx), out: OwnerQuestion[] = [];
  const epics = new Set([...model.tickets.values()].map((t) => t.epic).filter((e): e is string => typeof e === 'string' && e !== ''));
  const open = [...model.tickets.keys()].sort().filter((k) => !epics.has(k) && !model.tickets.get(k)?.impl_status?.startsWith('done'));
  const waits = new Map<string, string[]>(), ready = new Map<string, boolean>();
  for (const k of open) {
    const r = readiness(model, k);
    if (r.done || !r.found) continue;
    waits.set(k, r.reasons.flatMap((x) => (x.code === 'WAITS' ? [x.key] : [])).sort());
    ready.set(k, r.ready);
  }
  const live = [...waits.keys()], bucket = (k: string): number => Math.min(3, (waits.get(k) ?? []).length);
  const drawn = (pool: string[], n: number): string[] => [0, 1, 2, 3].flatMap((b) => pick(pool.filter((k) => bucket(k) === b), Math.ceil(n / 4))).slice(0, Math.max(n, 0));
  for (const k of drawn(live.filter((x) => model.sched.get(x)?.owner), perKind)) out.push({ id: `owner-${k}`, kind: 'owner', ref: k, text: `Who owns ${k}?`, answer: String(model.sched.get(k)?.owner), golden: ['ticket', k], blockers: bucket(k) });
  for (const k of drawn(live.filter((x) => bucket(x) >= 1), perKind)) out.push({ id: `blocker-${k}`, kind: 'blocker', ref: k, text: `Which unfinished tickets block ${k}?`, answer: (waits.get(k) as string[]).join(','), golden: ['ticket', k], blockers: bucket(k) });
  for (const k of drawn(live, perKind)) out.push({ id: `start-${k}`, kind: 'start', ref: k, text: `Can ${k} start now? Answer yes or no.`, answer: ready.get(k) ? 'yes' : 'no', golden: ['status', '--ready', k], blockers: bucket(k) });
  const got = progressRows(ctx);
  if (got.problem === null) {
    const p = progressByModule(got.rows);
    for (const m of p.modules.filter((x) => x.pctPts !== null).slice(0, perKind)) out.push({ id: `module-percent-${m.module}`, kind: 'module-percent', ref: m.module, text: `What percent of the story points of the module ${m.module} is done?`, answer: String(m.pctPts), golden: ['status', '--modules'] });
    const eta = forecastByModule(moduleForecastFacts(ctx, 1, got).input).project;
    for (const [name, v] of [['P50', eta.p50], ['P85', eta.p85], ['P95', eta.p95]] as const) if (v !== null) out.push({ id: `finish-${name}`, kind: 'finish', ref: name, text: `In how many sprints from now will everything be done, at ${name} (the project finish range)?`, answer: String(v), golden: ['forecast', '--by', 'module'] });
  }
  const scope = readScope(ctx.dir);
  if (scope.length >= 2) {
    const a = scope[0], b = scope[scope.length - 1];
    if (a && b) out.push({ id: 'scope-total', kind: 'scope', ref: 'total', text: 'By how many story points did the total scope change between the first and the last recorded tracker fetch? Give a signed number.', answer: String(b.total_pts - a.total_pts), golden: ['forecast'] });
  }
  return out;
}
