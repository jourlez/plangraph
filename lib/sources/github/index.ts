// The GitHub pull request source (docs/INTEGRATIONS.md): the pull requests of the configured repositories as `pull_request` rows with `references` edges to the tracker keys they
// name (title, head branch, body: upper-case keys only, found by the same function the git source uses on commit messages), so a merged pull request that names a key is code
// evidence for the delivered layer. Read-only through an injected GET (lib/sources/github/api.ts); nothing here starts a process, reads a file or holds a secret.
// Two units per repository: its pull requests here, its environments and deployments in ./deployments.ts. For pull requests a watermark makes a load read only what was updated since (the list is newest-update first and paging stops at the first older one); the rate limit is
// read from the answer headers and a load stops cleanly, naming the reset time, when it is used up: it never waits and never retries.
import { validateRow } from '../../history/validate.ts';
import { oneLine, sanitizeText } from '../../sanitize.ts';
import { ticketKeys } from '../git/parse.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { GhError, nextPage, rateLimited, resetNote } from './api.ts';
import { loadDeployments } from './deployments.ts';
import type { GhGet, GhReply } from './api.ts';

const SYSTEM = 'github';
type J = Readonly<Record<string, unknown>>;
const isObj = (v: unknown): v is J => v !== null && typeof v === 'object' && !Array.isArray(v);
const obj = (v: unknown): J => (isObj(v) ? v : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const iso = (v: unknown): string | undefined => { if (typeof v !== 'string' || v === '') return undefined; const t = Date.parse(v); return Number.isNaN(t) ? undefined : new Date(t).toISOString(); };
function compact<T extends Record<string, unknown>>(o: T): T { const out: Record<string, unknown> = {}; for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) out[k] = v; return out as T; }

export interface GithubOptions {
  /** The `owner/name` of each repository to read. */
  repos: readonly string[];
  /** The read-only client of one repository (bound to its trust proof by the caller). */
  get: (repo: string) => GhGet;
  /** Read only pull requests updated at or after this instant, whatever the watermark says. */
  since?: string;
  watermark?: (unitId: string) => string | undefined;
  /** Ignore the watermarks. */
  full?: boolean;
  /** Overlap subtracted from the new watermark. Default one hour. */
  overlapMs?: number;
  /** The tracker the keys belong to (the work item id is `tracker:KEY`). Default jira. */
  tracker?: string;
  /** Only keys of these project prefixes count. Default: any upper-case key the git source would accept. */
  projects?: ReadonlySet<string>;
  maxPages?: number;
  descriptionChars?: number;
  /** Also read environments, deployments, their statuses and the workflow runs they name (a unit of its own per repository). */
  deployments?: boolean;
  /** The newest deployments of a repository that are read. Default 500. */
  maxDeployments?: number;
}
export interface GithubRun extends SourceRun { complete: boolean; mode: 'full' | 'delta'; watermark?: string }
export interface GithubSource extends Source { load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<GithubRun> }

const ZERO: PutResult = { added: 0, changed: 0, same: 0 };
const addPut = (a: PutResult, b: PutResult): PutResult => ({ added: a.added + b.added, changed: a.changed + b.changed, same: a.same + b.same });
const repoIdOf = (repo: string): string => `${SYSTEM}/${repo}`.toLowerCase();
const prIdOf = (repoId: string, n: number): string => `${repoId}#${n}`;
const draft = (kind: string, id: string, src: HistoryRowDraft['src'], fields: Record<string, unknown>): HistoryRowDraft => ({ v: 1, kind, id, src, ...compact(fields) });

interface Ev { kind: string; ref: string; weight: number }
export interface MapInput { repo: string; pr: J; person: SourceContext['person']; tracker: string; projects?: ReadonlySet<string> | undefined; descriptionChars: number }

/** The row of one pull request and its edges; undefined when the answer lacks a field a row needs. All text is untrusted: it is stripped of control characters and capped. */
export function mapPull({ repo, pr, person, tracker, projects, descriptionChars }: MapInput): { pr: HistoryRowDraft; edges: HistoryRowDraft[] } | undefined {
  const n = typeof pr.number === 'number' && Number.isSafeInteger(pr.number) && pr.number > 0 ? pr.number : undefined;
  const title = str(pr.title), created = iso(pr.created_at);
  if (n === undefined || title === undefined || created === undefined) return undefined;
  const repoId = repoIdOf(repo), id = prIdOf(repoId, n);
  const mergedAt = iso(pr.merged_at), merged = mergedAt !== undefined;
  const state = merged ? 'merged' : pr.state === 'closed' ? 'closed' : 'open';
  const branch = str(obj(pr.head).ref), target = str(obj(pr.base).ref), body = str(pr.body);
  const cleanTitle = sanitizeText(title, { max: 1000 }), cleanBody = body === undefined ? undefined : sanitizeText(body, { max: descriptionChars });
  const keep = (keys: string[]): string[] => (projects === undefined ? keys : keys.filter((k) => projects.has(k.slice(0, k.lastIndexOf('-')))));
  const found = new Map<string, Ev[]>();
  const add = (k: string, ev: Ev): void => { const wid = `${tracker}:${k}`, l = found.get(wid) ?? []; found.set(wid, l); if (!l.some((e) => e.kind === ev.kind)) l.push(ev); };
  for (const k of keep(ticketKeys(branch ?? '', {}, 50))) add(k, { kind: 'branch_name', ref: 'head branch', weight: 1 });
  for (const k of keep(ticketKeys(title, {}, 50))) add(k, { kind: 'name_match', ref: 'pull request title', weight: 1 });
  for (const k of keep(ticketKeys(body ?? '', {}, 50))) add(k, { kind: 'name_match', ref: 'pull request description', weight: 1 });
  const login = str(obj(pr.user).login), mergeSha = merged ? str(pr.merge_commit_sha) : undefined; // an unmerged pull request's merge_commit_sha is a test merge, not history
  const web = `https://github.com/${repo}/pull/${n}`, owner = repo.slice(0, repo.indexOf('/'));
  const x = compact({ 'github.is_draft': pr.draft === true ? true : undefined, 'github.updated': iso(pr.updated_at), 'github.merged': merged ? true : undefined });
  const row = draft('pull_request', id, { system: SYSTEM, tenant: owner, native_id: String(n), url: web }, {
    repo: repoId, title: cleanTitle, description: cleanBody, state, author: login === undefined ? undefined : person({ system: 'tracker', login }), created, closed: iso(pr.closed_at) ?? mergedAt,
    source_branch: branch === undefined ? undefined : sanitizeText(branch, { max: 250 }), target_branch: target === undefined ? undefined : sanitizeText(target, { max: 250 }),
    work_items: [...found.keys()].sort(), merge_commit: mergeSha, ...(Object.keys(x).length > 0 ? { x } : {}),
  });
  const edges: HistoryRowDraft[] = [];
  const edge = (to: string, evidence: Ev[], confidence: 'deterministic' | 'inferred'): void => { edges.push(draft('edge', `references|${id}|${to}`, { system: SYSTEM, tenant: owner, url: web }, { type: 'references', from: id, to, evidence, confidence, confidence_history: [] })); };
  for (const [wid, ev] of [...found.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) edge(wid, ev, 'inferred');
  if (mergeSha !== undefined) edge(`${repoId}@${mergeSha}`, [{ kind: 'pr_link', ref: 'merge commit of the pull request', weight: 1 }], 'deterministic');
  return { pr: row, edges };
}

function repoRow(repo: string): HistoryRowDraft {
  const owner = repo.slice(0, repo.indexOf('/')), name = repo.slice(repo.indexOf('/') + 1), url = `https://github.com/${repo}`;
  return draft('repo', repoIdOf(repo), { system: SYSTEM, tenant: owner, url }, { host: SYSTEM, org: owner, name, url });
}

type Stop = { kind: 'limit'; text: string } | { kind: 'access'; status: number } | { kind: 'error'; text: string };
export function githubSource(o: GithubOptions): GithubSource {
  const tracker = o.tracker ?? 'jira', descriptionChars = o.descriptionChars ?? 100_000, maxPages = o.maxPages ?? 100, overlap = o.overlapMs ?? 3_600_000;
  const accept = (kind: string, rows: readonly (HistoryRowDraft | undefined)[], excluded: string[]): HistoryRowDraft[] => {
    const out: HistoryRowDraft[] = [];
    for (const r of rows) {
      if (r === undefined) { excluded.push(`${kind}: an item without the fields a row needs`); continue; }
      const bad = validateRow(kind, r, { draft: true });
      if (bad === null) out.push(r); else excluded.push(`${kind} ${r.id}: ${bad}`);
    }
    return out;
  };

  async function loadRepo(unit: SourceUnit, repo: string, sink: HistorySink, ctx: SourceContext): Promise<GithubRun> {
    const now = ctx.now(), at = now.toISOString(), excluded: string[] = [], openItems: OpenItemDraft[] = [], errors: string[] = [], repoId = repoIdOf(repo);
    const stored = o.full === true ? undefined : o.watermark?.(unit.id);
    const bound = [stored, o.since].filter((s): s is string => s !== undefined).sort().pop();
    const mode: 'full' | 'delta' = stored === undefined ? 'full' : 'delta';
    const get = o.get(repo);
    const listed: J[] = [];
    let stop: Stop | undefined, path: string | undefined = `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100`, pages = 0, reachedBound = false;
    while (path !== undefined && stop === undefined && !reachedBound) {
      if (pages >= maxPages) { stop = { kind: 'error', text: `stopped after ${maxPages} pages; the older pull requests are not read` }; break; }
      let r: GhReply;
      try { r = await get(path); } catch (e) { stop = { kind: 'error', text: e instanceof GhError ? e.message : `the request failed: ${oneLine((e as Error)?.message, 160)}` }; break; }
      pages++;
      if (rateLimited(r)) { stop = { kind: 'limit', text: `GitHub rate limit used up while reading ${repo} (${resetNote(r)}); stopped, nothing was retried` }; break; }
      if (r.status === 401 || r.status === 403 || r.status === 404) { stop = { kind: 'access', status: r.status }; break; }
      if (r.status !== 200 || !Array.isArray(r.body)) { stop = { kind: 'error', text: `GitHub answered ${r.status} for the pull request list` }; break; }
      for (const item of r.body) {
        if (!isObj(item)) continue;
        const u = iso(item.updated_at);
        if (bound !== undefined && u !== undefined && u < bound) { reachedBound = true; break; } // newest update first: everything after is older
        listed.push(item);
      }
      const next = nextPage(r.headers.link, repo, 'pulls');
      if (next === null && !reachedBound) { stop = { kind: 'error', text: `the address of the next page of ${repo} was not understood; the older pull requests are not read` }; break; }
      if (next && r.headers['x-ratelimit-remaining'] === '0' && !reachedBound) { stop = { kind: 'limit', text: `GitHub rate limit used up after ${pages} page${pages === 1 ? '' : 's'} of ${repo} (${resetNote(r)}); stopped, the rest is read by the next run` }; break; }
      path = reachedBound || !next ? undefined : next;
    }
    let partial = false;
    if (stop?.kind === 'limit') { partial = true; errors.push(`${unit.id}: ${oneLine(stop.text, 280)}`); openItems.push({ class: 'limit', subject: repoId, text: oneLine(stop.text, 280) }); }
    else if (stop?.kind === 'access') { partial = true; openItems.push({ class: 'access', subject: repoId, text: `GitHub answered ${stop.status} for the pull requests of ${repo}; nothing was loaded.`, needs: 'A token with read access to pull requests of the repository' }); }
    else if (stop?.kind === 'error') { partial = true; errors.push(`${unit.id}: ${oneLine(stop.text, 280)}`); }

    const byNumber = new Map<number, J>();
    for (const p of listed) if (typeof p.number === 'number') byNumber.set(p.number, p);
    const prRows: (HistoryRowDraft | undefined)[] = [], edgeRows: HistoryRowDraft[] = [];
    for (const [, pr] of [...byNumber.entries()].sort((a, b) => a[0] - b[0])) {
      const m = mapPull({ repo, pr, person: ctx.person, tracker, projects: o.projects, descriptionChars });
      prRows.push(m?.pr);
      if (m !== undefined) edgeRows.push(...m.edges);
    }
    const rows = accept('pull_request', prRows, excluded), edges = accept('edge', edgeRows, excluded);
    const goodIds = new Set(rows.map((r) => r.id)), keepEdges = edges.filter((e) => goodIds.has(String(e.from)));
    const clean = !partial && excluded.length === 0;
    const whole = clean && mode === 'full' && o.since === undefined; // every pull request of the repository: only then may rows be marked gone
    let written = ZERO;
    const put = async (kind: string, list: HistoryRowDraft[], complete: boolean): Promise<void> => { if (list.length > 0 || complete) written = addPut(written, await sink.put(kind, list, { seen: at, source: SYSTEM, unit: unit.id, complete })); };
    if (stop?.kind !== 'access') await put('repo', accept('repo', [repoRow(repo)], excluded), false);
    await put('pull_request', rows, whole);
    await put('edge', keepEdges, whole);
    if (whole) {
      const reconcile = async (kind: string, prefix: string, keep: ReadonlySet<string>): Promise<void> => { const gone = (await sink.existingIds(kind, prefix, { system: SYSTEM })).filter((id) => !keep.has(id)); if (gone.length > 0) await sink.markGone(kind, gone, at); };
      await reconcile('pull_request', `${repoId}#`, goodIds);
      await reconcile('edge', `references|${repoId}#`, new Set(keepEdges.map((e) => e.id)));
    }
    return { source: SYSTEM, unit: unit.id, fetched: rows.length, written, ...(whole ? { expected: byNumber.size } : {}), excluded, openItems, errors, complete: clean, mode, ...(clean ? { watermark: new Date(now.getTime() - overlap).toISOString() } : {}) };
  }

  return {
    id: 'github',
    kinds: Object.freeze(['repo', 'pull_request', 'edge', 'resource', 'deployment', 'pipeline', 'pipeline_run']),
    async plan(): Promise<SourceUnit[]> { const repos = [...new Set(o.repos)].sort(), dep = o.deployments === true ? repos.map((r) => ({ id: `deployments:${r}`, label: `${r} deployments` })) : []; return [...dep, ...repos.map((r) => ({ id: `prs:${r}`, label: `${r} pull requests` }))]; },
    async load(unit, sink, ctx): Promise<GithubRun> {
      const dep = o.deployments === true && unit.id.startsWith('deployments:'), repo = dep ? unit.id.slice('deployments:'.length) : unit.id.startsWith('prs:') ? unit.id.slice(4) : '';
      if (repo === '' || !o.repos.includes(repo)) return { source: SYSTEM, unit: unit.id, fetched: 0, written: ZERO, excluded: [], openItems: [], errors: [`${oneLine(unit.id, 100)}: not a unit of this source`], complete: false, mode: 'full' };
      return dep ? loadDeployments(unit, repo, sink, ctx, { get: o.get(repo), full: o.full === true, max: o.maxDeployments ?? 500, repoRow: repoRow(repo) }) : loadRepo(unit, repo, sink, ctx);
    },
  };
}
