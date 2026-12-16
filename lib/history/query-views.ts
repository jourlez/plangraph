// The views: one ticket with everything linked to it, one repo with its pipelines, pins and deployments, the evidence that a repo is deployed as an app,
// a filtered list of one kind, and the coverage summary. All read-only, all bounded; links come from the edge table and from fields that name a repo.
import { COMMIT_ID, HARD, PR_ID, QueryError, clamp, columnsOf, edgesAt, nodeInfo, parseRow, q, rowOf, tableOf } from './query-core.ts';
import type { Db, EdgeInfo, NodeInfo } from './query-core.ts';
import type { Row } from './kinds.ts';
import { KIND_NAMES } from './kinds.ts';

const CHUNK = 100;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** `ACME-12` before `ACME-3`'s successor: project name, then the number as a number. */
const keyCmp = (a: string, b: string): number => { const x = /^(.*?)(\d+)$/.exec(a), y = /^(.*?)(\d+)$/.exec(b); return x && y ? cmp(x[1] ?? '', y[1] ?? '') || Number(x[2]) - Number(y[2]) : cmp(a, b); };
const keyOf = (id: string): string => id.slice(id.indexOf(':') + 1);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** The rows of `kind` with these ids, read in chunks: id -> parsed row. */
function rowsById(db: Db, kind: string, ids: readonly string[]): Map<string, Row> {
  const out = new Map<string, Row>(), t = tableOf(kind), uniq = [...new Set(ids)];
  for (let i = 0; i < uniq.length; i += CHUNK) {
    const part = uniq.slice(i, i + CHUNK);
    for (const r of db.all(`SELECT id, json FROM ${t} WHERE id IN (${part.map(() => '?').join(',')})`, ...part) as Array<{ id: string; json: unknown }>) out.set(r.id, parseRow(r.json, kind));
  }
  return out;
}
const repoName = (db: Db, ids: readonly string[]): Map<string, { name: string; state: string }> => {
  const m = new Map<string, { name: string; state: string }>();
  for (const [id, r] of rowsById(db, 'repo', ids)) m.set(id, { name: String(r.name), state: r.disabled === true ? 'retired' : 'live' });
  return m;
};

// ---------------------------------------------------------------------------------------------------------------- ticket
/** @public */
export interface TicketCommit { id: string; repo: string; repoName: string | null; sha: string; date: string | null; subject: string | null; confidence: EdgeInfo['confidence'] }
/** @public */
export interface TicketPr { id: string; repo: string; repoName: string | null; number: number; state: string | null; title: string | null; confidence: EdgeInfo['confidence'] }
/** @public */
export interface TicketDoc { id: string; repo: string; repoName: string | null; path: string; doc_kind: string | null; title: string | null; confidence: EdgeInfo['confidence'] }
export interface Ticket {
  key: string;
  found: boolean;
  /** the id of the ticket answered (the requested key can be an old key of a moved ticket: then `movedFrom` holds it) */
  id: string | null;
  movedFrom: string | null;
  /** other tickets that have the same key in another tracker */
  alsoIds: string[];
  item: Row | null;
  detail: Row | null;
  linkedTickets: Array<{ key: string; id: string; type: string; direction: string; summary: string | null; status: string | null }>;
  pullRequests: TicketPr[];
  commits: { total: number; byRepo: Record<string, number>; recent: TicketCommit[] };
  repos: Array<{ id: string; name: string; state: string }>;
  pipelines: Array<{ id: string; name: string; repo: string }>;
  resources: Array<{ id: string; name: string; env: string | null; repo: string; confidence: EdgeInfo['confidence'] }>;
  docs: TicketDoc[];
  decisions: Array<{ id: string; text: string; status: string }>;
  sprints: NodeInfo[];
  /** true when a bound cut a list short: more than 1,000 edges end at the ticket, or more than 1,000 commits reference it */
  truncated: boolean;
}
const TICKET_EDGES = 1000;

export function ticket(db: Db, keyOrId: string, opts: { recent?: number } = {}): Ticket {
  const recentMax = clamp(opts.recent, 10, HARD.limit, 'recent');
  const empty = (key: string): Ticket => ({ key, found: false, id: null, movedFrom: null, alsoIds: [], item: null, detail: null, linkedTickets: [], pullRequests: [], commits: { total: 0, byRepo: {}, recent: [] }, repos: [], pipelines: [], resources: [], docs: [], decisions: [], sprints: [], truncated: false });
  const isId = keyOrId.includes(':');
  const find = (k: string): string[] => (db.all(isId ? `SELECT id FROM ${tableOf('work_item')} WHERE id = ? ORDER BY id` : `SELECT id FROM ${tableOf('work_item')} WHERE "key" = ? ORDER BY id`, k) as Array<{ id: string }>).map((r) => r.id);
  let ids = find(keyOrId);
  if (ids.length === 0 && !isId) ids = find(keyOrId.toUpperCase());
  let movedFrom: string | null = null;
  if (ids.length === 0) { // a key the tracker moved: the new ticket has a supersedes edge to the old one
    const old = (db.all(`SELECT json FROM ${tableOf('edge')} WHERE type = 'supersedes' AND "to" LIKE ? ESCAPE '\\' ORDER BY id LIMIT 2`, `%:${(isId ? keyOf(keyOrId) : keyOrId).replace(/[\\%_]/g, (c) => `\\${c}`)}`) as Array<{ json: unknown }>).map((r) => parseRow(r.json, 'edge'));
    const e = old[0];
    if (e) { ids = [String(e.from)]; movedFrom = keyOrId; }
  }
  const id = ids[0];
  if (id === undefined) return empty(keyOrId);
  const item = rowOf(db, 'work_item', id);
  if (!item) return empty(keyOrId);
  const detail = rowOf(db, 'work_item_detail', id);
  const incoming = edgesAt(db, 'to', id, undefined, TICKET_EDGES + 1);
  let truncated = incoming.length > TICKET_EDGES;
  const confidence = new Map<string, EdgeInfo['confidence']>();
  const commitIds: string[] = [], prIds: string[] = [], docIds: string[] = [];
  for (const e of incoming.slice(0, TICKET_EDGES)) {
    if (e.type === 'references' && COMMIT_ID.test(e.from)) commitIds.push(e.from);
    else if (e.type === 'references' && PR_ID.test(e.from)) prIds.push(e.from);
    else if (e.type === 'documents') docIds.push(e.from);
    else continue;
    confidence.set(e.from, e.confidence);
  }
  // commits: counted per repo from the ids alone, the most recent few read
  const uniqCommits = [...new Set(commitIds)].sort(cmp), byRepoId: Record<string, number> = {};
  for (const c of uniqCommits) { const r = COMMIT_ID.exec(c)?.[1] as string; byRepoId[r] = (byRepoId[r] ?? 0) + 1; }
  const commitRows: Array<{ id: string; repo: string; sha: string; date: string | null; subject: string | null }> = [];
  for (let i = 0; i < uniqCommits.length; i += CHUNK) {
    const part = uniqCommits.slice(i, i + CHUNK);
    for (const r of db.all(`SELECT id, repo, sha, date, json_extract(json,'$.subject') AS subject FROM ${tableOf('commit_ref')} WHERE id IN (${part.map(() => '?').join(',')})`, ...part) as Array<{ id: string; repo: string; sha: string; date: unknown; subject: unknown }>) commitRows.push({ id: r.id, repo: r.repo, sha: r.sha, date: str(r.date), subject: str(r.subject) });
  }
  commitRows.sort((a, b) => cmp(b.date ?? '', a.date ?? '') || cmp(a.id, b.id));
  // pull requests and documents
  const prs = rowsById(db, 'pull_request', prIds), docs = rowsById(db, 'doc', docIds);
  const repoIds = [...new Set([...Object.keys(byRepoId), ...[...prs.values()].map((p) => String(p.repo)), ...[...docs.values()].map((d) => String(d.repo))])].sort();
  const names = repoName(db, repoIds);
  const nameOf = (r: string): string | null => names.get(r)?.name ?? null;
  const byRepo: Record<string, number> = {};
  for (const [r, n] of Object.entries(byRepoId).sort((a, b) => cmp(nameOf(a[0]) ?? a[0], nameOf(b[0]) ?? b[0]))) byRepo[nameOf(r) ?? r] = n;
  // repos of the ticket: where its commits and pull requests are; pipelines and deployed resources of those repos
  const ticketRepos = [...new Set([...Object.keys(byRepoId), ...[...prs.values()].map((p) => String(p.repo))])].sort();
  const pipelines: Ticket['pipelines'] = [], resources: Ticket['resources'] = [];
  for (const r of ticketRepos) {
    for (const p of db.all(`SELECT id, name FROM ${tableOf('pipeline')} WHERE repo = ? ORDER BY id`, r) as Array<{ id: string; name: string }>) pipelines.push({ id: p.id, name: p.name, repo: r });
    for (const e of edgesAt(db, 'from', r, ['deployed_as'], 200)) { const n = nodeInfo(db, e.to), row = rowOf(db, 'resource', e.to); resources.push({ id: e.to, name: n.label ?? e.to, env: str(row?.env), repo: r, confidence: e.confidence }); }
  }
  const linked = ((item.links ?? []) as Array<{ type: string; direction: string; to: string }>).map((l) => { const n = nodeInfo(db, l.to); return { key: keyOf(l.to), id: l.to, type: l.type, direction: l.direction, summary: n.label, status: n.state }; }).sort((a, b) => keyCmp(a.key, b.key) || cmp(a.type, b.type));
  const decisions = (db.all(`SELECT id, json FROM ${tableOf('decision')} WHERE instr(json, ?) > 0 ORDER BY id LIMIT 50`, JSON.stringify(id)) as Array<{ id: string; json: unknown }>).map((r) => { const d = parseRow(r.json, 'decision'); return { id: r.id, text: String(d.text), status: String(d.status) }; });
  if (uniqCommits.length > TICKET_EDGES) truncated = true;
  return {
    key: String(item.key), found: true, id, movedFrom, alsoIds: ids.slice(1), item, detail, linkedTickets: linked,
    pullRequests: [...prs.entries()].map(([pid, p]) => ({ id: pid, repo: String(p.repo), repoName: nameOf(String(p.repo)), number: Number(PR_ID.exec(pid)?.[2]), state: str(p.state), title: str(p.title), confidence: confidence.get(pid) ?? 'declared' })).sort((a, b) => cmp(a.repoName ?? a.repo, b.repoName ?? b.repo) || a.number - b.number),
    commits: { total: uniqCommits.length, byRepo, recent: commitRows.slice(0, recentMax).map((c) => ({ ...c, repoName: nameOf(c.repo), confidence: confidence.get(c.id) ?? 'declared' })) },
    repos: ticketRepos.map((r) => ({ id: r, name: nameOf(r) ?? r, state: names.get(r)?.state ?? 'unknown' })).sort((a, b) => cmp(a.name, b.name)),
    pipelines, resources: resources.sort((a, b) => cmp(a.id, b.id)),
    docs: [...docs.entries()].map(([did, d]) => ({ id: did, repo: String(d.repo), repoName: nameOf(String(d.repo)), path: String(d.path), doc_kind: str(d.doc_kind), title: str(d.title), confidence: confidence.get(did) ?? 'declared' })).sort((a, b) => cmp(a.repoName ?? a.repo, b.repoName ?? b.repo) || cmp(a.path, b.path)),
    decisions, sprints: ((item.sprints ?? []) as string[]).map((s) => nodeInfo(db, s)).sort((a, b) => cmp(a.id, b.id)), truncated,
  };
}

// ---------------------------------------------------------------------------------------------------------------- repo
export interface RepoView {
  found: boolean;
  id: string | null;
  /** more than one repo has the requested name: their ids */
  candidates: string[];
  name: string | null;
  state: 'live' | 'retired' | null;
  /** the repo row without its README text (its length is `readmeChars`) and with the ten biggest contributors */
  row: Row | null;
  readmeChars: number;
  packages: Array<{ ecosystem: string; name: string; spec: string | null; scope: string | null; file: string | null }>;
  pins: Array<{ package: string; edge: EdgeInfo }>;
  owners: Array<{ person: string; pattern: string | null; edge: EdgeInfo }>;
  docs: Array<{ id: string; path: string; doc_kind: string | null; title: string | null }>;
  pipelines: Array<{ id: string; name: string; yaml_path: string | null; runs: unknown; deploys_to: string[]; lastRun: { id: unknown; result: unknown; finished: unknown } | null }>;
  pullRequests: { total: number; byState: Record<string, number> };
  commits: { total: number; first: string | null; last: string | null; recent: Array<{ id: string; date: string | null; author: string | null; subject: string | null }> };
  deployments: Array<{ resource: NodeInfo; env: string | null; edge: EdgeInfo }>;
  /** the tickets most referenced by this repo's commits: key, id, number of commits */
  tickets: Array<{ id: string; key: string; commits: number; summary: string | null }>;
}

export function repoView(db: Db, idOrName: string, opts: { recent?: number; tickets?: number } = {}): RepoView {
  const recentMax = clamp(opts.recent, 10, HARD.limit, 'recent'), ticketsMax = clamp(opts.tickets, 20, HARD.limit, 'tickets');
  const none = (candidates: string[] = []): RepoView => ({ found: false, id: null, candidates, name: null, state: null, row: null, readmeChars: 0, packages: [], pins: [], owners: [], docs: [], pipelines: [], pullRequests: { total: 0, byState: {} }, commits: { total: 0, first: null, last: null, recent: [] }, deployments: [], tickets: [] });
  let row = rowOf(db, 'repo', idOrName);
  if (!row) {
    const named = db.all(`SELECT id FROM ${tableOf('repo')} WHERE name = ? ORDER BY id LIMIT 6`, idOrName) as Array<{ id: string }>;
    if (named.length > 1) return none(named.map((r) => r.id));
    row = named[0] ? rowOf(db, 'repo', named[0].id) : null;
  }
  if (!row) return none();
  const id = String(row.id), { readme_text: readme, contributors, ...rest } = row as Row & { readme_text?: unknown; contributors?: unknown };
  const t = (kind: string): string => tableOf(kind);
  const pr = db.all(`SELECT state, COUNT(*) AS n FROM ${t('pull_request')} WHERE repo = ? GROUP BY state ORDER BY state`, id) as Array<{ state: string; n: number }>;
  const c = db.get(`SELECT COUNT(*) AS n, MIN(date) AS first, MAX(date) AS last FROM ${t('commit_ref')} WHERE repo = ?`, id) as { n: number; first: unknown; last: unknown };
  const recent = db.all(`SELECT id, date, author, json_extract(json,'$.subject') AS subject FROM ${t('commit_ref')} WHERE repo = ? ORDER BY date DESC, id LIMIT ?`, id, recentMax) as Array<{ id: string; date: unknown; author: unknown; subject: unknown }>;
  const tickets = db.all(`SELECT e."to" AS id, COUNT(*) AS n FROM ${t('commit_ref')} c JOIN ${t('edge')} e ON e."from" = c.id AND e.type = 'references' WHERE c.repo = ? AND e."to" NOT LIKE '%@%' GROUP BY e."to" ORDER BY n DESC, e."to" LIMIT ?`, id, ticketsMax) as Array<{ id: string; n: number }>;
  const patterns = new Map<string, string>(); // owner person -> the first CODEOWNERS pattern the edge cites
  const owners = edgesAt(db, 'to', id, ['owns'], 200).map((e) => ({ person: e.from, pattern: e.evidence[0]?.ref?.replace(/^CODEOWNERS:/, '') ?? null, edge: e }));
  for (const o of owners) if (o.pattern !== null && !patterns.has(o.person)) patterns.set(o.person, o.pattern);
  return {
    found: true, id, candidates: [], name: String(row.name), state: row.disabled === true ? 'retired' : 'live', row: { ...rest, contributors: ((contributors ?? []) as unknown[]).slice(0, 10) } as Row, readmeChars: typeof readme === 'string' ? readme.length : 0,
    packages: ((row.packages ?? []) as Array<Record<string, unknown>>).map((p) => ({ ecosystem: String(p.ecosystem), name: String(p.name), spec: str(p.spec), scope: str(p.scope), file: str(p.file) })),
    pins: edgesAt(db, 'from', id, ['pins'], 500).map((e) => ({ package: e.to, edge: e })),
    owners,
    docs: (db.all(`SELECT id, path, doc_kind, title FROM ${t('doc')} WHERE repo = ? ORDER BY path`, id) as Array<{ id: string; path: string; doc_kind: unknown; title: unknown }>).map((d) => ({ id: d.id, path: d.path, doc_kind: str(d.doc_kind), title: str(d.title) })),
    pipelines: (db.all(`SELECT json FROM ${t('pipeline')} WHERE repo = ? ORDER BY id`, id) as Array<{ json: unknown }>).map((r) => {
      const p = parseRow(r.json, 'pipeline'), last = ((p.recent_runs ?? []) as Array<Record<string, unknown>>)[0];
      return { id: String(p.id), name: String(p.name), yaml_path: str(p.yaml_path), runs: p.runs ?? null, deploys_to: (p.deploys_to ?? []) as string[], lastRun: last ? { id: last.id, result: last.result, finished: last.finished } : null };
    }),
    pullRequests: { total: pr.reduce((a, r) => a + r.n, 0), byState: Object.fromEntries(pr.map((r) => [r.state, r.n])) },
    commits: { total: c.n, first: str(c.first), last: str(c.last), recent: recent.map((r) => ({ id: r.id, date: str(r.date), author: str(r.author), subject: str(r.subject) })) },
    deployments: edgesAt(db, 'from', id, ['deployed_as'], 200).map((e) => ({ resource: nodeInfo(db, e.to), env: str(rowOf(db, 'resource', e.to)?.env), edge: e })),
    tickets: tickets.map((r) => ({ id: r.id, key: keyOf(r.id), commits: r.n, summary: nodeInfo(db, r.id).label })),
  };
}

// ---------------------------------------------------------------------------------------------------------------- deployment
/** @public */
export type EvidenceClass = 'declared' | 'observed' | 'inferred';
/** @public */
export interface DeploymentEvidence { kind: string; class: EvidenceClass; source: string; detail: string }
export interface Deployment {
  repo: string;
  app: string;
  /** false when the repo or the app is not in the index: nothing can be said */
  known: boolean;
  /** `confirmed` (declared and observed), `declared`, `inferred` (only a shared name), `none` */
  confidence: 'confirmed' | 'declared' | 'inferred' | 'none';
  deployed: boolean;
  evidence: DeploymentEvidence[];
}
const ENV_WORDS = new Set(['prod', 'production', 'qa', 'dev', 'test', 'uat', 'stg', 'stage', 'staging', 'nonprod', 'preprod']);
const tokens = (name: string): Set<string> => new Set(name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !ENV_WORDS.has(w)));
/** Names that share a stem: the words of the shorter name (environment words left out) are all in the longer. */
const shareStem = (a: string, b: string): boolean => { const x = tokens(a), y = tokens(b); if (x.size === 0 || y.size === 0) return false; const [s, l] = x.size <= y.size ? [x, y] : [y, x]; return [...s].every((w) => l.has(w)); };

/** Is `repo` (id or name) deployed as `app` (a resource id or name)? The evidence by class: declared (an edge from a tag or source control, a pipeline file that names the app), observed (a successful run of that pipeline), inferred (a shared name stem only). */
export function deployment(db: Db, repo: string, app: string): Deployment {
  const r = repoView(db, repo, { recent: 0, tickets: 0 });
  const res = rowOf(db, 'resource', app) ? [rowOf(db, 'resource', app) as Row] : (db.all(`SELECT json FROM ${tableOf('resource')} WHERE name = ? ORDER BY id LIMIT 10`, app) as Array<{ json: unknown }>).map((x) => parseRow(x.json, 'resource'));
  const base: Deployment = { repo, app, known: r.found && res.length > 0, confidence: 'none', deployed: false, evidence: [] };
  if (!base.known || !r.id) return base;
  const evidence: DeploymentEvidence[] = [], ids = new Set(res.map((x) => String(x.id))), names = new Set(res.map((x) => String(x.name)));
  for (const e of edgesAt(db, 'from', r.id, ['deployed_as'], 200)) if (ids.has(e.to)) for (const ev of e.evidence) evidence.push({ kind: ev.kind, class: 'declared', source: e.id, detail: `${ev.kind} ${ev.ref ?? ''}`.trim() });
  for (const p of r.pipelines) {
    const full = rowOf(db, 'pipeline', p.id), named = [...String(full?.definition ?? '').matchAll(/appName:\s*(\S+)/g)].some((m) => names.has(m[1] as string)), listed = p.deploys_to.some((d) => ids.has(d));
    if (!named && !listed) continue;
    evidence.push({ kind: 'pipeline-definition', class: 'declared', source: `${r.name}:${p.yaml_path ?? p.name}`, detail: named ? `appName: ${[...names][0]}` : `deploys_to ${p.deploys_to.join(', ')}` });
    const ok = ((full?.recent_runs ?? []) as Array<Record<string, unknown>>).filter((x) => x.result === 'succeeded').sort((a, b) => cmp(String(a.finished), String(b.finished))).at(-1);
    if (ok) evidence.push({ kind: 'pipeline-run', class: 'observed', source: `${p.name} run ${String(ok.id)}`, detail: `succeeded ${String(ok.finished)}` });
  }
  if ([...names].some((n) => shareStem(r.name ?? '', n))) evidence.push({ kind: 'name-match', class: 'inferred', source: `${r.name} ~ ${[...names][0]}`, detail: 'names share a stem' });
  const has = (c: EvidenceClass): boolean => evidence.some((e) => e.class === c);
  const confidence = has('declared') && has('observed') ? 'confirmed' : has('declared') ? 'declared' : has('inferred') ? 'inferred' : 'none';
  return { ...base, confidence, deployed: confidence === 'confirmed' || confidence === 'declared', evidence };
}

// ---------------------------------------------------------------------------------------------------------------- select
export interface SelectOptions { limit?: number; /** include rows marked gone (default false) */ includeGone?: boolean; /** a column to order by (default id) */ orderBy?: string }
/** The rows of one kind whose index columns equal the given values (`null` matches an absent value), ordered, at most `limit`. Columns are the registry's index columns plus id, shard, gone and seen. */
export function select(db: Db, kind: string, where: Readonly<Record<string, string | number | boolean | null>> = {}, opts: SelectOptions = {}): Row[] {
  const cols = columnsOf(kind), limit = Math.max(1, clamp(opts.limit, 100, HARD.limit, 'limit')), order = opts.orderBy ?? 'id';
  if (!cols.has(order)) throw new QueryError(`cannot order ${kind} by "${order}" (columns: ${[...cols].sort().join(', ')})`);
  const conds: string[] = [], params: unknown[] = [];
  for (const [c, v] of Object.entries(where).sort((a, b) => cmp(a[0], b[0]))) {
    if (!cols.has(c)) throw new QueryError(`${kind} has no index column "${c}" (columns: ${[...cols].sort().join(', ')})`);
    if (v === null) conds.push(`${q(c)} IS NULL`); else { conds.push(`${q(c)} = ?`); params.push(typeof v === 'boolean' ? (v ? 1 : 0) : v); }
  }
  if (!opts.includeGone && !('gone' in where)) conds.push('gone IS NULL');
  return (db.all(`SELECT json FROM ${tableOf(kind)}${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''} ORDER BY ${q(order)}, id LIMIT ?`, ...params, limit) as Array<{ json: unknown }>).map((r) => parseRow(r.json, kind));
}

// ---------------------------------------------------------------------------------------------------------------- coverage
export interface Coverage {
  kinds: Array<{ kind: string; rows: number; gone: number }>;
  edges: { total: number; byType: Record<string, number>; byConfidence: Record<string, number> };
  accounts: { total: number; unreadable: Array<{ id: string; name: string; reason: string | null }> };
  directories: { total: number; unreadable: Array<{ id: string; name: string; reason: string | null }> };
  repos: { total: number; retired: number };
  /** the last run of each source: when, how, what it counted, whether its own count reconciled */
  sources: Array<{ source: string; started: string; finished: string | null; mode: string; counts: unknown; reconciled: boolean | null; errors: number }>;
  /** open items by class that are still open */
  openItems: Record<string, number>;
}
/** What the index holds and what it could not read: rows per kind, edges by type and confidence, unreadable accounts and directories, the last run of each source, the open items. */
export function coverage(db: Db): Coverage {
  const n = (sql: string): number => (db.get(sql) as { n: number }).n;
  const kinds = KIND_NAMES.map((k) => ({ kind: k, rows: n(`SELECT COUNT(*) AS n FROM ${tableOf(k)}`), gone: n(`SELECT COUNT(*) AS n FROM ${tableOf(k)} WHERE gone IS NOT NULL`) }));
  const group = (col: string): Record<string, number> => Object.fromEntries((db.all(`SELECT ${q(col)} AS k, COUNT(*) AS n FROM ${tableOf('edge')} WHERE gone IS NULL GROUP BY ${q(col)} ORDER BY ${q(col)}`) as Array<{ k: string; n: number }>).map((r) => [r.k, r.n]));
  const unreadable = (kind: string): Array<{ id: string; name: string; reason: string | null }> => (db.all(`SELECT json FROM ${tableOf(kind)} WHERE json_extract(json,'$.readable') = 0 AND gone IS NULL ORDER BY id`) as Array<{ json: unknown }>).map((r) => { const x = parseRow(r.json, kind); return { id: String(x.id), name: String(x.name), reason: str(x.reason) }; });
  const runs = (db.all(`SELECT DISTINCT source FROM ${tableOf('source_run')} ORDER BY source`) as Array<{ source: string }>).map((s) => {
    const r = parseRow((db.get(`SELECT json FROM ${tableOf('source_run')} WHERE source = ? ORDER BY started DESC, id DESC LIMIT 1`, s.source) as { json: unknown }).json, 'source_run');
    const rec = r.reconcile as { ok?: boolean } | undefined;
    return { source: s.source, started: String(r.started), finished: str(r.finished), mode: String(r.mode), counts: r.counts ?? null, reconciled: typeof rec?.ok === 'boolean' ? rec.ok : null, errors: ((r.errors ?? []) as unknown[]).length };
  });
  const open = Object.fromEntries((db.all(`SELECT class AS k, COUNT(*) AS n FROM ${tableOf('open_item')} WHERE status = 'open' AND gone IS NULL GROUP BY class ORDER BY class`) as Array<{ k: string; n: number }>).map((r) => [r.k, r.n]));
  return {
    kinds, edges: { total: n(`SELECT COUNT(*) AS n FROM ${tableOf('edge')} WHERE gone IS NULL`), byType: group('type'), byConfidence: group('confidence') },
    accounts: { total: n(`SELECT COUNT(*) AS n FROM ${tableOf('account')}`), unreadable: unreadable('account') }, directories: { total: n(`SELECT COUNT(*) AS n FROM ${tableOf('directory')}`), unreadable: unreadable('directory') },
    repos: { total: n(`SELECT COUNT(*) AS n FROM ${tableOf('repo')}`), retired: n(`SELECT COUNT(*) AS n FROM ${tableOf('repo')} WHERE disabled = 1`) }, sources: runs, openItems: open,
  };
}
