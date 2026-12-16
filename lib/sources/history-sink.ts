// The real HistorySink: adapters hand it row drafts and it writes them through lib/history (envelope, shards, gone marks).
// Two merge rules sit here and not in the adapters, because two lanes write the same row:
//  - kinds in `mergeKinds` (default repo, person): a draft is merged over the stored row field by field, `x` keys merge too, so the
//    Azure DevOps lane and the git lane both add facts to one repo row without clobbering each other. Both lanes also state a few of the same
//    facts (the remote's name and address, the default branch, the head commit, the branch counts, and the row's own `src`): those fields are
//    contested, and the lane that comes first in `priority` (default: Azure DevOps, the server's own answer, before the local clone) owns them whatever
//    order the lanes run in, so a second run of either lane changes nothing;
//  - an edge whose confidence did not change keeps its stored confidence_history.
// The index is not refreshed here: the caller runs `maintain build` after a load, because the shards are part of its fingerprint.
import { HISTORY_VERSION, readHistory, writeHistoryRows } from '../history/index.ts';
import type { HistoryCtx, Row } from '../history/index.ts';
import type { HistoryRowDraft, HistorySink, PutResult } from './port.ts';

export interface HistorySinkOptions {
  mergeKinds?: readonly string[];
  /** Lanes (the `src.system` of a draft), strongest first. A lane that is not listed ranks below every listed one. Default: azure-devops, git. */
  priority?: readonly string[];
  /** Per kind, the fields two lanes both state: a weaker lane never overwrites them when a stronger lane wrote the stored row. Default: the repo fields the Azure DevOps and git lanes share. */
  contested?: Readonly<Record<string, readonly string[]>>;
}
const CONTESTED: Readonly<Record<string, readonly string[]>> = Object.freeze({ repo: ['src', 'host', 'org', 'project', 'name', 'url', 'default_branch', 'last_commit', 'branches'] });
const ENVELOPE = ['seen', 'first_seen', 'h', 'gone'];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function historySink(ctx: HistoryCtx, opts: HistorySinkOptions = {}): HistorySink {
  const mergeKinds = new Set(opts.mergeKinds ?? ['repo', 'person']), priority = opts.priority ?? ['azure-devops', 'git'], contested = opts.contested ?? CONTESTED;
  const rank = (lane: unknown): number => { const i = typeof lane === 'string' ? priority.indexOf(lane) : -1; return i < 0 ? Number.POSITIVE_INFINITY : i; };
  const cache = new Map<string, Map<string, Row>>();
  const stored = (kind: string): Map<string, Row> => {
    let m = cache.get(kind);
    if (!m) { m = new Map(readHistory(ctx, kind).map((r) => [r.id as string, r])); cache.set(kind, m); }
    return m;
  };
  const mergeRow = (kind: string, prev: Row, d: HistoryRowDraft): Record<string, unknown> => {
    const base: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(prev)) if (!ENVELOPE.includes(k)) base[k] = v;
    const out: Record<string, unknown> = { ...base };
    const weaker = rank(d.src?.system) > rank((prev.src as { system?: unknown }).system), keep = new Set(weaker ? contested[kind] ?? [] : []);
    for (const [k, v] of Object.entries(d)) { if (v === undefined || v === null || (keep.has(k) && base[k] !== undefined)) continue; out[k] = k === 'x' && isObj(v) && isObj(base.x) ? { ...base.x, ...v } : v; }
    return out;
  };
  return {
    async put(kind, rows, o): Promise<PutResult> {
      const known = stored(kind), draftRows: Row[] = [];
      for (const d of rows) {
        const prev = known.get(d.id);
        let row: Record<string, unknown> = { ...d, v: d.v ?? HISTORY_VERSION };
        if (prev && mergeKinds.has(kind)) row = { ...mergeRow(kind, prev, d), v: d.v ?? HISTORY_VERSION };
        if (kind === 'edge' && prev && prev.confidence === d.confidence && prev.confidence_history) row.confidence_history = prev.confidence_history;
        draftRows.push(row as Row);
      }
      const r = writeHistoryRows(ctx, kind, draftRows, { seen: o.seen });
      cache.delete(kind);
      return { added: r.added, changed: r.changed, same: r.unchanged };
    },
    async markGone(kind, ids, at): Promise<number> {
      const r = writeHistoryRows(ctx, kind, [], { seen: at, gone: ids });
      cache.delete(kind);
      return r.gone;
    },
    async existingIds(kind, prefix, lane): Promise<string[]> {
      const mine = (r: Row): boolean => { if (!lane) return true; const s = r.src as { system?: unknown; native_id?: unknown } | undefined; return s?.system === lane.system && (lane.native_id === undefined || s?.native_id === lane.native_id); };
      return [...stored(kind).values()].filter((r) => !r.gone && (r.id as string).startsWith(prefix) && mine(r)).map((r) => r.id as string).sort();
    },
  };
}
