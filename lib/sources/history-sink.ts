// The real HistorySink: adapters hand it row drafts and it writes them through lib/history (envelope, shards, gone marks).
// Two merge rules sit here and not in the adapters, because two lanes write the same row:
//  - kinds in `mergeKinds` (default repo, person): a draft is merged over the stored row field by field, `x` keys merge too, so the
//    Azure DevOps lane and the git lane both add facts to one repo row without clobbering each other. Both lanes also state a few of the same
//    facts (the remote's name and address, the default branch, the head commit, the branch counts, and the row's own `src`): those fields are
//    contested, and the lane that comes first in `priority` (default: Azure DevOps, the server's own answer, before the local clone) owns them whatever
//    order the lanes run in, so a second run of either lane changes nothing;
//  - an edge whose confidence did not change keeps its stored confidence_history.
// The index is not refreshed here: the caller runs `maintain build` after a load, because the shards are part of its fingerprint.
// Reads are bounded (lib/history/lookup.ts): a put reads the stored rows of its own ids, and only for the kinds that merge or keep an edge's history; existingIds reads the ids
// under one prefix; markGone rewrites only the shards that hold the ids. Shards the index holds unchanged are answered from it, the others are streamed one at a time.
import { HISTORY_VERSION, writeHistoryRows } from '../history/index.ts';
import type { HistoryCtx, Row } from '../history/index.ts';
import { historyLookup } from '../history/lookup.ts';
import type { HistoryRowDraft, HistorySink, PutResult } from './port.ts';

export interface HistorySinkOptions {
  mergeKinds?: readonly string[];
  /** Lanes (the `src.system` of a draft), strongest first. A lane that is not listed ranks below every listed one. Default: azure-devops, git. */
  priority?: readonly string[];
  /** Per kind, the fields two lanes both state: a weaker lane never overwrites them when a stronger lane wrote the stored row. Default: the repo fields the Azure DevOps and git lanes share. */
  contested?: Readonly<Record<string, readonly string[]>>;
}
const CONTESTED: Readonly<Record<string, readonly string[]>> = Object.freeze({ repo: ['src', 'host', 'org', 'project', 'name', 'url', 'default_branch', 'last_commit', 'branches'] });
const LOCKED = /^could not take lock [\w.-]+: locked/;
/** Runs a store write again while another process holds the lock (a session hook's index build can hold it for minutes on a large graph).
 *  Only the refusal to take the lock is retried: it happens before anything is written. Each attempt already waits for the lock itself (30 s). */
export async function retryLocked<T>(fn: () => T, { attempts = 20, pauseMs = 2000 }: { attempts?: number; pauseMs?: number } = {}): Promise<T> {
  for (let i = 1; ; i++) {
    try { return fn(); }
    catch (e) { if (i >= attempts || !(e instanceof Error) || !LOCKED.test(e.message)) throw e; await new Promise((r) => setTimeout(r, pauseMs)); }
  }
}
const ENVELOPE = ['seen', 'first_seen', 'h', 'gone'];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function historySink(ctx: HistoryCtx, opts: HistorySinkOptions = {}): HistorySink {
  const mergeKinds = new Set(opts.mergeKinds ?? ['repo', 'person']), priority = opts.priority ?? ['azure-devops', 'git'], contested = opts.contested ?? CONTESTED;
  const rank = (lane: unknown): number => { const i = typeof lane === 'string' ? priority.indexOf(lane) : -1; return i < 0 ? Number.POSITIVE_INFINITY : i; };
  const lookup = historyLookup(ctx);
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
      const known = mergeKinds.has(kind) || kind === 'edge' || o.keep !== undefined ? lookup.rows(kind, rows.map((d) => d.id)) : new Map<string, Row>(), draftRows: Row[] = []; // no other kind reads the stored row
      for (const d of rows) {
        const prev = known.get(d.id);
        let row: Record<string, unknown> = { ...d, v: d.v ?? HISTORY_VERSION };
        if (prev && mergeKinds.has(kind)) row = { ...mergeRow(kind, prev, d), v: d.v ?? HISTORY_VERSION };
        if (kind === 'edge' && prev && prev.confidence === d.confidence && prev.confidence_history) row.confidence_history = prev.confidence_history;
        // a batch that does not speak for a field (o.keep) never blanks it: the stored value of a live row stays
        if (prev && (prev.gone === undefined || prev.gone === null)) for (const f of o.keep?.get(d.id) ?? []) if (prev[f] !== undefined && !ENVELOPE.includes(f)) row[f] = prev[f];
        draftRows.push(row as Row);
      }
      const r = await retryLocked(() => writeHistoryRows(ctx, kind, draftRows, { seen: o.seen }));
      return { added: r.added, changed: r.changed, same: r.unchanged, ...(r.trimmed ? { trimmed: r.trimmed } : {}) };
    },
    async markGone(kind, ids, at): Promise<number> {
      const r = await retryLocked(() => writeHistoryRows(ctx, kind, [], { seen: at, gone: ids, locate: (k, which) => lookup.locate(k, which) }));
      return r.gone;
    },
    async existingIds(kind, prefix, lane): Promise<string[]> {
      const ids = lookup.liveIds(kind, prefix, { ownFolder: true });
      if (!lane || ids.length === 0) return ids;
      // a lane (one source's rows, by src.system and optionally src.native_id) needs the rows themselves, fetched by id from the index or the stale shards
      const rows = lookup.rows(kind, ids);
      return ids.filter((id) => { const r = rows.get(id); const src = r?.src as { system?: unknown; native_id?: unknown } | undefined; return src?.system === lane.system && (lane.native_id === undefined || src?.native_id === lane.native_id); });
    },
  };
}
