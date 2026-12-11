// `status --portfolio [ALIAS...]`: one line of aggregate numbers per project on the user-level list. Read-only, local files only, CLI only. Another project is read
// through its derived index and files with the existing readers; the context made for it has a git runner that refuses, so no process can start there, and nothing
// it holds is printed except numbers and the alias the owner wrote in the list (docs: the portfolio is a trust boundary, see lib/portfolio.ts).
import fs from 'node:fs';
import path from 'node:path';
import { capacityFor } from '../../lib/capacity.ts';
import { isClosed } from '../../lib/frozen.ts';
import { forecastByModule } from '../../lib/module-forecast.ts';
import { readPortfolioConfig, summarize } from '../../lib/portfolio.ts';
import { progressByModule } from '../../lib/progress.ts';
import { readScope } from '../../lib/scope.ts';
import { isoDay } from '../../lib/clock.ts';
import { userConfigDir } from '../../lib/fetch/trust.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { INDEX_FILE } from '../db.ts';
import { makeContext } from '../context.ts';
import { PlangraphError } from '../errors.ts';
import { modelFromDb, usage } from './shared.ts';
import { moduleForecastFacts, progressRows } from './progress-view.ts';
import { newestObs } from './tracker-obs.ts';
import { trackerDoneOpen } from './sync.ts';
import type { Ctx } from '../context.ts';
import type { PortfolioEntry, ProjectSummary, RawProject } from '../../lib/portfolio.ts';

const MAX_ENTRIES = 100_000, MAX_NODE_BYTES = 16 * 1024 * 1024, DAY = 86_400_000;
const ESCAPE = 'path escapes the listed project';
const refused = (): PlangraphError => new PlangraphError('REFUSED', ESCAPE);

/** The graph directory of a listed project (its `.plangraph`, or the listed directory itself when that is one), with every link refused: nothing under it may be a
 *  symlink, so no file the reader opens can lead outside the listed project. */
function planDirOf(listed: string): { root: string; name: string; dir: string } {
  const real = fs.realpathSync(listed);
  let root = real, name = '.plangraph';
  const inner = path.join(real, '.plangraph');
  let st: fs.Stats | null = null;
  try { st = fs.lstatSync(inner); } catch { st = null; }
  if (st === null) { // the listed directory may be the graph directory itself
    if (!fs.existsSync(path.join(real, INDEX_FILE))) throw new Error('not a graph directory');
    root = path.dirname(real); name = path.basename(real);
  } else if (st.isSymbolicLink() || fs.realpathSync(inner) !== inner) throw refused();
  const dir = path.join(root, name);
  const entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  if (entries.length > MAX_ENTRIES) throw new Error('too many entries');
  for (const e of entries) {
    if (e.isSymbolicLink()) throw refused();
    const rel = path.relative(dir, path.join(e.parentPath, e.name));
    if (e.isFile() && !rel.startsWith(`cache${path.sep}`) && e.name !== INDEX_FILE && !e.name.startsWith(`${INDEX_FILE}-`) && fs.statSync(path.join(e.parentPath, e.name)).size > MAX_NODE_BYTES) throw new Error('a plan file is too large');
  }
  return { root, name, dir };
}

/** The numbers of one project, from its derived files only; throws when the project cannot be read (no index, a stale index, a link, an oversized file). */
async function readRawProject(listed: string, host: Ctx): Promise<RawProject> {
  const { root, name } = planDirOf(listed);
  const noGit = (): never => { throw new Error('no subprocess in a listed project'); };
  const ctx = makeContext({ root, flags: { dir: name }, env: host.env, now: host.now, git: () => noGit, io: { out() {}, err() {} } });
  try {
    const model = modelFromDb(ctx), got = progressRows(ctx, model), p = progressByModule(got.rows), t = p.total, today = isoDay(ctx.now());
    const facts = moduleForecastFacts(ctx, 1, got), last = facts.input.lastDone;
    let etaP50: number | null = null, etaP85: number | null = null, etaBasis: RawProject['etaBasis'] = 'NONE';
    const input = got.problem === null ? facts.input : { ...facts.input, remaining: new Map(t.openPts > 0 ? [['project', t.openPts] as const] : []) };
    if (input.remaining.size > 0) {
      const r = forecastByModule(input), answered = r.modules.filter((m) => !m.refused);
      if (answered.length) {
        etaBasis = got.problem === null ? (answered.find((m) => m.module === r.project.bottleneck) ?? answered[0] as (typeof answered)[number]).basis : 'PROJECT';
        if (last !== null) { etaP50 = r.project.p50 === null ? null : last + r.project.p50; etaP85 = r.project.p85 === null ? null : last + r.project.p85; }
      }
    }
    const load = new Map<string, number>(), free = new Set<string>();
    for (const [key, s] of model.sched) {
      const tk = model.tickets.get(key), sp = typeof tk?.sp === 'number' ? tk.sp : 0;
      if (typeof s.owner !== 'string' || s.owner === '' || !Number.isInteger(s.sprint)) continue;
      const id = `${s.owner}|${s.sprint}`;
      load.set(id, (load.get(id) ?? 0) + sp);
      if (sp > 0 && !isClosed(model, key)) free.add(id);
    }
    const cfg = ctx.config();
    let overCap = 0;
    for (const [id, v] of load) { const [o, n] = id.split('|') as [string, string]; if (free.has(id) && v > capacityFor(o, Number(n), model.capacity ?? [], cfg)) overCap++; }
    let lastPlanSprint = 0;
    for (const s of model.sched.values()) if (Number.isInteger(s.sprint)) lastPlanSprint = Math.max(lastPlanSprint, s.sprint as number);
    let newest = '';
    for (const o of newestObs(ctx).values()) if (o.seen > newest) newest = o.seen;
    return {
      tasks: t.tickets, done: t.done, pctPts: t.pctPts === null ? null : Math.round(t.pctPts), pctCount: Math.round(t.pctCount), openPts: t.openPts, lastPlanSprint, etaP50, etaP85, etaBasis,
      scope: readScope(ctx.dir).map((r) => ({ at: r.at, totalPts: r.total_pts })), overCap, drift: (await trackerDoneOpen(ctx)).size,
      staleDays: newest === '' ? null : Math.floor((Date.parse(today) - Date.parse(newest)) / DAY),
    };
  } finally { ctx[Symbol.dispose](); }
}

const sprint = (x: number | null): string => (x === null ? '?' : `S${x}`);
const line = (s: ProjectSummary, w: number): string => {
  if (s.risk === 'unreadable') return `${s.alias.padEnd(w)}  unreadable  risk unreadable`;
  const eta = s.eta.p50 === null && s.eta.p85 === null ? 'ETA n/a' : `ETA P50 ${sprint(s.eta.p50)} P85 ${sprint(s.eta.p85)} (${s.eta.basis})`;
  const scope = s.scope.days === null || s.scope.netPts === null ? 'scope n/a' : `scope ${s.scope.netPts >= 0 ? '+' : ''}${s.scope.netPts} pts in ${s.scope.days} days`;
  return `${s.alias.padEnd(w)}  ${s.pctPts === null ? 'n/a' : `${s.pctPts}%`} pts / ${s.pctCount}% count  ${eta}  ${scope}  risk ${s.risk}`;
};

export async function portfolioView(ctx: Ctx, o: { aliases: string[] }): Promise<number> {
  const file = ctx.env.PLANGRAPH_PORTFOLIO || path.join(userConfigDir(ctx.env), 'portfolio.json');
  let entries: PortfolioEntry[];
  try { entries = readPortfolioConfig(file); } catch (e) { const m = (e as Error).message; throw usage(m === 'missing' ? 'status --portfolio needs ~/.config/plangraph/portfolio.json' : m); }
  for (const a of o.aliases) if (!entries.some((e) => e.alias === a)) throw usage(`${oneLine(a, 40)}: not on the portfolio list`);
  // read every wanted project first (the reader is async: the drift count), then summarize synchronously
  const wanted = entries.filter((e) => o.aliases.length === 0 || o.aliases.includes(e.alias)), raw = new Map<string, RawProject>(), escaped: string[] = [];
  for (const e of wanted) {
    try { raw.set(e.dir, await readRawProject(e.dir, ctx)); } catch (err) { if (err instanceof PlangraphError && err.message === ESCAPE) escaped.push(e.alias); }
  }
  const sums = summarize(entries, o.aliases, (dir) => raw.get(dir) ?? null), w = Math.max(...sums.map((s) => s.alias.length), 5);
  for (const a of escaped) ctx.io.err(`error: ${ESCAPE} (${a})`);
  for (const s of sums) ctx.io.out(line(s, w));
  ctx.io.data?.({ projects: sums }, { next: [] });
  return sums.some((s) => s.risk === 'unreadable') ? 1 : 0;
}
