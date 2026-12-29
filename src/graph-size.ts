// src/graph-size.ts: what keeps the graph directory from growing without bound, and the lines of `setup doctor` that say how large its parts are.
// Old schedule versions leave the disk after a write (keepScheduleVersions; `maintain compact --keep-versions N` is the same rule run by hand); the object store of a
// workspace graph is packed after its commit (lib/workspace.ts packGraph, called by src/cli.ts); a temp file of a killed index build goes at the next build or refresh (src/db.ts).
import fs from 'node:fs';
import path from 'node:path';
import { makeGit } from '../lib/gitsafe.ts';
import { checkFormat } from '../lib/store.ts';
import { currentVersion } from '../lib/store2/batches.ts';
import { withTxn } from '../lib/store2/txn.ts';
import { graphObjects, PACK_LOOSE } from '../lib/workspace.ts';
import { INDEX_FILE, TEMP_MAX_AGE_MS } from './db.ts';

/** How many schedule versions stay on disk beside the current one when `schedules.keep_versions` of config.json does not say. */
const KEEP_VERSIONS = 20;
const VERSION_FILE = /^v\d+-[0-9a-f]{8}\.jsonl$/;
const versionFiles = (dir: string): string[] => { try { return fs.readdirSync(path.join(dir, 'schedules')).filter((f) => VERSION_FILE.test(f)); } catch { return []; } };

/** `schedules.keep_versions` of config.json: a whole number from 1 on is the number of versions kept; 0 keeps every version; anything else (or no key) is KEEP_VERSIONS. */
function keepVersionsOf(config: unknown): number {
  const s = config !== null && typeof config === 'object' ? (config as Record<string, unknown>).schedules : undefined;
  const n = s !== null && typeof s === 'object' ? (s as Record<string, unknown>).keep_versions : undefined;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : KEEP_VERSIONS;
}

/** How many schedule versions are on disk, and whether schedules/CURRENT names one of them. */
export function versionState(dir: string): { count: number; current: boolean } {
  const names = versionFiles(dir), current = currentVersion(dir);
  return { count: names.length, current: current !== null && names.includes(`${current}.jsonl`) };
}

/** Removes old schedule versions from the disk of the graph directory `dir`, keeping the current one and the `keep` newest. Only a version git holds unchanged is removed, so it
 * stays recoverable (`git log -- <graph>/schedules`). Nothing is removed unless schedules/CURRENT holds one version name and that version is on disk: with merge conflict markers
 * in it, or a name without a file, no one can say which version is the current one. Nothing reads a version file that is not the current one: every version file holds the whole schedule with its archives
 * (`status --versions` and `status --changes` read the current file). Throws what git throws when the schedules are in no repository or the repository has no commit. */
export function pruneVersions(dir: string, keep: number): { removed: number; uncommitted: number } {
  const sched = path.join(dir, 'schedules');
  const names = versionFiles(dir), current = currentVersion(dir);
  if (current === null || !names.includes(`${current}.jsonl`)) return { removed: 0, uncommitted: 0 };
  const num = (f: string): number => Number(/^v(\d+)-/.exec(f)?.[1]);
  const old = names.sort((a, b) => num(b) - num(a)).slice(keep).filter((f) => f !== `${current}.jsonl`);
  if (!old.length) return { removed: 0, uncommitted: 0 };
  const lines = (a: string[]): Set<string> => new Set(a.filter(Boolean));
  const git = makeGit(sched);
  const tracked = lines(git('ls-files', '-z', '--', '.').split('\0')), changed = lines(git('diff', '--name-only', '-z', '--relative', 'HEAD', '--', '.').split('\0'));
  const gone = old.filter((f) => tracked.has(f) && !changed.has(f));
  if (gone.length) withTxn(dir, (tx) => { for (const f of gone) tx.remove(`schedules/${f}`); });
  return { removed: gone.length, uncommitted: old.length - gone.length };
}

/** After a command that wrote: the versions past `schedules.keep_versions` leave the disk (pruneVersions). Returns how many were removed. Never throws: a graph in no git
 * repository, a repository without a commit, an unreadable config and a graph of a data format this plangraph does not write keep every version (`setup doctor` then says how many there are). */
export function keepScheduleVersions(ctx: { dir: string; config(): unknown }): number {
  try {
    const keep = keepVersionsOf(ctx.config());
    if (keep === 0 || versionFiles(ctx.dir).length <= keep + 1) return 0; // the usual case: one directory listing, no git
    checkFormat(ctx.dir);
    return pruneVersions(ctx.dir, keep).removed;
  } catch { return 0; }
}

// ---------- setup doctor ----------
const MB = 1 << 20;
const mb = (bytes: number): string => `${Math.round(bytes / MB)} MB`;
/** The bytes of everything under `p` (a link is counted as a link, never followed) and the number of files. */
function sizeOf(p: string): { bytes: number; files: number } {
  let st: fs.Stats; try { st = fs.lstatSync(p); } catch { return { bytes: 0, files: 0 }; }
  if (!st.isDirectory()) return { bytes: st.size, files: 1 };
  let bytes = 0, files = 0, ents: string[] = [];
  try { ents = fs.readdirSync(p); } catch { /* unreadable: counted as empty */ }
  for (const e of ents) { const s = sizeOf(path.join(p, e)); bytes += s.bytes; files += s.files; }
  return { bytes, files };
}
const PARTS: ReadonlyArray<readonly [string, string]> = [['history', 'history'], ['.git', 'git repository'], ['schedules', 'schedules'], ['cache', 'cache'], ['nodes', 'nodes'], ['events', 'events'], ['runs', 'runs']];

/** `setup doctor`: one line with the size of the graph directory and of each part of 1 MB or more (largest first), then one warning for each part that is past its bound.
 * Fixed words and numbers only; files are measured, never read. Info only: the exit code of doctor does not change. */
export function sizeLines(ctx: { dir: string; config(): unknown }, now: number = Date.now()): string[] {
  let top: string[]; try { top = fs.readdirSync(ctx.dir); } catch { return []; }
  const part = new Map<string, number>(), temps: fs.Stats[] = [];
  let total = 0;
  for (const name of top) {
    const s = sizeOf(path.join(ctx.dir, name)); total += s.bytes;
    const isTemp = name.startsWith(`${INDEX_FILE}.tmp-`);
    if (isTemp) { try { temps.push(fs.lstatSync(path.join(ctx.dir, name))); } catch { /* gone meanwhile */ } }
    const label = isTemp ? 'index temp files' : name.startsWith(INDEX_FILE) ? 'index' : (PARTS.find(([n]) => n === name)?.[1] ?? 'other');
    part.set(label, (part.get(label) ?? 0) + s.bytes);
  }
  const shown = [...part].filter(([, b]) => b >= MB).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([l, b]) => `${l} ${mb(b)}`);
  const out = [total < 10 * MB ? 'graph size: under 10 MB' : `graph size: ${mb(total)} (${shown.join(', ')})`];
  const obj = graphObjects(ctx.dir);
  if (obj && obj.loose >= 2 * PACK_LOOSE) out.push(`warning: graph size: ${obj.loose} loose objects in the graph repository (they are packed from ${PACK_LOOSE} on): the next writing command that is not a hook packs them and says so; if this line stays, run \`git fsck\` in the graph directory`);
  let keep = KEEP_VERSIONS; try { keep = keepVersionsOf(ctx.config()); } catch { /* a bad config is reported by the data checks */ }
  const versions = versionFiles(ctx.dir).length;
  if (keep > 0 && versions > keep + 1) out.push(`warning: graph size: ${versions} schedule versions on disk, ${versions - keep - 1} more than schedules.keep_versions (${keep}) keeps: the next command that writes removes those git holds unchanged (a version git does not hold stays)`);
  const stale = temps.filter((t) => now - t.mtimeMs > TEMP_MAX_AGE_MS);
  if (stale.length) out.push(`warning: graph size: ${stale.length} temp file${stale.length === 1 ? '' : 's'} of a stopped index build (${mb(stale.reduce((n, t) => n + t.size, 0))}): the next index build or session start removes ${stale.length === 1 ? 'it' : 'them'} (\`plangraph maintain build\`)`);
  return out;
}
