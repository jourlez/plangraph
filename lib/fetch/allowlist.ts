// lib/fetch/allowlist.ts: the organisation allowlist of fetch sites. Two sources, merged: `plangraph-allowed-sites.json` (`{ "sites": [...] }`) in the Claude Code
// managed directory (macOS /Library/Application Support/ClaudeCode, Linux and WSL /etc/claude-code; PLANGRAPH_MANAGED_DIR overrides it), and PLANGRAPH_ALLOWED_SITES
// (comma separated, for CI). Inside Claude Code both variables read as unset (lib/trustenv.ts trustVar): only the file in the default managed directory counts there. The file counts only when an administrator controls it: a regular file, not a symlink, under 64 KiB, owned by root and
// not writable by group or others, inside a directory that root owns the same way. Anything else is ignored and reported as a problem line: it fails closed.
import fs from 'node:fs';
import path from 'node:path';
import { readCapped } from '../jsonl.ts';
import { canonicalTarget } from './trust.ts';
import { trustVar } from '../trustenv.ts';

type Env = Readonly<Record<string, string | undefined>>;
type StatFn = (file: string) => fs.Stats;
export const ALLOWLIST_FILE = 'plangraph-allowed-sites.json';
const MAX_BYTES = 64 * 1024;

const managedDir = (env: Env, over = trustVar(env, 'PLANGRAPH_MANAGED_DIR')): string => over ? path.resolve(over) : process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';

/** Why the file may not be trusted as administrator-controlled, or null when it may: only a regular file under 64 KiB owned by root with no group or other write bit. */
function fileProblem(st: fs.Stats): string | null {
  if (st.isSymbolicLink()) return 'is a symlink';
  if (!st.isFile()) return 'is not a regular file';
  if (st.size > MAX_BYTES) return 'is larger than 64 KiB';
  if (st.uid !== 0) return 'is not owned by root';
  return (st.mode & 0o022) !== 0 ? 'is writable by group or others' : null;
}
/** Same rule for the managed directory: a user who owns or can write it could swap the file. */
function dirProblem(st: fs.Stats): string | null {
  if (!st.isDirectory()) return 'is not a directory';
  if (st.uid !== 0) return 'is not owned by root';
  return (st.mode & 0o022) !== 0 ? 'is writable by group or others' : null;
}

/** `n`: the 1-based number of the entry in its source; a problem names the number, never the value. */
function add(sites: Set<string>, problems: string[], raw: unknown, from: string, n: number): void {
  const c = typeof raw === 'string' ? canonicalTarget(raw) : null;
  if (c === null) problems.push(`${from}: ignored entry ${n} (not a valid site)`);
  else sites.add(c);
}

/** The allowed sites (canonical, de-duplicated) and one problem line per ignored file or entry. Never throws. */
export function readAllowlist(env: Env = process.env, stat: StatFn = fs.lstatSync): { sites: string[]; problems: string[] } {
  const sites = new Set<string>(), problems: string[] = [];
  const dir = managedDir(env), file = path.join(dir, ALLOWLIST_FILE);
  let present = true;
  try { stat(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') present = false; }
  if (present) {
    try {
      // Residual: the file could be swapped between these stats and the read (TOCTOU); an administrator-owned directory makes that need root. follow:false is kept.
      const dirWhy = dirProblem(stat(dir)), why = fileProblem(stat(file));
      if (dirWhy) problems.push(`${dir} ${dirWhy}: ${ALLOWLIST_FILE} ignored`);
      else if (why) problems.push(`${file} ${why}: ignored`);
      else {
        const j: unknown = JSON.parse(readCapped(file, MAX_BYTES, { follow: false }));
        const list = j && typeof j === 'object' && !Array.isArray(j) && Object.hasOwn(j, 'sites') ? (j as { sites: unknown }).sites : null;
        if (!Array.isArray(list)) problems.push(`${file} must be {"sites": [...]}: ignored`);
        else for (const [i, s] of list.entries()) add(sites, problems, s, file, i + 1);
      }
    } catch (e) { problems.push(`${file} could not be read (${(e as NodeJS.ErrnoException).code ?? 'invalid JSON'}): ignored`); }
  }
  for (const [i, s] of (trustVar(env, 'PLANGRAPH_ALLOWED_SITES') ?? '').split(',').map((x) => x.trim()).filter(Boolean).entries()) add(sites, problems, s, 'PLANGRAPH_ALLOWED_SITES', i + 1);
  return { sites: [...sites], problems };
}
