// Analysis: forecast (history-based delivery forecast) and simulate (Monte Carlo of the plan with noisy ticket sizes).
import fs from 'node:fs';
import path from 'node:path';
import { readCapped } from '../../lib/jsonl.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { sizeGate } from '../../lib/sizegate.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { EXIT } from '../errors.ts';
import { derivedSprints, planSprints } from './history-derive.ts';
import { ownSprints } from '../../lib/sprint-history.ts';
import { STALE_WARNING } from '../context.ts';
import { CUR, MAX_DATA, capOf, dbFile, verbose, dataError, modelFromDb, usage } from './shared.ts';
import { effectiveStatuses } from './done-source.ts';
import { burnUpLine, deriveScope, growthSeries, readScope, scopeLine } from '../../lib/scope.ts';
import { historyDatedItems } from './history-obs.ts';
import { lagText, trackerLag } from './sync.ts';
import { isoDay } from '../../lib/clock.ts';
import { THROUGHPUT_HORIZON } from '../../lib/throughput.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import type { Dense } from './shared.ts';
/** The columns each SELECT below names, as the index stores them. */
interface PlaceRow { key: string; owner: string; sprint: number }

// forecast's freshness keeps what bin/plangraph's forecast checked: besides the source fingerprint (ctx.db()), an open-items.jsonl newer
// than the index (1 s slack) makes the answer STALE too. Only one warning is printed either way.
const SLACK_MS = 1000;
function openItemsNewer(ctx: Ctx): boolean {
  try { const m = openStore(ctx).mtimeMs('openitem'); return m !== null && m > fs.statSync(dbFile(ctx)).mtimeMs + SLACK_MS; } catch { return false; }
}

/** The completed sprints `record history` could derive and the line naming the tracker sprints numbered apart from the plan's own (null: none), or nothing when the derivation cannot run (no cache, no plan data): the forecast answer never depends on it. */
function derivable(ctx: Ctx): { sprints: number[]; apart: string | null } {
  try { const d = derivedSprints(ctx, undefined); return { sprints: d.facts.map((f) => f.sprint), apart: d.apart }; } catch { return { sprints: [], apart: null }; }
}

/** The line about history.jsonl rows numbered apart from the plan's own sprints (ownSprints), or null. The file is the owner's, so the rows are counted; the line says what follows from that. */
function heldApart(ctx: Ctx, sprints: readonly number[]): string | null {
  const p = planSprints(ctx), o = ownSprints(sprints, p.placed, p.known);
  if (!o.other.length) return null;
  const rows = o.other.length === 1 ? `1 row (S${o.other[0]})` : `${o.other.length} rows (S${o.other[0]} to S${o.other[o.other.length - 1]})`;
  return `history.jsonl holds ${rows} numbered apart from this plan's sprints (its schedule ends at S${o.last}): they are counted, because the file is yours; the sprint numbers of this forecast continue from them. Delete those lines when they are not sprints of this plan`;
}

/** The `planned load` lines for the plain forecast (five or more sprints): the plan against the median of the finished sprints. */
function loadAgainst(T: typeof import('../../lib/throughput.ts'), work: { points: number; firstSprint: number; lastSprint: number } | null, done: readonly number[], lastDone: number | null, seed: number): string[] {
  if (!work || !done.length) return [];
  const first = lastDone !== null ? lastDone + 1 : work.firstSprint, pace = T.paceOf(done, lastDone), load = { points: work.points, first, last: Math.max(first, work.lastSprint) };
  const warn = pace.median > 0 && work.points / Math.max(1, load.last - load.first + 1) > pace.median * 1.2, fin = warn ? T.paceFinish(pace, work.points, seed) : null; // the delivered-pace finish only where the plan asks more than the pace
  return T.loadLines(load, pace.median, `${done.length} finished sprint${done.length === 1 ? '' : 's'}`, fin ? fin.p50 : null, lastDone, fin ? fin.p85 : null);
}

/** The burn-up line: the daily scope snapshots when there are two, else the series the Jira work items of the history tier give (deriveScope), else what is missing. */
function burnOf(ctx: Ctx, rows: ReturnType<typeof readScope>): string {
  if (rows.length >= 2) return burnUpLine(rows);
  const items = historyDatedItems(ctx);
  return burnUpLine(rows, items.length ? { rows: deriveScope(items, isoDay(ctx.now())), items: items.length } : null);
}

/** The measured scope growth per completed sprint (dated, ended before today) and the burn-up line (computed on first read); a damaged or absent snapshot file means no measurement of growth. The
 *  growth stays a measurement of snapshots only: a creation date in the tracker is when an item entered the tracker, which for an imported backlog is not growth after a baseline. */
export function scopeFacts(ctx: Ctx): { growth: number[]; readonly burn: string } {
  let rows: ReturnType<typeof readScope> = [], growth: number[] = [];
  try {
    rows = readScope(ctx.dir);
    const today = isoDay(ctx.now());
    const windows = (ctx.db().all('SELECT n,"start" AS "start","end" AS "end" FROM sprint') as Array<{ n: number; start: unknown; end: unknown }>)
      .filter((w): w is { n: number; start: string; end: string } => typeof w.start === 'string' && typeof w.end === 'string' && w.end < today);
    growth = growthSeries(rows, windows);
  } catch { growth = []; }
  return { growth, get burn(): string { return burnOf(ctx, rows); } };
}

/** `forecast --by module`: the ETA of every module with open points (its own pace when it has enough finished sprints, else the project pace, and each line says which) and the project ETA as the slowest module. */
export async function forecastByModuleView(ctx: Ctx, o: { seed?: number }): Promise<number> {
  const [{ moduleForecastFacts }, { forecastByModule, MODULE_FULL_PERIODS, MODULE_MIN_PERIODS }] = await Promise.all([import('./progress-view.ts'), import('../../lib/module-forecast.ts')]);
  const facts = moduleForecastFacts(ctx, o.seed ?? 1);
  if (facts.problem === 'no-modules') { ctx.io.out('no modules: run plangraph ingest modules'); return 1; }
  if (facts.problem === 'old-links') { ctx.io.out('module links are missing or older than modules.jsonl: run plangraph ingest modules'); return 1; }
  const r = forecastByModule(facts.input), last = facts.input.lastDone, n1 = (x: number): string => String(Math.round(x * 10) / 10);
  const k = (x: number | null): string => (x === null ? `>${THROUGHPUT_HORIZON}` : String(x)), at = (x: number | null): string => (last !== null && x !== null ? `S${last + x}` : '?');
  const eta = (a: number | null, b: number | null, c: number | null): string => `P50 ${k(a)} | P85 ${k(b)} | P95 ${k(c)} sprints from now`;
  const dated = (a: number | null, b: number | null, c: number | null): string => (last !== null ? ` (${at(a)} | ${at(b)} | ${at(c)})` : '');
  ctx.io.out('FORECAST BY MODULE (project ETA = slowest module, not the sum)');
  for (const m of r.modules) {
    const head = `${m.module} [${m.basis} n=${m.n}] remaining ${n1(m.remaining)} pts`;
    if (m.refused) { ctx.io.out(`${head}: REFUSED, no finished sprint to resample (plangraph ingest fetch, plangraph record history --write)`); continue; }
    const pace = m.basis === 'PROJECT-PACE' ? ` at project pace (module history has ${m.n} finished period${m.n === 1 ? '' : 's'}, ${MODULE_MIN_PERIODS} needed)` : '';
    const thin = m.basis === 'THIN' ? ` (thin: ${m.n} finished periods, ${MODULE_FULL_PERIODS} for a full estimate)` : '';
    ctx.io.out(`${head}${pace}: ${eta(m.p50, m.p85, m.p95)}${dated(m.p50, m.p85, m.p95)}${thin}`);
  }
  const p = r.project;
  if (!r.modules.length) ctx.io.out('nothing is open in any module');
  else if (r.modules.every((m) => m.refused)) ctx.io.out('project: REFUSED, no module has a pace to resample');
  else if (r.modules.every((m) => m.basis === 'PROJECT-PACE')) ctx.io.out(`project: ${eta(p.p50, p.p85, p.p95)}${dated(p.p50, p.p85, p.p95)}; every module runs at the project pace, so no module is slower than another`);
  else ctx.io.out(`project: ${eta(p.p50, p.p85, p.p95)}, slowest module ${p.bottleneck}${dated(p.p50, p.p85, p.p95)}`);
  if (facts.unmapped > 0) ctx.io.out(`not in any module: ${n1(facts.unmapped)} open pts (not part of the module ETAs above)`);
  ctx.io.data?.({ modules: r.modules, project: p, lastDone: last, unmappedPts: facts.unmapped }, { next: [] });
  return r.modules.length && r.modules.every((m) => m.refused) ? EXIT.REFUSED : 0;
}

async function forecast(ctx: Ctx, args: Args<{ seed?: number; velocity?: string }>): Promise<number> {
  const F = await import('../../lib/forecast.ts'), T = await import('../../lib/throughput.ts');
  const rd = (n: string) => { const f = path.join(ctx.dir, n); return fs.existsSync(f) ? readCapped(f, MAX_DATA) : ''; };
  const H = F.parseHistory(rd('history.jsonl')), A = F.parseActuals(rd('actuals.jsonl'));
  for (const e of [...H.errors.map((x) => `history.jsonl ${x}`), ...A.errors.map((x) => `actuals.jsonl ${x}`)]) ctx.io.err(e);
  let given: [number, number] | null = null;
  if (args.values.velocity !== undefined) { try { given = T.parseVelocity(args.values.velocity); } catch (e) { throw usage((e as Error).message); } }
  const model = modelFromDb(ctx), cfg = ctx.config(), seed = args.values.seed ?? 1;
  if (!ctx.db().stale && !ctx.flags['if-present'] && openItemsNewer(ctx)) ctx.io.err(STALE_WARNING);
  const r = F.forecast({ history: H.records, actuals: A.rows, model, config: ctx.config(), seed: args.values.seed ?? 1, sprints: ctx.db().all('SELECT n,"end" AS "end" FROM sprint') as Array<{ n: number; end: unknown }> });
  const recs = F.assessHistory(H.records, cfg).records, done = recs.map((x) => x.done), lastDone = recs.length ? (recs[recs.length - 1] as { sprint: number }).sprint : null;
  const thin = r.state === 'REFUSED' && r.reasons?.[0] === F.THIN_HISTORY, work = F.openWork(model);
  const lagLine = lagText(await trackerLag(ctx, model), 'the forecast counts these as open; '); // plan lag: what the tracker closed and the plan holds open
  // History is never derived silently: when the tracker cache or the flow events know completed sprints history.jsonl lacks, say how to add them.
  const have = new Set(H.records.map((x) => x.sprint)), can = derivable(ctx), missing = can.sprints.filter((n) => !have.has(n)), held = heldApart(ctx, H.records.map((x) => x.sprint));
  const hint = () => {
    if (missing.length) ctx.io.out(`${missing.length} completed sprint(s) can be derived: run plangraph record history --write (tracker sprints, flow done events; \`plangraph record history\` previews it)`);
    if (can.apart && thin) ctx.io.out(can.apart); // the reason there is too little history; with enough of the plan's own sprints the line is `record history`'s to print
    if (held) ctx.io.out(held);
  };
  if (r.state === 'REFUSED' && r.cause === 'loop') throw dataError('links contain a loop', 'run `plangraph check`'); // a loop is a data error (exit 2), as in forecast --risk, not a refusal
  // A refusal that is not thin history (nothing placed, all done, no estimates, a loop) is not answered by a pace.
  if (r.state === 'REFUSED' && !thin) { ctx.io.out(r.text); hint(); return EXIT.REFUSED; }
  const flat = !thin && done.length >= 1 && new Set(done).size === 1; // five or more sprints that all delivered the same: the plan-graph model would show no spread at all
  if (work && (given || (thin && done.length >= 1) || flat)) {
    const pace = given ? T.paceFromRange(given[0], given[1]) : T.paceOf(done, lastDone);
    const first = lastDone !== null ? lastDone + 1 : work.firstSprint;
    const sc = scopeFacts(ctx), lines = T.throughputLines({ pace, remaining: work.points, seed, load: { points: work.points, first, last: Math.max(first, work.lastSprint) }, growth: sc.growth });
    for (const [i, l] of lines.entries()) { ctx.io.out(l); if (i === 0 && lagLine) ctx.io.out(lagLine); }
    if (!(lines[0] as string).startsWith('FORECAST [REFUSED')) { ctx.io.out(scopeLine(sc.growth)); ctx.io.out(sc.burn); }
    hint();
    return (lines[0] as string).startsWith('FORECAST [REFUSED') ? EXIT.REFUSED : 0; // sprints that delivered nothing give no pace to resample: a refusal, exit 4
  }
  ctx.io.out(r.text);
  if (lagLine) ctx.io.out(lagLine);
  if (thin) ctx.io.out('no finished sprint is recorded: run plangraph record history --write to derive them from the tracker or flow events, or give a pace yourself: plangraph forecast --velocity LO,HI (points per sprint)');
  else { for (const l of loadAgainst(T, work, done, lastDone, seed)) ctx.io.out(l); if (r.state !== 'REFUSED') ctx.io.out(scopeFacts(ctx).burn); }
  hint();
  if (r.state === 'REFUSED') return EXIT.REFUSED; // one rule for every refusal (thin history, nothing placed, all done, too few sizes): a refusal is not an answer, so exit 4 and ok:false
  if (verbose(args)) for (const w of H.warnings) ctx.io.out(`note: ${w}`);
  return 0;
}

// ---- risk simulation: owners fixed, people follow the plan, noisy ticket sizes, strict handoff rule ----
async function simulate(ctx: Ctx, args: Args<{ runs?: number; sigma?: number; limit?: number; seed?: number }>): Promise<number> {
  const F = await import('../../lib/forecast.ts'), HD = await import('../../lib/handoff.ts');
  const lags = new Map((ctx.db().all('SELECT consumer, producer, lag FROM edge WHERE lag > 0') as Array<{ consumer: string; producer: string; lag: number }>).map((r) => [`${r.consumer}\u0000${r.producer}`, r.lag]));
  const d = ctx.db(), cfg = ctx.config(), v = args.values, skip = new Set<unknown>(cfg.ignore_link_kinds || []), out = ctx.io.out;
  const runs = v.runs ?? 500, rnd = F.rng(v.seed ?? 1);
  const actualsFile = path.join(ctx.dir, 'actuals.jsonl'), noise = F.riskNoise(F.parseActuals(fs.existsSync(actualsFile) ? readCapped(actualsFile, MAX_DATA) : '').rows, v.sigma);
  const tickets = (d.all('SELECT key,sp,impl_status FROM ticket') as Array<{ key: string; sp: number | null; impl_status: unknown }>).map((r) => ({ ...r, jira_status: effectiveStatuses(ctx).get(r.key)?.status ?? '' })); // the columns this SELECT names; sp may be NULL
  const sp = new Map(tickets.map((r) => [r.key, r.sp]));
  // Only open work is simulated, as in plain forecast: a ticket the tracker closed (Done or config.closed_statuses) or an sp: task marked done is finished, not future work, and as a producer it is already satisfied.
  const closed = closedStatuses(cfg), finished = new Set(tickets.filter((r) => (typeof r.jira_status === 'string' && closed.has(r.jira_status)) || (r.key.startsWith('sp:') && r.impl_status === 'done')).map((r) => r.key));
  // a schedule row naming a key with no ticket (UNKNOWN_TICKET in `plangraph check`) has no size: it is left out, with one warning line
  const placed = (d.all(`SELECT key,owner,sprint FROM schedule WHERE ${CUR}`) as PlaceRow[]).filter((r) => !finished.has(r.key)), ghosts = placed.filter((r) => !sp.has(r.key)).map((r) => r.key);
  if (ghosts.length) ctx.io.err(`warning: simulate skips ${ghosts.length} schedule row(s) with no ticket: ${ghosts.slice(0, 10).map((k) => oneLine(k, 80)).join(', ')}${ghosts.length > 10 ? ', ...' : ''} (run \`plangraph check\`)`);
  const sch = new Map(placed.filter((r) => sp.has(r.key)).map((r) => [r.key, r])) as Dense<string, PlaceRow>; // read only with its own keys
  const prod = (new Map([...sch.keys()].map((k) => [k, []])) as Dense<string, string[]>); // one list per scheduled key
  for (const e of d.all('SELECT consumer,producer,kind FROM edge') as Array<{ consumer: string; producer: string; kind: string }>) if (!skip.has(e.kind) && sch.has(e.consumer) && sch.has(e.producer)) prod.get(e.consumer).push(e.producer); // the columns this SELECT names
  const cons = (new Map([...sch.keys()].map((k) => [k, []])) as Dense<string, string[]>); for (const [c, ps] of prod) for (const p of ps) cons.get(p).push(c); // one list per scheduled key
  const left = (new Map([...prod].map(([k, ps]) => [k, ps.length])) as Dense<string, number>), order = ([] as string[]); // one count per scheduled key
  const bySprint = (a: string, b: string) => sch.get(a).sprint - sch.get(b).sprint || (a < b ? -1 : 1);
  const ready = [...sch.keys()].filter((k) => left.get(k) === 0).sort(bySprint);
  while (ready.length) { const k = ready.shift() as string; order.push(k); for (const c of cons.get(k)) { left.set(c, left.get(c) - 1); if (!left.get(c)) { ready.push(c); ready.sort(bySprint); } } } // ready is not empty inside the loop
  if (order.length !== sch.size) throw dataError('links contain a loop', 'run `plangraph check`');
  if (!sch.size) { out('FORECAST [REFUSED n=0] plan ? pts: no probability: nothing to forecast: no ticket is placed in a sprint (run `plangraph record schedule tracker` or `plangraph ingest plan --owner O --sprint N`)'); return EXIT.REFUSED; } // plain `forecast` refuses an empty plan the same way
  const spOf = new Map([...sch.keys()].map((k): [string, number | null] => { const x = sp.get(k); return [k, typeof x === 'number' && x > 0 ? x : null]; })), gate = sizeGate(spOf, [...sch.keys()]);
  if (!gate.ok) { out(`FORECAST [REFUSED n=0] plan ? pts: no probability: ${gate.message}`); return EXIT.REFUSED; } // a null size is never read as 0
  const known = [...spOf.values()].filter((x): x is number => x !== null).sort((a, b) => a - b), med = known.length ? known[Math.floor(known.length / 2)] as number : 1, sized = (k: string): number => spOf.get(k) ?? med; // the gate leaves at least 75% sized, so known is not empty unless sch is
  const planned = [...sch.values()].reduce((m, s) => Math.max(m, s.sprint), -Infinity), configured = cfg.end_sprint || 0;
  // One horizon: the later of the configured end and the last placed sprint, so a ticket placed past end_sprint is never beyond the limit it is judged by.
  const limit = v.limit ?? Math.max(configured, planned) + 2, past = configured ? [...sch.values()].filter((s) => s.sprint > configured).length : 0;
  const once = (noisy: boolean) => {
    const used = (new Map() as Map<string, number>), at = (new Map() as Dense<string, number>), fac = F.makeFactors(noise.par, rnd); let last = 0; // at: producers come first in order
    for (const k of order) {
      const o = sch.get(k).owner; let s = sch.get(k).sprint;
      for (const p of prod.get(k)) { const q = at.get(p); s = Math.max(s, q + HD.linkGap(cfg, lags, k, p, sch.get(p).owner !== o)); }
      const base = sized(k), cap = capOf(cfg, o), mu = typeof noise.par.mu === 'number' ? noise.par.mu : (noise.par.mu[F.sizeClass(base)] as number), e = noisy ? noise.par.se * F.normal(rnd) : 0; // every key in sch has a ticket (filtered above); a NULL sp takes the median size (the gate allows a few)
      const size = (sprint: number): number => (noisy ? base * Math.exp(mu + fac.person(o) + fac.sprint(sprint) + e) : base); // the person and sprint factors are shared by every ticket of that person or sprint
      while ((used.get(`${o}|${s}`) || 0) > 0 && (used.get(`${o}|${s}`) || 0) + size(s) > cap) s++;
      used.set(`${o}|${s}`, (used.get(`${o}|${s}`) || 0) + size(s)); at.set(k, s); if (s > last) last = s;
    }
    return last;
  };
  if (gate.message) out(`note: ${gate.message}`);
  { const lag = lagText(await trackerLag(ctx, modelFromDb(ctx)), 'the simulation counts these as open; '); if (lag) out(lag); } // plan lag: what the tracker closed and the plan holds open
  if (past) out(`note: ${past} ticket(s) are placed after end_sprint ${configured} in config.json: the limit follows the plan, not end_sprint`);
  const base = once(false);
  const ends = Array.from({ length: runs }, () => once(true)).sort((a, b) => a - b), pct = (p: number) => ends[Math.min(runs - 1, Math.floor((p / 100) * runs))];
  const prob = (n: number) => `${((ends.filter((e) => e <= n).length / runs) * 100).toFixed(0)}%`;
  out(`baseline with exact sizes: ends sprint ${base} (planned ${planned}) ${base <= planned ? '[reproduces the plan]' : '[WARNING: baseline later than the plan; the model is stricter than the plan]'}`);
  out(`${runs} runs, ${noise.label}:`);
  out(`end sprint P50 ${pct(50)} | P80 ${pct(80)} | P90 ${pct(90)} | P95 ${pct(95)} | worst ${ends[runs - 1]}`);
  out(`probability of finishing by sprint ${planned}: ${prob(planned)} | by ${planned + 1}: ${prob(planned + 1)} | by the limit ${limit}: ${prob(limit)}`);
  return 0;
}

export const commands: CommandMap = {
  forecast: { run: forecast, positionals: [0, 0], options: { seed: { type: 'integer' }, velocity: { type: 'string' } }, summary: 'honest delivery forecast from history.jsonl (and actuals.jsonl); refuses on thin history' },
  simulate: {
    run: simulate, positionals: [0, 0], summary: 'risk: Monte Carlo of the plan with noisy ticket sizes',
    options: { runs: { type: 'integer', min: 1, max: 100000 }, sigma: { type: 'number', min: 0, max: 5 }, limit: { type: 'integer', min: 0, max: 100000 }, seed: { type: 'integer' } },
  },
};
