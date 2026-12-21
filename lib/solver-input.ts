// The solver's input directory: derived from the plan, git-ignored, rewritten whenever the index is built or re-stamped. It holds v1-shaped
// canonical JSONL (tickets, edges, the schedule of the current version, open items, sprints, people and capacity rows) and a copy of config.json, so
// `bin/plangraph-solve --jsonl-dir <plan dir>/cache/solver-input` reads exactly what the index holds. The bytes depend only on the plan's rows
// (canonical order, no clock), so the same logical plan gives the same files. Nothing in this directory is a source of truth.
import fs from 'node:fs';
import path from 'node:path';
import { canonFile, SCHEMAS } from './store.ts';
import type { Schema } from './store.ts';
import { readStoreAt, kindFile } from './planstore.ts';
import type { Kind } from './planstore.ts';
import { readCapped } from './jsonl.ts';
import { readConfig } from './model.ts';
import { closedStatuses } from './frozen.ts';
import { withDerivedStatus } from './status-derive.ts';
import { writeAtomicSafe } from './fsafe.ts';

export const SOLVER_INPUT_DIR = 'cache/solver-input';
const KINDS: ReadonlyArray<readonly [Kind, string]> = [['ticket', 'tickets.jsonl'], ['edge', 'edges.jsonl'], ['schedule', 'schedule.jsonl'], ['openitem', 'open-items.jsonl'], ['sprint', 'sprints.jsonl'], ['person', 'people.jsonl'], ['capacity', 'capacity.jsonl']];
const CONFIG_MAX = 1024 * 1024;

function putter(dir: string, wrote: string[]): (name: string, text: string) => void {
  const out = path.join(dir, SOLVER_INPUT_DIR);
  return (name, text) => {
    const f = path.join(out, name);
    try { if (fs.readFileSync(f, 'utf8') === text) return; } catch { /* absent or unreadable: written below */ }
    fs.mkdirSync(out, { recursive: true, mode: 0o700 });
    writeAtomicSafe(f, text, { root: dir, mode: 0o600 });
    wrote.push(name);
  };
}
function putConfig(dir: string, put: (name: string, text: string) => void): void {
  let cfg: string | null = null; try { cfg = readCapped(path.join(dir, 'config.json'), CONFIG_MAX, { follow: false }); } catch { /* no config.json: the solver refuses that itself */ }
  if (cfg !== null) put('config.json', cfg);
}
/** Index rows of ticket, edge and sprint (SELECT * ORDER BY key): the solver input is rebuilt from them instead of from the node files. */
export interface IndexRowSource { rows(table: 'ticket' | 'edge' | 'sprint'): Array<Record<string, unknown>> }
/** One index row as the text stores it: NULL columns stay absent, `extra` holds the unknown fields and the exact values a column could not keep (the same reconstruction as `maintain export`). */
function toRecord(row: Record<string, unknown>): Record<string, unknown> {
  const { extra, ...known } = row, r: Record<string, unknown> = Object.create(null); // null-prototype: a stored "__proto__" key stays a plain key
  for (const [k, v] of Object.entries(known)) if (v !== null) r[k] = v;
  if (extra != null) { const o = JSON.parse(extra as string); for (const k of Object.keys(o)) Object.defineProperty(r, k, { value: o[k], enumerable: true, writable: true, configurable: true }); }
  return r;
}
/** Format 6: the ticket rows of the store hold no status, so without the index the solver input gets the derived one (tracker, reopening, done marker), the same words the index holds. */
function withStatus(dir: string, store: ReturnType<typeof readStoreAt>): Array<Record<string, unknown>> {
  let config = {}; try { config = readConfig(path.join(dir, 'config.json')); } catch { /* no or bad config: the default closed set */ }
  return withDerivedStatus(dir, store, store.readKind('ticket', { defaults: false }) as Array<Record<string, unknown> & { key: string }>, closedStatuses(config));
}
/** Writes the solver input of the graph directory `dir` (mode 0600, a file is left alone when its bytes are unchanged); returns the files written.
 * With `index`, tickets, edges and sprints come from the index rows (the node files are not read); the schedule and open items come from the store. */
export function writeSolverInput(dir: string, index?: IndexRowSource): string[] {
  const store = readStoreAt(dir), wrote: string[] = [], put = putter(dir, wrote);
  for (const [kind, name] of KINDS) {
    const rows = index && (kind === 'ticket' || kind === 'edge' || kind === 'sprint') ? index.rows(kind).map(toRecord) : kind === 'ticket' ? withStatus(dir, store) : store.readKind(kind, { defaults: false });
    put(name, canonFile(rows, SCHEMAS[kindFile(kind)] as Schema));
  }
  putConfig(dir, put);
  return wrote;
}
/** Only the config.json copy (config.json is not an index source, so a build with unchanged data still refreshes it). */
export function writeSolverConfig(dir: string): void { putConfig(dir, putter(dir, [])); }
