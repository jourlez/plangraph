// plangraph scenario --caps 40,60,100: one solver pass per capacity, one table row each, and no change to the plan. For each capacity the command
// writes a copy of the plan's config.json with caps.default set to that value (inside .plangraph/cache/scenario/<run id>/, because the solver refuses a
// config outside the repository), runs bin/plangraph-solve-run on it one capacity after another, and reads <out>.meta.json. config.json, the plan files
// and every schedule stay as they were: the answer is a comparison, applying one is a separate step (docs/SOLVER.md).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readCapped } from '../../lib/jsonl.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { parseCaps, renderTable, rowFromMeta } from '../../lib/scenario.ts';
import { EXIT } from '../errors.ts';
import { CUR, dbFile, usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import type { ScenarioRow } from '../../lib/scenario.ts';

type Values = { caps?: string; end?: number; time?: number; 'default-sp'?: string; 'first-sprint'?: number; seed?: number };
const RUN = path.join(import.meta.dirname, '../../bin/plangraph-solve-run');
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

async function scenario(ctx: Ctx, args: Args<Values>): Promise<number> {
  const v = args.values, out = ctx.io.out;
  if (v.caps === undefined) throw usage('scenario needs --caps, such as --caps 40,60,100');
  let caps: number[];
  try { caps = parseCaps(v.caps); } catch (e) { throw usage((e as Error).message); }
  const time = v.time ?? DEFAULT_TIME, seed = v.seed ?? 1, defaultSp = v['default-sp'];
  if (!Number.isFinite(time) || time < 0 || time > MAX_TIME) throw usage(`--time is a number of seconds from 0 to ${MAX_TIME}`);
  if (defaultSp !== undefined && defaultSp !== 'epic-median' && !SP_RE.test(defaultSp)) throw usage('--default-sp is epic-median or a number of story points, such as 3');
  const db = ctx.db(); // a stale index is refused here (exit 4): the solver reads the index
  const unsized = Number((db.all('SELECT COUNT(*) AS n FROM ticket WHERE sp IS NULL')[0] as { n?: number } | undefined)?.n ?? 0);
  if (unsized > 0 && defaultSp === undefined) throw usage(`${unsized} ticket${unsized === 1 ? ' has' : 's have'} no sp (story points): pass --default-sp epic-median or --default-sp N to size them for this comparison (the plan is not changed; the result is provisional)`);

  const base = structuredClone(ctx.config()) as Record<string, unknown>;
  const planFirst = typeof base.first_sprint === 'number' ? base.first_sprint : 1; // the solver's own default when config.json sets none
  const overridden = v['first-sprint'] !== undefined;
  const { id, dir } = makeRunDir(ctx, seed);
  const rel = path.relative(ctx.root, dir) || dir;
  const env = Object.fromEntries(Object.entries(ctx.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const rows: ScenarioRow[] = [];

  for (const cap of caps) {
    const cfgFile = path.join(dir, `cap-${cap}.json`), outFile = path.join(dir, `out-${cap}.json`);
    const cfg: Record<string, unknown> = { ...base, caps: { default: cap } }; // one uniform capacity: a per-person cap of the plan would hide what the scenario asks
    if (overridden) cfg.first_sprint = v['first-sprint'];
    fs.writeFileSync(cfgFile, `${JSON.stringify(cfg)}\n`, { mode: 0o600 });
    const sargs = ['--db', dbFile(ctx), '--config', cfgFile, '--out', outFile, '--time', String(time), '--workers', '8', '--seed', String(seed)];
    if (v.end !== undefined) sargs.push('--end', String(v.end));
    if (defaultSp !== undefined) sargs.push('--default-sp', defaultSp);
    const limit = (time + 900) * 1000;
    const r = ctx.solve ? ctx.solve(sargs, { cwd: ctx.root, env, timeout: limit }) : spawnSync(RUN, sargs, { cwd: ctx.root, env, encoding: 'utf8', timeout: limit, maxBuffer: 8 * 1024 * 1024 });
    const first = (s: unknown) => oneLine(String(s ?? '').split('\n').find((l) => l.trim() !== '') ?? '', 200);
    if (r.error || r.status === 3) { // no solver on this machine: nothing to compare, and the same for every capacity
      ctx.io.err(`scenario: the solver is not available: ${first(r.stderr) || first(r.stdout) || oneLine(r.error?.message, 200)} (see docs/SOLVER.md)`);
      return EXIT.ENV;
    }
    if (r.status === 2) { // bad input or an invalid model: the same for every capacity
      const line = first(r.stdout) || first(r.stderr);
      ctx.io.err(`scenario: the solver refused the plan: ${line}${/needs an sp/.test(line) ? ' (pass --default-sp epic-median or --default-sp N)' : ''}`);
      return EXIT.USAGE;
    }
    const code = r.status ?? 5;
    const meta = readJson(`${outFile}.meta.json`);
    const m: Record<string, unknown> = meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...(meta as Record<string, unknown>) } : {};
    if (code === 0 || code === 4) m.placed_before_first = placedBefore(ctx, outFile, planFirst);
    const row = rowFromMeta(cap, m, code);
    if (r.status === null) row.note = 'the solver did not finish within its time limit';
    else if (Object.keys(m).length === 0) row.note = [row.note, first(r.stdout)].filter(Boolean).join(': ');
    if (code === 1 && !overridden) row.note += `${row.note ? '; ' : ''}frozen history may be the cause: try --first-sprint ${planFirst - 1}`;
    rows.push(row);
  }

  const lines = renderTable(rows);
  for (const l of lines) out(l);
  out(`solver files: ${rel} (config.json and the schedule are unchanged)`);
  ctx.io.data?.({ run: id, dir: rel, time, seed, rows });
  return rows.every((r) => r.verified && (r.status === 'OPTIMAL' || r.status === 'FEASIBLE')) ? 0 : 1;
}

export const commands: CommandMap = {
  scenario: {
    run: scenario as never, positionals: [0, 0], writes: 'file', guard: 'soft',
    options: { caps: { type: 'string' }, end: { type: 'integer' }, time: { type: 'number' }, 'default-sp': { type: 'string' }, 'first-sprint': { type: 'integer' }, seed: { type: 'integer' } },
    summary: '--caps 40,60,100 [--end N] [--time SECONDS] [--default-sp epic-median|N] [--first-sprint N] [--seed N]: one solver pass per capacity and one row each (end sprint, owner changes, notes); the plan is not changed (files under cache/scenario/), exit 1 when a capacity is infeasible or misses the target, 3 when the solver is not installed',
  },
};
