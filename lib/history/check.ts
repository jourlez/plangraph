// plangraph check and maintain fmt for the history tier: what git cannot guarantee about history/<kind>/<shard>.jsonl. Read-only except fmtHistory.
// A violation is {code, path, line, fix} like the store's (lib/store2/check.ts): path is relative to the graph directory, line is 0 when the problem is the whole file.
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicSafe, assertInside } from '../fsafe.ts';
import { readDataCapped } from '../jsonl.ts';
import { KINDS, MAX_SHARD_BYTES } from './kinds.ts';
import { canonicalRow, contentHash, shardText } from './envelope.ts';
import { redactRow } from '../secrets/redact.ts';
import { HISTORY_DIR, isShardName, listHistoryFiles, shardOfRow, streamShard } from './shards.ts';
import { validateRow } from './validate.ts';

export type HistoryCode = 'BAD_LINE' | 'BAD_SCHEMA' | 'WRONG_KIND' | 'WRONG_SHARD' | 'UNSORTED_SHARD' | 'BAD_HASH' | 'DUPLICATE_ID' | 'OVERSIZE' | 'NOT_CANONICAL' | 'SYMLINK' | 'CONFLICT_MARKERS' | 'SECRET_IN_HISTORY';
export interface HistoryViolation { code: HistoryCode; path: string; line: number; fix: string }

const MARKER_RE = /^(<{7}( |$)|={7}$|>{7}( |$)|\|{7}( |$))/;
const FIX: Readonly<Record<HistoryCode, string>> = {
  BAD_LINE: 'every line must be one JSON object: restore the shard from git or re-run the source that wrote it',
  BAD_SCHEMA: 'the row breaks docs/HISTORY.md: re-run the source that wrote it',
  WRONG_KIND: 'a shard holds rows of the kind of its directory only (history/<kind>/<shard>.jsonl): move or delete it',
  WRONG_SHARD: 'the row belongs in another shard: re-run the source that wrote it, which places every row',
  UNSORTED_SHARD: 'rows must be sorted by id: run plangraph maintain fmt',
  BAD_HASH: 'h is not the hash of the row (it was edited by hand): re-run the source that wrote it',
  DUPLICATE_ID: 'two rows hold the same id: keep one and delete the other',
  OVERSIZE: `a shard is at most ${MAX_SHARD_BYTES} bytes: split the source into smaller units`,
  NOT_CANONICAL: 'run plangraph maintain fmt',
  SYMLINK: 'a shard must be a regular file: replace the link with the file',
  SECRET_IN_HISTORY: 'a row holds a password or key: run plangraph maintain scrub (then --write), and rotate the value',
  CONFLICT_MARKERS: 'resolve the merge conflict (keep both rows when ids differ), then run plangraph maintain fmt',
};

/** Every violation under history/ of the graph directory `root`, once per code and file (the first line where it occurs), sorted by path, line and code. */
export function checkHistory(root: string): HistoryViolation[] {
  const out: HistoryViolation[] = [], base = path.join(root, HISTORY_DIR);
  const add = (code: HistoryCode, rel: string, line: number, fix?: string): void => { out.push({ code, path: rel, line, fix: fix ?? FIX[code] }); };
  let top: fs.Dirent[]; try { top = fs.readdirSync(base, { withFileTypes: true }); } catch { return []; }
  // anything that is not a kind directory holding regular .jsonl files is misplaced
  const files: string[] = [];
  const walk = (abs: string, rel: string, depth: number): void => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isSymbolicLink()) add('SYMLINK', r, 0);
      else if (e.isDirectory()) walk(path.join(abs, e.name), r, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl') && depth >= 1) files.push(r);
      else add('WRONG_KIND', r, 0, `history/ holds only history/<kind>/<shard>.jsonl files: remove ${JSON.stringify(e.name.slice(0, 40))}`);
    }
  };
  for (const e of top) {
    const r = `${HISTORY_DIR}/${e.name}`;
    if (e.isDirectory() && KINDS.has(e.name)) walk(path.join(base, e.name), r, 1);
    else if (e.isSymbolicLink()) add('SYMLINK', r, 0);
    else add('WRONG_KIND', r, 0, `history/ holds only a directory per kind (${[...KINDS.keys()].slice(0, 3).join(', ')}, ...): remove ${JSON.stringify(e.name.slice(0, 40))}`);
  }
  for (const rel of files.sort()) checkShard(root, rel, add);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line !== b.line ? a.line - b.line : a.code < b.code ? -1 : 1)); // one violation per code and file, so two never tie
}

function checkShard(root: string, rel: string, add: (code: HistoryCode, rel: string, line: number, fix?: string) => void): void {
  const abs = path.join(root, rel), kind = rel.split('/')[1] as string, shard = rel.slice(`${HISTORY_DIR}/${kind}/`.length, -'.jsonl'.length);
  if (fs.lstatSync(abs).size > MAX_SHARD_BYTES) { add('OVERSIZE', rel, 0); return; }
  if (!isShardName(shard)) add('WRONG_SHARD', rel, 0, 'the file name is not a shard name (lower-case letters, digits and ._~- only)');
  const seen = new Set<string>(), once = new Set<string>();
  let prev: string | null = null;
  const note = (code: HistoryCode, n: number, fix?: string): void => { if (!once.has(code)) { once.add(code); add(code, rel, n, fix); } };
  let text: string;
  try { text = readDataCapped(abs, MAX_SHARD_BYTES); } // a shard is read whole here: it is at most MAX_SHARD_BYTES, and the file's own bytes (BOM, CR, last newline) are part of the check
  catch (e) { const c = (e as { code?: string }).code; add(c === 'ELOOP' || c === 'SYMLINK' ? 'SYMLINK' : c === 'TOO_LARGE' ? 'OVERSIZE' : 'BAD_LINE', rel, 0); return; }
  if (text.charCodeAt(0) === 0xfeff) note('NOT_CANONICAL', 1);
  const ls = text.replace(/^\uFEFF/, '').split('\n');
  if (ls[ls.length - 1] === '') ls.pop(); else note('NOT_CANONICAL', ls.length); // split gives at least one piece: a last piece that is not empty is a last line without its newline
  for (let i = 0; i < ls.length; i++) {
    const n = i + 1, raw = ls[i] as string, line = raw.replace(/\r$/, '');
    if (line !== raw) note('NOT_CANONICAL', n);
    if (line === '') { note('NOT_CANONICAL', n); continue; }
    if (MARKER_RE.test(line)) { note('CONFLICT_MARKERS', n); continue; }
    let row: unknown; try { row = JSON.parse(line); } catch { note('BAD_LINE', n); continue; }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) { note('BAD_LINE', n); continue; }
    const r = row as Record<string, unknown>;
    if (r.kind !== kind) { note('WRONG_KIND', n); continue; }
    const bad = validateRow(kind, r);
    if (bad) { note('BAD_SCHEMA', n, `${bad.slice(0, 160)}: re-run the source that wrote it`); continue; }
    const id = r.id as string;
    if (seen.has(id)) note('DUPLICATE_ID', n); else if (prev !== null && id < prev) note('UNSORTED_SHARD', n);
    seen.add(id); if (prev === null || id > prev) prev = id;
    if (r.h !== contentHash(r)) note('BAD_HASH', n);
    if (redactRow(kind, r).findings.length) note('SECRET_IN_HISTORY', n);
    if (shardOfRow(kind, r) !== rel) note('WRONG_SHARD', n);
    if (line !== canonicalRow(r)) note('NOT_CANONICAL', n);
  }
}

/** maintain fmt: rewrites every shard whose rows all parse into canonical form (rows sorted by id, canonical lines, LF, one trailing newline); returns their paths (sorted). A shard with a bad line, a conflict marker or a repeated id is left alone: plangraph check names it. */
export function fmtHistory(root: string): string[] {
  const done: string[] = [];
  for (const f of listHistoryFiles(root)) {
    const abs = path.join(root, f.rel);
    let st: fs.Stats; try { st = fs.lstatSync(abs); } catch { continue; }
    if (!st.isFile() || st.size > MAX_SHARD_BYTES) continue;
    const rows: Record<string, unknown>[] = [], ids = new Set<string>();
    let ok = true;
    try {
      streamShard(abs, (line) => {
        if (!ok) return;
        let r: unknown; try { r = JSON.parse(line); } catch { ok = false; return; }
        if (r === null || typeof r !== 'object' || Array.isArray(r) || typeof (r as { id?: unknown }).id !== 'string' || ids.has((r as { id: string }).id) || MARKER_RE.test(line)) { ok = false; return; }
        ids.add((r as { id: string }).id); rows.push(r as Record<string, unknown>);
      });
    } catch { continue; }
    if (!ok) continue;
    const text = shardText(rows);
    let old = ''; try { old = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    if (text === old) continue;
    assertInside(root, abs);
    writeAtomicSafe(abs, text, { root });
    done.push(f.rel);
  }
  return done.sort();
}
