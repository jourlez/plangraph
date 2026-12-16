// The history tier in the SQLite index (src/db.ts): one table per kind, generated from the registry (lib/history/kinds.ts), and the streaming
// load of one shard into it. A history table is advisory: the solver reads none of it and the content digest leaves it out; its integrity is
// the per-file hash of its shards, which the index records in source_file (the shard a row came from is its `shard` column, so a changed shard
// reloads alone). SQL identifiers here come only from the registry's constants, never from a row.
import { KINDS, KIND_NAMES } from './kinds.ts';
import type { KindDef } from './kinds.ts';
import { HISTORY_DIR, HistoryError, streamShard } from './shards.ts';
import { validateRow } from './validate.ts';

/** Every history table starts with this: the schema check of the index and of bin/plangraph-solve accepts a table of this name that the registry declares. */
const HISTORY_PREFIX = 'h_';
export interface HistoryTable {
  readonly kind: string; readonly name: string;
  /** All columns in table order: id, shard, gone, seen, the declared columns, json. */
  readonly columns: readonly string[]; readonly columnList: string; readonly ints: ReadonlySet<string>;
  readonly ddl: string; readonly insert: string;
  readonly indexes: readonly { readonly name: string; readonly sql: string }[];
}
const q = (c: string): string => `"${c}"`;
export const historyTableName = (kind: string): string => `${HISTORY_PREFIX}${kind}`;

function tableOf(def: KindDef): HistoryTable {
  const name = historyTableName(def.name), declared = def.columns.map((c) => c.name);
  const columns = ['id', 'shard', 'gone', 'seen', ...declared, 'json'];
  const ints = new Set(def.columns.filter((c) => c.sql === 'INTEGER').map((c) => c.name));
  const types = ['"id" TEXT PRIMARY KEY', '"shard" TEXT NOT NULL', '"gone" TEXT', '"seen" TEXT', ...def.columns.map((c) => `${q(c.name)} ${c.sql}`), '"json" TEXT NOT NULL'];
  const indexes = [{ name: `${name}_shard`, sql: `CREATE INDEX ${name}_shard ON ${name}("shard")` },
    ...def.indexes.map((cols) => { const n = `${name}_${cols.join('_')}`; return { name: n, sql: `CREATE INDEX ${n} ON ${name}(${cols.map(q).join(',')})` }; })];
  return Object.freeze({ kind: def.name, name, columns, columnList: columns.map(q).join(','), ints, ddl: `CREATE TABLE ${name}(${types.join(', ')});`, insert: `INSERT INTO ${name}(${columns.map(q).join(',')}) VALUES(${columns.map(() => '?').join(',')})`, indexes });
}
/** The table of each kind, keyed by table name. */
export const HISTORY_TABLES: ReadonlyMap<string, HistoryTable> = new Map(KIND_NAMES.map((k) => { const t = tableOf(KINDS.get(k) as KindDef); return [t.name, t] as const; }));
/** Index name -> table name, for the schema check. */
export const HISTORY_INDEXES: ReadonlyMap<string, string> = new Map([...HISTORY_TABLES.values()].flatMap((t) => t.indexes.map((i) => [i.name, t.name] as const)));
/** The statements that create every history table and index (one per line). */
export const HISTORY_DDL: string = [...HISTORY_TABLES.values()].map((t) => [t.ddl, ...t.indexes.map((i) => `${i.sql};`)].join('\n')).join('\n');

/** The kind a source file of the graph directory belongs to when it is a shard (`history/<kind>/.../<shard>.jsonl` of a known kind), else null. */
export function historyKindOfRel(rel: string): string | null {
  const m = /^history\/([a-z_]+)\/.+\.jsonl$/.exec(rel);
  return m && KINDS.has(m[1] as string) ? (m[1] as string) : null;
}

/** An INSERT of one prepared statement: `run` binds the values in the table's column order. */
export type Insert = (values: (string | number | null)[]) => void;
export class HistoryLoadError extends Error {}

/** Streams one shard file into its kind's table: each line is parsed, validated as a row of the kind, and inserted with the registry's columns; the line itself is the `json` column. Returns the number of rows.
 * A bad line, a row of another kind or a repeated id raises HistoryLoadError naming file and line (never the row's text). Memory stays at one line, however large the shard. */
export function loadHistoryShard(kind: string, rel: string, abs: string, insert: Insert): number {
  const t = HISTORY_TABLES.get(historyTableName(kind));
  if (!t || !rel.startsWith(`${HISTORY_DIR}/${kind}/`)) throw new HistoryLoadError(`${rel}: not a shard of the kind ${kind}`);
  const declared = t.columns.slice(4, -1);
  let rows = 0;
  try {
    streamShard(abs, (line, n) => {
      let row: Record<string, unknown>;
      try { row = JSON.parse(line) as Record<string, unknown>; } catch { throw new HistoryLoadError(`${rel}:${n}: not valid JSON`); }
      const bad = validateRow(kind, row);
      if (bad) throw new HistoryLoadError(`${rel}:${n}: ${bad}`);
      const v: (string | number | null)[] = [row.id as string, rel, typeof row.gone === 'string' ? row.gone : null, row.seen as string];
      for (const c of declared) {
        const x = row[c];
        v.push(x === undefined || x === null ? null : typeof x === 'boolean' ? (x ? 1 : 0) : (x as string | number));
      }
      v.push(line);
      try { insert(v); } catch (e) { throw new HistoryLoadError(`${rel}:${n}: ${String((e as Error).message).split('\n')[0]?.slice(0, 160)}`); }
      rows++;
    });
  } catch (e) {
    if (e instanceof HistoryLoadError) throw e;
    const c = (e as { code?: string }).code; // the message of a file system error names the absolute path: say only what happened
    throw new HistoryLoadError(`${rel}: ${c === 'ELOOP' || c === 'SYMLINK' ? 'is a symlink, not a regular file' : c === 'NOT_A_FILE' ? 'is not a regular file' : e instanceof HistoryError ? e.message : 'cannot be read'}`);
  }
  return rows;
}
