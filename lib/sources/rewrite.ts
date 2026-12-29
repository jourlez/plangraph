// Applies person id renames (lib/sources/identity-store.ts) to the history rows that name those people. A rename happens when two identities turn out to be one
// person, or when a name slug moved. Every string in a row that equals an old id is replaced, in typed fields and in `x` extensions alike (the adapters put person ids in both);
// a list that now names one person twice is folded (strings are de-duplicated, entries with a `person` add their commits and widen first and last). An edge's id is made of its
// endpoints, so an edge whose endpoint changed is written under its new id and the old row is marked gone. All renames apply at once, so two ids may swap.
// The `person` rows themselves are not touched here (the caller writes the people of the pass and marks the others gone).
import { KIND_NAMES } from '../history/index.ts';
import type { HistoryCtx, Row } from '../history/index.ts';
import { scanHistory } from '../history/shards.ts';
import type { HistoryRowDraft, HistorySink } from './port.ts';

type Json = unknown;
const isObj = (v: Json): v is Record<string, Json> => v !== null && typeof v === 'object' && !Array.isArray(v);
const ENVELOPE = new Set(['seen', 'first_seen', 'h']);
const KEEP = new Set(['id', 'kind', 'src', 'seen', 'first_seen', 'h', 'gone', 'v']);
/** Kinds the rename never rewrites: the people themselves, and the log of runs. */
const SKIP_KINDS = new Set(['person', 'source_run']);

function fold(list: Json[]): Json[] {
  const out: Json[] = [], byPerson = new Map<string, Record<string, Json>>(), plain = new Set<string>();
  for (const e of list) {
    if (typeof e === 'string') { if (!plain.has(e)) { plain.add(e); out.push(e); } continue; }
    if (isObj(e) && typeof e.person === 'string') {
      const have = byPerson.get(e.person);
      if (have === undefined) { const copy = { ...e }; byPerson.set(e.person, copy); out.push(copy); continue; }
      if (typeof e.commits === 'number') have.commits = (have.commits as number) + e.commits; // a stored contributor always has its count (the row schema requires it)
      if (typeof e.first === 'string' && (typeof have.first !== 'string' || e.first < have.first)) have.first = e.first;
      if (typeof e.last === 'string' && (typeof have.last !== 'string' || e.last > have.last)) have.last = e.last;
      continue;
    }
    out.push(e);
  }
  return out;
}

function remap(v: Json, map: ReadonlyMap<string, string>): { value: Json; changed: boolean } {
  if (typeof v === 'string') { const to = map.get(v); return to === undefined ? { value: v, changed: false } : { value: to, changed: true }; }
  if (Array.isArray(v)) {
    let changed = false;
    const items = v.map((x) => { const r = remap(x, map); changed ||= r.changed; return r.value; });
    return { value: changed ? fold(items) : v, changed };
  }
  if (isObj(v)) {
    let changed = false;
    const out: Record<string, Json> = {};
    for (const [k, x] of Object.entries(v)) { const r = remap(x, map); changed ||= r.changed; out[k] = r.value; }
    return { value: changed ? out : v, changed };
  }
  return { value: v, changed: false };
}

/** The ids of `wanted` that a live row of a history kind (but `person` and `source_run`) still names. It stops reading once all are found. */
export function namedPeople(ctx: HistoryCtx, wanted: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  const walk = (v: Json): void => {
    if (typeof v === 'string') { if (wanted.has(v)) found.add(v); return; }
    if (v !== null && typeof v === 'object') for (const x of Object.values(v)) walk(x);
  };
  const first = ['deployment', 'pipeline_run']; // a source keeps only a recent part of these, so they are where an older person is named: read first
  for (const kind of [...first, ...KIND_NAMES.filter((k) => !first.includes(k) && !SKIP_KINDS.has(k))]) {
    if (found.size === wanted.size) break;
    scanHistory(ctx, kind, (row: Row) => { if (row.gone === undefined || row.gone === null) walk(row); });
  }
  return found;
}

export interface RewriteResult { rows: number; edges: number }

/** Rewrites every live row of every history kind (but `person` and `source_run`) that names a renamed person. `sink` must replace rows, not merge them (no `mergeKinds` for these kinds). */
export async function applyRenames(ctx: HistoryCtx, sink: HistorySink, renames: ReadonlyMap<string, string>, at: string): Promise<RewriteResult> {
  const res: RewriteResult = { rows: 0, edges: 0 };
  if (renames.size === 0) return res;
  for (const kind of KIND_NAMES) {
    if (SKIP_KINDS.has(kind)) continue;
    const changedRows: Array<{ old: string; draft: Record<string, Json> }> = [];
    scanHistory(ctx, kind, (row: Row) => { // one shard at a time: only the rows that name a renamed person are kept
      if (row.gone !== undefined && row.gone !== null) return;
      let changed = false;
      const draft: Record<string, Json> = {};
      for (const [k, v] of Object.entries(row)) {
        if (ENVELOPE.has(k)) continue;
        if (KEEP.has(k)) { draft[k] = v; continue; }
        const r = remap(v, renames);
        changed ||= r.changed; draft[k] = r.value;
      }
      if (changed) changedRows.push({ old: row.id as string, draft });
    });
    // in id order, as a whole-kind read gives the rows (a stable sort: one id in two shards keeps the order of its shards), so the first by id still wins below
    changedRows.sort((a, b) => (a.old < b.old ? -1 : a.old > b.old ? 1 : 0));
    const puts: HistoryRowDraft[] = [], newIds = new Set<string>(), oldIds: string[] = [];
    for (const { old, draft } of changedRows) {
      if (kind === 'edge') {
        const id = `${String(draft.type)}|${String(draft.from)}|${String(draft.to)}`;
        if (id !== old) { oldIds.push(old); draft.id = id; res.edges++; }
      }
      newIds.add(draft.id as string);
      puts.push(draft as unknown as HistoryRowDraft);
      res.rows++;
    }
    if (puts.length === 0) continue;
    // two rows may now be one (an edge between the same pair under both old ids): the first by id wins, the rest are gone
    const unique = new Map<string, HistoryRowDraft>();
    for (const p of puts) if (!unique.has(p.id)) unique.set(p.id, p);
    await sink.put(kind, [...unique.values()], { seen: at, source: 'plangraph', unit: 'identity', complete: false });
    const gone = oldIds.filter((id) => !newIds.has(id));
    if (gone.length > 0) await sink.markGone(kind, gone, at);
  }
  return res;
}
