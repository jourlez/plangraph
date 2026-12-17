// lib/sources/confluence: the Confluence Cloud adapter of the source port (lib/sources/port.ts). One unit per configured space key. It reads pages through the read-only client of the
// trusted Atlassian site (lib/jira/client.ts: method and path allowlist, 429 waited out with Retry-After, redirects refused, credentials only inside the client) and writes
//   doc   one row per page (docs/sources/CONFLUENCE.md), id `confluence/<tenant>/<SPACE KEY>:<page id>`, through the shared document seam (lib/sources/docrow.ts)
//   edge  `documents` page -> ticket for every ticket key in the text
// The client runs as the calling user, so only pages that user may see are returned; nothing is written to Confluence.
//
// Facts verified against https://dac-static.atlassian.com/cloud/confluence/openapi-v2.v3.json on 2026-12-16:
//  - GET /wiki/api/v2/pages (getPages, scope read:page:confluence): `space-id` (list, at most 100), `sort` in id, -id, created-date, -created-date, modified-date, -modified-date, title, -title,
//    `status` (default current and archived), `body-format` in storage, atlas_doc_format, `cursor`, `limit` 1..250 (default 25). Answer: {results: PageBulk[], _links: {next?: relative URL with `cursor`}}.
//    There is no filter by modification time and no changes feed: a delta is "newest first, stop at the stored watermark".
//  - GET /wiki/api/v2/spaces (getSpaces, scope read:space:confluence): `keys` (list, at most 250), `cursor`, `limit` 1..250. Answer: {results: [{id, key, name, ...}]}.
//  - GET /wiki/api/v2/pages/{id} (getPageById, read:page:confluence): the page with status; 404 when it does not exist (or is not visible).
//  - GET /wiki/api/v2/pages/{id}/labels (read:page:confluence): {results: [{id, name, prefix}]}.
//  - The spec documents 400 and 401 (and 404 on a page by id) only; a 403 or 404 anywhere is handled as "the user may not see it" and never stops the run.
// Paging uses only the `cursor` value of `_links.next`; an answer never chooses a host or a path.
import { JiraError } from '../../jira/error.ts';
import type { JiraClient } from '../../jira/types.ts';
import { validateRow } from '../../history/validate.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import type { Rec } from '../jira/shape.ts';
import { iso, isRec, recs, str } from '../jira/shape.ts';
import { PAGE_ID_RE, mapPage, repoOf } from './map.ts';
import type { BodyFormat, MapEnv } from './map.ts';

const SYSTEM = 'confluence';
const SPACE_KEY_RE = /^[A-Za-z0-9~._-]{1,255}$/;
const API = '/wiki/api/v2';

export interface ConfluenceSourceOptions {
  /** The read-only client of the trusted site (lib/jira/client.ts makeClient). Cloud only. */
  client: JiraClient;
  /** The tenant alias recorded in `src.tenant` and in the repo id. */
  tenant: string;
  /** The site origin, for page links in `src.url`; absent: no link. */
  siteUrl?: string;
  /** The space keys to read (required). */
  spaces: readonly string[];
  /** Pages read per space (default 5000). A space with more keeps its newest pages and gets an open item. */
  maxPages?: number;
  /** `storage` (default) or `atlas_doc_format`. */
  bodyFormat?: BodyFormat;
  /** Bytes of text kept per page (default 200000). */
  maxTextBytes?: number;
  /** Read the labels of each page, one call per page (default true). */
  labels?: boolean;
  tracker?: string;
  projects?: readonly string[];
  /** Delta mode: the watermark of a unit (the newest page modification of its last clean load); absent means a full read. */
  since?: (unitId: string) => string | undefined;
  /** Minutes subtracted from the watermark (default 10). */
  overlapMinutes?: number;
  /** In delta mode, whether a key-only pass runs (a function is asked per unit). Full reads always check what is gone. */
  reconcile?: boolean | ((unitId: string) => boolean);
  /** Pages checked one by one when they are stored but no longer listed (default 500). */
  maxLookups?: number;
  /** Pages per call: with bodies at most 250, default 50. */
  pageSize?: number;
}
export interface ConfluenceSource extends Source {
  /** The newest page modification seen by the last clean load of a unit. */
  watermark(unitId: string): string | undefined;
  /** The time of the last key pass of a unit (a full read or a reconcile pass that finished). */
  keyPassAt(unitId: string): string | undefined;
}

const NON_FATAL = new Set(['forbidden', 'not_found']);
const code = (e: unknown): string => (e instanceof JiraError ? e.code : '');
const msg = (e: unknown): string => (e instanceof JiraError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e)).slice(0, 300);
const cursorOf = (j: Rec): string | undefined => {
  const next = isRec(j._links) ? str(j._links.next) : undefined;
  if (next === undefined || next.length > 8000) return undefined;
  try { const c = new URL(next, 'https://confluence.invalid').searchParams.get('cursor'); return c !== null && c !== '' && c.length <= 4000 && !/[\x00-\x1f]/.test(c) ? c : undefined; } catch { return undefined; }
};
const unitKey = (id: string): string | undefined => /^space:(.+)$/.exec(id)?.[1];

export function createConfluenceSource(o: ConfluenceSourceOptions): ConfluenceSource {
  const { client } = o;
  if (client.mode === 'datacenter') throw new JiraError('unsupported', 'the Confluence source reads Confluence Cloud only (the v2 REST API)');
  const spaces = [...new Set(o.spaces.filter((k) => SPACE_KEY_RE.test(k)))].sort();
  const siteUrl = o.siteUrl?.replace(/\/+$/, ''), tracker = o.tracker ?? 'jira', format: BodyFormat = o.bodyFormat ?? 'storage';
  const maxPages = o.maxPages ?? 5000, pageSize = Math.min(250, Math.max(1, o.pageSize ?? 50)), maxLookups = o.maxLookups ?? 500, wantLabels = o.labels !== false;
  const projects = o.projects ? new Set(o.projects.map((p) => p.toUpperCase())) : undefined;
  const marks = new Map<string, string>(), keyPasses = new Map<string, string>();
  const get = (path: string, query: Record<string, string>): Promise<Rec> => client.request('GET', `${API}${path}`, { query }).then((j) => (isRec(j) ? j : {}));

  /** Every result of a cursor-paged list, page by page; `onPage` returns false to stop. Returns whether the list was read to its end. A page bound stops a server that never ends. */
  async function paged(path: string, query: Record<string, string>, onPage: (items: Rec[]) => Promise<boolean>, errors: string[]): Promise<boolean> {
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let calls = 0; calls < maxPages + 10; calls++) {
      const j = await get(path, { ...query, ...(cursor ? { cursor } : {}) });
      if (!(await onPage(recs(j.results)))) return false;
      const next = cursorOf(j);
      if (next === undefined) return true;
      if (seen.has(next)) { errors.push(`${path} paging stopped: the cursor repeated`); return false; }
      seen.add(next); cursor = next;
    }
    errors.push(`${path} paging stopped: call bound reached`);
    return false;
  }

  let spaceMemo: Promise<Map<string, { id: string; name: string }>> | null = null;
  const spaceIds = (errors: string[]): Promise<Map<string, { id: string; name: string }>> => (spaceMemo ??= (async () => {
    const out = new Map<string, { id: string; name: string }>();
    for (let i = 0; i < spaces.length; i += 100) {
      await paged('/spaces', { keys: spaces.slice(i, i + 100).join(','), limit: '250' }, async (items) => {
        for (const s of items) { const k = str(s.key), id = typeof s.id === 'number' ? String(s.id) : str(s.id); if (k && id && PAGE_ID_RE.test(id)) out.set(k, { id, name: str(s.name) ?? k }); }
        return true;
      }, errors);
    }
    return out;
  })().catch((e) => { spaceMemo = null; throw e; }));

  async function plan(_ctx: SourceContext): Promise<SourceUnit[]> { return spaces.map((k) => ({ id: `space:${k}`, label: k })); }

  async function load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun> {
    const seenAt = ctx.now().toISOString();
    const run: SourceRun = { source: SYSTEM, unit: unit.id, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [] };
    const key = unitKey(unit.id);
    if (key === undefined || !spaces.includes(key)) { run.errors.push(`unit ${unit.id}: not a configured Confluence unit (expected "space:<KEY>")`); return run; }
    const open = (i: OpenItemDraft): void => { run.openItems.push(i); };
    const put = async (kind: string, drafts: readonly HistoryRowDraft[]): Promise<void> => {
      const ok: HistoryRowDraft[] = [];
      for (const d of drafts) { const why = validateRow(kind, d, { draft: true }); if (why) run.errors.push(`${kind} ${d.id}: ${why}`); else ok.push(d); }
      if (!ok.length) return;
      const r: PutResult = await sink.put(kind, ok, { seen: seenAt, source: SYSTEM, unit: unit.id, complete: false });
      run.written.added += r.added; run.written.changed += r.changed; run.written.same += r.same;
    };
    try {
      const known = await spaceIds(run.errors), space = known.get(key) ?? [...known].find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];
      if (space === undefined) {
        open({ class: 'access', subject: `confluence:${o.tenant}/${key}`, text: `The space ${key} was not found or the account cannot see it; nothing was read from it.`, needs: 'read access to the space for the account that runs plangraph, or a corrected key in sources.confluence.spaces' });
        return run;
      }
      const repo = repoOf(o.tenant, key), env: MapEnv = { tenant: o.tenant, space: key, ...(siteUrl ? { siteUrl } : {}), bodyFormat: format, maxTextBytes: o.maxTextBytes ?? 200_000, tracker, ...(projects ? { projects } : {}) };
      const sinceRaw = o.since?.(unit.id), since = sinceRaw ? iso(sinceRaw) : undefined, delta = since !== undefined;
      const threshold = since === undefined ? undefined : Date.parse(since) - (o.overlapMinutes ?? 10) * 60000;

      // the pages, newest modification first; a delta stops at the watermark minus the overlap
      const returned = new Set<string>(), edgeOwners = new Set<string>(), edges = new Map<string, HistoryRowDraft>();
      let maxModified: string | undefined, capped = false, stoppedAtMark = false;
      const readAll = await paged('/pages', { 'space-id': space.id, sort: '-modified-date', 'body-format': format, limit: String(pageSize) }, async (items) => {
        const rows: HistoryRowDraft[] = [];
        let oldest: number | undefined;
        for (const raw of items) {
          const pid = typeof raw.id === 'number' ? String(raw.id) : str(raw.id);
          const modifiedMs = Date.parse(iso(isRec(raw.version) ? raw.version.createdAt : undefined) ?? '');
          if (Number.isFinite(modifiedMs)) oldest = oldest === undefined ? modifiedMs : Math.min(oldest, modifiedMs);
          if (pid === undefined || !PAGE_ID_RE.test(pid)) { run.errors.push(`doc: a page of ${key} has no usable id`); continue; }
          returned.add(pid); // every page the list returns is live, read or not
          if (threshold !== undefined && Number.isFinite(modifiedMs) && modifiedMs < threshold) continue;
          if (run.fetched >= maxPages) { capped = true; return false; }
          run.fetched++;
          let labels: string[] | undefined;
          if (wantLabels) {
            try { labels = recs((await get(`/pages/${pid}/labels`, { limit: '250' })).results).flatMap((l) => (str(l.name) ? [str(l.name) as string] : [])).sort(); } catch (e) {
              if (!NON_FATAL.has(code(e))) throw e;
              open({ class: 'access', subject: `${repo}:${pid}`, text: `The labels of page ${pid} could not be read (${code(e)}); the page row has no labels.`, needs: 'read access to the page for the account that runs plangraph' });
            }
          }
          const m = mapPage(raw, env, labels);
          if (m === null) { run.errors.push(`doc ${pid}: unusable page`); continue; }
          for (const n of m.notes) open(n);
          for (const n of m.open) open(n);
          rows.push(m.row); edgeOwners.add(m.id);
          for (const e of m.edges) edges.set(e.id, e);
          if (m.modified && (!maxModified || m.modified > maxModified)) maxModified = m.modified;
        }
        await put('doc', rows);
        if (threshold !== undefined && oldest !== undefined && oldest < threshold) { stoppedAtMark = true; return false; }
        return true;
      }, run.errors);
      if (capped) open({ class: 'limit', subject: `confluence:${o.tenant}/${key}`, text: `The space ${key} has more than ${maxPages} pages; the ${maxPages} most recently modified were read and nothing was marked gone.`, needs: 'sources.confluence.max_pages raised' });
      await put('edge', [...edges.values()].sort((a, b) => (a.id < b.id ? -1 : 1)));

      // `documents` edges of a page that its text no longer names
      if (edgeOwners.size) {
        const stale = (await sink.existingIds('edge', `documents|${repo}:`)).filter((id) => !edges.has(id) && edgeOwners.has(id.slice('documents|'.length, id.indexOf('|', 'documents|'.length))));
        if (stale.length) await sink.markGone('edge', stale, seenAt);
      }

      const clean = (readAll || stoppedAtMark) && !capped && run.errors.length === 0; // a delta read is complete when it reached the watermark
      const due = typeof o.reconcile === 'function' ? o.reconcile(unit.id) : o.reconcile === true;
      if (clean && (!delta || due)) {
        let live = returned;
        if (delta) {
          live = new Set<string>();
          const ok = await paged('/pages', { 'space-id': space.id, sort: 'id', limit: '250' }, async (items) => { for (const p of items) { const pid = typeof p.id === 'number' ? String(p.id) : str(p.id); if (pid) live.add(pid); } return true; }, run.errors);
          if (!ok) live = new Set(); // an incomplete key pass proves nothing
        }
        if (live.size > 0) { await reconcile(repo, space.id, live, sink, seenAt, run); keyPasses.set(unit.id, seenAt); }
      }
      if (clean && maxModified) marks.set(unit.id, since !== undefined && since > maxModified ? since : maxModified);
      return run;
    } catch (e) {
      run.errors.push(msg(e));
      return run;
    }
  }

  /** Marks gone the stored pages of a space that Confluence no longer lists, but only the ones Confluence itself says are deleted, trashed, moved to another space or not visible (404). A page that still exists in this space is left alone. */
  async function reconcile(repo: string, spaceId: string, live: ReadonlySet<string>, sink: HistorySink, at: string, run: SourceRun): Promise<void> {
    const stored = await sink.existingIds('doc', `${repo}:`), gone: string[] = [];
    let lookups = 0;
    for (const id of stored) {
      const pid = id.slice(repo.length + 1);
      if (live.has(pid) || !PAGE_ID_RE.test(pid)) continue;
      if (++lookups > maxLookups) { run.openItems.push({ class: 'limit', subject: repo, text: `More than ${maxLookups} stored pages are no longer listed; the rest were not checked and stay as they are.`, needs: 'another run (each run checks the next pages) or a higher bound' }); break; }
      try {
        const p = await get(`/pages/${pid}`, {}), status = str(p.status), now = typeof p.spaceId === 'number' ? String(p.spaceId) : str(p.spaceId);
        if (status === 'trashed' || status === 'deleted' || (now !== undefined && now !== spaceId)) { gone.push(id); run.excluded.push(id); }
        else run.openItems.push({ class: 'unverified', subject: id, text: `Page ${pid} still exists in the space but the page list did not return it; it was not marked gone.` });
      } catch (e) {
        if (code(e) === 'not_found') { gone.push(id); run.excluded.push(id); }
        else if (code(e) === 'forbidden') run.openItems.push({ class: 'access', subject: id, text: `Page ${pid} is no longer listed and the account cannot read it (403); it was not marked gone.`, needs: 'read access to the page, or a person to confirm it was restricted or deleted' });
        else throw e;
      }
    }
    if (gone.length) {
      await sink.markGone('doc', gone, at);
      const owners = new Set(gone);
      const edgeIds = (await sink.existingIds('edge', `documents|${repo}:`)).filter((e) => owners.has(e.slice('documents|'.length, e.indexOf('|', 'documents|'.length))));
      if (edgeIds.length) await sink.markGone('edge', edgeIds, at);
    }
  }

  return Object.freeze({ id: SYSTEM, kinds: ['doc', 'edge'] as const, plan, load, watermark: (u: string) => marks.get(u), keyPassAt: (u: string) => keyPasses.get(u) });
}
