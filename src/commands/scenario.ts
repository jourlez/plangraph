// plangraph scenario --caps 40,60,100: one solver pass per capacity, one table row each, and no change to the plan. For each capacity the command
// writes a copy of the plan's config.json with caps.default set to that value (inside .plangraph/cache/scenario/<run id>/, because the solver refuses a
// config outside the repository), runs bin/plangraph-solve-run on it one capacity after another, and reads <out>.meta.json. config.json, the plan files
// and every schedule stay as they were: the answer is a comparison, applying one is a separate step (docs/SOLVER.md).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { readCapped } from '../../lib/jsonl.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { parseCaps, parseScales, renderTable, rowFromMeta, setLabel } from '../../lib/scenario.ts';
import { writeSolverInput, SOLVER_INPUT_DIR } from '../../lib/solver-input.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { EXIT } from '../errors.ts';
import { CUR, dbFile, usage } from './shared.ts';
import { effectiveStatuses } from './done-source.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import type { CapSet, ScenarioRow } from '../../lib/scenario.ts';
import { relPosix } from '../../lib/relpath.ts';

type Values = { caps?: string; scale?: string; without?: string; 'drop-epic'?: string; end?: number; time?: number; 'default-sp'?: string; 'first-sprint'?: number; seed?: number };
// Windows has no sh and no exec: it runs the Node launcher through this Node (no shell, no .cmd); everywhere else the sh launcher execs the solver's Python.
const WIN_LAUNCHER = process.platform === 'win32';
const RUN = path.join(import.meta.dirname, '../../bin', WIN_LAUNCHER ? 'plangraph-solve-run.mjs' : 'plangraph-solve-run');
const runSolver = (a: string[], o: SpawnSyncOptionsWithStringEncoding) => (WIN_LAUNCHER ? spawnSync(process.execPath, [RUN, ...a], o) : spawnSync(RUN, a, o));
const DEFAULT_TIME = 120, MAX_TIME = 3600, MAX_FILE = 64 * 1024 * 1024;
const SP_RE = /^\d+(\.\d{1,4})?$/;

/** A run id that sorts by time and is free to create: `20261208T101500Z-s1`, with `-2`, `-3` when the directory exists. */
function makeRunDir(ctx: Ctx, seed: number): { id: string; dir: string } {
  const parent = path.join(ctx.dir, 'cache', 'scenario');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stamp = ctx.now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  for (let n = 1; ; n++) {
    const id = `${stamp}-s${seed}${n > 1 ? `-${n}` : ''}`, dir = path.join(parent, id);
    try { fs.mkdirSync(dir, { mode: 0o700 }); return { id, dir }; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || n > 1000) throw e; }
  }
}

function readJson(file: string): unknown {
  try { return JSON.parse(readCapped(file, MAX_FILE)); } catch { return null; }
}

/** How many free tickets the schedule places before the plan's own first sprint: rows below `first` whose slot is not the one the current schedule already holds (frozen history keeps its slot). */
function placedBefore(ctx: Ctx, out: string, first: number): number {
  const rows = readJson(out);
  if (!Array.isArray(rows)) return 0;
  const cur = new Map((ctx.db().all(`SELECT key, sprint FROM schedule WHERE ${CUR}`) as Array<{ key: string; sprint: number | null }>).map((r) => [r.key, r.sprint]));
  let n = 0;
  for (const r of rows as Array<{ item?: unknown; sprint?: unknown }>) if (typeof r.sprint === 'number' && r.sprint < first && cur.get(String(r.item)) !== r.sprint) n++;
  return n;
}

/** What one row of the table changes: its label, the config copy and, for the two scenarios that change tickets, the solver input directory. */
interface Spec { key: string; label: number | string; config: (base: Record<string, unknown>) => Record<string, unknown>; input?: (dir: string) => void }
const round4 = (n: number): number => Math.round(n * 10000) / 10000;
const readRows = (file: string): Array<Record<string, unknown>> => readCapped(file, MAX_FILE).split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>);
const writeRows = (file: string, rows: readonly object[]): void => fs.writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });

/** The people the plan knows: every key of config caps but `default`, the owners of the current schedule and the person nodes. */
function knownPeople(ctx: Ctx, cfg: Record<string, unknown>): string[] {
  const d = ctx.db(), set = new Set<string>(Object.keys((cfg.caps as Record<string, unknown> | undefined) ?? {}).filter((k) => k !== 'default'));
  for (const r of d.all(`SELECT DISTINCT owner FROM schedule WHERE ${CUR}`) as Array<{ owner: string | null }>) if (r.owner) set.add(r.owner);
  for (const r of (d.all('SELECT id FROM person')) as Array<{ id: string | null }>) if (r.id) set.add(r.id);
  return [...set].sort();
}
const needKnown = (flag: string, name: string, known: readonly string[]): void => {
  if (!known.includes(name)) throw usage(`${flag}: unknown person "${oneLine(name, 40)}" (the plan knows: ${known.slice(0, 8).map((k) => oneLine(k, 40)).join(', ')}${known.length > 8 ? ', ...' : ''})`);
};

async function scenario(ctx: Ctx, args: Args<Values>): Promise<number> {
  const v = args.values, out = ctx.io.out;
  const axes = [v.caps, v.scale, v.without, v['drop-epic']].filter((x) => x !== undefined).length;
  if (axes === 0) throw usage('scenario needs --caps (such as --caps 40,60,100 or --caps "ana=300;ana=260"), --scale 0.8,1.0, --without PERSON or --drop-epic KEY');
  if (axes > 1) throw usage('scenario takes one of --caps, --scale, --without and --drop-epic');
  const time = v.time ?? DEFAULT_TIME, seed = v.seed ?? 1, defaultSp = v['default-sp'];
  if (!Number.isFinite(time) || time < 0 || time > MAX_TIME) throw usage(`--time is a number of seconds from 0 to ${MAX_TIME}`);
  if (defaultSp !== undefined && defaultSp !== 'epic-median' && !SP_RE.test(defaultSp)) throw usage('--default-sp is epic-median or a number of story points, such as 3');
  const db = ctx.db(); // a stale index is refused here (exit 4): the solver reads the index
  const unsized = Number((db.all('SELECT COUNT(*) AS n FROM ticket WHERE sp IS NULL')[0] as { n?: number } | undefined)?.n ?? 0);
  if (unsized > 0 && defaultSp === undefined) throw usage(`${unsized} ticket${unsized === 1 ? ' has' : 's have'} no sp (story points): pass --default-sp epic-median or --default-sp N to size them for this comparison (the plan is not changed; the result is provisional)`);

  const base = structuredClone(ctx.config()) as Record<string, unknown>;
  const baseCaps = (typeof base.caps === 'object' && base.caps !== null && !Array.isArray(base.caps) ? base.caps : {}) as Record<string, number>;
  const known = knownPeople(ctx, base);
  const specs: Spec[] = [];
  const eff = effectiveStatuses(ctx), statusOf = (t: Record<string, unknown>): string => eff.get(String(t.key))?.status ?? ''; // the solver input holds the plan snapshot; done is the one definition (lib/done.ts)
  let first = 'scenario';
  if (v.caps !== undefined) {
    let parsed: ReturnType<typeof parseCaps>;
    try { parsed = parseCaps(v.caps); } catch (e) { throw usage((e as Error).message); }
    if (typeof parsed[0] === 'number') { // today's form: one uniform capacity per row (a per-person cap of the plan would hide what the scenario asks)
      first = 'cap';
      for (const cap of parsed as number[]) specs.push({ key: String(cap), label: cap, config: (b) => ({ ...b, caps: { default: cap } }) });
    } else {
      (parsed as CapSet[]).forEach((set, i) => {
        for (const name of Object.keys(set)) needKnown('--caps', name, known);
        specs.push({ key: `s${i + 1}`, label: setLabel(set), config: (b) => ({ ...b, caps: { ...baseCaps, ...set } }) }); // laid over the configured caps: everyone else keeps theirs
      });
    }
  } else if (v.scale !== undefined) {
    let factors: number[];
    try { factors = parseScales(v.scale); } catch (e) { throw usage((e as Error).message); }
    factors.forEach((f, i) => { specs.push({
      key: `s${i + 1}`, label: `x${f}`,
      config: (b) => ({ ...b, caps: Object.fromEntries(Object.entries({ default: 140, ...baseCaps }).map(([k, c]) => [k, round4(Number(c) * f)])) }), // every configured cap, the default included
    }); });
  } else if (v.without !== undefined) {
    const who = v.without;
    needKnown('--without', who, known);
    specs.push({
      key: 's1', label: `without ${oneLine(who, 40)}`,
      config: (b) => { const c = { ...b, caps: Object.fromEntries(Object.entries(baseCaps).filter(([k]) => k !== who)) } as Record<string, unknown>; const m = { ...((b.min_per_sprint as Record<string, unknown> | undefined) ?? {}) }; delete m[who]; c.min_per_sprint = m; if (b.minimize_load_of === who) c.minimize_load_of = ''; return c; },
      input: (dir) => {
        const closed = closedStatuses(base as never), tickets = readRows(path.join(dir, 'tickets.jsonl'));
        const open = new Set(tickets.filter((t) => t.owner === who && !closed.has(statusOf(t)) && !(String(t.key).startsWith('sp:') && t.impl_status === 'done')).map((t) => String(t.key)));
        writeRows(path.join(dir, 'tickets.jsonl'), tickets.map((t) => (open.has(String(t.key)) ? { ...t, owner: '' } : t))); // their open tickets have no owner
        writeRows(path.join(dir, 'schedule.jsonl'), readRows(path.join(dir, 'schedule.jsonl')).filter((r) => !(open.has(String(r.key)) && (r.version ?? 'current') === 'current'))); // and no current slot
        const people = fs.existsSync(path.join(dir, 'people.jsonl')) ? readRows(path.join(dir, 'people.jsonl')) : [];
        writeRows(path.join(dir, 'people.jsonl'), [...people.filter((p) => p.id !== who), { ...(people.find((p) => p.id === who) ?? { id: who, name: who }), active: false }]); // inactive: keeps its closed tickets, takes no open one
      },
    });
  } else {
    const epic = v['drop-epic'] as string;
    const closed = closedStatuses(base as never);
    specs.push({
      key: 's1', label: `drop ${oneLine(epic, 60)}`, config: (b) => ({ ...b }),
      input: (dir) => {
        const tickets = readRows(path.join(dir, 'tickets.jsonl')), isOpen = (t: Record<string, unknown>): boolean => !closed.has(statusOf(t)) && !(String(t.key).startsWith('sp:') && t.impl_status === 'done');
        const own = tickets.filter((t) => t.epic === epic);
        if (!own.length) throw usage(`--drop-epic: no ticket belongs to "${oneLine(epic, 80)}"`);
        const gone = new Set(own.filter(isOpen).map((t) => String(t.key)));
        if (!gone.size) throw usage(`--drop-epic: "${oneLine(epic, 80)}" has no open ticket to drop`);
        writeRows(path.join(dir, 'tickets.jsonl'), tickets.filter((t) => !gone.has(String(t.key))));
        writeRows(path.join(dir, 'edges.jsonl'), readRows(path.join(dir, 'edges.jsonl')).filter((e) => !gone.has(String(e.consumer)) && !gone.has(String(e.producer))));
        writeRows(path.join(dir, 'schedule.jsonl'), readRows(path.join(dir, 'schedule.jsonl')).filter((r) => !gone.has(String(r.key))));
      },
    });
  }

  const planFirst = typeof base.first_sprint === 'number' ? base.first_sprint : 1; // the solver's own default when config.json sets none
  const overridden = v['first-sprint'] !== undefined;
  const { id, dir } = makeRunDir(ctx, seed);
  const rel = relPosix(ctx.root, dir) || dir;
  const env = Object.fromEntries(Object.entries(ctx.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const rows: ScenarioRow[] = [];
  if (specs.some((s) => s.input)) writeSolverInput(ctx.dir); // the derived input of the plan (cache/solver-input) is the source of the tickets, links and rows a scenario edits

  for (const spec of specs) {
    const cfgFile = path.join(dir, `cap-${spec.key}.json`), outFile = path.join(dir, `out-${spec.key}.json`);
    const cfg = spec.config(base);
    if (overridden) cfg.first_sprint = v['first-sprint'];
    fs.writeFileSync(cfgFile, `${JSON.stringify(cfg)}\n`, { mode: 0o600 });
    const sargs = ['--config', cfgFile, '--out', outFile, '--time', String(time), '--workers', '8', '--seed', String(seed)];
    if (spec.input) { // a scenario that changes tickets runs on a copy of the derived input, inside the repository
      const inDir = path.join(dir, `in-${spec.key}`);
      fs.mkdirSync(inDir, { recursive: true, mode: 0o700 });
      for (const f of fs.readdirSync(path.join(ctx.dir, SOLVER_INPUT_DIR))) if (f.endsWith('.jsonl')) fs.copyFileSync(path.join(ctx.dir, SOLVER_INPUT_DIR, f), path.join(inDir, f));
      try { spec.input(inDir); } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; } // a refused request (an unknown epic) leaves no run directory behind
      sargs.unshift('--jsonl-dir', inDir);
    } else sargs.unshift('--db', dbFile(ctx));
    if (v.end !== undefined) sargs.push('--end', String(v.end));
    if (defaultSp !== undefined) sargs.push('--default-sp', defaultSp);
    const limit = (time + 900) * 1000;
    const r = ctx.solve ? ctx.solve(sargs, { cwd: ctx.root, env, timeout: limit }) : runSolver(sargs, { cwd: ctx.root, env, encoding: 'utf8', timeout: limit, maxBuffer: 8 * 1024 * 1024 });
    const firstLine = (s: unknown) => oneLine(String(s ?? '').split('\n').find((l) => l.trim() !== '') ?? '', 200);
    if (r.error || r.status === 3) { // no solver on this machine: nothing to compare, and the same for every row
      ctx.io.err(`scenario: the solver is not available: ${firstLine(r.stderr) || firstLine(r.stdout) || oneLine(r.error?.message, 200)} (see docs/SOLVER.md)`);
      return EXIT.ENV;
    }
    if (r.status === 2) { // bad input or an invalid model: the same for every row
      const line = firstLine(r.stdout) || firstLine(r.stderr);
      ctx.io.err(`scenario: the solver refused the plan: ${line}${/needs an sp/.test(line) ? ' (pass --default-sp epic-median or --default-sp N)' : ''}`);
      return EXIT.USAGE;
    }
    const code = r.status ?? 5;
    const meta = readJson(`${outFile}.meta.json`);
    const m: Record<string, unknown> = meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...(meta as Record<string, unknown>) } : {};
    if (code === 0 || code === 4) m.placed_before_first = placedBefore(ctx, outFile, planFirst);
    const row = rowFromMeta(spec.label, m, code);
    if (r.status === null) row.note = 'the solver did not finish within its time limit';
    else if (Object.keys(m).length === 0) row.note = [row.note, firstLine(r.stdout)].filter(Boolean).join(': ');
    if (code === 1 && !overridden) row.note += `${row.note ? '; ' : ''}frozen history may be the cause: try --first-sprint ${planFirst - 1}`;
    rows.push(row);
  }

  const lines = renderTable(rows, first);
  for (const l of lines) out(l);
  out(`solver files: ${rel} (config.json and the schedule are unchanged)`);
  ctx.io.data?.({ run: id, dir: rel, time, seed, rows });
  return rows.every((r) => r.verified && (r.status === 'OPTIMAL' || r.status === 'FEASIBLE')) ? 0 : 1;
}

export const commands: CommandMap = {
  scenario: {
    run: scenario as never, positionals: [0, 0], writes: 'file', guard: 'soft',
    options: { caps: { type: 'string' }, scale: { type: 'string' }, without: { type: 'string' }, 'drop-epic': { type: 'string' }, end: { type: 'integer' }, time: { type: 'number' }, 'default-sp': { type: 'string' }, 'first-sprint': { type: 'integer' }, seed: { type: 'integer' } },
    summary: '--caps 40,60 | --caps "a=300,b=280;a=260" | --scale 0.8,1 | --without PERSON | --drop-epic KEY [--end N] [--time S] [--default-sp epic-median|N] [--first-sprint N] [--seed N]: one solver pass per row, plan unchanged (files under cache/scenario/); exit 1 when a row is infeasible or misses the target, 3 without the solver',
  },
};
