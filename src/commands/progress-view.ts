// Percent done per product module: the rows (one per ticket: module, points, done, leaf), the project pace the forecasts resample, and `status --modules`.
// Done comes from the model (lib/done.ts, one definition); a ticket's module from cache/module-links.jsonl (derived by `ingest modules`); the parent set from the
// tracker cache. Module ids are checked by readModules and printed; tracker and repository text is never printed.
import fs from 'node:fs';
import path from 'node:path';
import { closedStatuses, isClosed } from '../../lib/frozen.ts';
import { leafOf, progressByModule } from '../../lib/progress.ts';
import { parseJsonl, presentDataFile, readCapped, readDataCapped } from '../../lib/jsonl.ts';
import { readModules } from '../../lib/modules/store.ts';
import { assessHistory, parseHistory } from '../../lib/forecast.ts';
import { paceGapOf } from '../../lib/throughput.ts';
import { moduleThroughput } from '../../lib/module-forecast.ts';
import { trackerSprints } from '../../lib/sprint-history.ts';
import { newestObs, newestPerTicket, sprintWindowsOf, sysName } from './tracker-obs.ts';
import { scopeFacts } from './analysis.ts';
import { MAX_DATA, modelFromDb, needBrain, usage } from './shared.ts';
import { derivedSprints, heldApart } from './history-derive.ts';
import { lagText, trackerLag } from './sync.ts';
import type { ModuleForecastInput } from '../../lib/module-forecast.ts';
import type { Model } from '../../lib/model.ts';
import type { ModuleProgress, ProgressTicket } from '../../lib/progress.ts';
import type { Ctx } from '../context.ts';

const LINKS = 'module-links.jsonl', MODULES = 'modules.jsonl';
const DEFAULT_ROWS = 30;
type Row = Record<string, unknown>;

export interface ProgressRows { rows: ProgressTicket[]; modules: string[]; model: Model; problem: 'no-modules' | 'old-links' | null }

/** The plan keys the tracker names as the parent of another ticket (the xref join), or none when there is no tracker cache. */
function parentKeys(ctx: Ctx): Set<string> {
  const out = new Set<string>();
  let files: string[]; try { files = fs.readdirSync(path.join(ctx.dir, 'cache')).filter((f) => f.endsWith('.jsonl')); } catch { return out; }
  if (!files.length) return out;
  const parents = new Set<string>();
  for (const o of newestObs(ctx).values()) { const p = o.fields.parent; if (sysName(o.sys) === 'jira' && typeof p === 'string' && p.trim() !== '') parents.add(p.trim()); }
  if (!parents.size) return out;
  for (const x of ctx.db().all('SELECT "type", "id", sys, xid FROM xref ORDER BY "id"') as Row[]) if (x.type === 'ticket' && typeof x.id === 'string' && typeof x.sys === 'string' && sysName(x.sys) === 'jira' && typeof x.xid === 'string' && parents.has(x.xid)) out.add(x.id);
  return out;
}

/** The module of every ticket that has a link, and whether the links can be trusted (they exist and are not older than modules.jsonl). */
function moduleLinks(ctx: Ctx): { ids: string[]; of: Map<string, string>; problem: ProgressRows['problem'] } {
  const mf = path.join(ctx.dir, MODULES), lf = path.join(ctx.dir, 'cache', LINKS), ids = readModules(ctx.dir).filter((m) => m.stale !== true).map((m) => m.id);
  if (!ids.length) return { ids, of: new Map(), problem: 'no-modules' };
  if (!presentDataFile(lf)) return { ids, of: new Map(), problem: 'old-links' };
  if (fs.statSync(lf).mtimeMs < fs.statSync(mf).mtimeMs) return { ids, of: new Map(), problem: 'old-links' };
  const known = new Set(ids), of = new Map<string, string>();
  for (const r of parseJsonl(readDataCapped(lf, 16 * 1024 * 1024), LINKS)) if (typeof r.key === 'string' && typeof r.module === 'string' && known.has(r.module)) of.set(r.key, r.module);
  return { ids, of, problem: null };
}

/** One row per ticket of the model with its module ('' when none), points (null when not a positive number), done and leaf. */
export function progressRows(ctx: Ctx, model: Model = modelFromDb(ctx)): ProgressRows {
  const links = moduleLinks(ctx), leaf = leafOf(model, parentKeys(ctx)), rows: ProgressTicket[] = [];
  for (const [key, t] of model.tickets) {
    const sp = typeof t.sp === 'number' && Number.isFinite(t.sp) && t.sp > 0 ? t.sp : null, s = model.sched.get(key)?.sprint;
    rows.push({ key, module: links.of.get(key) ?? '', sp, done: isClosed(model, key), leaf: leaf(key), sprint: typeof s === 'number' && Number.isInteger(s) ? s : null });
  }
  return { rows, modules: links.ids, model, problem: links.problem };
}

/** The points per finished sprint the forecasts resample: history.jsonl rows with actuals, plus the sprints the tracker cache and the flow events can derive that it lacks.
 *  Only sprints of the plan's own numbering are derived (derivedSprints); `apart` is the line that names the tracker sprints left out, `held` the line about history.jsonl rows numbered
 *  apart, which are counted (null: none). `own` is the finished tracker sprints that are the plan's, `lastOwn` the last finished sprint of its numbering (`lastDone` may be a held row). */
export function projectPace(ctx: Ctx): { done: number[]; lastDone: number | null; apart: string | null; held: string | null; own: ReadonlySet<number>; lastOwn: number | null } {
  const bySprint = new Map<number, number>();
  try {
    const f = path.join(ctx.dir, 'history.jsonl');
    if (fs.existsSync(f)) for (const r of assessHistory(parseHistory(readCapped(f, MAX_DATA)).records, ctx.config()).records) bySprint.set(r.sprint, r.done);
  } catch { /* a damaged history is reported by forecast itself */ }
  const kept = heldApart(ctx, [...bySprint.keys()]), foreign = new Set(kept.other);
  let apart: string | null = null, own: ReadonlySet<number> = new Set();
  try { const d = derivedSprints(ctx, undefined); apart = d.apart; own = d.own; for (const f of d.facts) if (!bySprint.has(f.sprint)) bySprint.set(f.sprint, f.done); } catch { /* no cache, no plan data: no derived sprint */ }
  const sorted = [...bySprint].sort((a, b) => a[0] - b[0]);
  return { done: sorted.map((e) => e[1]), lastDone: sorted.at(-1)?.[0] ?? null, apart, held: kept.line, own, lastOwn: sorted.filter((e) => !foreign.has(e[0])).at(-1)?.[0] ?? null };
}

/** The delivered median against the heaviest planned sprint still to come (open points per sprint after the last finished one); null when either side is missing. Built on projectPace and paceGapOf. */
export function paceGap(ctx: Ctx, rows: readonly ProgressTicket[] = progressRows(ctx).rows): { delivered_median: number; planned_max: number; ratio: number; sprints: number } | null {
  const pace = projectPace(ctx), planned = new Map<number, number>();
  for (const r of rows) if (r.leaf && !r.done && typeof r.sprint === 'number' && r.sprint > (pace.lastDone ?? 0) && r.sp !== null) planned.set(r.sprint, (planned.get(r.sprint) ?? 0) + r.sp);
  return paceGapOf(pace.done, planned);
}

/** `check --pace`: the delivered median against the heaviest planned sprint, with the 20 percent warning of the forecast. */
export function paceView(ctx: Ctx): number {
  const pace = projectPace(ctx), g = paceGap(ctx), out = ctx.io.out;
  if (!pace.done.length) { out('no finished sprint is recorded: there is no delivered pace to compare the plan with (plangraph record history --write)'); if (pace.apart) out(pace.apart); ctx.io.data?.({ pace: null }, { next: [] }); return 0; }
  if (g === null) { out(`no open points are planned after the last finished sprint, or the delivered median is zero (${pace.done.length} finished sprint${pace.done.length === 1 ? '' : 's'})`); if (pace.held) out(pace.held); /* a held row is after the schedule's last sprint, so nothing is planned after it: always this branch */ ctx.io.data?.({ pace: null }, { next: [] }); return 0; }
  const num = (x: number): string => String(Math.round(x * 10) / 10);
  out(`planned up to ${num(g.planned_max)} per sprint (S${peak(ctx, pace.lastDone)}) against delivered median ${num(g.delivered_median)} over ${g.sprints} finished sprint${g.sprints === 1 ? '' : 's'}: ratio ${num(g.ratio)}`);
  const warn = g.ratio > 1.2;
  if (warn) out(`warning: the plan asks ${Math.round((g.ratio - 1) * 100)}% more per sprint than was delivered${g.sprints < 3 ? '; unreliable: prior only' : ''}`);
  ctx.io.data?.({ pace: g }, { next: [] });
  return warn ? 1 : 0;
}
function peak(ctx: Ctx, lastDone: number | null): number {
  const by = new Map<number, number>();
  for (const r of progressRows(ctx).rows) if (r.leaf && !r.done && typeof r.sprint === 'number' && r.sprint > (lastDone ?? 0) && r.sp !== null) by.set(r.sprint, (by.get(r.sprint) ?? 0) + r.sp);
  let best = 0, at = 0; for (const [n, v] of [...by].sort((a, b) => a[0] - b[0])) if (v > best) { best = v; at = n; }
  return at;
}

const pct = (x: number | null): string => (x === null ? 'n/a' : `${x}%`);
const num = (x: number): string => String(Math.round(x * 10) / 10);
const line = (id: string, w: number, m: ModuleProgress): string => `${id.padEnd(w)}  ${pct(m.pctPts)} pts (${num(m.donePts)}/${num(m.pts)})  ${pct(m.pctCount)} count (${m.done}/${m.tickets})  unsized ${Math.round(m.unsizedPct)}%  open ${num(m.openPts)} pts`;

/** `status --modules`: percent done per product module by points and by count, the unsized share and how much could not be mapped. */
export async function modulesView(ctx: Ctx, o: { limit?: number }): Promise<number> {
  if (o.limit !== undefined && (!Number.isInteger(o.limit) || o.limit < 1)) throw usage('--limit needs a whole number of at least 1');
  needBrain(ctx);
  const got = progressRows(ctx);
  if (got.problem === 'no-modules') { ctx.io.out('no modules: run plangraph ingest modules'); return 1; }
  if (got.problem === 'old-links') { ctx.io.out('module links are missing or older than modules.jsonl: run plangraph ingest modules'); return 1; }
  const p = progressByModule(got.rows), cap = o.limit ?? DEFAULT_ROWS, t = p.total, mapped = t.tickets - (p.unmapped?.tickets ?? 0);
  const coverage = { pct: t.tickets ? Math.round((100 * mapped) / t.tickets) : 0, mapped, tickets: t.tickets, unsizedPct: Math.round(t.unsizedPct) };
  ctx.io.out(`modules: ${p.modules.length}, ${coverage.pct}% mapped at any confidence (${mapped} of ${t.tickets} tickets), unsized ${coverage.unsizedPct}%`);
  const shown = p.modules.slice(0, cap), w = Math.max(...shown.map((m) => m.module.length), 5);
  for (const m of shown) ctx.io.out(line(m.module, w, m));
  if (p.modules.length > cap) ctx.io.out(`... ${p.modules.length - cap} more`);
  ctx.io.out(line('total', w, t));
  if (p.unmapped) ctx.io.out(line('unmapped', w, p.unmapped));
  const lag = await trackerLag(ctx, got.model), lagLine = lagText(lag, 'the figures above count the plan\'s own done; ');
  if (lagLine) ctx.io.out(lagLine);
  ctx.io.data?.({ modules: p.modules, total: t, unmapped: p.unmapped, coverage, ...(lagLine ? { lag } : {}) }, { next: [] });
  return 0;
}

/** What `forecast --by module` and the card's finish range resample: open points per module, points closed per sprint per module (the tracker cache joined to the
 *  module links through the xref; only the finished sprints of the plan's own numbering, and none when the project has no finished sprint), the project pace and the measured scope growth. `unmapped` is the open points no module holds (they are in no module's ETA). */
export function moduleForecastFacts(ctx: Ctx, seed = 1, got: ProgressRows = progressRows(ctx)): { input: ModuleForecastInput; problem: ProgressRows['problem']; unmapped: number } {
  const p = progressByModule(got.rows), pace = projectPace(ctx);
  const remaining = new Map(p.modules.filter((m) => m.openPts > 0).map((m) => [m.module, m.openPts] as const));
  const moduleOf = new Map(got.rows.filter((r) => r.module !== '').map((r) => [r.key, r.module] as const)), keyOf = new Map<string, string>();
  for (const x of ctx.db().all('SELECT "type", "id", sys, xid FROM xref ORDER BY "id"') as Row[]) if (x.type === 'ticket' && typeof x.id === 'string' && typeof x.sys === 'string' && sysName(x.sys) === 'jira' && typeof x.xid === 'string' && !keyOf.has(x.xid)) keyOf.set(x.xid, x.id);
  const fields = new Map<string, Row[]>();
  for (const o of newestPerTicket(newestObs(ctx))) { const m = sysName(o.sys) === 'jira' ? moduleOf.get(keyOf.get(o.xid) ?? '') : undefined; if (m) fields.set(m, [...(fields.get(m) ?? []), o.fields]); }
  const closed = closedStatuses(ctx.config()), rows: Array<{ sprint: number; module: string; pts: number }> = [];
  if (pace.done.length) for (const [module, f] of fields) for (const s of trackerSprints(f, closed, undefined, sprintWindowsOf(ctx)).sprints.values()) if (pace.own.has(s.sprint)) rows.push({ sprint: s.sprint, module, pts: s.done });
  return { input: { remaining, throughput: moduleThroughput(rows, pace.lastOwn ?? undefined), projectPace: pace.done, growth: scopeFacts(ctx).growth, lastDone: pace.lastDone, seed }, problem: got.problem, unmapped: p.unmapped?.openPts ?? 0 };
}
