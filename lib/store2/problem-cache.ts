// The problem cache: what the store check found in the node files and the history shards, kept in cache/store-problems.json by `maintain build` so that `status` and `check` do not
// parse every node file and every history shard again on each run (about 2.5 s of a 4 s `check` on a 220 MB graph). Derived data, never a source of truth, and only ever trusted
// when it provably describes the files as they are now: the key is a hash of (path, size, mtime, inode, ctime) of every file under nodes/ and history/, so any edit, addition,
// removal or replacement of such a file changes it; a file touched in the last 2 seconds before the cache was written is treated as possibly changed (the same racy-entry rule as the
// index's own source_file table), and an unreadable, altered or older-format cache is ignored. The batch files under events/, runs/ and schedules/ are small and are always read live.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeAtomicSafe } from '../fsafe.ts';
import type { StoreViolation } from './check.ts';
import type { HistoryViolation } from '../history/check.ts';

const CACHE_FILE = 'cache/store-problems.json', VERSION = 1, RACY_MS = 2000;
export interface ProblemCache { node: StoreViolation[]; hist: HistoryViolation[]; damaged: string[] }
interface Stored extends ProblemCache { v: number; key: string }

/** Every file under nodes/ and history/ (relative paths, sorted), any name and any depth; a symlink counts as a file and is never followed. */
function* walk(root: string, rel: string): Generator<string> {
  let ents: fs.Dirent[];
  try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; } // a missing directory has no files
  for (const e of ents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) yield* walk(root, r); else yield r;
  }
}
/** The key of the files the node and history scans read, and the newest change time among them (ms). */
function signature(root: string): { key: string; newest: number } {
  const h = crypto.createHash('sha256');
  let newest = 0;
  for (const top of ['nodes', 'history']) {
    h.update(`${top}\0`);
    for (const rel of walk(root, top)) {
      let st: fs.Stats; try { st = fs.lstatSync(path.join(root, rel)); } catch { continue; } // gone since the listing: the next listing differs
      newest = Math.max(newest, st.mtimeMs, st.ctimeMs);
      h.update(`${rel}\0${st.size}\0${st.mtimeMs}\0${st.ino}\0${st.ctimeMs}\0`);
    }
  }
  return { key: h.digest('hex'), newest };
}

/** The cached scans when they describe the files as they are now, else null (no cache, damaged, another version, a changed file, or a file too new to trust). */
export function readProblemCache(root: string): ProblemCache | null {
  let raw: string, written: number;
  try { const f = path.join(root, CACHE_FILE), st = fs.lstatSync(f); if (st.isSymbolicLink()) return null; written = st.mtimeMs; raw = fs.readFileSync(f, 'utf8'); } catch { return null; } // when it was written is the file's own time, so the content is the same on every run
  let c: Stored;
  try { c = JSON.parse(raw) as Stored; } catch { return null; }
  if (c === null || typeof c !== 'object' || c.v !== VERSION || typeof c.key !== 'string' || !Array.isArray(c.node) || !Array.isArray(c.hist) || !Array.isArray(c.damaged)) return null;
  const now = signature(root);
  if (now.key !== c.key || now.newest >= written - RACY_MS) return null;
  return { node: c.node, hist: c.hist, damaged: c.damaged };
}

/** Scans the node files and the history shards with `scan` and keeps the result (best effort: the build never fails because of it), returning the scans either way. Only when the
 *  graph's .gitignore ignores cache/, as for every other derived file, and only when no file under nodes/ or history/ changed while `scan` ran. */
export function writeProblemCache(root: string, scan: () => ProblemCache): ProblemCache {
  let before: string | null = null;
  try { before = signature(root).key; } catch { /* no cache is written */ }
  const scans = scan();
  try {
    const gi = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim());
    if (before === null || !gi.some((l) => l === 'cache/' || l === '/cache/' || l === 'cache')) return scans;
    const now = signature(root);
    if (now.key !== before) return scans; // a file changed during the scan: the scans may not describe it
    const body: Stored = { v: VERSION, key: before, ...scans };
    writeAtomicSafe(path.join(root, CACHE_FILE), `${JSON.stringify(body)}\n`, { root });
  } catch { /* a cache that cannot be written is simply absent */ }
  return scans;
}
