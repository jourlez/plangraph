// lib/sources/jira/keep.ts: the rows of a saved issue settled against the rows already stored, so that a partial result never blanks or downgrades a stored value
// (docs/sources/JIRA.md, "A saved result"). Pure. A row marked gone counts as stored: an issue that comes back keeps what the file does not say about it.
import type { HistoryRowDraft } from '../port.ts';
import { byTime, derive } from './map.ts';
import type { IssueRows } from './map.ts';
import type { Rec } from './shape.ts';
import { arr, compact, rec, recs, str } from './shape.ts';

/** What one saved issue says and does not say. */
export interface Said {
  /** The fields of the work item row, and of its detail row, the issue does not carry: the stored value of each stays. */
  item: string[];
  detail: string[];
  /** Whether the issue carries this Jira field (a custom field by its id). */
  carries(field: string): boolean;
  /** How many entries Jira reports for each list the result cuts short. */
  cut: { changelog?: number; comments?: number; worklogs?: number };
  /** The category key of the issue's own status, when it carries one. */
  category: string | undefined;
  /** The issue names its epic (a value, not an empty field). */
  epic: boolean;
}
/** The stored rows of an issue. */
export interface Stored { item?: Rec | undefined; detail?: Rec | undefined }

// the row field each edge of an issue comes from (a `supersedes` edge comes from the change history, which only grows)
const EDGE_FIELDS = ['links', 'parent', 'subtasks', 'sprints', 'fix_versions'];
const edgeField = (e: HistoryRowDraft, id: string): string | undefined => (e.type === 'supersedes' ? undefined : e.type === 'in_sprint' ? 'sprints' : e.type === 'fixed_in' ? 'fix_versions' : e.type !== 'parent_of' ? 'links' : e.from === id ? 'subtasks' : 'parent');
/** The copies of one issue that were stored, oldest first, as the rows of one issue: `kept` as settled, and the links and sprints of the newest copy that says them. */
export function joinCopies(kept: Pick<IssueRows, 'item' | 'detail'>, used: readonly { rows: IssueRows; said: Said }[]): IssueRows {
  const last = (used.at(-1) as { rows: IssueRows }).rows, edges = new Map<string, HistoryRowDraft>(), sprints = new Map<unknown, Rec>(), told = new Set<string>();
  for (const { rows, said } of [...used].reverse()) {
    for (const e of rows.edges) { const f = edgeField(e, rows.item.id); if ((f === undefined || !told.has(f)) && !edges.has(e.id)) edges.set(e.id, e); }
    if (!told.has('sprints')) for (const s of rows.sprints) sprints.set(s.id, s);
    for (const f of EDGE_FIELDS) if (!said.item.includes(f)) told.add(f);
  }
  return { ...last, ...kept, edges: [...edges.values()], sprints: [...sprints.values()], mirror: used.findLast((c) => !c.said.detail.includes('attachments'))?.rows.mirror ?? [], unknownAdf: [...new Set(used.flatMap((c) => c.rows.unknownAdf))] };
}

const byId = (stored: Rec[], fresh: Rec[]): Rec[] => [...new Map([...stored, ...fresh].map((x) => [x.id, x])).values()];
const union = (a: unknown, b: unknown): unknown[] => [...new Set([...arr(a), ...arr(b)])];
const FORMER = 'jira.former_keys';

/** Custom fields one by one: a field the issue does not carry stays under its name; a field it carries takes the place of the stored value of the same id. */
function customOf(item: Rec, old: Rec, said: Said): { custom: Rec; ids: Rec } {
  const ids = rec(rec(item.src).field_ids), oldIds = rec(rec(old.src).field_ids), nameOf = new Map(Object.entries(oldIds).map(([name, id]) => [id, name]));
  const out = new Map<string, readonly [value: unknown, id: unknown]>();
  for (const [name, v] of Object.entries(rec(old.custom))) if (!said.carries(str(oldIds[name]) ?? name)) out.set(name, [v, oldIds[name]]);
  // a result that names no field gives the id as the name: the stored row knows the name
  for (const [name, v] of Object.entries(rec(item.custom))) out.set(name === ids[name] ? nameOf.get(name) ?? name : name, [v, ids[name]]);
  return { custom: Object.fromEntries([...out].map(([n, [v]]) => [n, v])), ids: Object.fromEntries([...out].flatMap(([n, [, id]]) => (id === undefined ? [] : [[n, id]]))) };
}

/** The two rows to store for a saved issue, or null when the stored row is newer than the saved copy (then nothing of the copy is stored). `statusCategory`: the categories
 *  the result and the stored workflows give, by status name. */
export function settleIssue(rows: IssueRows, said: Said, was: Stored, statusCategory: ReadonlyMap<string, string>): Pick<IssueRows, 'item' | 'detail'> | null {
  const old = was.item, oldDetail = was.detail ?? {}, item: Rec = { ...rows.item }, detail: Rec = { ...rows.detail };
  if (old && String(item.updated) < String(old.updated)) return null;
  for (const f of said.item) if (old?.[f] !== undefined) item[f] = old[f];
  for (const f of said.detail) if (oldDetail[f] !== undefined) detail[f] = oldDetail[f];

  // lists: one cut short is merged into the stored one by id; the change history only grows, so it is always merged
  if (said.cut.comments !== undefined) detail.comments = byId(recs(oldDetail.comments), recs(detail.comments)).sort(byTime);
  if (said.cut.worklogs !== undefined) detail.worklogs = byId(recs(oldDetail.worklogs), recs(detail.worklogs));
  const noHistory = said.detail.includes('changelog');
  if (!noHistory) detail.changelog = byId(recs(oldDetail.changelog), recs(detail.changelog)).sort(byTime);
  const changes = recs(detail.changelog), whole = !noHistory && changes.length >= (said.cut.changelog ?? 0);
  // where a picture is used is known only from the texts the file holds
  if (['description', 'comments', 'worklogs'].some((f) => said.detail.includes(f)) || said.cut.comments !== undefined || said.cut.worklogs !== undefined) {
    const used = union(oldDetail.media_refs, detail.media_refs), uses = new Map(recs(oldDetail.attachments).map((a) => [a.id, a.inline_refs]));
    detail.media_refs = used.length ? used : undefined;
    detail.attachments = recs(detail.attachments).map((a) => { const u = union(uses.get(a.id), a.inline_refs); return u.length ? { ...a, inline_refs: u } : a; });
  }

  // status, its category, its id and the time it was entered
  const flow = rec(item.workflow), oldFlow = rec(old?.workflow), same = old?.status === item.status, noStatus = old !== undefined && said.item.includes('status'); // a copy that does not say the status was read with a borrowed one
  const known = said.category ?? statusCategory.get(String(item.status));
  if (known !== undefined && !noStatus) item.status_category = known === 'done' || known === 'indeterminate' ? known : 'new';
  else if (same) item.status_category = old?.status_category;
  const history = changes.map((h) => ({ created: h.created, items: recs(h.items).map((i) => ({ field: i.field, fromString: i.from, toString: i.to })) }) as Rec);
  const { derived, statusSince } = derive(history, str(item.created), str(item.resolved), statusCategory);
  const last = changes.flatMap((h) => recs(h.items).filter((i) => str(i.field)?.toLowerCase() === 'status').map((i) => ({ at: str(h.created), to: i.to }))).at(-1);
  const since = whole ? statusSince ?? str(item.created) : last?.to === item.status ? last?.at : same ? str(oldFlow.status_since) : old ? undefined : str(flow.status_since);
  item.workflow = compact({ status_id: (noStatus ? undefined : flow.status_id) ?? (same ? oldFlow.status_id : undefined), status_since: since });
  // values derived from the change history: computed again from a whole one, else as stored (a category this result does not know can hide a reopening, never undo one)
  if (whole) item.derived = { ...derived, reopen_count: Math.max(Number(derived.reopen_count), Number(rec(old?.derived).reopen_count ?? 0)) };
  else if (old?.derived !== undefined) item.derived = old.derived;

  const counts = rec(item.counts), oldCounts = rec(old?.counts);
  const count = (key: string, list: string, cut?: number): unknown => (said.detail.includes(list) && oldCounts[key] !== undefined ? oldCounts[key] : Math.max(Number(counts[key] ?? 0), arr(detail[list]).length, cut ?? 0));
  item.counts = { comments: count('comments', 'comments', said.cut.comments), changes: count('changes', 'changelog', said.cut.changelog), attachments: count('attachments', 'attachments'), worklogs: count('worklogs', 'worklogs', said.cut.worklogs), remote_links: count('remote_links', 'remote_links') };

  if (old) {
    const { custom, ids } = customOf(item, old, said), former = union(rec(old.x)[FORMER], rec(item.x)[FORMER]), x = { ...rec(old.x), ...rec(item.x), ...(former.length ? { [FORMER]: former } : {}) };
    item.custom = custom; item.src = compact({ ...rec(old.src), ...rec(item.src), field_ids: Object.keys(ids).length ? ids : undefined });
    if (Object.keys(x).length) item.x = x;
    if (item.hierarchy === undefined && item.type === old.type) item.hierarchy = old.hierarchy;
    if (!said.epic && item.epic === undefined && item.parent !== undefined && item.parent === old.parent) item.epic = old.epic; // the same parent, sent without its level
    detail.src = { ...rec(oldDetail.src), ...rec(detail.src) };
  }
  return { item: compact(item) as IssueRows['item'], detail: compact(detail) as IssueRows['detail'] };
}
