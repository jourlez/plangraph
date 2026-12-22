// lib/fetch/jira.ts: read-only Jira Cloud fetch through an injected Runner (`api --include --method GET <path>`; the controller maps it to the
// existing client and its keychain entry). `search/jql` with an explicit field list and `nextPageToken`, serial; the JQL watermark is
// overlapped by 5 minutes and the result is upserted on key, so a repeated issue is harmless. An optional per-ticket changelog read gives
// `x-jira.transition` observations. Never throws to the caller.
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_ITEMS, httpGet, note } from './gh.ts';
import type { Runner } from './gh.ts';

const FIELDS = 'summary,status,assignee,updated,resolutiondate,issuelinks';
const SPRINT_SCHEMA = 'com.pyxis.greenhopper.jira:gh-sprint', CUSTOM_ID = /^customfield_\d{1,9}$/; // the Sprint field is a custom field with an id that differs per site
const STORY_SCHEMA = 'com.pyxis.greenhopper.jira:jsw-story-points', STORY_NAME = /^story points?( estimate)?$/i;
const KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const OVERLAP_MS = 5 * 60 * 1000;
const MAX_CHANGELOG_PAGES = 20;
type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => x !== null && typeof x === 'object' && !Array.isArray(x);
const ms = (s: unknown): number => (typeof s === 'string' ? Date.parse(s) : NaN);

interface JiraIssueRow { key: string; fields: Obj }
interface TransitionObservation { xid: string; type: 'x-jira.transition'; fields: { from: string; to: string; at: string }; links: Array<{ rel: string; sys: string; xid: string }> }
export interface JiraOpts { jql: string; watermark?: string; /** The Sprint custom field id (`customfield_10020`); looked up through /rest/api/3/field when absent. */ sprintField?: string; /** The story point custom field id; looked up through /rest/api/3/field when absent. */ storyPointsField?: string; changelog?: readonly string[]; tenant?: string; maxItems?: number; maxBytes?: number }
export interface JiraResult {
  status: 'ok' | 'retry-after' | 'capped' | 'aborted' | 'soft';
  /** Raw issues (the input of the `jira` provider), unique by key, sorted by key. */
  issues: JiraIssueRow[];
  nextWatermark: string;
  /** A generic batch (`plangraph-ext-batch@1`) of status transitions, or null when no changelog was asked for. */
  transitions: { schema: 'plangraph-ext-batch@1'; sys: 'x-jira'; observations: TransitionObservation[] } | null;
  /** The custom field the issues carry their sprints in, when the site has one. */
  sprintField?: string;
  /** The custom field the issues carry their story points in, when the site has one. */
  storyPointsField?: string;
  retryAfter?: number; error?: string; notes: string[];
}
const jqlTime = (t: number): string => new Date(t).toISOString().slice(0, 16).replace('T', ' '); // JQL: "yyyy-MM-dd HH:mm"

type FieldRead = { kind: 'ok'; fields: Obj[] } | { kind: 'fail'; why: string };
/** The site's field list, read once: the sprint and the story point lookups of one run share it. Never throws. */
function fieldSource(run: Runner): () => Promise<FieldRead> {
  let p: Promise<FieldRead> | undefined;
  return () => p ??= (async (): Promise<FieldRead> => {
    const r = await httpGet(run, '/rest/api/3/field');
    if (r.kind !== 'ok') return { kind: 'fail', why: r.kind === 'soft' ? r.note : 'rate limited' };
    let j: unknown; try { j = JSON.parse(r.body); } catch { j = null; }
    return { kind: 'ok', fields: (Array.isArray(j) ? j : []).filter((f): f is Obj => isObj(f) && typeof f.id === 'string' && CUSTOM_ID.test(f.id)) };
  })();
}
const byId = (a: string, b: string): number => Number(a.slice(12)) - Number(b.slice(12));

/** The id of the site's Sprint field, found by its schema (a field's name can be changed); the lowest id when several carry it. Never throws; a failure is a note. */
async function discoverSprintField(src: () => Promise<FieldRead>, notes: string[]): Promise<string | undefined> {
  const r = await src();
  if (r.kind !== 'ok') { notes.push(`fetch jira: the sprint field list could not be read (${r.why}): sprints are not fetched`); return undefined; }
  return r.fields.filter((f) => isObj(f.schema) && f.schema.custom === SPRINT_SCHEMA).map((f) => f.id as string).sort(byId)[0];
}

/** The id of the site's story point field: Jira Software's "Story point estimate" (schema jsw-story-points), else a number field named Story point(s) [estimate]; the lowest id wins and a note names the others. Never throws. */
export async function discoverStoryPointsField(run: Runner, notes: string[], src: () => Promise<FieldRead> = fieldSource(run)): Promise<string | undefined> {
  const r = await src();
  if (r.kind !== 'ok') { if (!notes.some((n) => /field list could not be read/.test(n))) notes.push(`fetch jira: the field list could not be read (${r.why}): story points are not fetched`); return undefined; }
  const num = r.fields.filter((f) => isObj(f.schema) && f.schema.type === 'number');
  const jsw = num.filter((f) => (f.schema as Obj).custom === STORY_SCHEMA).map((f) => f.id as string).sort(byId);
  const ids = jsw.length ? jsw : num.filter((f) => typeof f.name === 'string' && STORY_NAME.test(f.name)).map((f) => f.id as string).sort(byId);
  if (ids.length > 1) notes.push(`fetch jira: ${ids.length} story point fields; ${ids[0]} used, not ${ids.slice(1).join(', ')} (set fetch.jira.story_points_field to choose)`);
  return ids[0];
}

/** The Sprint and story point field ids of a site's field list (GET /rest/api/3/field), the same choice `discoverStoryPointsField` makes. */
export function pickJiraFields(list: unknown): { sprint?: string; points?: string } {
  const fields = (Array.isArray(list) ? list : []).filter((f): f is Obj => isObj(f) && typeof f.id === 'string' && isObj(f.schema));
  const bySchema = (s: string) => fields.filter((f) => (f.schema as Obj).custom === s).map((f) => f.id as string).sort(byId);
  const named = fields.filter((f) => (f.schema as Obj).type === 'number' && typeof f.name === 'string' && STORY_NAME.test(f.name)).map((f) => f.id as string).sort(byId);
  const sprint = bySchema(SPRINT_SCHEMA)[0], points = bySchema(STORY_SCHEMA)[0] ?? named[0];
  return { ...(sprint !== undefined ? { sprint } : {}), ...(points !== undefined ? { points } : {}) };
}

export async function fetchJira(run: Runner, o: JiraOpts): Promise<JiraResult> {
  const wm = o.watermark ?? '';
  const out: JiraResult = { status: 'ok', issues: [], nextWatermark: wm, transitions: null, notes: [] };
  const fail = (status: JiraResult['status'], n: string, extra: Partial<JiraResult> = {}): JiraResult => ({ ...out, status, issues: status === 'soft' || status === 'aborted' ? [] : out.issues, nextWatermark: status === 'soft' || status === 'aborted' ? wm : out.nextWatermark, notes: [...out.notes, n], ...extra });
  let sprintField: string | undefined;
  if (o.sprintField !== undefined && !CUSTOM_ID.test(o.sprintField)) out.notes.push('fetch jira: sprintField is not a custom field id such as customfield_10020: looked up instead');
  else sprintField = o.sprintField;
  const base = typeof o.jql === 'string' ? o.jql.trim() : '';
  if (!base || /\border\s+by\b/i.test(base)) return fail('soft', 'fetch jira: give a JQL filter without ORDER BY (an unbounded or ordered query is refused)');
  const wms = wm ? ms(wm) : null;
  if (wm && !Number.isFinite(wms)) return fail('soft', 'fetch jira: the watermark is not a date');
  const jql = wms === null ? `${base} ORDER BY updated ASC` : `(${base}) AND updated >= "${jqlTime((wms as number) - OVERLAP_MS)}" ORDER BY updated ASC`;
  const maxItems = o.maxItems ?? DEFAULT_MAX_ITEMS, maxBytes = o.maxBytes ?? DEFAULT_MAX_BYTES;
  const src = fieldSource(run);
  if (sprintField === undefined) sprintField = await discoverSprintField(src, out.notes);
  if (sprintField !== undefined) out.sprintField = sprintField;
  let storyPointsField: string | undefined;
  if (o.storyPointsField !== undefined && !CUSTOM_ID.test(o.storyPointsField)) out.notes.push('fetch jira: storyPointsField is not a custom field id such as customfield_10016: looked up instead');
  else storyPointsField = o.storyPointsField;
  if (storyPointsField === undefined) storyPointsField = await discoverStoryPointsField(run, out.notes, src);
  if (storyPointsField !== undefined) out.storyPointsField = storyPointsField;
  const fieldList = [FIELDS, sprintField, storyPointsField].filter((x) => x !== undefined).join(',');
  const byKey = new Map<string, JiraIssueRow>(), tokens = new Set<string>();
  let bytes = 0, mark = wms ?? -Infinity, token = '';
  const watermark = (): string => (Number.isFinite(mark) ? new Date(mark).toISOString() : wm);
  const sync = (): void => { out.issues = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : 1)); out.nextWatermark = watermark(); };

  for (;;) {
    const q = new URLSearchParams({ jql, fields: fieldList, maxResults: '100' });
    if (token) q.set('nextPageToken', token);
    const r = await httpGet(run, `/rest/api/3/search/jql?${q.toString()}`);
    if (r.kind === 'soft') return fail('soft', `fetch jira: ${r.note}`);
    if (r.kind === 'retry') { sync(); return fail('retry-after', `fetch jira: Retry-After ${r.after}s, stopped; watermark kept at what was read`, { retryAfter: r.after }); }
    bytes += r.bytes;
    if (bytes > maxBytes) { sync(); return fail('capped', `fetch.max_bytes ${maxBytes} reached: ${byKey.size} issues kept, stopped`); }
    let j: unknown;
    try { j = JSON.parse(r.body); } catch { j = null; }
    if (!isObj(j) || !Array.isArray(j.issues)) return fail('soft', 'fetch jira: the answer has no issues list');
    for (const it of j.issues) {
      if (!isObj(it) || typeof it.key !== 'string' || !KEY_RE.test(it.key) || !isObj(it.fields)) continue;
      const old = byKey.get(it.key), t = ms(it.fields.updated);
      if (old && t < ms(old.fields.updated)) continue; // idempotent upsert: the newer copy stands
      if (!old && byKey.size >= maxItems) { sync(); return fail('capped', `fetch.max_items ${maxItems} reached: ${byKey.size} issues kept, stopped`); }
      byKey.set(it.key, { key: it.key, fields: it.fields });
      if (t > mark) mark = t;
    }
    const next = typeof j.nextPageToken === 'string' ? j.nextPageToken : '';
    if (j.isLast === true || !next) break;
    if (tokens.has(next)) return fail('aborted', 'fetch jira: paging loop', { error: 'fetch jira: paging loop' });
    tokens.add(next); token = next;
    if (byKey.size >= maxItems) { sync(); return fail('capped', `fetch.max_items ${maxItems} reached: ${byKey.size} issues kept, stopped`); }
  }
  sync();
  if (o.changelog) await readChangelogs(run, o, out, maxBytes - bytes);
  return out;
}

/** Status transitions of each given ticket, paged. A soft failure on one ticket is noted and skipped; a Retry-After or the byte cap stops the loop. */
async function readChangelogs(run: Runner, o: JiraOpts, out: JiraResult, budget: number): Promise<void> {
  const obs: TransitionObservation[] = [];
  const sys = o.tenant && /^[A-Za-z0-9._-]{1,100}$/.test(o.tenant) && !o.tenant.includes('..') ? `jira:${o.tenant}` : '';
  out.transitions = { schema: 'plangraph-ext-batch@1', sys: 'x-jira', observations: obs };
  let bytes = 0;
  for (const key of [...new Set(o.changelog)].filter((k) => KEY_RE.test(k)).sort()) {
    for (let at = 0, page = 0; page < MAX_CHANGELOG_PAGES; page++) {
      const r = await httpGet(run, `/rest/api/3/issue/${key}/changelog?startAt=${at}&maxResults=100`);
      if (r.kind === 'soft') { out.notes.push(`fetch jira: changelog of ${key} skipped: ${r.note}`); break; }
      if (r.kind === 'retry') { out.status = 'retry-after'; out.retryAfter = r.after; out.notes.push(`fetch jira: Retry-After ${r.after}s during changelogs, stopped`); return; }
      bytes += r.bytes;
      if (bytes > budget) { out.status = 'capped'; out.notes.push(`fetch.max_bytes reached during changelogs: ${obs.length} transitions kept, stopped`); return; }
      let j: unknown;
      try { j = JSON.parse(r.body); } catch { j = null; }
      const vals = isObj(j) && Array.isArray(j.values) ? j.values : [];
      for (const h of vals) {
        if (!isObj(h) || (typeof h.id !== 'string' && typeof h.id !== 'number') || !Number.isFinite(ms(h.created)) || !Array.isArray(h.items)) continue;
        const st = h.items.find((i) => isObj(i) && i.field === 'status') as Obj | undefined;
        if (!st) continue;
        const str = (v: unknown): string => (typeof v === 'string' ? note(v).slice(0, 100) : '');
        obs.push({ xid: `${key}#${String(h.id).replace(/[^0-9A-Za-z]/g, '')}`, type: 'x-jira.transition', fields: { from: str(st.fromString), to: str(st.toString), at: new Date(ms(h.created)).toISOString() }, links: sys ? [{ rel: 'x-jira/of', sys, xid: key }] : [] });
      }
      at += vals.length;
      if ((isObj(j) && j.isLast === true) || vals.length === 0) break;
    }
  }
  obs.sort((a, b) => (a.xid < b.xid ? -1 : 1));
}
