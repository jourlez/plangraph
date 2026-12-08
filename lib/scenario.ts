// lib/scenario.ts: the pure helpers of `plangraph scenario` (src/commands/scenario.ts runs the solver once per capacity and prints one row each).
// No fs, no process: capacity parsing, one table row from a solver meta file and its exit code, and the aligned table text.
import { oneLine } from './sanitize.ts';

/** One capacity scenario: what the solver said for a uniform per-person, per-sprint capacity `cap`. */
export type ScenarioRow = {
  cap: number; status: string; endSprint: number | null; endProved: boolean; ownerChanges: number | null; wallS: number | null; verified: boolean;
  placedBeforeFirst: number; estimatedSp: number; note: string;
};

export const MAX_CAPS = 12;
export const MAX_CAP = 100000;
export const NOTE_MAX = 160;
const CAP_RE = /^\d+(\.\d{1,4})?$/;

/** `40, 60,100` as `[40, 60, 100]`. Throws an Error whose message is the usage text: empty, zero, negative, non-numeric, more than 12 values, a duplicate. */
export function parseCaps(s: string): number[] {
  if (typeof s !== 'string' || s.trim() === '') throw new Error('--caps needs a list of capacities, such as --caps 40,60,100');
  const out: number[] = [];
  for (const raw of s.split(',')) {
    const t = raw.trim();
    if (!CAP_RE.test(t)) throw new Error(`--caps: "${oneLine(t, 30)}" is not a positive number (use a list such as 40,60,100)`);
    const n = Number(t);
    if (!(n > 0)) throw new Error(`--caps: ${t} must be greater than 0`);
    if (n > MAX_CAP) throw new Error(`--caps: ${t} is above ${MAX_CAP}`);
    if (out.includes(n)) throw new Error(`--caps: ${t} is listed twice`);
    out.push(n);
  }
  if (out.length > MAX_CAPS) throw new Error(`--caps takes at most ${MAX_CAPS} values, got ${out.length}`);
  return out;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
// One printed line: control characters and whitespace runs become one space and `<` is replaced (no tag can be forged); `>` stays, because a link reads `consumer>producer`.
const cut = (s: string, max: number): string => s.replace(/[\p{Cc}\s]+/gu, ' ').replace(/</g, '?').trim().slice(0, max).trimEnd();

/** The solver's `explanation` object (meta.explanation) as one line of at most 160 characters; empty when there is none. */
function explained(ex: unknown): string {
  if (typeof ex === 'string') return cut(ex, NOTE_MAX);
  if (!isObj(ex)) return '';
  if (typeof ex.note === 'string' && ex.note !== '' && !Array.isArray(ex.links)) return cut(ex.note, NOTE_MAX);
  const links = Array.isArray(ex.links) ? ex.links.filter((l): l is string => typeof l === 'string') : [];
  const n = isNum(ex.n_links) ? ex.n_links : links.length;
  const head = `${n} link${n === 1 ? '' : 's'} cannot hold${isNum(ex.end) ? ` with end sprint ${ex.end}` : ''}`;
  const why = [isNum(ex.pinned) && ex.pinned > 0 ? `${ex.pinned} need a free producer before a frozen consumer, which no later end sprint fixes` : '',
    isNum(ex.done_pinned) && ex.done_pinned > 0 ? `${ex.done_pinned} ${ex.done_pinned === 1 ? 'consumer is Done but needs' : 'consumers are Done but need'} an open producer: drop that needs link or close the producer` : ''].filter(Boolean);
  return `${cut(links.length ? `${head}: ${links.slice(0, 3).join(', ')}` : head, NOTE_MAX)}${why.length ? `; ${why.join('; ')}` : ''}`; // the cause stays whole: the links are the part that is cut
}

/**
 * One row from the solver's meta file `meta` and its exit code `exit` (0 ok, 1 infeasible, 2 invalid model, 4 target end sprint missed, 5 unknown,
 * 6 verifier rejected). Missing fields give null or false, never a guess. The command adds `placed_before_first` to the meta it passes in: the number of
 * free tickets the schedule placed before the plan's own first sprint (the solver does not report it).
 */
export function rowFromMeta(cap: number, meta: Record<string, unknown>, exit: number): ScenarioRow {
  const raw = isObj(meta.estimated_sp) ? meta.estimated_sp.total_sp : null, est = isNum(raw) ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : 0; // the solver writes the total as a string
  const placed = isNum(meta.placed_before_first) && meta.placed_before_first > 0 ? meta.placed_before_first : 0;
  const notes: string[] = [];
  if (exit === 1 || meta.status === 'INFEASIBLE') { const e = explained(meta.explanation); notes.push(e || 'no schedule exists at this capacity'); }
  else if (exit === 4) notes.push('target end sprint missed');
  else if (exit === 5) notes.push('no schedule found in the time budget: raise --time');
  else if (exit === 6) notes.push('the independent verifier rejected the result');
  else if (exit === 2) notes.push('the solver rejected the input');
  else if (exit !== 0) notes.push(`the solver exited ${exit}`);
  if (placed > 0) notes.push('uses a sprint before the first sprint');
  if (est > 0) notes.push('sizes are provisional');
  return {
    cap, status: typeof meta.status === 'string' && meta.status !== '' ? meta.status : 'NO_RESULT',
    endSprint: isNum(meta.end_sprint) ? meta.end_sprint : null, endProved: meta.end_sprint_proved === true,
    ownerChanges: isNum(meta.owner_changes) ? meta.owner_changes : null, wallS: isNum(meta.wall_s) ? meta.wall_s : null,
    verified: meta.verified === true, placedBeforeFirst: placed, estimatedSp: est, note: notes.join('; '),
  };
}

const HEADER = ['cap', 'status', 'end', 'proved', 'owner changes', 'wall s', 'verified', 'note'];
const cells = (r: ScenarioRow): string[] => [
  String(r.cap), r.status, r.endSprint === null ? '-' : String(r.endSprint), r.endProved ? 'yes' : 'no', r.ownerChanges === null ? '-' : String(r.ownerChanges),
  r.wallS === null ? '-' : r.wallS.toFixed(1), r.verified ? 'yes' : 'no', r.note,
];

/** A header row and one row per scenario; every column but the last is padded to its widest cell, and no line ends in a space. */
export function renderTable(rows: readonly ScenarioRow[]): string[] {
  const body = [HEADER, ...rows.map(cells)];
  const widths = HEADER.map((_, i) => Math.max(...body.map((r) => (r[i] as string).length)));
  return body.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i] as number))).join('  ').trimEnd());
}
