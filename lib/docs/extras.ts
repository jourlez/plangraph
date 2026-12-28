// The facts the generators read that lib/model.ts does not carry: requirements, decisions, repos, teams, events, modules.
// loadExtras reads each from the store that holds it and leaves the field out when that node kind does not exist yet or has no rows.
// Requirements are read with their `satisfies` links through the mapping of lib/extras.ts (requirementsOf), so rtm.md lists what flow status lists.
// Task 12 adds the decision, team, event and module kinds: fill the marked branches then (map a stored row to the shape in types.ts).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { requirementsOf } from '../extras.ts';
import { specSourced } from '../spec/source.ts';
import { CACHE_FILES, obsProblem } from '../graph/obs.ts';
import { globRe } from '../graph/repo.ts';
import { parseActuals, parseHistory } from '../forecast.ts';
import { parseJsonl, presentDataFile, readDataCapped } from '../jsonl.ts';
import { readModules } from '../modules/store.ts';
import { readScope } from '../scope.ts';
import { verdictLabels } from '../flow/verdict-store.ts';
import type { Extras, Repo } from './types.ts';

/** What the loader needs of a plan store (PlanStore of lib/planstore.ts satisfies it). exists is asked first; a kind the store does not know is never read. */
export type ExtrasStore = { exists(kind: string): boolean; readKind(kind: string, opts?: { defaults?: boolean }): readonly Record<string, unknown>[] };

const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const strs = (x: unknown): string[] | undefined => (Array.isArray(x) && x.every((s) => typeof s === 'string') ? [...(x as string[])].sort() : undefined);

function rows(store: ExtrasStore, kind: string): readonly Record<string, unknown>[] {
  try { return store.exists(kind) ? store.readKind(kind, { defaults: false }) : []; } catch { return []; } // a kind the store does not know, or an unreadable file: no facts, never a failed build
}

function repoOf(r: Record<string, unknown>): Repo | null {
  if (typeof r.id !== 'string' || r.id === '') return null;
  const out: Repo = { id: r.id };
  const stack = strs(r.stack);
  if (stack) out.stack = stack;
  if (isObj(r.commands)) {
    const c: Record<string, string> = {};
    for (const k of Object.keys(r.commands).sort()) if (typeof r.commands[k] === 'string') c[k] = r.commands[k] as string;
    out.commands = c;
  }
  return out;
}

const sha16 = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);
const textOf = (f: string): string => { try { return presentDataFile(f) ? readDataCapped(f, 64 * 1024 * 1024) : ''; } catch { return ''; } };

/** The sorted `sys xid seen` lines of the newest observation of each tracker item (a refetch that changes nothing keeps them; a new `seen` changes them). */
function trackerLines(dir: string): string[] {
  const newest = new Map<string, string>();
  for (const f of CACHE_FILES) {
    const text = textOf(path.join(dir, f));
    if (text === '') continue;
    try { for (const r of parseJsonl(text, f, { validate: obsProblem })) { const k = `${r.sys as string} ${r.xid as string}`, seen = r.seen as string, had = newest.get(k); if (had === undefined || seen >= had) newest.set(k, seen); } } catch { /* a damaged cache is check's business */ }
  }
  return [...newest].map(([k, seen]) => `${k} ${seen}`).sort();
}

/** Product modules, module links, scope snapshots and the three input hashes of the live documents, read from the graph directory. A file that is absent or damaged gives no facts. */
function liveExtras(dir: string, refs: readonly Record<string, unknown>[]): Extras {
  const out: Extras = {};
  let mods: ReturnType<typeof readModules> = [];
  try { mods = readModules(dir); } catch { /* damaged modules.jsonl: no modules */ }
  if (mods.length) out.productModules = mods.map((m) => ({ id: m.id, name: m.name, paths: [...m.paths], owners: [...m.owners] }));
  const linksText = textOf(path.join(dir, 'cache', 'module-links.jsonl'));
  if (linksText !== '') { try { out.moduleLinks = parseJsonl(linksText, 'module-links.jsonl').filter((r) => typeof r.key === 'string' && typeof r.module === 'string').map((r) => ({ key: r.key as string, module: r.module as string, conf: String(r.conf ?? '') })); } catch { /* damaged links: none */ } }
  try { const scope = readScope(dir); if (scope.length) out.scope = scope.map(({ at, open_pts, done_pts, total_pts, open_n, done_n }) => ({ at, open_pts, done_pts, total_pts, open_n, done_n })); } catch { /* damaged snapshots: none */ }
  const history = parseHistory(textOf(path.join(dir, 'history.jsonl'))).records, actuals = parseActuals(textOf(path.join(dir, 'actuals.jsonl'))).rows; // what `plangraph forecast` reads; a damaged line is that command's to report
  if (history.length || actuals.length) out.forecast = { history, actuals };
  const globs = mods.flatMap((m) => m.paths.map((g) => globRe(g))), covered = new Set<string>();
  for (const r of refs) if (r.files !== null && typeof r.files === 'object' && !Array.isArray(r.files)) for (const f of Object.keys(r.files as object)) if (globs.some((g) => g.test(f))) covered.add(f);
  out.inputs = { tracker: sha16(trackerLines(dir).join('\n')), moduleMap: sha16(`${textOf(path.join(dir, 'modules.jsonl'))}\n${linksText}`), covered: sha16([...covered].sort().join('\n')) };
  return out;
}

/** Extras from a plan store: repos, and requirements with the tickets that satisfy them (a row without a string id is skipped). Decision, team,
 * event and module stay absent (generators print their Unknown lines). */
export function loadExtras(store: ExtrasStore): Extras {
  const out: Extras = {};
  const repos = rows(store, 'repo').map(repoOf).filter((r): r is Repo => r !== null).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (repos.length > 0) out.repos = repos;
  const people = rows(store, 'person').filter((r) => typeof r.id === 'string' && r.id !== '').map((r) => ({ id: r.id as string, ...(typeof r.name === 'string' && r.name !== '' ? { name: r.name } : {}) })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (people.length > 0) out.people = people;
  const trackers = rows(store, 'xref').filter((x) => x.type === 'ticket' && typeof x.id === 'string' && typeof x.sys === 'string' && typeof x.xid === 'string' && x.xid !== '').map((x) => ({ id: x.id as string, sys: x.sys as string, xid: x.xid as string })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.xid < b.xid ? -1 : a.xid > b.xid ? 1 : 0));
  if (trackers.length > 0) out.trackers = trackers;
  const reqs = rows(store, 'requirement').filter((r) => typeof r.id === 'string' && r.id !== '' && !specSourced(r));
  if (reqs.length > 0) {
    const root = (store as { describe?: () => { root: string } }).describe?.().root; // the graph directory of a PlanStore: the verdicts live in its node files
    let verdicts: Map<string, string> | undefined;
    try { verdicts = root === undefined ? undefined : verdictLabels(root); } catch { verdicts = undefined; } // an unreadable verdict file is check's business, never a failed build
    out.requirements = requirementsOf(reqs, rows(store, 'link'), verdicts);
  }
  // the rows of the change-impact report (2.4.0), when the project has criteria; the impact generator reads epics and consumers from the model
  if (reqs.some((r) => typeof r.ref === 'string' && r.ref !== '')) out.impactRows = { refs: rows(store, 'ref'), requirements: reqs, links: rows(store, 'link'), xrefs: rows(store, 'xref') };
  const planDir = (store as { describe?: () => { root: string } }).describe?.().root;
  if (planDir !== undefined && fs.existsSync(planDir)) Object.assign(out, liveExtras(planDir, rows(store, 'ref')));
  return out;
}
