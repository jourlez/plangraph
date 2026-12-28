// changes: what changed in one repository over a period, from the rows the history tier already holds: the commits whose date lies in the period
// (`commit_ref`, the git source) and the pull requests that were opened or closed in it (`pull_request`, the Azure DevOps or GitHub source).
// lastRuns: the last run of each named source (`source_run`), so an answer can say how old its data is.
// Read-only and bounded like every history query: counts are exact, the lists are the newest `limit` rows. Nothing is stored about an answer.
import { HARD, clamp, parseRow, q, rowOf, tableOf } from './query-core.ts';
import type { Db } from './query-core.ts';
import type { Row } from './kinds.ts';

/** @public */
export interface ChangeCommit { id: string; sha: string; date: string; author: string | null; subject: string; workItems: string[]; filesChanged: number | null; gone: string | null }
/** @public */
export interface ChangePr { id: string; number: number; title: string; state: string; author: string | null; created: string; closed: string | null; target: string | null; workItems: string[]; gone: string | null }
export interface ChangesView {
  found: boolean;
  /** the repo id answered; null when nothing or more than one repo has the name (`candidates`) */
  repo: string | null; candidates: string[]; name: string | null; host: string | null;
  /** the period as it was asked: `from` is the first instant counted, `to` the first instant not counted */
  from: string; to: string;
  /** every commit of the period, and the newest `limit` of them, newest first */
  commits: { total: number; items: ChangeCommit[] };
  /** the people who made those commits, most commits first (at most 10), and how many people there are */
  authors: { total: number; top: Array<{ author: string | null; commits: number }> };
  /** every pull request opened or closed in the period, and the `limit` with the newest activity, newest first */
  pullRequests: { total: number; items: ChangePr[] };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const AUTHORS = 10;

/** The row of a repo by its id (as typed, then lower case: ids are stored in lower case), else by a name that one repo has (case ignored). */
function repoOf(db: Db, idOrName: string): { row: Row | null; candidates: string[] } {
  const row = rowOf(db, 'repo', idOrName) ?? rowOf(db, 'repo', idOrName.toLowerCase());
  if (row) return { row, candidates: [] };
  const named = db.all(`SELECT id FROM ${tableOf('repo')} WHERE name = ? COLLATE NOCASE ORDER BY id LIMIT 6`, idOrName) as Array<{ id: string }>;
  if (named.length > 1) return { row: null, candidates: named.map((r) => r.id) };
  return { row: named[0] ? rowOf(db, 'repo', named[0].id) : null, candidates: [] };
}

/** The changes of one repository in the period [from, to). `from` and `to` are the start of a time as the rows write it, without the zone letter
 * (`2026-06-01T00:00:00`): every stored time is UTC in one spelling, so comparing the text compares the instants, whatever fraction of a second a row carries. */
export function changes(db: Db, idOrName: string, opts: { from: string; to: string; limit?: number }): ChangesView {
  const limit = Math.max(1, clamp(opts.limit, 20, HARD.limit, 'limit')), { from, to } = opts;
  const none = (candidates: string[] = []): ChangesView => ({ found: false, repo: null, candidates, name: null, host: null, from, to, commits: { total: 0, items: [] }, authors: { total: 0, top: [] }, pullRequests: { total: 0, items: [] } });
  const { row, candidates } = repoOf(db, idOrName);
  if (!row) return none(candidates);
  const id = String(row.id), ct = tableOf('commit_ref'), pt = tableOf('pull_request'), date = q('date');
  const inPeriod = `repo = ? AND ${date} >= ? AND ${date} < ?`;
  const total = (db.get(`SELECT COUNT(*) AS n FROM ${ct} WHERE ${inPeriod}`, id, from, to) as { n: number }).n;
  const commits = (db.all(`SELECT json, gone FROM ${ct} WHERE ${inPeriod} ORDER BY ${date} DESC, id LIMIT ?`, id, from, to, limit) as Array<{ json: unknown; gone: unknown }>).map((r): ChangeCommit => {
    const c = parseRow(r.json, 'commit_ref');
    return { id: String(c.id), sha: String(c.sha), date: String(c.date), author: str(c.author), subject: String(c.subject ?? ''), workItems: ids(c.work_items), filesChanged: typeof c.files_changed === 'number' ? c.files_changed : null, gone: str(r.gone) };
  });
  const people = (db.get(`SELECT COUNT(DISTINCT COALESCE(author, '')) AS n FROM ${ct} WHERE ${inPeriod}`, id, from, to) as { n: number }).n;
  const top = (db.all(`SELECT author AS a, COUNT(*) AS n FROM ${ct} WHERE ${inPeriod} GROUP BY author ORDER BY n DESC, author LIMIT ?`, id, from, to, AUTHORS) as Array<{ a: unknown; n: number }>).map((r) => ({ author: str(r.a), commits: r.n }));
  // a pull request belongs to the period when it was opened in it or closed in it; it is ordered by the later of the two
  const prIn = 'repo = ? AND ((created >= ? AND created < ?) OR (closed >= ? AND closed < ?))', prArgs = [id, from, to, from, to];
  const prTotal = (db.get(`SELECT COUNT(*) AS n FROM ${pt} WHERE ${prIn}`, ...prArgs) as { n: number }).n;
  const prs = (db.all(`SELECT json, gone FROM ${pt} WHERE ${prIn} ORDER BY COALESCE(closed, created) DESC, id LIMIT ?`, ...prArgs, limit) as Array<{ json: unknown; gone: unknown }>).map((r): ChangePr => {
    const p = parseRow(r.json, 'pull_request'), pid = String(p.id);
    return { id: pid, number: Number(pid.slice(pid.lastIndexOf('#') + 1)), title: String(p.title ?? ''), state: String(p.state ?? ''), author: str(p.author), created: String(p.created), closed: str(p.closed), target: str(p.target_branch), workItems: ids(p.work_items), gone: str(r.gone) };
  });
  return { found: true, repo: id, candidates: [], name: str(row.name), host: str(row.host), from, to, commits: { total, items: commits }, authors: { total: people, top }, pullRequests: { total: prTotal, items: prs } };
}

/** The last run of one source, as an answer states it. `finished` is null when the source never ran (`mode` and `errors` are then null and 0). */
export interface SourceFreshness { source: string; finished: string | null; mode: string | null; errors: number }
/** The last run of each of `sources` (the names `ingest source` takes: `git`, `ado`, `github`, `azure`...), in the order given. */
export function lastRuns(db: Db, sources: readonly string[]): SourceFreshness[] {
  return sources.map((source) => {
    const r = db.get(`SELECT json FROM ${tableOf('source_run')} WHERE source = ? ORDER BY started DESC, id DESC LIMIT 1`, source) as { json: unknown } | undefined;
    if (!r) return { source, finished: null, mode: null, errors: 0 };
    const run = parseRow(r.json, 'source_run');
    return { source, finished: str(run.finished) ?? String(run.started), mode: str(run.mode), errors: Array.isArray(run.errors) ? run.errors.length : 0 };
  });
}
