// lib/history/people.ts: cache/git-people.json: `names` (`git:<email hash>` -> the author name git shows for it) and `activity` (`git:<email hash>` ->
// the ticket keys its commit messages name, with counts). Local (mode 0600), never committed, rebuilt from the log. It is the only place a git author
// name is kept; the email and the message text are never kept, and git.jsonl and git.cursor hold no name.
import path from 'node:path';
import { readCapped } from '../jsonl.ts';
import { writeAtomicSafe } from '../fsafe.ts';
import { cleanName } from './parse.ts';
import { keyId } from './key.ts';

const GIT_PEOPLE_FILE = 'cache/git-people.json';
const MAX_BYTES = 8 << 20, MAX_PEOPLE = 20000, MAX_KEYS = 2000, KEY_IN_TEXT = /\b[A-Z][A-Z0-9]*-\d+\b/g;
const KEY_SHAPE = /^[A-Z][A-Z0-9]*-\d+$/;
export type GitActivity = Record<string, Record<string, number>>;

/** The ticket keys a commit message names, each once, sorted. */
export const keysOf = (message: string): string[] => [...new Set(message.match(KEY_IN_TEXT) ?? [])].sort();
const REF = /^git:[0-9a-f]{16}$/;

/** The parsed file, or null when it is missing or malformed. With `key`, a file made under another key (its `kid`) reads as null: its refs are not this key's. */
function readFile(dir: string, key?: Buffer | string): unknown {
  let j: unknown;
  try { j = JSON.parse(readCapped(path.join(dir, GIT_PEOPLE_FILE), MAX_BYTES, { follow: false })); } catch { return null; }
  if (key !== undefined && !(j && typeof j === 'object' && (j as { kid?: unknown }).kid === keyId(key))) return null;
  return j;
}
/** True when the file exists and was made under this key. */
export const gitPeopleMatch = (dir: string, key: Buffer | string): boolean => readFile(dir, key) !== null;

/** The names on file; a missing or malformed file, and any entry that is not a git ref with a printable name, reads as absent. With `key`, only a file made under it counts. */
export function readGitPeople(dir: string, key?: Buffer | string): Record<string, string> {
  const j = readFile(dir, key);
  const names = j && typeof j === 'object' ? (j as { names?: unknown }).names : null;
  const out: Record<string, string> = {};
  if (names && typeof names === 'object' && !Array.isArray(names)) {
    for (const [ref, n] of Object.entries(names)) { if (REF.test(ref) && typeof n === 'string') { const c = cleanName(n); if (c) out[ref] = c; } }
  }
  return out;
}

/** The ticket-key counts per author ref; a missing or malformed file, and any entry that is not a git ref, a key and a positive integer, reads as absent. */
export function readGitActivity(dir: string, key?: Buffer | string): GitActivity {
  const j = readFile(dir, key);
  const act = j && typeof j === 'object' ? (j as { activity?: unknown }).activity : null;
  const out: GitActivity = {};
  if (act && typeof act === 'object' && !Array.isArray(act)) {
    for (const [ref, keys] of Object.entries(act)) {
      if (!REF.test(ref) || !keys || typeof keys !== 'object' || Array.isArray(keys)) continue;
      const k: Record<string, number> = {};
      for (const [key, n] of Object.entries(keys)) if (KEY_SHAPE.test(key) && Number.isSafeInteger(n) && (n as number) > 0) k[key] = n as number;
      if (Object.keys(k).length) out[ref] = k;
    }
  }
  return out;
}

/** Merges the names seen in this run over those on file (a name seen now is the current spelling) and writes the file, sorted by ref. `activity`, when
 * given, replaces the counts on file (they are recomputed from the whole window each run); undefined keeps them. */
export function writeGitPeople(root: string, dir: string, key: Buffer | string, seen: ReadonlyMap<string, string>, activity?: GitActivity): void {
  const all = { ...readGitPeople(dir, key), ...Object.fromEntries(seen) };
  const names: Record<string, string> = {};
  for (const r of Object.keys(all).sort().slice(0, MAX_PEOPLE)) names[r] = all[r] as string;
  const base = activity ?? readGitActivity(dir, key), act: GitActivity = {};
  for (const r of Object.keys(base).sort().slice(0, MAX_PEOPLE)) {
    const top = Object.entries(base[r] as Record<string, number>).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_KEYS).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    act[r] = Object.fromEntries(top);
  }
  writeAtomicSafe(path.join(dir, GIT_PEOPLE_FILE), `${JSON.stringify({ v: 2, kid: keyId(key), names, activity: act }, null, 2)}\n`, { root, mode: 0o600 });
}
