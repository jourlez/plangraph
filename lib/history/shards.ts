// Shard files of the history tier: history/<kind>/<shard>.jsonl, sorted JSON Lines (docs/HISTORY.md). Reading, listing, streaming and the
// merge-and-write of rows through the store transaction layer (lib/store2/txn.ts), so a refresh is all-or-nothing and never writes outside history/.
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { readDataCapped } from '../jsonl.ts';
import { openNoFollow } from '../platform-fs.ts';
import { keepRemoved, redactRows, RUN } from '../secrets/redact.ts';
import { withTxn } from '../store2/txn.ts';
import { HISTORY_DIR } from '../store2/layout.ts';
import { KINDS, MAX_ROW_BYTES, MAX_SHARD_BYTES } from './kinds.ts';
import type { Row } from './kinds.ts';
import { canonicalRow, contentHash, shardText } from './envelope.ts';
import { isTime, validateRow } from './validate.ts';

export { HISTORY_DIR };
export type HistoryErrorCode = 'NO_DIR' | 'BAD_KIND' | 'BAD_ROW' | 'BAD_LINE' | 'OVERSIZE' | 'BAD_SEEN' | 'DUPLICATE_ID' | 'BAD_SHARD' | 'WRONG_KIND';
export class HistoryError extends Error { declare code: HistoryErrorCode; constructor(code: HistoryErrorCode, msg: string) { super(msg); this.name = 'HistoryError'; this.code = code; } }

/** What the public functions take as the graph: a store context (`{dir}`) or the graph directory itself. */
export type HistoryCtx = string | { readonly dir: string };
const dirOf = (c: HistoryCtx): string => (typeof c === 'string' ? c : c.dir);

const SEG = /^[a-z0-9][a-z0-9._~-]*$/;
/** A shard name: `/`-separated segments of lower-case letters, digits and `._~-`, none starting with a dot (so never `..`), none empty. */
export const isShardName = (s: string): boolean => s.length > 0 && s.length <= 200 && s.split('/').every((p) => SEG.test(p) && !p.endsWith('.'));
/** `history/<kind>/<shard>.jsonl` (the path relative to the graph directory, always with `/`). */
const shardRel = (kind: string, shard: string): string => `${HISTORY_DIR}/${kind}/${shard}.jsonl`;
const kindOf = (kind: string) => { const d = KINDS.get(kind); if (!d) throw new HistoryError('BAD_KIND', `unknown history kind "${String(kind).slice(0, 40)}"`); return d; };

/** The shard a row of `kind` belongs in, as a path relative to the graph directory. The row must already be valid. */
export function shardOfRow(kind: string, row: Row): string {
  const shard = kindOf(kind).shard(row);
  if (!isShardName(shard)) throw new HistoryError('BAD_SHARD', `${kind}: the shard name for a row is not a safe file name`);
  return shardRel(kind, shard);
}

export interface HistoryFile { kind: string; shard: string; rel: string; bytes: number }

/** The shard files under history/ (all kinds, or one), sorted by path: a regular `.jsonl` file under a directory named for a kind. A link, another file name or an unknown kind directory is not listed (plangraph check reports it). */
export function listHistoryFiles(ctx: HistoryCtx, kind?: string): HistoryFile[] {
  return listShardStats(ctx, kind).map(({ st, ...f }) => f);
}
/** listHistoryFiles with the lstat of each file (the history reader compares it with what the index recorded, lib/history/lookup.ts). */
export function listShardStats(ctx: HistoryCtx, kind?: string, under?: string): Array<HistoryFile & { st: fs.Stats }> {
  const dir = dirOf(ctx), out: Array<HistoryFile & { st: fs.Stats }> = [], root = path.join(dir, HISTORY_DIR);
  if (kind !== undefined) kindOf(kind);
  const walk = (abs: string, rel: string, k: string): void => {
    let ents: fs.Dirent[]; try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(path.join(abs, e.name), r, k);
      else if (e.isFile() && e.name.endsWith('.jsonl')) { const st = fs.lstatSync(path.join(abs, e.name)); out.push({ kind: k, shard: r.slice(`${HISTORY_DIR}/${k}/`.length, -'.jsonl'.length), rel: r, bytes: st.size, st }); }
    }
  };
  let kinds: string[]; try { kinds = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && KINDS.has(e.name)).map((e) => e.name); } catch { return []; }
  // `under`: only that folder of the kind (a repository's commits and documents live in one), so a per-repository lookup does not list every shard of every repository
  for (const k of kinds.sort()) if (kind === undefined || k === kind) walk(under === undefined ? path.join(root, k) : path.join(root, k, under), under === undefined ? `${HISTORY_DIR}/${k}` : `${HISTORY_DIR}/${k}/${under}`, k);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1)); // paths are unique
}

/** Calls `onLine(line, lineNumber)` for each non-empty line of a shard file, reading it in 1 MiB chunks (a shard is never held in memory whole). The file is opened without following a link. A line longer than MAX_ROW_BYTES is refused. */
export function streamShard(abs: string, onLine: (line: string, n: number) => void): void {
  const fd = openNoFollow(abs, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw Object.assign(new Error('not a regular file'), { code: 'NOT_A_FILE' });
    const buf = Buffer.allocUnsafe(1 << 20), dec = new StringDecoder('utf8');
    let rest = '', n = 0, first = true;
    const take = (text: string, last: boolean): void => {
      let at = 0;
      for (;;) {
        const nl = text.indexOf('\n', at);
        if (nl < 0) break;
        const line = (rest + text.slice(at, nl)).replace(/\r$/, ''); rest = ''; at = nl + 1; n++;
        if (line.length > MAX_ROW_BYTES) throw new HistoryError('OVERSIZE', `line ${n}: a row is longer than ${MAX_ROW_BYTES} bytes`);
        if (line !== '') onLine(line, n);
      }
      rest += text.slice(at);
      if (rest.length > MAX_ROW_BYTES) throw new HistoryError('OVERSIZE', `line ${n + 1}: a row is longer than ${MAX_ROW_BYTES} bytes`);
      if (last && rest !== '') { n++; const line = rest.replace(/\r$/, ''); rest = ''; if (line !== '') onLine(line, n); }
    };
    for (;;) {
      const got = fs.readSync(fd, buf, 0, buf.length, null);
      if (got === 0) break;
      let text = dec.write(buf.subarray(0, got));
      if (first) { text = text.replace(/^﻿/, ''); first = false; }
      take(text, false);
    }
    take(dec.end(), true);
  } finally { fs.closeSync(fd); }
}

/** The validated rows of one shard file (a damaged row, a row of another kind or a duplicate id is a HistoryError naming file and line, never the row's text). */
function readShardRows(dir: string, kind: string, rel: string): Row[] {
  const abs = path.join(dir, rel), rows: Row[] = [], seen = new Set<string>();
  try { streamShard(abs, (line, n) => {
    let row: unknown; try { row = JSON.parse(line); } catch { throw new HistoryError('BAD_LINE', `${rel}:${n}: not valid JSON`); }
    const bad = validateRow(kind, row);
    if (bad) throw new HistoryError(typeof row === 'object' && row !== null && (row as Row).kind !== kind ? 'WRONG_KIND' : 'BAD_ROW', `${rel}:${n}: ${bad}`);
    const id = (row as Row).id as string;
    if (seen.has(id)) throw new HistoryError('DUPLICATE_ID', `${rel}:${n}: the id appears twice in this shard`);
    seen.add(id); rows.push(row as Row);
  }); } catch (e) { if (e instanceof HistoryError) throw e; throw new HistoryError('BAD_LINE', `${rel}: ${(e as Error).message}`); }
  return rows;
}

/** The validated rows of one shard of `kind` (`rel` as listHistoryFiles gives it), in file order. One shard (at most MAX_SHARD_BYTES) is held at a time. */
export function shardRows(ctx: HistoryCtx, kind: string, rel: string): Row[] {
  kindOf(kind);
  return readShardRows(dirOf(ctx), kind, rel);
}

/** The order readHistory returns rows in: by id, plain code-unit order (a stable sort, so rows with one id keep the order of their shards). */
export const byIdOrder = (a: Row, b: Row): number => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);

/** Every row of a kind, validated, sorted by id. Holds the whole kind in memory: for a kind sharded by more than one file, prefer scanHistory or lib/history/lookup.ts. */
export function readHistory(ctx: HistoryCtx, kind: string): Row[] {
  const dir = dirOf(ctx), out: Row[] = [];
  for (const f of listHistoryFiles(dir, kind)) out.push(...readShardRows(dir, kind, f.rel));
  return out.sort(byIdOrder);
}

/** Calls `onRow(row, rel)` for every row of a kind: shard by shard in path order, each shard validated whole before its first row is handed out (the same refusals as
 * readHistory, raised before any row of the bad shard is seen), rows in file order. Memory: one shard. A caller that needs readHistory's order sorts what it keeps with byIdOrder. */
export function scanHistory(ctx: HistoryCtx, kind: string, onRow: (row: Row, rel: string) => void): void {
  const dir = dirOf(ctx);
  for (const f of listHistoryFiles(dir, kind)) for (const r of readShardRows(dir, kind, f.rel)) onRow(r, f.rel);
}

/** For each id the first shard (by path) that holds it, reading every shard of the kind; an id no shard holds is left out. The default `locate` of writeHistoryRows. */
function locateByScan(ctx: HistoryCtx, kind: string, ids: readonly string[]): Map<string, string> {
  const want = new Set(ids), out = new Map<string, string>();
  scanHistory(ctx, kind, (r, rel) => { const id = r.id as string; if (want.has(id) && !out.has(id)) out.set(id, rel); });
  return out;
}

export interface WriteOpts {
  /** The time of this retrieval (ISO 8601 UTC with Z): the `seen` of every row written, the `first_seen` of a new one and the `gone` date of a row marked gone. */
  seen: string;
  /** Ids of this kind the source no longer returns: each gets `gone` = `seen` (an id already gone keeps its earlier date; an unknown id is counted in `missing`). The row is kept. */
  gone?: readonly string[];
  /** Rewrite `seen` even for a row whose content did not change (default false: an unchanged row leaves its shard untouched, so a refresh rewrites only what changed). */
  touch?: boolean;
  /** Finds the ids of `gone`, called inside the transaction (under the store lock): for each id the first shard by path that holds it, as a path relative to the graph directory;
   * an id it leaves out is counted in `missing`. Only those shards (and the shards of `rows`) are read and written. Default locateByScan (reads every shard of the kind);
   * lib/history/lookup.ts answers from the index for the shards it holds unchanged. */
  locate?: (kind: string, ids: readonly string[]) => ReadonlyMap<string, string>;
}
export interface WriteResult { added: number; changed: number; unchanged: number; gone: number; missing: number; /** rows stored without their droppable field to keep a shard under its limit */ trimmed: number; shards: string[] }

const byId = (a: Row, b: Row): number => (String(a.id) < String(b.id) ? -1 : 1); // the ids of one shard are unique
const clean = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined));
const rowBytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/** Drops the kind's droppable field from the largest rows of a shard that is over its limit, until it fits; the number of rows trimmed. */
function trimToFit(next: Map<string, Row>, field: string): number {
  const size = (r: Row): number => rowBytes(canonicalRow(r)) + 1;
  let total = 0, trimmed = 0;
  const big: Array<[number, string]> = [];
  for (const [id, r] of next) { const n = size(r); total += n; if (r[field] !== undefined) big.push([n, id]); }
  big.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
  for (const [n, id] of big) {
    if (total <= MAX_SHARD_BYTES) break;
    const body = { ...next.get(id) } as Record<string, unknown>; delete body[field]; delete body.h;
    const row = { ...body, h: contentHash(body) } as Row;
    next.set(id, row); total -= n - size(row); trimmed++;
  }
  return trimmed;
}

/** Merges `rows` (drafts: the envelope without `seen`, `first_seen` and `h`) into the kind's shards by id and writes every shard that changed in one transaction.
 * A new row gets `first_seen` = `seen`; an existing row keeps its `first_seen`; `h` is recomputed; a row not mentioned stays as it is (a partial load never deletes). A row that comes back
 * without `gone` loses its `gone`. Nothing is written when any row is invalid, a shard would pass MAX_SHARD_BYTES, or a row MAX_ROW_BYTES. */
export function writeHistoryRows(ctx: HistoryCtx, kind: string, rows: readonly Row[], opts: WriteOpts): WriteResult {
  const dir = dirOf(ctx);
  kindOf(kind);
  if (!isTime(opts.seen)) throw new HistoryError('BAD_SEEN', '"seen" must be an ISO 8601 UTC time such as 2026-11-04T15:20:02.282Z');
  let st: fs.Stats | null = null; try { st = fs.statSync(dir); } catch { /* missing */ }
  if (!st?.isDirectory()) throw new HistoryError('NO_DIR', 'the graph directory does not exist: run plangraph setup init');
  const drafts = new Map<string, Row>();
  // no secret is stored, whoever read the row (docs/HISTORY.md, Secrets); before the hash, so a second load changes nothing
  redactRows(kind, rows, RUN).rows.forEach((r, i) => {
    const bad = validateRow(kind, r, { draft: true });
    if (bad) throw new HistoryError('BAD_ROW', `row ${i + 1}: ${bad}`);
    const id = r.id as string;
    if (drafts.has(id)) throw new HistoryError('DUPLICATE_ID', `row ${i + 1}: the id appears twice in this load`);
    drafts.set(id, clean(r));
  });
  const goneIds = new Set(opts.gone ?? []);
  const res: WriteResult = { added: 0, changed: 0, unchanged: 0, gone: 0, missing: 0, trimmed: 0, shards: [] };
  withTxn(dir, (tx) => {
    // the shards to merge into: those the drafts belong in, plus the shards that hold the ids marked gone (the first by path for each id, as a walk over every shard would find it)
    const targets = new Map<string, Row[]>(); // rel -> drafts
    for (const d of drafts.values()) { const rel = shardOfRow(kind, d); (targets.get(rel) ?? targets.set(rel, []).get(rel) as Row[]).push(d); }
    const rels = new Set<string>(targets.keys());
    if (goneIds.size) {
      const prefix = `${HISTORY_DIR}/${kind}/`;
      for (const rel of new Set((opts.locate ?? ((k, ids) => locateByScan(dir, k, ids)))(kind, [...goneIds]).values())) {
        if (!(rel.startsWith(prefix) && rel.endsWith('.jsonl') && isShardName(rel.slice(prefix.length, -'.jsonl'.length)))) throw new HistoryError('BAD_SHARD', `${kind}: a located shard is not a shard file of the kind`);
        rels.add(rel);
      }
    }
    for (const rel of [...rels].sort()) {
      let oldText = ''; try { oldText = readDataCapped(path.join(dir, rel), 64 * 1024 * 1024); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      if (rowBytes(oldText) > MAX_SHARD_BYTES) throw new HistoryError('OVERSIZE', `${rel}: the file is already larger than ${MAX_SHARD_BYTES} bytes`);
      const existing = oldText === '' ? new Map<string, Row>() : new Map(readShardRows(dir, kind, rel).map((r) => [r.id as string, r]));
      const next = new Map(existing);
      for (const d of targets.get(rel) ?? []) {
        const id = d.id as string, prev = existing.get(id);
        const read = d.gone === undefined || d.gone === null ? clean({ ...d, gone: undefined }) : d;
        let body = prev === undefined ? read : (keepRemoved(prev, read) as Row);
        if (body !== read) { const { h_content: _, ...rest } = body as Record<string, unknown>; body = rest as Row; }
        const h = contentHash(body);
        let same = prev !== undefined && prev.h === h;
        const field = kindOf(kind).droppable;
        // a row stored without its droppable field is the same row when the rest matches: reading it again changes nothing
        if (!same && prev && field !== undefined && prev[field] === undefined && (body as Record<string, unknown>)[field] !== undefined) {
          const bare = { ...body } as Record<string, unknown>; delete bare[field];
          if (contentHash(bare) === prev.h) { same = true; res.trimmed++; }
        }
        if (same && !opts.touch) { res.unchanged++; goneIds.delete(id); continue; }
        next.set(id, { ...body, first_seen: prev ? prev.first_seen : opts.seen, h, seen: opts.seen });
        if (prev) res.changed++; else res.added++;
        goneIds.delete(id); // a row in this load is by definition still there
      }
      for (const id of [...goneIds]) {
        const row = next.get(id);
        if (!row) continue;
        goneIds.delete(id);
        if (row.gone) continue; // already gone: the earlier date stays
        const body = { ...row, gone: opts.seen } as Record<string, unknown>; delete body.h;
        next.set(id, { ...body, h: contentHash(body), seen: opts.seen });
        res.gone++;
      }
      let text = shardText([...next.values()].sort(byId));
      const field = kindOf(kind).droppable;
      if (field !== undefined && rowBytes(text) > MAX_SHARD_BYTES) {
        res.trimmed += trimToFit(next, field);
        text = shardText([...next.values()].sort(byId));
      }
      if (text === oldText) continue;
      if (rowBytes(text) > MAX_SHARD_BYTES) throw new HistoryError('OVERSIZE', `${rel}: the shard would be ${rowBytes(text)} bytes, over the ${MAX_SHARD_BYTES} byte limit`);
      for (const r of next.values()) if (existing.get(r.id as string) !== r && rowBytes(canonicalRow(r)) > MAX_ROW_BYTES) throw new HistoryError('OVERSIZE', `${rel}: one row is larger than ${MAX_ROW_BYTES} bytes`);
      tx.write(rel, text);
      res.shards.push(rel);
    }
    res.missing = goneIds.size;
  });
  return res;
}
