// The one progress line of the session card. `maintain refresh` computes the numbers after a successful index step and stores them in cache/card-progress.json
// together with the fingerprint of the index they belong to; the card hook only reads that file (no cache scan, no simulation), and a file of another index gives no line.
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicSafe } from './fsafe.ts';
import { PRIOR_ONLY_BELOW, PROMISE_RATIO } from './throughput.ts';
import type { Ctx } from '../src/context.ts';

export interface CardProgress { fp: string; at: string; pctPts: number | null; pctCount: number; finish: { p50: number | null; p85: number | null }; modules: number; behind: number | null; pace?: { sprints: number; ratio: number | null }; tickets?: number; finished?: number; mods?: Array<{ id: string; pct: number | null; pts: number; open: number }> }

const FILE = 'card-progress.json', MAX_BYTES = 4096, MIN_PERIODS = 3;
const pctOk = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100;
const countOk = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const sprintOk = (x: unknown): x is number | null => x === null || countOk(x);

/** The card line, or null when there are no numbers, they belong to another index (`indexFp`), or any of them is not a plausible number. ASCII, one line. */
export function progressLine(p: CardProgress | null, indexFp: string): string | null {
  if (p === null || typeof p !== 'object' || p.fp !== indexFp) return null;
  const sized = p.pctPts !== null;
  if (sized ? !pctOk(p.pctPts) : !pctOk(p.pctCount)) return null;
  const f = p.finish;
  if (f === null || typeof f !== 'object' || !sprintOk(f.p50) || !sprintOk(f.p85) || !countOk(p.modules) || !(p.behind === null || countOk(p.behind))) return null;
  const pct = Math.round((sized ? p.pctPts : p.pctCount) as number), done = pct >= 100;
  const head = sized ? `${pct}% pts done` : `${pct}% of tickets done`;
  let finish = '';
  const pace = p.pace, n = pace && countOk(pace.sprints) ? pace.sprints : null, ratio = pace && typeof pace.ratio === 'number' && Number.isFinite(pace.ratio) && pace.ratio >= 0 ? pace.ratio : null;
  const rests = n === null ? '' : ` (from ${n} sprint${n === 1 ? '' : 's'})`;
  if (!done) {
    if (f.p50 === null) finish = `, no forecast (needs 3 finished sprints of this plan: plangraph record history)${n !== null && n < PRIOR_ONLY_BELOW ? `, unreliable: prior only${rests}` : ''}`;
    else if (ratio !== null && ratio > PROMISE_RATIO) finish = `, finish not promised: plan asks ${Math.round(ratio * 10) / 10}x the delivered pace${rests}`;
    else finish = `${f.p85 === null || f.p85 === f.p50 ? `, finish S${f.p50}${f.p85 === null ? ' or later' : ''}` : `, finish S${f.p50}-S${f.p85}`}${rests}`;
  }
  const behind = p.modules > 0 && p.behind !== null ? `, ${p.behind} of ${p.modules} modules behind plan` : '';
  return `progress: ${head}${finish}${behind}`;
}

/** The stored numbers, or null when the file is absent, too big, damaged or has the wrong shape. */
export function readCardProgress(ctx: Ctx): CardProgress | null {
  try {
    const f = path.join(ctx.dir, 'cache', FILE);
    if (fs.statSync(f).size > MAX_BYTES) return null;
    const o = JSON.parse(fs.readFileSync(f, 'utf8')) as CardProgress;
    return o !== null && typeof o === 'object' && typeof o.fp === 'string' ? o : null;
  } catch { return null; }
}

/** P50 and P85 finish sprints of the whole project: the open points resampled from the finished sprints of the plan's own sprint numbering (projectPace); null when fewer than 3 finished or the pace is zero. */
async function finishOf(ctx: Ctx, remaining: number): Promise<CardProgress['finish']> {
  const [{ monteCarlo }, { THROUGHPUT_HORIZON, THROUGHPUT_RUNS, jitterOf }, { scopeFacts }, { projectPace, moduleForecastFacts }, { forecastByModule }] = await Promise.all([import('./backtest.ts'), import('./throughput.ts'), import('../src/commands/analysis.ts'), import('../src/commands/progress-view.ts'), import('./module-forecast.ts')]);
  const none = { p50: null, p85: null }, pace = projectPace(ctx);
  if (pace.done.length < MIN_PERIODS || pace.lastDone === null || !(remaining > 0)) return none;
  const last = pace.lastDone, at = (k: number | null): number | null => (k !== null && Number.isFinite(k) ? last + k : null);
  // a module with its own history (MODULE or THIN) makes the band the slowest module's; otherwise every module runs at the project pace and the plain project forecast stands
  const facts = moduleForecastFacts(ctx);
  if (facts.problem === null) {
    const m = forecastByModule(facts.input);
    if (m.modules.some((x) => x.basis !== 'PROJECT-PACE') && m.project.p50 !== null) return { p50: at(m.project.p50), p85: at(m.project.p85) };
  }
  const r = monteCarlo(pace.done, remaining, { runs: THROUGHPUT_RUNS, seed: 1, horizon: THROUGHPUT_HORIZON, jitter: jitterOf(pace.done), growth: scopeFacts(ctx).growth });
  return r.ok ? { p50: at(r.p50), p85: at(r.p85) } : none;
}

/** Computes the numbers from the current index and writes cache/card-progress.json (0600, atomic). Nothing is written for a stale index or a graph with no leaf ticket. */
export async function writeCardProgress(ctx: Ctx): Promise<void> {
  // heavy modules load here only: the card hook reads the file through readCardProgress and never loads them
  const [{ INDEX_FILE, openIndex }, { progressRows }, { behindModules, progressByModule }, { currentSprint }, { sprintRowsOf }, { isoDay }] = await Promise.all([import('../src/db.ts'), import('../src/commands/progress-view.ts'), import('./progress.ts'), import('./sprint-now.ts'), import('../src/commands/sprint-word.ts'), import('./clock.ts')]);
  using h = openIndex(path.join(ctx.dir, INDEX_FILE), { readOnly: true, dir: ctx.dir }); // a fresh handle: one a card opened earlier predates a rebuild
  if (h.stale || typeof h.fingerprint !== 'string') return;
  // numbers for this index, written today and after the last tracker fetch: nothing changed, so nothing to compute (a hook refresh runs after every git command)
  const file = path.join(ctx.dir, 'cache', FILE), stored = readCardProgress(ctx);
  if (stored !== null && stored.fp === h.fingerprint && stored.at === isoDay(ctx.now())) {
    try { const jira = fs.statSync(path.join(ctx.dir, 'cache', 'jira.jsonl'), { throwIfNoEntry: false }); if (!jira || jira.mtimeMs <= fs.statSync(file).mtimeMs) return; } catch { /* recompute */ }
  }
  const own = { ...ctx, db: () => h } as Ctx, got = progressRows(own);
  const p = progressByModule(got.rows);
  if (!p.total.tickets) return;
  const cur = currentSprint(sprintRowsOf(own), isoDay(ctx.now()), ctx.config()), withTickets = new Set(p.modules.map((m) => m.module));
  const behind = cur && got.problem === null ? behindModules(got.rows, cur.n).filter((m) => withTickets.has(m)).length : null;
  const { projectPace, paceGap } = await import('../src/commands/progress-view.ts'), sprintsDone = projectPace(own).done.length, gap = paceGap(own, got.rows);
  const out: CardProgress = { fp: h.fingerprint, at: isoDay(ctx.now()), pctPts: p.total.pctPts, pctCount: p.total.pctCount, finish: await finishOf(own, p.total.openPts), modules: got.problem === null ? p.modules.length : 0, behind, ...(sprintsDone > 0 ? { pace: { sprints: sprintsDone, ratio: gap?.ratio ?? null } } : {}), tickets: p.total.tickets, finished: (await import('../src/commands/progress-view.ts')).projectPace(own).done.length };
  if (got.problem === null && p.modules.length > 0 && p.modules.length <= 8) out.mods = p.modules.map((m) => ({ id: m.module, pct: m.pctPts ?? m.pctCount, pts: m.pts, open: m.open })); // a list is complete or absent: stored only when it fits the hook's cap of 8
  const dir = path.join(ctx.dir, 'cache');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomicSafe(path.join(dir, FILE), `${JSON.stringify(out)}\n`, { root: ctx.root, mode: 0o600 });
}
