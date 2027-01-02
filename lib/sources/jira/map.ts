// lib/sources/jira/map.ts: pure mappers from Jira Cloud REST answers to history row drafts (docs/HISTORY.md). Nothing here does I/O or reads the
// clock, so the same answers always give the same drafts and a reload shows only what changed in Jira. People go through `ctx.person`.
import { HISTORY_VERSION } from '../../history/kinds.ts';
import type { HistoryRowDraft, SourceContext } from '../port.ts';
import { ADF_CONV, adfToMarkdown } from './adf.ts';
import type { Rec } from './shape.ts';
import { ISSUE_KEY_RE, arr, compact, idStr, int, iso, isoDay, isRec, num, observationOf, own, projectOfKey, rec, recs, str } from './shape.ts';

export const SYSTEM = 'jira';

/** What the mappers need to know about the site and the field catalog. */
export interface MapEnv {
  ctx: SourceContext;
  /** The site origin (`https://acme.atlassian.net`), for browse links. */
  siteUrl: string;
  /** The alias of the tenant, recorded in `src.tenant`. */
  tenant: string;
  /** The field catalog by id. */
  fields: ReadonlyMap<string, { name: string; custom: boolean; schemaCustom?: string }>;
  /** Status name to category key (`new`, `indeterminate`, `done`). */
  statusCategory: ReadonlyMap<string, string>;
}

/** The parts of an issue that need their own calls when the search answer is cut. */
export interface IssueExtra { comments: Rec[]; changelog: Rec[]; worklogs: Rec[]; remoteLinks: Rec[] }

export interface IssueRows {
  item: HistoryRowDraft;
  detail: HistoryRowDraft;
  edges: HistoryRowDraft[];
  /** Sprints seen on the issue (full objects), for sprints no board listing returned. */
  sprints: Rec[];
  /** Keys the issue had before a move. */
  formerKeys: string[];
  /** Text attachment ids marked for mirroring. */
  mirror: string[];
  /** ADF node types the converter did not know. */
  unknownAdf: string[];
}

const person = (env: MapEnv, u: unknown): string | undefined => { const o = observationOf(u); return o ? env.ctx.person(o) : undefined; };
const workId = (key: string): string => `${SYSTEM}:${key}`;
const src = (env: MapEnv, native: string | undefined, url?: string, extra: Rec = {}): HistoryRowDraft['src'] => compact({ system: SYSTEM, tenant: env.tenant, native_id: native, url, ...extra }) as HistoryRowDraft['src'];

// ---------------------------------------------------------------- small kinds
export function mapField(f: Rec, env: MapEnv): HistoryRowDraft | null {
  const id = str(f.id), name = str(f.name);
  if (!id || !name) return null;
  const schema = isRec(f.schema) ? f.schema : undefined;
  return compact({ v: HISTORY_VERSION, kind: 'field', id: `${SYSTEM}:${id}`, src: src(env, id), name, type: str(schema?.type), custom: f.custom === true, schema }) as HistoryRowDraft;
}

export function mapProject(p: Rec, env: MapEnv): HistoryRowDraft | null {
  const key = str(p.key), name = str(p.name);
  if (!key || !name) return null;
  const issueTypes = [...new Set(recs(p.issueTypes).map((t) => str(t.name)).filter((x): x is string => !!x))];
  return compact({
    v: HISTORY_VERSION, kind: 'project', id: `${SYSTEM}:${key}`, src: src(env, idStr(p.id), `${env.siteUrl}/browse/${key}`),
    key, name, lead: person(env, p.lead), type: str(p.projectTypeKey), category: str(rec(p.projectCategory).name), issue_types: issueTypes.length ? issueTypes : undefined,
  }) as HistoryRowDraft;
}

export function mapRelease(v: Rec, projectKey: string, env: MapEnv): HistoryRowDraft | null {
  const id = idStr(v.id), name = str(v.name);
  if (!id || !name) return null;
  return compact({
    v: HISTORY_VERSION, kind: 'release', id: `${SYSTEM}:${id}`, src: src(env, id), project: projectKey, name, description: str(v.description),
    released: v.released === true, release_date: str(v.releaseDate), archived: typeof v.archived === 'boolean' ? v.archived : undefined,
  }) as HistoryRowDraft;
}

export function mapBoard(b: Rec, env: MapEnv): HistoryRowDraft | null {
  const id = idStr(b.id), name = str(b.name);
  if (!id || !name) return null;
  const key = str(rec(b.location).projectKey);
  return compact({ v: HISTORY_VERSION, kind: 'board', id: `${SYSTEM}:${id}`, src: src(env, id), name, type: str(b.type), projects: key ? [key] : [] }) as HistoryRowDraft;
}

export function mapSprint(s: Rec, env: MapEnv): HistoryRowDraft | null {
  const id = idStr(s.id), name = str(s.name), state = str(s.state);
  if (!id || !name || !state) return null;
  const board = idStr(s.originBoardId) ?? idStr(s.boardId);
  return compact({
    v: HISTORY_VERSION, kind: 'sprint', id: `${SYSTEM}:${id}`, src: src(env, id), name, board: board ? `${SYSTEM}:${board}` : undefined, state,
    start: iso(s.startDate), end: iso(s.endDate), complete: iso(s.completeDate), goal: str(s.goal),
  }) as HistoryRowDraft;
}

/** What the workflows of the search answer refer to: the status objects by `statusReference` (listed once, beside the workflows) and the project keys by project id. */
export interface WorkflowRefs { statuses: ReadonlyMap<string, Rec>; projects: ReadonlyMap<string, string> }
const STATUS_CATEGORY: Record<string, string> = { TODO: 'new', IN_PROGRESS: 'indeterminate', DONE: 'done' };

/** A workflow of `GET /rest/api/3/workflows/search`. A reference the answer does not list is left out here and counted by the caller (index.ts). */
export function mapWorkflow(w: Rec, statusCats: ReadonlyMap<string, string>, env: MapEnv, refs: WorkflowRefs): HistoryRowDraft | null {
  const entity = str(w.id), name = str(w.name);
  if (!entity || !name) return null;
  const status = (r: unknown): Rec => rec(refs.statuses.get(str(r) ?? ''));
  const statuses = recs(w.statuses).flatMap((ws) => { const s = status(ws.statusReference), n = str(s.name); return n ? [compact({ id: idStr(s.id), name: n, category: STATUS_CATEGORY[str(s.statusCategory) ?? ''] ?? statusCats.get(n) })] : []; });
  const transitions = recs(w.transitions).flatMap((t) => {
    const to = idStr(status(t.toStatusReference).id);
    return to ? [compact({ id: idStr(t.id), name: str(t.name), from: recs(t.links).map((l) => idStr(status(l.fromStatusReference).id)).filter((x): x is string => !!x), to })] : [];
  });
  return compact({ v: HISTORY_VERSION, kind: 'workflow', id: `${SYSTEM}:${entity}`, src: src(env, entity), name, project: refs.projects.get(idStr(rec(rec(w.scope).project).id) ?? ''), statuses, transitions }) as HistoryRowDraft;
}

// ---------------------------------------------------------------- attachments
const TEXT_EXT = /\.(txt|log|md|markdown|csv|tsv|json|xml|ya?ml|sql|ini|conf|cfg|properties|sh|ps1|bat|cs|ts|js|py|java|go|html?|css)$/i;
/** The class of an attachment: images and videos are never mirrored, text is, everything else is only described. */
function attachmentClass(mime: string | undefined, filename: string): 'image' | 'video' | 'text' | 'other' {
  const m = (mime ?? '').toLowerCase().replace(/;.*$/s, '').trim();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('text/') || ['application/json', 'application/xml', 'application/x-yaml', 'application/yaml', 'application/sql'].includes(m)) return 'text';
  if ((m === '' || m === 'application/octet-stream') && TEXT_EXT.test(filename)) return 'text';
  return 'other';
}

// ---------------------------------------------------------------- generic values
const NOISE = new Set(['self', 'avatarUrls', 'iconUrl', 'avatarId', 'expand']);
/** A custom field value as plain JSON: options give their value, users their name, rich text its markdown. Empty values give undefined. */
function plain(v: unknown): unknown {
  if (v === null || v === undefined || v === '') return undefined;
  if (Array.isArray(v)) { const a = v.map(plain).filter((x) => x !== undefined); return a.length ? a : undefined; }
  if (isRec(v)) {
    if (v.type === 'doc') return adfToMarkdown(v).markdown || undefined;
    if ('value' in v) return plain(v.value);
    if (str(v.displayName)) return str(v.displayName);
    if (str(v.name)) return str(v.name);
    const o: Rec = {};
    for (const k of Object.keys(v).sort()) { if (NOISE.has(k)) continue; const x = plain(v[k]); if (x !== undefined) o[k] = x; }
    return Object.keys(o).length ? o : undefined;
  }
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : undefined;
}

export const byTime = (a: Rec, b: Rec): number => {
  const x = iso(a.created) ?? '', y = iso(b.created) ?? '';
  if (x !== y) return x < y ? -1 : 1;
  const i = Number(a.id), j = Number(b.id);
  return Number.isFinite(i) && Number.isFinite(j) ? i - j : String(a.id) < String(b.id) ? -1 : 1;
};
const dedupe = (rows: Rec[]): Rec[] => { const m = new Map<string, Rec>(); for (const r of rows) { const id = idStr(r.id); if (id) m.set(id, r); } return [...m.values()]; };

// ---------------------------------------------------------------- edges
function edge(env: MapEnv, type: string, from: string, to: string, evidence: Rec): HistoryRowDraft {
  return { v: HISTORY_VERSION, kind: 'edge', id: `${type}|${from}|${to}`, src: src(env, undefined), type, from, to, evidence: [evidence], confidence: 'declared', confidence_history: [] };
}
const ADO_PR = /^https:\/\/dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)\/pullrequest\/(\d+)(?:[/?#].*)?$/;
const MAX_EDGE_ID = 900;
/** The id a remote link points at: an Azure DevOps pull request gets its history id, any other address `url:<address>`. */
function remoteTarget(url: string): { to: string; kind: string } | null {
  const m = ADO_PR.exec(url);
  let to: string;
  if (m) { try { to = `azure-devops/${decodeURIComponent(String(m[1]))}/${decodeURIComponent(String(m[2]))}/${decodeURIComponent(String(m[3]))}#${m[4]}`.toLowerCase(); } catch { return null; } return { to, kind: 'pr_link' }; }
  return /^https?:\/\//.test(url) && url.length <= MAX_EDGE_ID ? { to: `url:${url}`, kind: 'declared' } : null;
}
/** The edge that says a moved issue replaced an old key. */
export function supersedesEdge(newKey: string, oldKey: string, env: MapEnv): HistoryRowDraft {
  return edge(env, 'supersedes', workId(newKey), workId(oldKey), { kind: 'declared', ref: `moved from ${oldKey}` });
}

// ---------------------------------------------------------------- one issue
export function derive(changelog: Rec[], created: string | undefined, resolved: string | undefined, statusCat: ReadonlyMap<string, string>): { derived: Rec; statusSince: string | undefined } {
  const moves: { at: string; from: string; to: string }[] = [];
  for (const h of changelog) {
    const at = iso(h.created);
    for (const it of recs(h.items)) {
      if (str(it.field)?.toLowerCase() !== 'status') continue;
      const from = str(own(it, 'fromString')), to = str(own(it, 'toString'));
      if (at && from && to) moves.push({ at, from, to });
    }
  }
  const time: Record<string, number> = {};
  let prev = created, reopen = 0;
  for (const m of moves) {
    if (prev) time[m.from] = (time[m.from] ?? 0) + Math.max(0, Math.round((Date.parse(m.at) - Date.parse(prev)) / 1000));
    prev = m.at;
    if (statusCat.get(m.from) === 'done' && statusCat.get(m.to) !== 'done') reopen++;
  }
  const last = moves[moves.length - 1], first = moves[0];
  if (last && resolved && prev) time[last.to] = (time[last.to] ?? 0) + Math.max(0, Math.round((Date.parse(resolved) - Date.parse(prev)) / 1000));
  const cycle = first && resolved ? Math.max(0, Math.round((Date.parse(resolved) - Date.parse(first.at)) / 1000)) : undefined;
  return { derived: compact({ time_in_status: Object.fromEntries(Object.entries(time).sort(([a], [b]) => (a < b ? -1 : 1))), cycle_time_s: cycle, reopen_count: reopen }), statusSince: last?.at };
}

/** Maps one issue (as search or `GET issue` returns it, with `fields`) and the calls that completed it into its rows and edges. Returns null for an answer without a usable key. */
export function mapIssue(raw: Rec, extra: IssueExtra, env: MapEnv): IssueRows | null {
  const key = str(raw.key), f = rec(raw.fields);
  if (!key || !ISSUE_KEY_RE.test(key)) return null;
  const id = workId(key), project = str(rec(f.project).key) ?? projectOfKey(key);
  const type = rec(f.issuetype), status = rec(f.status);
  const statusName = str(status.name), created = iso(f.created), updated = iso(f.updated);
  if (!statusName || !created || !updated || !str(f.summary)) return null;
  const cat = str(rec(status.statusCategory).key), category = cat === 'done' || cat === 'indeterminate' ? cat : 'new';
  const catalog = (id: string): string | undefined => env.fields.get(id)?.name;
  const fieldIdOf = (match: (x: { name: string; schemaCustom?: string }) => boolean): string | undefined => [...env.fields].find(([, x]) => x.name !== '' && match(x))?.[0];
  const sprintId = fieldIdOf((x) => x.schemaCustom === 'com.pyxis.greenhopper.jira:gh-sprint') ?? fieldIdOf((x) => x.name === 'Sprint');
  const pointsId = fieldIdOf((x) => x.name === 'Story Points') ?? fieldIdOf((x) => x.name === 'Story point estimate');
  const epicLinkId = fieldIdOf((x) => x.name === 'Epic Link');

  // attachments first: inline media resolve to their ids
  const attachments = recs(f.attachment);
  const resolveMedia = (a: Rec): string => {
    const mid = idStr(a.id), alt = str(a.alt);
    const byId = attachments.find((x) => mid !== undefined && idStr(x.id) === mid), byName = attachments.find((x) => alt !== undefined && str(x.filename) === alt);
    return idStr((byId ?? byName)?.id) ?? mid ?? '';
  };
  const mediaUse = new Map<string, string[]>(); // attachment id -> where it is used
  const mediaRefs: string[] = [];
  const unknownAdf = new Set<string>();
  const convert = (doc: unknown, where: string): string | undefined => {
    const r = adfToMarkdown(doc, { resolveMedia });
    for (const m of r.media) { if (!mediaRefs.includes(m)) mediaRefs.push(m); const w = mediaUse.get(m) ?? []; if (!w.includes(where)) w.push(where); mediaUse.set(m, w); }
    for (const u of r.unknown) unknownAdf.add(u);
    return r.markdown || undefined;
  };
  const description = convert(f.description, 'description');
  const environment = convert(f.environment, 'environment');

  const comments = dedupe(extra.comments).sort(byTime).flatMap((c) => {
    const cid = idStr(c.id) as string, when = iso(c.created); // dedupe keeps only rows with an id
    if (!when) return [];
    return [compact({ id: cid, author: person(env, c.author), created: when, updated: iso(c.updated), body: convert(c.body, `comment:${cid}`) ?? '', visibility: isRec(c.visibility) ? c.visibility : undefined })];
  });
  const rawChangelog = dedupe(extra.changelog).sort(byTime);
  const changelog = rawChangelog.flatMap((h) => {
    const cid = idStr(h.id) as string, when = iso(h.created); // dedupe keeps only rows with an id
    if (!when) return [];
    const items = recs(h.items).flatMap((it) => {
      const field = str(it.field) ?? str(it.fieldId);
      return field ? [{ field, from: own(it, 'fromString') ?? it.from ?? null, to: own(it, 'toString') ?? it.to ?? null }] : [];
    });
    return [compact({ id: cid, author: person(env, h.author), created: when, items })];
  });
  const worklogs = dedupe(extra.worklogs).flatMap((w) => {
    const wid = idStr(w.id) as string; // dedupe keeps only rows with an id
    return [compact({ id: wid, author: person(env, w.author), started: iso(w.started), seconds: int(w.timeSpentSeconds), comment: convert(w.comment, `worklog:${wid}`) })];
  });
  const remote = dedupe(extra.remoteLinks).flatMap((l) => {
    const o = rec(l.object), url = str(o.url);
    return url ? [compact({ id: idStr(l.id), title: str(o.title), url, relationship: str(l.relationship), application: str(rec(l.application).name) })] : [];
  });
  const mirror: string[] = [];
  const attachmentRows = attachments.flatMap((a) => {
    const aid = idStr(a.id), filename = str(a.filename);
    if (!aid || !filename) return [];
    const cls = attachmentClass(str(a.mimeType), filename);
    if (cls === 'text') mirror.push(aid);
    return [compact({ id: aid, filename, size: int(a.size), mime: str(a.mimeType), author: person(env, a.author), created: iso(a.created), url: str(a.content), class: cls, inline_refs: mediaUse.get(aid), mirror: { state: 'none' } })];
  });

  // work item
  const sprintObjs = recs(sprintId ? f[sprintId] : undefined);
  const startOf = (x: Rec): string => iso(x.startDate) ?? '';
  const sprintsSorted = [...sprintObjs].sort((a, b) => (startOf(a) < startOf(b) ? -1 : startOf(a) > startOf(b) ? 1 : Number(a.id) - Number(b.id)));
  const sprintIds = [...new Set(sprintsSorted.map((s) => idStr(s.id)).filter((x): x is string => !!x))].map((x) => `${SYSTEM}:${x}`);
  const parentKey = str(rec(f.parent).key) ?? str(f[epicLinkId ?? '']);
  const parentLevel = num(rec(rec(rec(f.parent).fields).issuetype).hierarchyLevel);
  const epicKey = str(f[epicLinkId ?? '']) ?? (parentLevel === 1 ? str(rec(f.parent).key) : undefined);
  const subtaskKeys = recs(f.subtasks).map((s) => str(s.key)).filter((k): k is string => !!k && ISSUE_KEY_RE.test(k));
  const links: Rec[] = [];
  const edges = new Map<string, HistoryRowDraft>();
  const addEdge = (e: HistoryRowDraft) => { if (e.id.length <= 1000) edges.set(e.id, e); };
  for (const l of recs(f.issuelinks)) {
    const t = str(rec(l.type).name), lid = idStr(l.id);
    const out = isRec(l.outwardIssue), other = str(rec(out ? l.outwardIssue : l.inwardIssue).key);
    if (!t || !other || !ISSUE_KEY_RE.test(other)) continue;
    links.push({ type: t, direction: out ? 'out' : 'in', to: workId(other) });
    const kind = t.toLowerCase(), edgeType = kind === 'blocks' ? 'blocks' : kind === 'duplicate' || kind === 'duplicates' ? 'duplicates' : 'relates';
    const [from, to] = out ? [id, workId(other)] : [workId(other), id];
    addEdge(edge(env, edgeType, from, to, { kind: 'declared', ref: `issuelink:${lid ?? t}` }));
  }
  links.sort((a, b) => (`${a.type}|${a.direction}|${a.to}` < `${b.type}|${b.direction}|${b.to}` ? -1 : 1));
  if (parentKey && ISSUE_KEY_RE.test(parentKey)) addEdge(edge(env, 'parent_of', workId(parentKey), id, { kind: 'declared', ref: 'parent' }));
  for (const k of subtaskKeys) addEdge(edge(env, 'parent_of', id, workId(k), { kind: 'declared', ref: 'parent' }));
  for (const s of sprintIds) addEdge(edge(env, 'in_sprint', id, s, { kind: 'declared', ref: 'sprint' }));
  const fix = recs(f.fixVersions).map((v) => idStr(v.id)).filter((x): x is string => !!x).map((x) => `${SYSTEM}:${x}`);
  for (const r of fix) addEdge(edge(env, 'fixed_in', id, r, { kind: 'declared', ref: 'fixVersions' }));
  for (const l of remote) {
    const t = remoteTarget(String(l.url));
    if (t) addEdge(edge(env, 'references', id, t.to, { kind: t.kind, ref: String(l.url) }));
  }
  const formerKeys: string[] = [];
  for (const h of changelog) for (const it of arr(h.items).filter(isRec)) {
    const from = str(it.from);
    if (str(it.field)?.toLowerCase() === 'key' && from && ISSUE_KEY_RE.test(from) && from !== key && !formerKeys.includes(from)) formerKeys.push(from);
  }
  for (const old of formerKeys) addEdge(supersedesEdge(key, old, env));

  // custom fields by display name
  const custom: Rec = {}, fieldIds: Rec = {};
  for (const fid of Object.keys(f).sort()) {
    if (!fid.startsWith('customfield_') || fid === sprintId) continue;
    const v = plain(f[fid]);
    if (v === undefined) continue;
    const name = catalog(fid) ?? fid;
    custom[name] = v; fieldIds[name] = fid;
  }
  const tt = rec(f.timetracking);
  const { derived, statusSince } = derive(rawChangelog, created, iso(f.resolutiondate), env.statusCategory);
  const counts = {
    comments: Math.max(num(rec(f.comment).total) ?? 0, comments.length), changes: changelog.length, attachments: attachmentRows.length,
    worklogs: Math.max(num(rec(f.worklog).total) ?? 0, worklogs.length), remote_links: remote.length,
  };
  const item = compact({
    v: HISTORY_VERSION, kind: 'work_item', id, src: src(env, idStr(raw.id), `${env.siteUrl}/browse/${key}`, { conv: ADF_CONV, field_ids: Object.keys(fieldIds).length ? fieldIds : undefined }),
    tracker: SYSTEM, project, key, type: str(type.name) ?? 'Unknown', hierarchy: int(type.hierarchyLevel), status: statusName, status_category: category,
    resolution: str(rec(f.resolution).name), priority: str(rec(f.priority).name), summary: str(f.summary) as string,
    created, updated, resolved: iso(f.resolutiondate), due: isoDay(f.duedate),
    assignee: person(env, f.assignee), reporter: person(env, f.reporter), creator: person(env, f.creator),
    labels: arr(f.labels).filter((x): x is string => typeof x === 'string').sort(), components: recs(f.components).map((c) => str(c.name)).filter((x): x is string => !!x),
    fix_versions: fix, affects_versions: recs(f.versions).map((v) => idStr(v.id)).filter((x): x is string => !!x).map((x) => `${SYSTEM}:${x}`),
    sprints: sprintIds, epic: epicKey && ISSUE_KEY_RE.test(epicKey) ? workId(epicKey) : undefined, parent: parentKey && ISSUE_KEY_RE.test(parentKey) ? workId(parentKey) : undefined,
    subtasks: subtaskKeys.map(workId), points: num(f[pointsId ?? '']),
    estimate_s: int(tt.originalEstimateSeconds), spent_s: int(tt.timeSpentSeconds), remaining_s: int(tt.remainingEstimateSeconds), environment, security_level: str(rec(f.security).name),
    links, custom, counts, workflow: compact({ status_id: idStr(status.id), status_since: statusSince ?? created }), derived,
    ...(formerKeys.length ? { x: { 'jira.former_keys': formerKeys } } : {}),
  }) as HistoryRowDraft;
  const detail = compact({
    v: HISTORY_VERSION, kind: 'work_item_detail', id, src: src(env, idStr(raw.id), `${env.siteUrl}/browse/${key}`, { conv: ADF_CONV }),
    description, comments, changelog, attachments: attachmentRows, worklogs, remote_links: remote, media_refs: mediaRefs.length ? mediaRefs : undefined,
    ...(mirror.length ? { x: { 'jira.mirror_pending': mirror } } : {}),
  }) as HistoryRowDraft;
  return { item, detail, edges: [...edges.values()], sprints: sprintObjs, formerKeys, mirror, unknownAdf: [...unknownAdf] };
}
