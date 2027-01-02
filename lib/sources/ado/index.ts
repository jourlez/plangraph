// The Azure DevOps source (docs/sources/ADO.md): projects, repositories (with branch policies), pipelines (with 30 and 90 day run summaries
// aggregated from builds), one row per finished build of those 90 days, and pull requests (with threads, commits and work item links), as drafts of the history kinds. Read-only, through an
// injected client; nothing here starts a process, reads a file or holds a secret. Units: one per project and one per repository for pull requests.
// A plan that is told which units will load (`only`) asks for those alone: one request per project named, never the list of every project.
import { limiter, pool } from '../../pool.ts';
import { AzError } from '../../fetch/az.ts';
import { validateRow } from '../../history/validate.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { makeAdoApi } from './api.ts';
import { pullRequestCuts } from './cuts.ts';
import { redactText, RUN } from '../../secrets/redact.ts';
import type { AdoApi } from './api.ts';
import { DEFAULT_CAPS, DEFAULT_KEYS, SYSTEM, aggregateRuns, mapPipeline, mapProject, mapPullRequest, mapRepo, mapRun, obj, pipelineIdOf, policiesFor, prIdOf, projectIdOf, repoIdOf, str } from './map.ts';
import type { Caps, J, KeyRules, RunStats } from './map.ts';

export { DEFAULT_CAPS, DEFAULT_KEYS };
export type { Caps, KeyRules };

export interface AdoOptions {
  org: string;
  /** The read-only client: `azRunner(proof, deps).get` for a trusted `ado:ORG` target, or a fake in tests. */
  get: Parameters<typeof makeAdoApi>[1];
  /** Load only these projects (names). Default: every project the login can list. */
  projects?: readonly string[];
  apiVersion?: string;
  /** The watermark stored by the last complete load of a unit (an ISO time), if any. A pull request unit with a watermark loads open pull requests and those closed since. */
  watermark?: (unitId: string) => string | undefined;
  /** Ignore the watermarks: read every pull request. */
  full?: boolean;
  /** Overlap subtracted from the new watermark so a pull request closed while a load runs is never missed. Default one hour. */
  overlapMs?: number;
  keys?: KeyRules;
  caps?: Partial<Caps>;
  /** Pages of builds read per project (1000 builds a page). Default 100. */
  maxBuildPages?: number;
  /** Repositories read at the same time (default 4). */
  unitConcurrency?: number;
  /** Requests in flight at the same time, over all repositories (default 12), so parallel reads do not run into the organization's rate limit. */
  maxInFlight?: number;
  /** Pull requests read at the same time (default 6): their threads, commits and links are by far the most requests of a run. */
  prConcurrency?: number;
  /** Read the branch statistics of every repository (one request each). Default true. */
  branchStats?: boolean;
  /** Read the YAML text of every pipeline definition (one request each). Default true. */
  definitions?: boolean;
}

/** A source run plus what the caller stores for the next load. `complete` is true when every request of the unit succeeded: only then may rows be marked gone. */
export interface AdoRun extends SourceRun { complete: boolean; mode: 'full' | 'delta'; watermark?: string }
/** The items without the repeats of an id (the first of each stays); an item without an id is kept. */
function oncePerId(items: readonly J[]): J[] {
  const seen = new Set<unknown>();
  return items.filter((i) => i.id === undefined || (!seen.has(i.id) && seen.add(i.id) !== undefined));
}

export interface AdoSource extends Source { load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<AdoRun> }

const ZERO: PutResult = { added: 0, changed: 0, same: 0 };
const addPut = (a: PutResult, b: PutResult): PutResult => ({ added: a.added + b.added, changed: a.changed + b.changed, same: a.same + b.same, trimmed: (a.trimmed ?? 0) + (b.trimmed ?? 0) });
const DAY = 86_400_000;
const NO_RUNS: RunStats = { windows: [{ window_days: 30, total: 0, succeeded: 0, failed: 0 }, { window_days: 90, total: 0, succeeded: 0, failed: 0 }], recent: [] };

const failText = (e: unknown): string => `${e instanceof AzError ? `${e.code}${e.status !== undefined ? ` ${e.status}` : ''}` : 'unexpected error'}: ${(e as Error)?.message ?? ''}`;

type Reposet = { ok: true; repos: J[] } | { ok: false; err: unknown };

export function adoSource(o: AdoOptions): AdoSource {
  const inFlight = limiter(o.maxInFlight ?? 12);
  const api: AdoApi = makeAdoApi(o.org, ((...args) => inFlight(() => o.get(...args))) as AdoOptions['get'], o.apiVersion);
  const org = o.org, caps: Caps = { ...DEFAULT_CAPS, ...(o.caps ?? {}) }, keys = o.keys ?? DEFAULT_KEYS;
  const denied = new Map<string, { status: number | undefined; what: string }>();
  let repoMemo = new Map<string, Promise<Reposet>>();
  const reposOf = (project: string): Promise<Reposet> => {
    let p = repoMemo.get(project);
    if (p === undefined) { p = api.repositories(project).then((repos): Reposet => ({ ok: true, repos }), (err: unknown): Reposet => ({ ok: false, err })); repoMemo.set(project, p); }
    return p;
  };
  const isAccess = (e: unknown): e is AzError => e instanceof AzError && (e.code === 'auth' || e.code === 'forbidden');

  /** Collects what went wrong in one load, so a failing endpoint never crashes the load and never lets rows be marked gone. */
  function tracker(unitId: string) {
    const openItems: OpenItemDraft[] = [], errors: string[] = [], seen = new Set<string>();
    const st = { partial: false, truncated: false };
    return {
      openItems, errors, st,
      /** Run `fn`; on an access error record an open item (once per subject and need), on a missing item (404) record a note only when `soft`, on anything else record an error. */
      async guard<T>(subject: string, what: string, needs: string, fn: () => Promise<T>, soft = false): Promise<T | undefined> {
        try { return await fn(); } catch (e) {
          if (isAccess(e)) {
            st.partial = true;
            if (!seen.has(`${subject}|${needs}`)) { seen.add(`${subject}|${needs}`); openItems.push({ class: 'access', subject, text: `Azure DevOps ${what} for ${subject} answered ${e.status ?? e.code}; the rows that need it are left out.`, needs }); }
          } else if (e instanceof AzError && e.code === 'too_large') {
            st.truncated = true; // it will be as large next time: said once, never counted as a failure, and nothing is marked gone on it
            openItems.push({ class: 'limit', subject, text: `Azure DevOps ${what} for ${subject} is larger than the answer size that is read; the rows that need it are left out.`, needs });
          } else if (e instanceof AzError && e.code === 'not_found' && soft) { /* a disabled repository answers 404: expected */ } else {
            st.partial = true;
            errors.push(`${unitId}: ${what}: ${failText(e)}`.slice(0, 300));
          }
          return undefined;
        }
      },
    };
  }

  /** A draft that fails the history validators is left out and named in `excluded`; it never reaches the sink. */
  function accept(kind: string, rows: readonly (HistoryRowDraft | undefined)[], excluded: string[]): HistoryRowDraft[] {
    const out: HistoryRowDraft[] = [];
    for (const r of rows) {
      if (r === undefined) { excluded.push(`${kind}: an item without the fields a row needs`); continue; }
      const bad = validateRow(kind, r, { draft: true });
      if (bad === null) out.push(r); else excluded.push(`${kind} ${r.id}: ${bad}`);
    }
    return out;
  }

  async function reconcileGone(sink: HistorySink, kind: string, prefix: string, keep: ReadonlySet<string>, at: string): Promise<number> {
    const gone = (await sink.existingIds(kind, prefix)).filter((id) => !keep.has(id));
    return gone.length === 0 ? 0 : sink.markGone(kind, gone, at);
  }

  async function loadProject(unit: SourceUnit, project: string, sink: HistorySink, ctx: SourceContext): Promise<AdoRun> {
    const now = ctx.now(), at = now.toISOString(), t = tracker(unit.id), excluded: string[] = [], pid = projectIdOf(org, project);
    let written = ZERO;
    const put = async (kind: string, rows: HistoryRowDraft[], complete: boolean): Promise<void> => { if (rows.length > 0 || complete) written = addPut(written, await sink.put(kind, rows, { seen: at, source: SYSTEM, unit: unit.id, complete })); };

    const proj = await t.guard(pid, 'the project', 'Read access to the project', () => api.project(project));
    const rs = await reposOf(project);
    let repos: J[] = [];
    if (rs.ok) repos = rs.repos; else await t.guard(pid, 'the repository list', 'Read access to the code of the project', () => Promise.reject(rs.err));
    const repoByGuid = new Map<string, string>();
    for (const r of repos) { const g = str(r.id)?.toLowerCase(), n = str(r.name); if (g !== undefined && n !== undefined) repoByGuid.set(g, repoIdOf(org, project, n)); }

    // pipelines: the list, then one definition each (triggers, repository, YAML path), then the YAML text and the build aggregates
    const defs = (await t.guard(pid, 'the pipeline list', 'Read access to builds and pipelines of the project', () => api.pipelines(project))) ?? [];
    const answered = defs.length === 0 ? [] : await t.guard(pid, 'the builds', 'Read access to builds of the project', () => api.builds(project, new Date(now.getTime() - 90 * DAY).toISOString(), o.maxBuildPages ?? 100));
    const builds = answered === undefined ? undefined : oncePerId(answered); // the list moves while its pages are read: a build may come twice
    const runs = builds === undefined ? undefined : aggregateRuns(builds, now, caps.recentRuns);
    const pipelineRows: (HistoryRowDraft | undefined)[] = [];
    const pipelinesOfRepo = new Map<string, string[]>();
    for (const d of defs) {
      const defId = typeof d.id === 'number' ? d.id : undefined;
      const detail = defId === undefined ? undefined : await t.guard(pipelineIdOf(org, project, defId), 'the pipeline definition', 'Read access to builds and pipelines of the project', () => api.buildDefinition(project, defId), true);
      const repoGuid = str(obj(detail?.repository ?? obj(d.configuration).repository).id)?.toLowerCase();
      const repoId = repoGuid === undefined ? undefined : repoByGuid.get(repoGuid);
      const yamlPath = str(obj(detail?.process).yamlFilename) ?? str(obj(d.configuration).path);
      let yaml: { text: string; truncated: boolean } | undefined;
      if (o.definitions !== false && repoGuid !== undefined && repoId !== undefined && yamlPath !== undefined) {
        const repo = repos.find((r) => str(r.id)?.toLowerCase() === repoGuid);
        const text = await t.guard(pipelineIdOf(org, project, defId ?? 0), 'the pipeline YAML', 'Read access to the code of the project', () => api.fileText(project, repoGuid, yamlPath, str(obj(detail?.repository).defaultBranch)?.replace(/^refs\/heads\//, '') ?? str((repo as J).defaultBranch)?.replace(/^refs\/heads\//, '')), true);
        if (text !== undefined) { const clear = redactText(text, RUN).text; yaml = clear.length > caps.definitionBytes ? { text: clear.slice(0, caps.definitionBytes), truncated: true } : { text: clear, truncated: false }; } // removed before the cut
      }
      const stats = runs === undefined || defId === undefined ? undefined : runs.get(defId) ?? NO_RUNS;
      const row = mapPipeline({ org, project, list: d, repoByGuid, ...(detail !== undefined ? { detail } : {}), ...(yaml !== undefined ? { yaml } : {}), ...(stats !== undefined ? { runs: stats } : {}) });
      pipelineRows.push(row);
      if (row !== undefined && typeof row.repo === 'string') { const l = pipelinesOfRepo.get(row.repo) ?? []; pipelinesOfRepo.set(row.repo, l); l.push(row.id); }
    }

    // policies once for the project, branch statistics once per readable repository
    const configs = (await t.guard(pid, 'the branch policies', 'Read access to the policy configurations of the project', () => api.policies(project))) ?? [];
    const repoRows: (HistoryRowDraft | undefined)[] = [];
    for (const r of repos) {
      const name = str(r.name), guid = str(r.id), disabled = r.isDisabled === true;
      const rid = name === undefined ? undefined : repoIdOf(org, project, name);
      // a repository without a branch (nobody has pushed to it, or only tags) has no default branch and no statistics: asking is an error, so it is said once as a warning (an open item) and nothing is asked
      const empty = !disabled && str(r.defaultBranch) === undefined;
      if (empty && rid !== undefined) t.openItems.push({ class: 'gap', subject: rid, text: 'The Azure DevOps repository has no branch, so nothing of its code can be read: nobody has pushed a branch to it (it may hold tags).', needs: 'A first push of a branch, or the removal of the repository when nobody uses it' });
      const stats = !disabled && !empty && o.branchStats !== false && guid !== undefined && rid !== undefined ? await t.guard(rid, 'the branches', 'Read access to the code of the project', () => api.branchStats(project, guid), true) : undefined;
      repoRows.push(mapRepo({ org, project, repo: r, pipelines: rid === undefined ? [] : pipelinesOfRepo.get(rid) ?? [], policies: guid === undefined ? [] : policiesFor(configs, guid), ...(stats !== undefined ? { stats } : {}), now, person: ctx.person }));
    }

    const projectRows = accept('project', [proj === undefined ? mapProject(org, { name: project }) : mapProject(org, proj)], excluded);
    const pRows = accept('pipeline', pipelineRows, excluded), rRows = accept('repo', repoRows, excluded);
    // one row per finished build of the window: a run that leaves the window is still a fact, so these rows are never marked gone
    const runRows = accept('pipeline_run', (builds ?? []).map((b) => mapRun(org, project, b, ctx.person)).filter((r) => r !== undefined), excluded);
    const expected = 1 + repos.length + defs.length;
    const fetched = projectRows.length + pRows.length + rRows.length;
    const complete = !t.st.partial && !t.st.truncated && excluded.length === 0;
    await put('project', projectRows, false);
    await put('repo', rRows, complete);
    await put('pipeline', pRows, complete);
    await put('pipeline_run', runRows, false);
    if (complete) {
      const keepRepos = new Set(rRows.map((r) => r.id)), spelled = `${SYSTEM}/${org}/${project}/`;
      for (const prefix of new Set([spelled.toLowerCase(), spelled])) await reconcileGone(sink, 'repo', prefix, keepRepos, at); // the second: rows of an earlier version, which kept the capitals
      await reconcileGone(sink, 'pipeline', `${SYSTEM}:${org}/${project}/pipeline/`, new Set(pRows.map((r) => r.id)), at);
    }
    return { source: SYSTEM, unit: unit.id, fetched, written, expected, excluded, openItems: t.openItems, errors: t.errors, complete, mode: 'full', ...(complete ? { watermark: at } : {}) };
  }

  async function loadPulls(unit: SourceUnit, project: string, repoName: string, sink: HistorySink, ctx: SourceContext): Promise<AdoRun> {
    const now = ctx.now(), at = now.toISOString(), t = tracker(unit.id), excluded: string[] = [], repoId = repoIdOf(org, project, repoName);
    let written = ZERO;
    const rs = await reposOf(project);
    let repo: J | undefined;
    if (rs.ok) repo = rs.repos.find((r) => str(r.name) === repoName); else await t.guard(repoId, 'the repository list', 'Read access to the code of the project', () => Promise.reject(rs.err));
    const guid = str(repo?.id);
    if (rs.ok && (repo === undefined || guid === undefined)) { t.errors.push(`${unit.id}: the repository is not in the project's list`); t.st.partial = true; }
    // rows of an earlier version kept the organization's capitals in their ids: while any is live the repository is read whole, which replaces them
    const spelled = `${SYSTEM}/${org}/${project}/${repoName}`, old = spelled !== repoId && (await sink.existingIds('pull_request', `${spelled}#`)).length > 0;
    const since = o.full === true || old ? undefined : o.watermark?.(unit.id);
    const mode: 'full' | 'delta' = since === undefined ? 'full' : 'delta';
    let listed: J[] = [];
    if (guid !== undefined && repo?.isDisabled !== true) {
      const need = 'Read access to the code of the project';
      if (since === undefined) listed = (await t.guard(repoId, 'the pull requests', need, () => api.pullRequests(project, guid, { status: 'all' }))) ?? [];
      else {
        const open = await t.guard(repoId, 'the open pull requests', need, () => api.pullRequests(project, guid, { status: 'active' }));
        // there is no `closed` status (Azure DevOps takes an unknown one for `active`), and `active` with a closed-time range is refused
        listed = [...(open ?? [])];
        for (const status of ['completed', 'abandoned'] as const) listed.push(...((await t.guard(repoId, `the ${status} pull requests`, need, () => api.pullRequests(project, guid, { status, closedSince: since }))) ?? []));
      }
    }
    const listCut = t.st.truncated; // a list that was too large: the watermark must not pass what it held
    const byId = new Map<number, J>();
    for (const p of listed) if (typeof p.pullRequestId === 'number') byId.set(p.pullRequestId, p);
    const prRows: (HistoryRowDraft | undefined)[] = [], edgeRows: HistoryRowDraft[] = [];
    if (guid !== undefined) {
      const todo = [...byId.entries()].sort((a, b) => a[0] - b[0]), need = 'Read access to the code of the project';
      const read = ([n]: [number, J]) => {
        const sub = prIdOf(repoId, n);
        return Promise.all([
          t.guard(sub, 'the pull request threads', need, () => api.prThreads(project, guid, n)),
          t.guard(sub, 'the pull request commits', need, () => api.prCommits(project, guid, n)),
          t.guard(sub, 'the pull request work item links', need, () => api.prWorkItems(project, guid, n)),
        ]);
      };
      // a slice at a time, mapped in number order, so the rows do not depend on which answer came first and only a slice of raw answers is held
      const size = Math.max(1, o.prConcurrency ?? 6);
      for (let from = 0; from < todo.length; from += size) {
        const slice = todo.slice(from, from + size), answers = await pool(slice, size, read);
        for (const [i, [, pr]] of slice.entries()) {
          const [threads = [], commits = [], links = []] = answers[i] as Awaited<ReturnType<typeof read>>;
          const m = mapPullRequest({ org, project, repoName, pr, threads, commits, links, person: ctx.person, keys, caps });
          prRows.push(m?.pr);
          if (m !== undefined) edgeRows.push(...m.edges);
        }
      }
    }
    const rows = accept('pull_request', prRows, excluded), edges = accept('edge', edgeRows, excluded);
    const goodIds = new Set(rows.map((r) => r.id));
    const keepEdges = edges.filter((e) => goodIds.has(String(e.from)));
    const complete = !t.st.partial && !t.st.truncated && excluded.length === 0 && mode === 'full';
    const clean = !t.st.partial && excluded.length === 0;
    if (rows.length > 0 || complete) written = addPut(written, await sink.put('pull_request', rows, { seen: at, source: SYSTEM, unit: unit.id, complete }));
    if (keepEdges.length > 0 || complete) written = addPut(written, await sink.put('edge', keepEdges, { seen: at, source: SYSTEM, unit: unit.id, complete }));
    const cut = pullRequestCuts(repoId, (await sink.stored('pull_request', await sink.existingIds('pull_request', `${repoId}#`))).values(), caps);
    if (cut !== undefined) t.openItems.push(cut);
    if (complete) {
      await reconcileGone(sink, 'pull_request', `${repoId}#`, goodIds, at);
      await reconcileGone(sink, 'edge', `references|${repoId}#`, new Set(keepEdges.map((e) => e.id)), at);
      if (old) { await reconcileGone(sink, 'pull_request', `${spelled}#`, new Set(), at); await reconcileGone(sink, 'edge', `references|${spelled}#`, new Set(), at); }
    }
    const overlap = o.overlapMs ?? 3_600_000;
    return { source: SYSTEM, unit: unit.id, fetched: rows.length, written, expected: byId.size, excluded, openItems: t.openItems, errors: t.errors, complete: clean && !t.st.truncated, mode, ...(clean && !listCut ? { watermark: new Date(now.getTime() - overlap).toISOString() } : {}) };
  }

  function loadDenied(unit: SourceUnit): AdoRun {
    const d = denied.get(unit.id);
    return { source: SYSTEM, unit: unit.id, fetched: 0, written: ZERO, excluded: [], errors: [], complete: false, mode: 'full',
      openItems: [{ class: 'access', subject: `${SYSTEM}:${org}`, text: `Azure DevOps ${d?.what ?? 'the project list'} of the organization answered ${d?.status ?? 'an access error'}; nothing was loaded.`, needs: 'Read access to the projects of the organization (Project and team: read) for the signed-in Azure account' }] };
  }

  /** The units of `only` that exist, in the order of a whole plan, from one request per project named: the project itself for a `project:` unit, its repository list (the one the
   *  load reads anyway) for a `prs:` unit. A name is taken only in the spelling the organization answers with, since the row ids are built from it; a project that is not there
   *  (404) has no unit; any other failure is the `error` of the units it was asked for, and the other projects are planned as usual. */
  async function planOnly(only: readonly string[]): Promise<SourceUnit[]> {
    const allow = o.projects === undefined ? undefined : new Set(o.projects);
    const want = new Map<string, { project: boolean; repos: Set<string> }>();
    for (const id of only) {
      const pulls = id.startsWith('prs:'), rest = pulls ? id.slice(4) : id.startsWith('project:') ? id.slice(8) : '', cut = pulls ? rest.indexOf('/') : rest.length;
      const name = rest.slice(0, Math.max(cut, 0)), repo = rest.slice(cut + 1);
      if (name === '' || (pulls && repo === '') || (allow !== undefined && !allow.has(name))) continue;
      const w = want.get(name) ?? { project: false, repos: new Set<string>() };
      want.set(name, w);
      if (pulls) w.repos.add(repo); else w.project = true;
    }
    const missing = (e: unknown): boolean => e instanceof AzError && e.code === 'not_found';
    const failure = (what: string, e: unknown): string => `${what}: ${failText(e)}`.slice(0, 300);
    const units: SourceUnit[] = [];
    for (const [name, w] of [...want].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (w.project) {
        const unit: SourceUnit = { id: `project:${name}`, label: `${org}/${name}` };
        try { if (str((await api.project(name)).name) === name) units.push(unit); } catch (e) { if (!missing(e)) units.push({ ...unit, error: failure('the project', e) }); }
      }
      if (w.repos.size === 0) continue;
      const rs = await reposOf(name);
      if (!rs.ok && missing(rs.err)) continue;
      for (const rn of [...w.repos].sort((a, b) => a.localeCompare(b))) {
        const unit: SourceUnit = { id: `prs:${name}/${rn}`, label: `${org}/${name}/${rn} pull requests` };
        if (!rs.ok) { units.push({ ...unit, error: failure('the repository list', rs.err) }); continue; }
        const r = rs.repos.find((x) => str(x.name) === rn);
        if (r !== undefined && r.isDisabled !== true && (str(obj(r.project).name) ?? name) === name) units.push(unit);
      }
    }
    return units;
  }

  return {
    concurrency: o.unitConcurrency ?? 4,
    id: 'ado',
    kinds: Object.freeze(['project', 'repo', 'pipeline', 'pipeline_run', 'pull_request', 'edge']),
    async plan(_ctx, only): Promise<SourceUnit[]> {
      repoMemo = new Map();
      denied.clear();
      if (only !== undefined && only.length > 0) return planOnly(only);
      const key = `denied:${org}`;
      let list: J[];
      try { list = await api.projects(); } catch (e) {
        // only a refusal is an access item; anything else (the network, a server error, a bad answer) is said as itself and the run fails
        if (!isAccess(e) && !(e instanceof AzError && e.code === 'not_found')) throw new Error(`the project list: ${failText(e)}`);
        denied.set(key, { status: e instanceof AzError ? e.status : undefined, what: 'the project list' });
        return [{ id: key, label: `${org} (not readable)` }];
      }
      const allow = o.projects === undefined ? undefined : new Set(o.projects);
      const units: SourceUnit[] = [];
      for (const p of list.filter((x) => allow === undefined || allow.has(str(x.name) ?? '')).sort((a, b) => (str(a.name) ?? '').localeCompare(str(b.name) ?? ''))) {
        const name = str(p.name);
        if (name === undefined) continue;
        units.push({ id: `project:${name}`, label: `${org}/${name}` });
        const rs = await reposOf(name);
        if (rs.ok) for (const r of [...rs.repos].sort((a, b) => (str(a.name) ?? '').localeCompare(str(b.name) ?? ''))) { const rn = str(r.name); if (rn !== undefined && r.isDisabled !== true) units.push({ id: `prs:${name}/${rn}`, label: `${org}/${name}/${rn} pull requests` }); }
      }
      return units;
    },
    async load(unit, sink, ctx): Promise<AdoRun> {
      if (unit.id.startsWith('denied:')) return loadDenied(unit);
      if (unit.id.startsWith('project:')) return loadProject(unit, unit.id.slice(8), sink, ctx);
      if (unit.id.startsWith('prs:')) { const rest = unit.id.slice(4), i = rest.indexOf('/'); if (i > 0) return loadPulls(unit, rest.slice(0, i), rest.slice(i + 1), sink, ctx); }
      return { source: SYSTEM, unit: unit.id, fetched: 0, written: ZERO, excluded: [], openItems: [], errors: [`${unit.id}: not a unit of this source`], complete: false, mode: 'full' };
    },
  };
}
