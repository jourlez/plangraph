// lib/sources/jira: the Jira Cloud adapter of the source port (lib/sources/port.ts). It reads one project per unit (plus one `catalog` unit for the
// field and workflow catalogs) through the read-only client in lib/jira/client.ts, maps what it reads to history row drafts (map.ts) and hands them
// to a sink. Reads are sequential, a 429 is waited out by the client (injected sleep), credentials live only inside the client, nothing is written to Jira.
// See docs/sources/JIRA.md.
import { JiraError } from '../../jira/error.ts';
import type { JiraClient } from '../../jira/types.ts';
import { validateRow } from '../../history/validate.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { mapBoard, mapField, mapIssue, mapProject, mapRelease, mapSprint, mapWorkflow, supersedesEdge, SYSTEM } from './map.ts';
import type { IssueExtra, IssueRows, MapEnv } from './map.ts';
import type { SavedJira } from './saved.ts';
import type { Rec } from './shape.ts';
import { ISSUE_KEY_RE, PROJECT_KEY_RE, idStr, iso, isRec, num, rec, recs, str } from './shape.ts';


export interface JiraSourceOptions {
  /** The read-only client (lib/jira/client.ts makeClient). Cloud only. */
  client: JiraClient;
  /** The site origin, for browse links in `src.url` (for example `https://acme.atlassian.net`). */
  siteUrl: string;
  /** The tenant alias recorded in `src.tenant`. */
  tenant: string;
  /** Only these project keys are planned; absent means every project the account can read. */
  projects?: readonly string[];
  /** A JQL condition added to every issue search of a project, as `project = "KEY" AND (jql)`: for a project shared by several customers or teams (`cf[10045] = "Acme"`). No ORDER BY. */
  jql?: string;
  /** Delta mode: only issues with `updated` at or after this watermark (ISO time) are read; absent means a full load. A function is asked per unit id. */
  since?: string | ((unitId: string) => string | undefined);
  /** Minutes subtracted from the watermark (Jira's JQL time has minute precision). Default 10. */
  overlapMinutes?: number;
  /** In delta mode, also compare the keys Jira still has with the stored keys and mark moved or deleted ones gone (one extra key-only pass). Full loads always do. */
  reconcile?: boolean;
  /** Read each issue's remote links (one call per issue). Default true. */
  remoteLinks?: boolean;
  /** Issues per search page, at most 100. Default 100. */
  pageSize?: number;
  /** A bound on search pages per pass, so a broken server cannot loop forever. Default 5000. */
  maxPages?: number;
  /** The client answers from a saved result (saved.ts): a field an issue of it does not carry keeps its stored value, the gaps of the result are open items of the
   * unit, remote links are not asked for and the catalog unit is not planned. */
  saved?: Pick<SavedJira, 'copies' | 'settle' | 'gaps'>;
}
export interface JiraSource extends Source {
  /** The newest `updated` seen by the last clean load of a unit: the watermark for the next delta load. */
  watermark(unitId: string): string | undefined;
}

const FATAL = new Set(['auth', 'anonymous', 'quota', 'rate_limit_wait', 'rate_limited', 'bad_config', 'no_credentials', 'network']);
const msg = (e: unknown): string => (e instanceof JiraError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e)).slice(0, 300);
const code = (e: unknown): string => (e instanceof JiraError ? e.code : '');
const catalogUnit: SourceUnit = { id: 'catalog', label: 'Fields and workflows' };
/** The fields of a sprint row a sprint object on an issue may leave out. */
const SPRINT_OPTIONAL = ['board', 'start', 'end', 'complete', 'goal'];
const KINDS = ['work_item', 'work_item_detail', 'sprint', 'board', 'release', 'project', 'workflow', 'field', 'edge'] as const;

/** The JQL time string `yyyy-MM-dd HH:mm` of `isoTime` minus the overlap, in the user's time zone (JQL reads times in it). An unknown zone uses UTC and a day more of overlap. */
export function jqlTime(isoTime: string, timeZone: string, overlapMinutes: number): string {
  const zone = timeZone && (() => { try { new Intl.DateTimeFormat('en', { timeZone }); return true; } catch { return false; } })() ? timeZone : '';
  const t = new Date(Date.parse(isoTime) - (overlapMinutes + (zone ? 0 : 24 * 60)) * 60000);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

export function createJiraSource(opts: JiraSourceOptions): JiraSource {
  const { client } = opts;
  if (client.mode === 'datacenter') throw new JiraError('unsupported', 'the Jira source reads Jira Cloud only (Data Center has no nextPageToken search)');
  const siteUrl = opts.siteUrl.replace(/\/+$/, '');
  const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 100)), maxPages = opts.maxPages ?? 5000;
  const wantRemote = opts.remoteLinks !== false && !opts.saved;
  const marks = new Map<string, string>();
  const allow = opts.projects ? new Set(opts.projects) : null;

  // ---------------------------------------------------------------- reads
  const get = (path: string, query?: Record<string, string>): Promise<unknown> => client.request('GET', path, query ? { query } : {});
  /** Every value of an offset-paged list (`values`, `isLast`, `startAt`), one page after the other. */
  async function pagedValues(path: string, query: Record<string, string> = {}, onPage?: (page: Rec) => void): Promise<Rec[]> {
    const out: Rec[] = []; let startAt = 0;
    for (let p = 0; p < maxPages; p++) {
      const j = rec(await get(path, { ...query, startAt: String(startAt), maxResults: '50' }));
      const vals = recs(j.values); out.push(...vals); startAt += vals.length;
      onPage?.(j);
      const total = num(j.total);
      if (j.isLast === true || vals.length === 0 || (total !== undefined && startAt >= total && j.isLast === undefined)) break;
    }
    return out;
  }
  let projectsMemo: Rec[] | null = null;
  const listProjects = async (): Promise<Rec[]> => (projectsMemo ??= await pagedValues('/rest/api/3/project/search', { expand: 'lead,issueTypes' }));
  let catalogMemo: Promise<{ fields: Rec[]; env: Pick<MapEnv, 'fields' | 'statusCategory'> }> | null = null;
  const catalog = () => (catalogMemo ??= (async () => {
    const fields = recs(await get('/rest/api/3/field'));
    const statuses = recs(await get('/rest/api/3/status'));
    return {
      fields,
      env: {
        fields: new Map(fields.flatMap((f) => { const id = str(f.id), name = str(f.name); return id && name ? [[id, { name, custom: f.custom === true, ...(str(rec(f.schema).custom) ? { schemaCustom: str(rec(f.schema).custom) as string } : {}) }] as const] : []; })),
        statusCategory: new Map(statuses.flatMap((s) => { const n = str(s.name), k = str(rec(s.statusCategory).key); return n && k ? [[n, k] as const] : []; })),
      },
    };
  })());

  /** Pages through a JQL search. Sequential; nextPageToken paging with no total. When a token is refused, stalls or repeats, paging restarts from the last key read with a
   * lower bound only (`key > "<last>"`), never a range, so keys that were moved or deleted leave no hole. Returns whether every page was read. */
  async function searchAll(where: string, body: { fields: string[]; expand?: string }, onPage: (issues: Rec[]) => Promise<void>, errors: string[]): Promise<boolean> {
    let token: string | undefined, lastKey: string | undefined, bound: string | undefined, restarts = 0, pages = 0;
    const seen = new Set<string>();
    const jql = (): string => `${where}${bound ? ` AND key > "${bound}"` : ''} ORDER BY key ASC`;
    const restart = (why: string): boolean => {
      if (!lastKey || ++restarts > 50) { errors.push(`search paging stopped (${why})`); return false; }
      token = undefined; bound = lastKey; return true;
    };
    for (;;) {
      if (++pages > maxPages) { errors.push('search paging stopped (page bound reached)'); return false; }
      let j: Rec;
      try { j = rec(await client.request('POST', '/rest/api/3/search/jql', { body: { jql: jql(), fields: body.fields, ...(body.expand ? { expand: body.expand } : {}), maxResults: pageSize, ...(token ? { nextPageToken: token } : {}) } })); } catch (e) {
        if (code(e) === 'bad_request' && token) { if (restart('token refused')) continue; return false; }
        throw e;
      }
      const issues = recs(j.issues), fresh = issues.filter((i) => { const k = str(i.key); return k && !seen.has(k); });
      for (const i of fresh) seen.add(str(i.key) as string);
      if (fresh.length) { await onPage(fresh); lastKey = str(fresh[fresh.length - 1]?.key); }
      const next = str(j.nextPageToken);
      if (j.isLast === true) return true;
      if (!next) { if (issues.length === 0) return true; if (restart('no token on a page that is not the last')) continue; return false; }
      if (fresh.length === 0 || next === token) { if (restart('page repeats')) continue; return false; }
      token = next;
    }
  }

  /** The parts of an issue the search answer cuts short, read per issue and only when cut. */
  async function completeIssue(raw: Rec): Promise<IssueExtra> {
    const key = str(raw.key) as string, f = rec(raw.fields);
    const cl = rec(raw.changelog), histories = recs(cl.histories), clTotal = num(cl.total);
    const changelog = isRec(raw.changelog) && (clTotal === undefined ? histories.length < 100 : histories.length >= clTotal) ? histories : (await client.changelog(key, { maxPages: 1000 })).filter(isRec);
    const cm = rec(f.comment), cmList = recs(cm.comments), cmTotal = num(cm.total);
    const comments = cmTotal !== undefined && cmList.length >= cmTotal ? cmList : await pagedFlat(`/rest/api/3/issue/${key}/comment`, 'comments', cmTotal);
    const wl = rec(f.worklog), wlList = recs(wl.worklogs), wlTotal = num(wl.total);
    const worklogs = wlTotal === undefined || wlList.length >= wlTotal ? wlList : await pagedFlat(`/rest/api/3/issue/${key}/worklog`, 'worklogs', wlTotal);
    const remoteLinks = wantRemote ? recs(await get(`/rest/api/3/issue/${key}/remotelink`)) : [];
    return { comments, changelog, worklogs, remoteLinks };
  }
  async function pagedFlat(path: string, key: string, total: number | undefined): Promise<Rec[]> {
    const out: Rec[] = []; let startAt = 0;
    for (let p = 0; p < maxPages; p++) {
      const vals = recs(rec(await get(path, { startAt: String(startAt), maxResults: '100' }))[key]);
      out.push(...vals); startAt += vals.length;
      if (vals.length === 0 || (total !== undefined && out.length >= total)) break;
    }
    return out;
  }

  /** The issues of a saved result as they are to be stored: each settled against its stored rows, a copy older than the stored row left out. An entry of `page` is the copies of one issue. */
  async function settled(page: readonly (readonly IssueRows[])[], sink: HistorySink, env: MapEnv, said: Pick<SavedJira, 'settle'>): Promise<IssueRows[]> {
    const idOf = (copies: readonly IssueRows[]): string => (copies[0] as IssueRows).item.id, ids = page.map(idOf), items = await sink.stored('work_item', ids), details = await sink.stored('work_item_detail', ids);
    return page.flatMap((r) => { const id = idOf(r), kept = said.settle(id.slice(SYSTEM.length + 1), r, { item: items.get(id), detail: details.get(id) }, env.statusCategory); return kept ? [kept] : []; });
  }
  /** The category of each status name the stored workflows give (a saved result carries no workflow); a name two of them put in different categories is left out. */
  async function storedCategories(sink: HistorySink): Promise<Map<string, string>> {
    const all = new Map<string, Set<string>>();
    for (const w of (await sink.stored('workflow', await sink.existingIds('workflow', `${SYSTEM}:`, { system: SYSTEM }))).values()) {
      if (rec(w.src).tenant === opts.tenant) for (const s of recs(w.statuses)) { const n = str(s.name), c = str(s.category); if (n && c) all.set(n, (all.get(n) ?? new Set()).add(c)); }
    }
    return new Map([...all].flatMap(([n, c]) => (c.size === 1 ? [[n, [...c][0] as string] as const] : [])));
  }

  // ---------------------------------------------------------------- the source
  async function plan(_ctx: SourceContext): Promise<SourceUnit[]> {
    const keys = (await listProjects()).map((p) => str(p.key)).filter((k): k is string => !!k && PROJECT_KEY_RE.test(k) && (!allow || allow.has(k))).sort();
    const names = new Map((await listProjects()).map((p) => [str(p.key), str(p.name)]));
    return [...(opts.saved ? [] : [catalogUnit]), ...keys.map((k) => ({ id: `project:${k}`, label: names.get(k) ?? k }))];
  }

  /** The workflows and the statuses they refer to; returns how many were read. Seeing them takes more than browsing a project, so a refusal is a gap, not a failed run. */
  async function loadWorkflows(env: MapEnv, run: SourceRun, put: (kind: string, rows: readonly (HistoryRowDraft | null)[]) => Promise<void>): Promise<number> {
    const gap = (text: string): void => { run.openItems.push({ class: 'gap', subject: `jira-workflows:${opts.tenant}`, text, needs: 'a Jira account that may view workflows (Administer Jira, or Administer projects or View (read-only) workflow on each project) and a token with a scope for reading them' }); };
    const statuses = new Map<string, Rec>();
    let found: Rec[];
    try {
      found = await pagedValues('/rest/api/3/workflows/search', { expand: 'values.transitions' }, (page) => { for (const s of recs(page.statuses)) { const r = str(s.statusReference); if (r) statuses.set(r, s); } });
    } catch (e) {
      if (code(e) !== 'forbidden' && code(e) !== 'auth') throw e;
      gap(`Jira refused the workflow list (${code(e) === 'auth' ? 401 : 403}); no workflow was read.`);
      return 0;
    }
    if (found.length === 0) gap('Jira listed no workflow. An account that may not view them can get an empty list.');
    const refs = found.flatMap((w) => [...recs(w.statuses).map((s) => str(s.statusReference)), ...recs(w.transitions).flatMap((t) => [str(t.toStatusReference), ...recs(t.links).map((l) => str(l.fromStatusReference))])]);
    const unknown = new Set(refs.filter((r) => r !== undefined && !statuses.has(r)));
    if (unknown.size) gap(`${unknown.size} status(es) that workflows refer to are not in the answer; they and the transitions to them are left out.`);
    const projects = new Map((await listProjects()).flatMap((p) => { const id = idStr(p.id), key = str(p.key); return id && key ? [[id, key] as const] : []; }));
    await put('workflow', found.map((w) => mapWorkflow(w, env.statusCategory, env, { statuses, projects })));
    return found.length;
  }

  async function load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const seenAt = ctx.now().toISOString();
    const run: SourceRun = { source: SYSTEM, unit: unit.id, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] };
    const bad = (kind: string, what: string, why: string) => { run.errors.push(`${kind} ${what}: ${why}`); };
    const put = async (kind: string, drafts: readonly (HistoryRowDraft | null)[]): Promise<void> => {
      const ok: HistoryRowDraft[] = [];
      for (const d of drafts) {
        if (!d) continue;
        const why = validateRow(kind, d, { draft: true });
        if (why) bad(kind, d.id, why); else ok.push(d);
      }
      if (!ok.length) return;
      const r: PutResult = await sink.put(kind, ok, { seen: seenAt, source: SYSTEM, unit: unit.id, complete: false });
      run.written.added += r.added; run.written.changed += r.changed; run.written.same += r.same;
    };
    const finish = (): SourceRun => run;
    try {
      await client.verify();
      const cat = await catalog();
      if (unit.id === catalogUnit.id) {
        const env: MapEnv = { ctx, siteUrl, tenant: opts.tenant, ...cat.env };
        await put('field', cat.fields.map((f) => mapField(f, env)));
        run.fetched = cat.fields.length + (await loadWorkflows(env, run, put));
        return finish();
      }
      const key = /^project:([A-Z][A-Z0-9]*)$/.exec(unit.id)?.[1];
      if (!key || !PROJECT_KEY_RE.test(key)) { bad('unit', unit.id, 'not a Jira unit (expected "catalog" or "project:<KEY>")'); return finish(); }
      const env: MapEnv = { ctx, siteUrl, tenant: opts.tenant, ...cat.env, ...(opts.saved ? { statusCategory: new Map([...(await storedCategories(sink)), ...cat.env.statusCategory]) } : {}) };
      const sinceOpt = typeof opts.since === 'function' ? opts.since(unit.id) : opts.since;
      const since = sinceOpt && iso(sinceOpt) ? (iso(sinceOpt) as string) : undefined;
      const delta = since !== undefined;

      // project, releases, boards and their sprints
      const project = (await listProjects()).find((p) => str(p.key) === key);
      if (project) await put('project', [mapProject(project, env)]);
      const versions = recs(await get(`/rest/api/3/project/${key}/versions`));
      await put('release', versions.map((v) => mapRelease(v, key, env)));
      const boards = await pagedValues('/rest/agile/1.0/board', { projectKeyOrId: key });
      await put('board', boards.map((b) => mapBoard(b, env)));
      const sprintIds = new Set<string>();
      for (const b of boards) {
        const bid = idStr(b.id);
        if (!bid) continue;
        try {
          const sp = await pagedValues(`/rest/agile/1.0/board/${bid}/sprint`, {});
          for (const s of sp) { const sid = idStr(s.id); if (sid) sprintIds.add(sid); }
          await put('sprint', sp.map((s) => mapSprint({ originBoardId: bid, ...s }, env)));
        } catch (e) { if (code(e) !== 'bad_request') throw e; /* a Kanban board has no sprints */ }
      }

      // the issues
      const scope = opts.jql ? `project = "${key}" AND (${opts.jql})` : `project = "${key}"`;
      let where = scope;
      if (since) where += ` AND updated >= "${jqlTime(since, (await client.verify()).timeZone, opts.overlapMinutes ?? 10)}"`;
      let expected: number | undefined;
      try { expected = (await client.count(where)) ?? undefined; } catch (e) { if (FATAL.has(code(e))) throw e; }
      const returned = new Set<string>(), mirrorOpen: string[] = [], unknownAdf = new Set<string>();
      let maxUpdated: string | undefined;
      const readAll = await searchAll(where, { fields: ['*all'], expand: 'changelog' }, async (page) => {
        const read: IssueRows[][] = [], edges = new Map<string, HistoryRowDraft>(), sprints = new Map<string, Rec>();
        for (const raw of page) {
          const k = str(raw.key) as string;
          returned.add(k);
          run.fetched++;
          try {
            if (!ISSUE_KEY_RE.test(k)) throw new Error('unusable key');
            const copies: IssueRows[] = [];
            for (const one of opts.saved?.copies(k) ?? [raw]) { // a saved result can hold an issue more than once
              const rows = mapIssue(one, await completeIssue(one), env);
              if (!rows) throw new Error('the answer lacks a summary, status or time');
              const problem = validateRow('work_item', rows.item, { draft: true }) ?? validateRow('work_item_detail', rows.detail, { draft: true });
              if (problem) throw new Error(problem);
              copies.push(rows);
            }
            read.push(copies);
          } catch (e) {
            if (FATAL.has(code(e))) throw e;
            bad('work_item', `jira:${k}`, msg(e));
          }
        }
        const keep = opts.saved ? await settled(read, sink, env, opts.saved) : read.flat();
        for (const rows of keep) {
          for (const e of rows.edges) edges.set(e.id, e);
          for (const s of rows.sprints) { const sid = idStr(s.id); if (sid && !sprintIds.has(sid)) sprints.set(sid, s); }
          if (rows.mirror.length) mirrorOpen.push(...rows.mirror.map((a) => `${rows.item.id.slice(SYSTEM.length + 1)}/${a}`));
          for (const u of rows.unknownAdf) unknownAdf.add(u);
          const upd = str(rows.item.updated);
          if (upd && (!maxUpdated || upd > maxUpdated)) maxUpdated = upd;
        }
        await put('work_item', keep.map((r) => r.item)); await put('work_item_detail', keep.map((r) => r.detail));
        const sprintRows = [...sprints.values()].map((s) => mapSprint(s, env)).filter((d) => d !== null);
        // a sprint object on an issue of a saved result can leave fields out: the stored value of each stays
        if (opts.saved) { const was = await sink.stored('sprint', sprintRows.map((d) => d.id)); for (const d of sprintRows) for (const f of SPRINT_OPTIONAL) { const v = was.get(d.id)?.[f]; if (d[f] === undefined && v !== undefined) d[f] = v; } }
        await put('sprint', sprintRows);
        await put('edge', [...edges.values()]);
      }, run.errors);

      if (mirrorOpen.length) run.openItems.push({ class: 'gap', subject: `jira-attachments:${key}`, text: `${mirrorOpen.length} text attachments in ${key} are marked for mirroring (detail rows carry x["jira.mirror_pending"]); their content sits behind a redirect to a media host and is not downloaded`, needs: 'a download step that fetches the content through a strict allowlist of media hosts and validates every redirect' } satisfies OpenItemDraft);
      if (unknownAdf.size) run.openItems.push({ class: 'gap', subject: `jira-adf:${key}`, text: `rich text in ${key} uses node types the converter does not know (${[...unknownAdf].sort().join(', ')}); their text is kept, their formatting is not` });

      if (opts.saved) for (const g of opts.saved.gaps(key)) run.openItems.push({ class: 'gap', subject: `jira-saved-${g.code}:${key}`, text: `${g.count ? `${g.count} issue(s) of ${key}` : key}, a saved result: ${g.text}` });

      // reconcile: keys stored but no longer returned
      const clean = readAll && run.errors.length === 0;
      if (clean && expected !== undefined && !delta && expected !== returned.size) run.openItems.push({ class: 'unverified', subject: `jira:${key}`, text: `Jira's approximate count says ${expected}, ${returned.size} issues were read` });
      if (expected !== undefined) run.expected = expected;
      if (clean && (!delta || opts.reconcile === true)) {
        let live = returned;
        if (delta) {
          live = new Set<string>();
          const ok = await searchAll(scope, { fields: ['summary'] }, async (page) => { for (const i of page) { const k = str(i.key); if (k) live.add(k); } }, run.errors);
          if (!ok) live = new Set(); // an incomplete key pass proves nothing
        }
        if (live.size > 0 || !delta) await reconcile(key, live, sink, seenAt, run, env, put);
      }
      if (clean && maxUpdated) marks.set(unit.id, maxUpdated);
      return finish();
    } catch (e) {
      run.errors.push(msg(e));
      return finish();
    }
  }

  /** Marks gone the stored work items of a project that Jira no longer returns, but only the ones Jira itself says were moved or deleted. */
  async function reconcile(key: string, live: ReadonlySet<string>, sink: HistorySink, at: string, run: SourceRun, env: MapEnv, put: (kind: string, rows: readonly HistoryRowDraft[]) => Promise<void>): Promise<void> {
    const stored = await sink.existingIds('work_item', `${SYSTEM}:${key}-`);
    const gone: string[] = [], edges: HistoryRowDraft[] = [];
    for (const id of stored) {
      const k = id.slice(SYSTEM.length + 1);
      if (live.has(k) || !ISSUE_KEY_RE.test(k)) continue;
      try {
        const a = rec(await get(`/rest/api/3/issue/${k}`, { fields: 'summary' }));
        const now = str(a.key);
        if (now && now !== k) { gone.push(id); edges.push(supersedesEdge(now, k, env)); run.excluded.push(id); }
        else if (now === k && opts.jql) gone.push(id); // outside the configured jql: it left the scope, so the graph drops it
        else if (now === k) run.openItems.push({ class: 'unverified', subject: id, text: `${k} still exists in Jira but the project query did not return it; it was not marked gone` });
      } catch (e) {
        if (code(e) === 'not_found') { gone.push(id); run.excluded.push(id); }
        else if (FATAL.has(code(e))) throw e;
        else run.errors.push(`${id}: ${msg(e)}`);
      }
    }
    if (gone.length) { await sink.markGone('work_item', gone, at); await sink.markGone('work_item_detail', gone, at); }
    await put('edge', edges);
  }

  return Object.freeze({ id: SYSTEM, kinds: KINDS, plan, load, watermark: (unitId: string) => marks.get(unitId) });
}
