// Portfolio: one line of aggregate numbers per listed project. A trust boundary: this file only turns plain numbers into a summary and reads one small
// user-level list. Nothing from another project is ever text here: a label is the alias the owner wrote, every other value is a number or a closed code.
import path from 'node:path';
import { readCapped } from './jsonl.ts';

export interface PortfolioEntry { alias: string; dir: string }
type Risk = 'none' | 'capacity' | 'forecast' | 'drift' | 'stale' | 'unreadable';
type EtaBasis = 'MODULE' | 'THIN' | 'PROJECT-PACE' | 'PROJECT' | 'NONE';
export interface ProjectSummary { alias: string; tasks: number; done: number; pctPts: number | null; pctCount: number; eta: { p50: number | null; p85: number | null; basis: EtaBasis }; scope: { days: number | null; netPts: number | null }; risk: Risk }
/** Plain numbers read from one project's derived files (src/commands/portfolio-io.ts). ETA values are sprint numbers; `staleDays` is the age of the newest cache row. */
export interface RawProject {
  tasks: number; done: number; pctPts: number | null; pctCount: number; openPts: number; lastPlanSprint: number;
  etaP50: number | null; etaP85: number | null; etaBasis: EtaBasis;
  scope: ReadonlyArray<{ at: string; totalPts: number }>; overCap: number; drift: number; staleDays: number | null;
}

const MAX_PROJECTS = 20, STALE_DAYS = 14, SCOPE_WINDOW_DAYS = 14;
const ALIAS = /^[a-z0-9-]{1,32}$/, CONFIG_BYTES = 64 * 1024, DAY = 86_400_000;

/** The list file: `{ "projects": [ { "alias": "acme", "dir": "/abs/path" } ] }`. Throws an Error with a fixed message on any problem; the file is never echoed. */
export function readPortfolioConfig(file: string): PortfolioEntry[] {
  let text: string;
  try { text = readCapped(file, CONFIG_BYTES, { follow: false }); } catch (e) { throw new Error((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'the portfolio list cannot be read (a regular file of at most 64 KiB, not a link)'); }
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw new Error('the portfolio list is not valid JSON'); }
  const list = v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as { projects?: unknown }).projects : undefined;
  if (!Array.isArray(list)) throw new Error('the portfolio list needs {"projects": [{"alias": "a", "dir": "/absolute/path"}]}');
  if (list.length > MAX_PROJECTS) throw new Error(`the portfolio list holds more than ${MAX_PROJECTS} projects`);
  const out: PortfolioEntry[] = [], seen = new Set<string>();
  for (const p of list) {
    const alias = p !== null && typeof p === 'object' ? (p as { alias?: unknown }).alias : undefined, dir = p !== null && typeof p === 'object' ? (p as { dir?: unknown }).dir : undefined;
    if (typeof alias !== 'string' || !ALIAS.test(alias)) throw new Error('a portfolio alias is 1 to 32 characters of a-z, 0-9 and -');
    if (seen.has(alias)) throw new Error('a portfolio alias is listed twice');
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\u0000-\u001f\u007f]/.test(dir)) throw new Error('a portfolio dir is an absolute path');
    seen.add(alias);
    out.push({ alias, dir });
  }
  return out;
}

/** The net change of the scope (total points) over the newest rows that fall within `SCOPE_WINDOW_DAYS` of the newest one; null with fewer than two rows. */
function scopeOf(rows: RawProject['scope']): ProjectSummary['scope'] {
  const sorted = [...rows].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)), last = sorted[sorted.length - 1];
  if (!last || sorted.length < 2) return { days: null, netPts: null };
  const from = sorted.find((r) => Date.parse(last.at) - Date.parse(r.at) <= SCOPE_WINDOW_DAYS * DAY) as RawProject['scope'][number];
  const days = Math.round((Date.parse(last.at) - Date.parse(from.at)) / DAY);
  return days > 0 ? { days, netPts: Math.round((last.totalPts - from.totalPts) * 10) / 10 } : { days: null, netPts: null };
}

function riskOf(r: RawProject): Risk {
  if (r.overCap > 0) return 'capacity';
  if (r.openPts > 0 && (r.etaP85 === null || (r.lastPlanSprint > 0 && r.etaP85 > r.lastPlanSprint))) return 'forecast';
  if (r.drift > 0) return 'drift';
  if (r.staleDays !== null && r.staleDays > STALE_DAYS) return 'stale';
  return 'none';
}

/** One summary per listed project (all of them, or the aliases named), the least done first, unreadable ones last. `read` returns null or throws for a project it cannot read. */
export function summarize(entries: readonly PortfolioEntry[], only: readonly string[], read: (dir: string) => RawProject | null): ProjectSummary[] {
  const rows = entries.filter((e) => only.length === 0 || only.includes(e.alias)).map((e): ProjectSummary => {
    let raw: RawProject | null = null;
    try { raw = read(e.dir); } catch { raw = null; }
    if (raw === null) return { alias: e.alias, tasks: 0, done: 0, pctPts: null, pctCount: 0, eta: { p50: null, p85: null, basis: 'NONE' }, scope: { days: null, netPts: null }, risk: 'unreadable' };
    return { alias: e.alias, tasks: raw.tasks, done: raw.done, pctPts: raw.pctPts, pctCount: raw.pctCount, eta: { p50: raw.etaP50, p85: raw.etaP85, basis: raw.etaBasis }, scope: scopeOf(raw.scope), risk: riskOf(raw) };
  });
  return rows.sort((a, b) => (a.risk === 'unreadable') !== (b.risk === 'unreadable') ? (a.risk === 'unreadable' ? 1 : -1) : (a.pctPts ?? Number.POSITIVE_INFINITY) - (b.pctPts ?? Number.POSITIVE_INFINITY) || (a.alias < b.alias ? -1 : 1));
}
