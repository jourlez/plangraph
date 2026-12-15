// Full-pass driver (LIVE; refuses without EVAL_LIVE=1, except `report`).
//   EVAL_LIVE=1 node evals/ab/bench.ts run --family graph|coding --out DIR --max-cost-usd N [--parallel N] [--arms a,b] [--models sonnet,haiku,opus]
//                                          [--tasks id,id] [--questions N] [--repeats N] [--cache DIR] [--stagger-ms MS]
//                                          [--graph control|mid|large [--source GRAPHDIR] [--tree REPODIR]]
//   node evals/ab/bench.ts list --family graph|coding --out DIR [same options]   offline: the cell count and the cost estimate, nothing spent
//   node evals/ab/bench.ts report --out DIR [--family graph|coding] [--graph G]  offline: the table from DIR/<family>.jsonl (graph family: one table per graph and arm)
// Task 12b: `--graph large|mid` takes the owner's real graph with `--source GRAPHDIR` (read only: it is COPIED under the cache, which must be under the temp directory;
// mid is the large copy reduced by subset.ts) and, with `--tree REPODIR`, a local clone of the repository so `ingest modules` can derive the modules in the copy. The
// questions are the owner's (owner-questions.ts); the baseline arm reads a markdown rendering of the same graph. Nothing is ever written to the source.
// Results are JSONL in `<out>/<family>.jsonl`, one line per finished cell, appended as each cell ends. `--out` must be outside this repository (transcripts and
// results are never committed); stored text is scrubbed of absolute home paths and holds no transcript, only the first 80 characters of the reply.
// A rerun with the same --out resumes: a cell already recorded without error is skipped (cells that ended in a harness error are tried again).
import fs from 'node:fs';
import path from 'node:path';
import { graphQuestions } from './questions.ts';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { buildBaselineProject, buildGraphProject } from './graph.ts';
import { copyGraph, graphMarkdown } from './size.ts';
import { subsetGraph } from './subset.ts';
import { ownerQuestions } from './owner-questions.ts';
import { ARMS, renderReport } from './report.ts';
import type { Row } from './report.ts';
import { PLUGIN_DIR, cells, copyWorkspace, grade, loadCodingTasks, preparePullOnlyPlugin, requireLive, rowOf, runClaudeAsync, runCodingCellAsync, runnableTasks, scrubHome, workspaceFromCache } from './run.ts';
import type { Cell, CodingTask } from './run.ts';
import { pathToFileURL } from 'node:url';

export type Unit = { cell: Cell; id: string };
const GRAPHS = ['control', 'mid', 'large'] as const;
export type GraphName = (typeof GRAPHS)[number];
/** The hard total-spend guard of a run: `--max-cost-usd` above it is refused (Task 12b). */
export const TOTAL_GUARD_USD = 50;
export type Options = { family: 'graph' | 'coding'; out: string; parallel: number; arms: string[]; models: string[]; tasks: string[]; questions: number; repeats: number; cache: string; staggerMs: number; graph: GraphName; source: string | undefined; tree: string | undefined; maxCostUsd: number | undefined };
/** One stored line: a Row plus what identifies and explains the run. */
export type Stored = Row & { repeat: number; toolCalls: number; setupMs?: number; error: string | null; reply?: string };

/** Parse argv (after the command). Defaults: parallel 1, every default arm of the family, all models, all runnable tasks, 200 questions, cache beside the results. */
export function parseArgs(argv: string[]): Options {
  const get = (f: string): string | undefined => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const family = get('--family') ?? 'coding';
  if (family !== 'graph' && family !== 'coding') throw new Error('--family must be graph or coding');
  const out = get('--out');
  if (!out) throw new Error('--out DIR is required');
  const parallel = Number(get('--parallel') ?? '1');
  if (!Number.isInteger(parallel) || parallel < 1) throw new Error('--parallel must be a positive integer');
  const list = (f: string): string[] => (get(f) ?? '').split(',').filter(Boolean);
  const graph = (get('--graph') ?? 'control') as GraphName;
  if (!GRAPHS.includes(graph)) throw new Error(`--graph must be one of ${GRAPHS.join(', ')}`);
  if (family === 'coding' && get('--graph') !== undefined) throw new Error('--graph is for the graph family');
  if (graph !== 'control' && get('--source') === undefined) throw new Error(`--graph ${graph} needs --source GRAPHDIR (the owner's graph directory, read only: it is copied)`);
  const src = get('--source');
  if (src !== undefined && !outDirOk(src)) throw new Error('--source resolves inside the plangraph repository: only an outside graph directory (copied, never edited) is accepted');
  const cap = get('--max-cost-usd');
  if (cap !== undefined && !(Number(cap) > 0 && Number(cap) <= TOTAL_GUARD_USD)) throw new Error(`--max-cost-usd must be above 0 and at most ${TOTAL_GUARD_USD}`);
  const arms = list('--arms');
  for (const a of arms) if (!ARMS.some((x) => x.name === a && x.family === family)) throw new Error(`unknown arm for ${family}: ${a}`);
  return { family, out: path.resolve(out), parallel, arms, models: list('--models'), tasks: list('--tasks'), questions: Number(get('--questions') ?? '200'), repeats: Number(get('--repeats') ?? '3'), cache: path.resolve(get('--cache') ?? path.join(out, 'cache')), staggerMs: Number(get('--stagger-ms') ?? '1000'), graph, source: get('--source') === undefined ? undefined : path.resolve(get('--source') as string), tree: get('--tree') === undefined ? undefined : path.resolve(get('--tree') as string), maxCostUsd: get('--max-cost-usd') === undefined ? undefined : Number(get('--max-cost-usd')) };
}

/** `--out` must not be inside this repository: results and transcripts are never committed. */
export function outDirOk(out: string, repo = PLUGIN_DIR): boolean {
  const rel = path.relative(repo, path.resolve(out));
  return rel.startsWith('..') || path.isAbsolute(rel);
}

/** The identity of a cell, as stored and as compared on resume. */
export const unitKey = (u: Unit): string => `${u.cell.arm}|${u.cell.model}|${u.cell.repeat}|${u.id}`;
const recordKey = (r: Stored): string => `${r.arm}|${r.model}|${r.repeat}|${r.id}`;

/** The records of a results file (a missing file is empty; a torn last line is ignored). */
export function loadRecords(file: string): Stored[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as Stored]; } catch { return []; } });
}
/** Keys of the cells that finished without a harness error. */
export function doneKeys(records: Stored[]): Set<string> {
  return new Set(records.filter((r) => r.error === null).map(recordKey));
}

/**
 * The cells to run, in order, minus `done`. Order: by item id, then repeat, then model, then arm, so the arms of one (item, model, repeat) run next to each other
 * (same time, same load) and one task's workspace cache is used by neighbours. Optional arms only when named in `arms`.
 */
export function planUnits(family: 'graph' | 'coding', ids: string[], o: { arms?: string[]; models?: string[]; repeats?: number } = {}, done: Set<string> = new Set()): Unit[] {
  const armRank = new Map(ARMS.map((a, i) => [a.name, i])), modelRank = new Map(['sonnet', 'haiku', 'opus'].map((m, i) => [m, i]));
  const cs = cells(family, o.arms ?? []).filter((c) => (!o.arms?.length || o.arms.includes(c.arm)) && (!o.models?.length || o.models.includes(c.model)) && c.repeat < (o.repeats ?? Infinity));
  const units = ids.flatMap((id) => cs.map((cell) => ({ cell, id })));
  const idRank = new Map(ids.map((id, i) => [id, i]));
  units.sort((a, b) => (idRank.get(a.id) as number) - (idRank.get(b.id) as number) || a.cell.repeat - b.cell.repeat || (modelRank.get(a.cell.model) as number) - (modelRank.get(b.cell.model) as number) || (armRank.get(a.cell.arm) as number) - (armRank.get(b.cell.arm) as number));
  return units.filter((u) => !done.has(unitKey(u)));
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/**
 * Run `fn` over `items` with at most `n` at a time. Items START in index order; the first wave is staggered by `staggerMs` (rate-limit friendly). `fn` must not
 * throw (a rejection stops the pool). Results come back in item order.
 */
export async function runPool<T, R>(items: T[], n: number, fn: (item: T, index: number) => Promise<R>, staggerMs = 0): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (w: number): Promise<void> => {
    if (staggerMs > 0 && w > 0) await sleep(staggerMs * w);
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i] as T, i);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, (_, w) => worker(w)));
  return out;
}

/** The stored form of a finished run; every text is scrubbed of home paths. */
export function recordOf(row: Row, cell: Cell, extra: { toolCalls: number; error: string | null; setupMs?: number; reply?: string }): Stored {
  const r: Stored = { ...row, repeat: cell.repeat, toolCalls: extra.toolCalls, error: extra.error === null ? null : scrubHome(extra.error).slice(0, 200) };
  if (extra.setupMs !== undefined) r.setupMs = extra.setupMs;
  if (extra.reply !== undefined) r.reply = scrubHome(extra.reply).replace(/\s+/g, ' ').slice(0, 80);
  return r;
}

/** Rows of a results file that finished cleanly, for the report. */
export const rowsOf = (records: Stored[]): Row[] => records.filter((r) => r.error === null);

/** An estimate of the cost of one cell in USD, from the ruling's per-question figures; NOT measured on a large graph (the run reports the real cost). */
const EST_USD_PER_CELL = { low: 0.1, high: 0.17 };
/** The size line printed by `list`: how many cells and what they may cost, labelled as an estimate. */
export function listLine(cellCount: number): string {
  return `${cellCount} cells; estimated cost $${(cellCount * EST_USD_PER_CELL.low).toFixed(0)} to $${(cellCount * EST_USD_PER_CELL.high).toFixed(0)} (an estimate from the ruling's per-cell cost, not measured; the run reports the real cost)`;
}
/** The results file of a graph: control keeps `graph.jsonl`, the others `graph-<name>.jsonl`. */
export const resultsFile = (out: string, family: 'graph' | 'coding', graph: GraphName = 'control'): string => path.join(out, family === 'graph' && graph !== 'control' ? `graph-${graph}.jsonl` : `${family}.jsonl`);
/** One table per graph that has results, each under a heading naming the graph. */
export function renderGraphReports(out: string, only?: GraphName): string {
  return GRAPHS.filter((g) => (only === undefined || g === only) && fs.existsSync(resultsFile(out, 'graph', g))).map((g) => `### graph: ${g}\n\n${renderReport(rowsOf(loadRecords(resultsFile(out, 'graph', g))))}`).join('\n\n');
}

type Q = { id: string; text: string; answer: string };
const sh = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): void => {
  const p = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
  if (p.status !== 0) throw new Error(`${path.basename(cmd)} ${args.slice(0, 2).join(' ')} failed: ${(p.stderr || p.stdout).slice(0, 300)}`);
};
/** LOCAL (no model). The large or mid workspace of the owner's graph: a copy under the cache (the source is only read), a git repository around it (a local clone of `--tree` when given, so modules can be derived), `ingest modules` when a tree exists, and a build. */
function buildOwnerWorkspace(o: Options, graph: 'large' | 'mid'): string {
  const ws = path.join(o.cache, `graph-${graph}`), source = o.source as string, bin = path.join(PLUGIN_DIR, 'bin', 'plangraph');
  if (fs.existsSync(path.join(ws, '.plangraph', 'plangraph.sqlite'))) return ws;
  fs.mkdirSync(o.cache, { recursive: true });
  if (!fs.realpathSync(o.cache).startsWith(fs.realpathSync(os.tmpdir()))) throw new Error('--cache must be under the temp directory');
  fs.rmSync(ws, { recursive: true, force: true });
  if (o.tree) { sh('git', ['clone', '-q', '--local', '--no-hardlinks', o.tree, ws], os.tmpdir()); fs.rmSync(path.join(ws, '.plangraph'), { recursive: true, force: true }); }
  else { fs.mkdirSync(ws, { recursive: true }); sh('git', ['init', '-q'], ws); }
  copyGraph(source, ws, source);
  const env = { ...process.env, UV_CACHE_DIR: path.join(o.cache, 'uv') };
  if (graph === 'mid') subsetGraph(path.join(ws, '.plangraph'));
  if (o.tree) sh(process.execPath, [bin, 'ingest', 'modules'], ws, env);
  sh(process.execPath, [bin, 'maintain', 'build'], ws, env);
  return ws;
}
/** LOCAL. The questions of a graph and the workspaces of its two kinds of arm (the baseline reads `plan.md`, the others the graph). */
function prepareGraph(o: Options): { questions: Q[]; baselineDir: string; graphDir: string } {
  if (o.graph === 'control') {
    buildBaselineProject(path.join(o.cache, 'graph-baseline'));
    if (!fs.existsSync(path.join(o.cache, 'graph-graph', '.plangraph'))) buildGraphProject(path.join(o.cache, 'graph-graph'));
    return { questions: graphQuestions().slice(0, o.questions), baselineDir: path.join(o.cache, 'graph-baseline'), graphDir: path.join(o.cache, 'graph-graph') };
  }
  const ws = buildOwnerWorkspace(o, o.graph), baselineDir = path.join(o.cache, `graph-${o.graph}-baseline`);
  fs.mkdirSync(baselineDir, { recursive: true });
  fs.writeFileSync(path.join(baselineDir, 'plan.md'), graphMarkdown(ws));
  return { questions: ownerQuestions(ws).slice(0, o.questions).map((q) => ({ id: `${o.graph}:${q.id}`, text: q.text, answer: q.answer })), baselineDir, graphDir: ws };
}

async function main(): Promise<void> {
  const [cmd, ...argv] = process.argv.slice(2);
  const o = parseArgs(argv);
  const file = resultsFile(o.out, o.family, o.graph);
  if (cmd === 'report') { console.log(o.family === 'graph' ? renderGraphReports(o.out, argv.includes('--graph') ? o.graph : undefined) : renderReport(rowsOf(loadRecords(file)))); return; }
  if (cmd !== 'run' && cmd !== 'list') throw new Error('usage: bench.ts run|list|report ...');
  const listOnly = cmd === 'list';
  if (!listOnly) {
    requireLive();
    if (o.maxCostUsd === undefined) throw new Error(`--max-cost-usd is required for a run (at most ${TOTAL_GUARD_USD})`);
  }
  if (!outDirOk(o.out)) throw new Error('--out must be outside this repository');
  let spent = loadRecords(file).reduce((n, r) => n + (r.cost || 0), 0);
  // the total-spend cap: a cell not yet started is skipped once it is reached (cells already running may overshoot by their own per-run cap)
  const over = (): boolean => o.maxCostUsd !== undefined && spent >= o.maxCostUsd;
  const note = (r: Stored): void => { spent += r.cost || 0; };
  fs.mkdirSync(o.cache, { recursive: true });
  const append = (r: Stored): void => { fs.mkdirSync(o.out, { recursive: true }); fs.appendFileSync(file, JSON.stringify(r) + '\n'); console.log(`${r.arm} ${r.model} #${r.repeat} ${r.id} ${r.error ?? (r.correct ? 'ok' : 'wrong')} first=${r.firstIn} calls=${r.calls} $${r.cost.toFixed(4)}`); };
  const done = doneKeys(loadRecords(file));
  const pullOnly = path.join(o.cache, 'plugin-pull-only');
  const pluginDirOf = (arm: string): string | undefined => (arm.endsWith('pull-only') ? preparePullOnlyPlugin(pullOnly) : undefined);
  const run = path.join(o.cache, 'runs');
  if (o.family === 'graph') {
    const prep = prepareGraph(o), all = prep.questions.filter((q) => !o.tasks.length || o.tasks.includes(q.id)), byId = new Map<string, Q>(all.map((q) => [q.id, q]));
    const units = planUnits('graph', all.map((q) => q.id), { arms: o.arms, models: o.models, repeats: o.repeats }, done);
    if (listOnly) { console.log(`graph ${o.graph}: ${all.length} questions`); console.log(listLine(units.length)); return; }
    console.log(`${units.length} cells to run (${done.size} already recorded), parallel ${o.parallel}, spend cap $${o.maxCostUsd}`);
    await runPool(units, o.parallel, async (u, i) => {
      if (over()) return;
      const q = byId.get(u.id) as Q, dir = path.join(run, `g${i}`);
      copyWorkspace(u.cell.arm === 'baseline' ? prep.baselineDir : prep.graphDir, dir);
      try {
        const d = await runClaudeAsync(u.cell, `${q.text} Answer with the value only, lists comma separated.`, dir, 900, '', pluginDirOf(u.cell.arm));
        const rec = recordOf(rowOf(u.cell, u.id, d, d.error === null && grade(q, d.reply)), u.cell, { toolCalls: d.toolCalls, error: d.error, reply: d.reply });
        note(rec); append(rec);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }, o.staggerMs);
  } else {
    const tasks = runnableTasks(loadCodingTasks()).run.filter((t) => !o.tasks.length || o.tasks.includes(t.id)), byId = new Map<string, CodingTask>(tasks.map((t) => [t.id, t]));
    const units = planUnits('coding', tasks.map((t) => t.id), { arms: o.arms, models: o.models, repeats: o.repeats }, done);
    if (listOnly) { console.log(listLine(units.length)); return; }
    console.log(`${units.length} cells to run (${done.size} already recorded), parallel ${o.parallel}, spend cap $${o.maxCostUsd}`);
    await runPool(units, o.parallel, async (u, i) => {
      if (over()) return;
      const t = byId.get(u.id) as CodingTask, dir = path.join(run, `c${i}`);
      let setupMs = 0;
      try {
        const t0 = Date.now();
        workspaceFromCache(t, o.cache, dir); // sync: the first cell of a task prepares the cache, no other cell can interleave
        setupMs = Date.now() - t0;
        const d = await runCodingCellAsync(u.cell, t, dir, pluginDirOf(u.cell.arm));
        const rec = recordOf(rowOf(u.cell, u.id, d, d.correct), u.cell, { toolCalls: d.toolCalls, error: d.error, setupMs });
        note(rec); append(rec);
      } catch (e) {
        append(recordOf({ arm: u.cell.arm, model: u.cell.model, id: u.id, correct: false, firstIn: 0, tokensIn: 0, tokensOut: 0, tokens: 0, calls: 0, cost: 0, ms: 0 }, u.cell, { toolCalls: 0, error: `harness: ${String((e as Error).message)}`, setupMs }));
      } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(`${dir}.bench`, { recursive: true, force: true }); }
    }, o.staggerMs);
  }
  console.log(renderReport(rowsOf(loadRecords(file))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(scrubHome(String((e as Error).message))); process.exitCode = 1; });
