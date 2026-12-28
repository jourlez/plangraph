// The problem cache: what the store check found in the node files and the history shards, kept in cache/store-problems.json by `maintain build` so that `status` and `check` do not
// parse every node file and every history shard again on each run (about 2.5 s of a 4 s `check` on a 220 MB graph). Derived data, never a source of truth, and only ever trusted
// when it provably describes the files as they are now: the key is a hash of (path, size, mtime, inode, ctime) of every file under nodes/ and history/, so any edit, addition,
// removal or replacement of such a file changes it; a file touched in the last 2 seconds before the cache was written is treated as possibly changed (the same racy-entry rule as the
// index's own source_file table), and an unreadable, altered or older-format cache is ignored, as is one written by another plangraph version (its check rules may differ). The two scans are kept and trusted separately, each under the key of its own directory: a plan
// write changes a file under nodes/ and leaves the history scan (the expensive one: every shard is parsed) valid. The batch files under events/, runs/ and schedules/ are small and are always read live.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeAtomicSafe } from '../fsafe.ts';
import { TOOL_VERSION } from '../version.ts';
import type { StoreViolation } from './check.ts';
import type { HistoryViolation } from '../history/check.ts';

const CACHE_FILE = 'cache/store-problems.json', VERSION = 2, RACY_MS = 2000;
/** The scan of the node files: the violations and the paths the readers skip. */
export interface NodeScan { node: StoreViolation[]; damaged: string[] }
export interface ProblemCache extends NodeScan { hist: HistoryViolation[] }
/** What the cache holds that is still valid: each scan, or null when a file under its directory changed. */
export interface CachedScans { nodes: NodeScan | null; hist: HistoryViolation[] | null }
interface Stored extends ProblemCache { v: number; tool: string; nodeKey: string; histKey: string }
const NONE: CachedScans = Object.freeze({ nodes: null, hist: null });

/** Every file under nodes/ and history/ (relative paths, sorted), any name and any depth; a symlink counts as a file and is never followed. */
function* walk(root: string, rel: string): Generator<string> {
  let ents: fs.Dirent[];
  try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; } // a missing directory has no files
  for (const e of ents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) yield* walk(root, r); else yield r;
  }
}
/** The key of the files one scan reads (every file under `top`: nodes or history), and the newest change time among them (ms). */
function signature(root: string, top: 'nodes' | 'history'): { key: string; newest: number } {
  const h = crypto.createHash('sha256');
  let newest = 0;
  h.update(`${top}\0`);
  for (const rel of walk(root, top)) {
    let st: fs.Stats; try { st = fs.lstatSync(path.join(root, rel)); } catch { continue; } // gone since the listing: the next listing differs
    newest = Math.max(newest, st.mtimeMs, st.ctimeMs);
    h.update(`${rel}\0${st.size}\0${st.mtimeMs}\0${st.ino}\0${st.ctimeMs}\0`);
  }
  return { key: h.digest('hex'), newest };
}

/** Each cached scan that describes its files as they are now; a scan is null with no cache, a damaged one, another format or plangraph version, a changed file under its directory, or a file there too new to trust. */
export function readProblemCache(root: string): CachedScans {
  let raw: string, written: number;
  try { const f = path.join(root, CACHE_FILE), st = fs.lstatSync(f); if (st.isSymbolicLink()) return NONE; written = st.mtimeMs; raw = fs.readFileSync(f, 'utf8'); } catch { return NONE; } // when it was written is the file's own time, so the content is the same on every run
  let c: Stored;
  try { c = JSON.parse(raw) as Stored; } catch { return NONE; }
  if (c === null || typeof c !== 'object' || c.v !== VERSION || c.tool !== TOOL_VERSION || typeof c.nodeKey !== 'string' || typeof c.histKey !== 'string' || !Array.isArray(c.node) || !Array.isArray(c.hist) || !Array.isArray(c.damaged)) return NONE;
  const valid = (top: 'nodes' | 'history', key: string): boolean => { const now = signature(root, top); return now.key === key && now.newest < written - RACY_MS; };
  return { nodes: valid('nodes', c.nodeKey) ? { node: c.node, damaged: c.damaged } : null, hist: valid('history', c.histKey) ? c.hist : null };
}

/** Brings the cache up to date and returns both scans: a scan that is still valid is kept as it is, the other is run now (`scan.nodes`, `scan.hist`). The result is stored best effort (the build never
 *  fails because of it): only when the graph's .gitignore ignores cache/, as for every other derived file, and only when no file under nodes/ or history/ changed while a scan ran. */
export function writeProblemCache(root: string, scan: { nodes: () => NodeScan; hist: () => HistoryViolation[] }): ProblemCache {
  let before: { nodes: string; history: string } | null = null;
  try { before = { nodes: signature(root, 'nodes').key, history: signature(root, 'history').key }; } catch { /* no cache is written */ }
  const kept = readProblemCache(root);
  const scans: ProblemCache = { ...(kept.nodes ?? scan.nodes()), hist: kept.hist ?? scan.hist() };
  try {
    const gi = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim());
    if (before === null || !gi.some((l) => l === 'cache/' || l === '/cache/' || l === 'cache')) return scans;
    if (signature(root, 'nodes').key !== before.nodes || signature(root, 'history').key !== before.history) return scans; // a file changed during a scan: the scans may not describe it
    const body: Stored = { v: VERSION, tool: TOOL_VERSION, nodeKey: before.nodes, histKey: before.history, ...scans };
    writeAtomicSafe(path.join(root, CACHE_FILE), `${JSON.stringify(body)}\n`, { root });
  } catch { /* a cache that cannot be written is simply absent */ }
  return scans;
}
