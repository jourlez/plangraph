// Analysis: forecast (history-based delivery forecast) and simulate (Monte Carlo of the plan with noisy ticket sizes).
import fs from 'node:fs';
import path from 'node:path';
import { readCapped } from '../../lib/jsonl.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { sizeGate } from '../../lib/sizegate.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { EXIT } from '../errors.ts';
import { derivedSprints } from './history-derive.ts';
import { STALE_WARNING } from '../context.ts';
import { CUR, MAX_DATA, capOf, dbFile, verbose, dataError, modelFromDb } from './shared.ts';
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

/** The completed sprints `record history` could derive, or none when the derivation cannot run (no cache, no plan data): the forecast answer never depends on it. */
function derivable(ctx: Ctx): number[] {
  try { return derivedSprints(ctx, undefined).facts.map((f) => f.sprint); } catch { return []; }
}

async function forecast(ctx: Ctx, args: Args<{ seed?: number }>): Promise<number> {
  const F = await import('../../lib/forecast.ts');
  const rd = (n: string) => { const f = path.join(ctx.dir, n); return fs.existsSync(f) ? readCapped(f, MAX_DATA) : ''; };
  const H = F.parseHistory(rd('history.jsonl')), A = F.parseActuals(rd('actuals.jsonl'));
  for (const e of [...H.errors.map((x) => `history.jsonl ${x}`), ...A.errors.map((x) => `actuals.jsonl ${x}`)]) ctx.io.err(e);
  const model = modelFromDb(ctx);
  if (!ctx.db().stale && !ctx.flags['if-present'] && openItemsNewer(ctx)) ctx.io.err(STALE_WARNING);
  const r = F.forecast({ history: H.records, actuals: A.rows, model, config: ctx.config(), seed: args.values.seed ?? 1, sprints: ctx.db().all('SELECT n,"end" AS "end" FROM sprint') as Array<{ n: number; end: unknown }> });
  ctx.io.out(r.text);
  // History is never derived silently: when the tracker cache or the flow events know completed sprints history.jsonl lacks, say how to add them.
  const have = new Set(H.records.map((x) => x.sprint)), missing = derivable(ctx).filter((n) => !have.has(n));
  if (missing.length) ctx.io.out(`${missing.length} completed sprint(s) can be derived: run plangraph record history --write (tracker sprints, flow done events; \`plangraph record history\` previews it)`);
  if (r.state === 'REFUSED') return EXIT.REFUSED; // one rule for every refusal (thin history, nothing placed, all done, too few sizes): a refusal is not an answer, so exit 4 and ok:false
  if (verbose(args)) for (const w of H.warnings) ctx.io.out(`note: ${w}`);
  return 0;
}

// ---- risk simulation: owners fixed, people follow the plan, noisy ticket sizes, strict handoff rule ----
function simulate(ctx: Ctx, args: Args<{ runs?: number; sigma?: number; limit?: number; seed?: number }>): number {
  const d = ctx.db(), cfg = ctx.config(), v = args.values, skip = new Set<unknown>(cfg.ignore_link_kinds || []), out = ctx.io.out;
  const runs = v.runs ?? 500, sigma = v.sigma ?? 0.35; let seed = (v.seed ?? 1) >>> 0;
  const rnd = () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const tickets = d.all('SELECT key,sp,jira_status,impl_status FROM ticket') as Array<{ key: string; sp: number | null; jira_status: unknown; impl_status: unknown }>; // the columns this SELECT names; sp may be NULL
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
  const once = (noise: boolean) => {
    const used = (new Map() as Map<string, number>), at = (new Map() as Dense<string, number>); let last = 0; // at: producers come first in order
    for (const k of order) {
      const o = sch.get(k).owner; let s = sch.get(k).sprint;
      for (const p of prod.get(k)) { const q = at.get(p); s = Math.max(s, sch.get(p).owner === o ? q : q + 1); }
      const size = noise ? sized(k) * Math.exp(sigma * gauss() - (sigma * sigma) / 2) : sized(k), cap = capOf(cfg, o); // every key in sch has a ticket (filtered above); a NULL sp takes the median size (the gate allows a few)
      while ((used.get(`${o}|${s}`) || 0) > 0 && (used.get(`${o}|${s}`) || 0) + size > cap) s++;
      used.set(`${o}|${s}`, (used.get(`${o}|${s}`) || 0) + size); at.set(k, s); if (s > last) last = s;
    }
    return last;
  };
  if (gate.message) out(`note: ${gate.message}`);
  if (past) out(`note: ${past} ticket(s) are placed after end_sprint ${configured} in config.json: the limit follows the plan, not end_sprint`);
  const base = once(false);
  const ends = Array.from({ length: runs }, () => once(true)).sort((a, b) => a - b), pct = (p: number) => ends[Math.min(runs - 1, Math.floor((p / 100) * runs))];
  const prob = (n: number) => `${((ends.filter((e) => e <= n).length / runs) * 100).toFixed(0)}%`;
  out(`baseline with exact sizes: ends sprint ${base} (planned ${planned}) ${base <= planned ? '[reproduces the plan]' : '[WARNING: baseline later than the plan; the model is stricter than the plan]'}`);
  out(`${runs} runs, lognormal noise sigma ${sigma} on ticket size (an assumption, not a measurement; mean-preserving):`);
  out(`end sprint P50 ${pct(50)} | P80 ${pct(80)} | P90 ${pct(90)} | P95 ${pct(95)} | worst ${ends[runs - 1]}`);
  out(`probability of finishing by sprint ${planned}: ${prob(planned)} | by ${planned + 1}: ${prob(planned + 1)} | by the limit ${limit}: ${prob(limit)}`);
  return 0;
}

export const commands: CommandMap = {
  forecast: { run: forecast, positionals: [0, 0], options: { seed: { type: 'integer' } }, summary: 'honest delivery forecast from history.jsonl (and actuals.jsonl); refuses on thin history' },
  simulate: {
    run: simulate, positionals: [0, 0], summary: 'risk: Monte Carlo of the plan with noisy ticket sizes',
    options: { runs: { type: 'integer', min: 1, max: 100000 }, sigma: { type: 'number', min: 0, max: 5 }, limit: { type: 'integer', min: 0, max: 100000 }, seed: { type: 'integer' } },
  },
};
