// Bounded reads of the history tier for the ingest path (docs/HISTORY.md section 5, Limits at scale): ids under a prefix, rows by id, the shard of an id, live counts per source system.
// Each answer is the one a whole-kind read (readHistory) would give, without holding the kind in memory: a shard the index holds exactly as it is on disk (same
// size, mtime, inode and ctime as recorded, outside the racy window: src/db.ts openHistoryIndex) is answered from its h_<kind> table; every other shard (new, changed,
// or no usable index at all) is streamed one shard at a time with the same validation and refusals as readHistory. The file listing decides which shards exist, so a
// symbolic link, a deleted shard or a file of another name is ignored exactly as readHistory ignores it. test/history-lookup.test.ts runs both paths on the same data.
import type fs from 'node:fs';
import { openHistoryIndex } from '../../src/db.ts';
import type { IndexHandle } from '../../src/db.ts';
import { historyTableName } from './tables.ts';
import { KINDS } from './kinds.ts';
import type { Row } from './kinds.ts';
import { HistoryError, listShardStats, shardRows } from './shards.ts';
import { slugOf } from './kinds.ts';
import type { HistoryCtx } from './shards.ts';
import { validateRow } from './validate.ts';

const dirOf = (c: HistoryCtx): string => (typeof c === 'string' ? c : c.dir);
const IN_CHUNK = 500; // bound values per IN (...) list, well under SQLite's limit
type Split = { h: IndexHandle | null; fresh: Set<string>; stale: string[]; close(): void };

/** The shards of `kind`, split into those the index answers for and those to stream. `useIndex: false` streams every shard. */
function split(dir: string, kind: string, useIndex: boolean, under?: string): Split {
  if (!KINDS.has(kind)) throw new HistoryError('BAD_KIND', `unknown history kind "${String(kind).slice(0, 40)}"`);
  const files: Array<{ rel: string; st: fs.Stats }> = listShardStats(dir, kind, under), idx = useIndex && files.length > 0 ? openHistoryIndex(dir, kind) : null;
  const fresh = new Set<string>(), stale: string[] = [];
  for (const f of files) (idx?.fresh(f.rel, f.st) ? fresh.add(f.rel) : stale.push(f.rel));
  if (idx && fresh.size === 0) { idx.h.close(); return { h: null, fresh, stale, close() {} }; }
  return { h: idx?.h ?? null, fresh, stale, close() { idx?.h.close(); } };
}

/** Index rows of the fresh shards only: a row of the index whose shard changed or is gone is never served (that shard is streamed instead). */
function* indexed<T extends { shard: string }>(s: Split, rows: Iterable<unknown>): Generator<T> {
  for (const r of rows as Iterable<T>) if (s.fresh.has(r.shard)) yield r;
}
/** A row from the index's json column, checked again as the shard reader would check it (the index is derived data and git-ignored, never trusted blindly). */
function parsed(kind: string, json: string, shard: string): Row {
  let row: unknown; try { row = JSON.parse(json); } catch { throw new HistoryError('BAD_LINE', `${shard}: an indexed row is not valid JSON (run plangraph maintain build)`); }
  const bad = validateRow(kind, row);
  if (bad) throw new HistoryError('BAD_ROW', `${shard}: an indexed row: ${bad} (run plangraph maintain build)`);
  return row as Row;
}

export interface HistoryLookup {
  /** The ids of `kind` that start with `prefix` and are not gone, sorted (plain code-unit order): readHistory(kind) filtered the same way. When one id is in several shards, the row of the last shard by path decides, as readHistory's order does. */
  /** `ownFolder`: the caller's rows live in the folder of their repository (a source writing its own shards): only that folder is listed. A misplaced copy elsewhere is `check`'s finding. */
  liveIds(kind: string, prefix: string, scope?: { ownFolder?: boolean }): string[];
  /** For each of `ids` that exists, its row as readHistory would give it (the last shard by path when an id is in several). */
  rows(kind: string, ids: readonly string[]): Map<string, Row>;
  /** For each of `ids` that exists, the first shard by path that holds it (the WriteOpts.locate of writeHistoryRows). */
  locate(kind: string, ids: readonly string[]): Map<string, string>;
  /** Rows not gone, per `src.system`: the count and the latest `seen`. */
  liveBySystem(kind: string): Map<string, { count: number; seen: string }>;
}

/** The one folder that holds every id with `prefix`, when the kind shards by repository (`<repo>@` commits, `<repo>:` documents); undefined: every folder. */
const repoFolder = (kind: string, prefix: string): string | undefined =>
  (kind === 'commit_ref' && prefix.endsWith('@')) || (kind === 'doc' && prefix.endsWith(':')) ? slugOf(prefix.slice(0, -1)) : undefined;

/** The lookup of a graph directory. `useIndex: false` streams every shard (the reference path the tests compare with). */
export function historyLookup(ctx: HistoryCtx, { useIndex = true }: { useIndex?: boolean } = {}): HistoryLookup {
  const dir = dirOf(ctx);
  const withSplit = <T>(kind: string, fn: (s: Split) => T, under?: string): T => { const s = split(dir, kind, useIndex, under); try { return fn(s); } finally { s.close(); } };
  /** Keeps, per id, the candidate of the greatest (last: true) or least shard path. */
  const pick = <V>(m: Map<string, { rel: string; v: V }>, id: string, rel: string, v: V, last: boolean): void => {
    const have = m.get(id);
    if (have === undefined || (last ? rel > have.rel : rel < have.rel)) m.set(id, { rel, v });
  };
  const byIds = <V>(kind: string, ids: readonly string[], last: boolean, cols: string, take: (r: { id: string; shard: string; json?: string }) => V, row: (r: Row) => V): Map<string, { rel: string; v: V }> => withSplit(kind, (s) => {
    const want = [...new Set(ids)], wanted = new Set(want), out = new Map<string, { rel: string; v: V }>();
    if (s.h && want.length) for (let i = 0; i < want.length; i += IN_CHUNK) {
      const part = want.slice(i, i + IN_CHUNK);
      for (const r of indexed<{ id: string; shard: string; json?: string }>(s, s.h.prepare(`SELECT ${cols} FROM ${historyTableName(kind)} WHERE "id" IN (${part.map(() => '?').join(',')})`).all(...part))) pick(out, r.id, r.shard, take(r), last);
    }
    if (wanted.size) for (const rel of s.stale) for (const r of shardRows(dir, kind, rel)) if (wanted.has(r.id as string)) pick(out, r.id as string, rel, row(r), last);
    return out;
  });
  return {
    liveIds: (kind, prefix, scope) => withSplit(kind, (s) => {
      const cand = new Map<string, { rel: string; v: boolean }>(); // id -> (shard, live)
      if (s.h) { // the primary key is in byte order (UTF-8), where the ids with one prefix are one contiguous range starting at the prefix
        const st = s.h.prepare(`SELECT "id", "shard", "gone" FROM ${historyTableName(kind)} WHERE "id" >= ? ORDER BY "id"`);
        for (const r of st.iterate(prefix) as Iterable<{ id: string; shard: string; gone: string | null }>) {
          if (!r.id.startsWith(prefix)) break;
          if (s.fresh.has(r.shard)) pick(cand, r.id, r.shard, !r.gone, true);
        }
      }
      for (const rel of s.stale) for (const r of shardRows(dir, kind, rel)) if ((r.id as string).startsWith(prefix)) pick(cand, r.id as string, rel, !r.gone, true);
      return [...cand].filter(([, c]) => c.v).map(([id]) => id).sort();
    }, scope?.ownFolder ? repoFolder(kind, prefix) : undefined),
    rows(kind, ids) {
      const m = byIds(kind, ids, true, '"id", "shard", "json"', (r) => parsed(kind, r.json as string, r.shard), (r) => r);
      return new Map([...m].map(([id, c]) => [id, c.v]));
    },
    locate(kind, ids) {
      const m = byIds(kind, ids, false, '"id", "shard"', () => null, () => null);
      return new Map([...m].map(([id, c]) => [id, c.rel]));
    },
    liveBySystem: (kind) => withSplit(kind, (s) => {
      const out = new Map<string, { count: number; seen: string }>();
      const add = (system: string, count: number, seen: unknown): void => { const e = out.get(system) ?? { count: 0, seen: '' }; e.count += count; if (typeof seen === 'string' && seen > e.seen) e.seen = seen; out.set(system, e); };
      if (s.h) for (const r of indexed<{ shard: string; system: unknown; n: number; seen: unknown }>(s, s.h.prepare(`SELECT "shard", json_extract("json", '$.src.system') AS system, COUNT(*) AS n, MAX("seen") AS seen FROM ${historyTableName(kind)} WHERE "gone" IS NULL GROUP BY "shard", system`).all())) {
        if (typeof r.system !== 'string') throw new HistoryError('BAD_ROW', `${r.shard}: an indexed row has no source system (run plangraph maintain build)`);
        add(r.system, r.n, r.seen);
      }
      for (const rel of s.stale) for (const r of shardRows(dir, kind, rel)) if (r.gone === undefined || r.gone === null) add((r.src as { system: string }).system, 1, r.seen); // the shard reader refuses a row without one
      return out;
    }),
  };
}
