// lib/fetch/allowlist.ts: the organisation allowlist of fetch sites. Two sources, merged: `plangraph-allowed-sites.json` (`{ "sites": [...] }`) in the Claude Code
// managed directory (macOS /Library/Application Support/ClaudeCode, Linux and WSL /etc/claude-code; PLANGRAPH_MANAGED_DIR overrides it), and PLANGRAPH_ALLOWED_SITES
// (comma separated, for CI). The file counts only when an administrator controls it: a regular file, not a symlink, under 64 KiB, and either owned by root and
// not writable by group or others, or not writable by the current user. Anything else is ignored and reported as a problem line: it fails closed.
import fs from 'node:fs';
import path from 'node:path';
import { readCapped } from '../jsonl.ts';
import { canonicalTarget } from './trust.ts';

type Env = Readonly<Record<string, string | undefined>>;
type StatFn = (file: string) => fs.Stats;
export const ALLOWLIST_FILE = 'plangraph-allowed-sites.json';
const MAX_BYTES = 64 * 1024;

const managedDir = (env: Env): string => env.PLANGRAPH_MANAGED_DIR ? path.resolve(env.PLANGRAPH_MANAGED_DIR) : process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';

/** Why the file may not be trusted as administrator-controlled, or null when it may. */
function untrustworthy(st: fs.Stats): string | null {
  if (st.isSymbolicLink()) return 'is a symlink';
  if (!st.isFile()) return 'is not a regular file';
  if (st.size > MAX_BYTES) return 'is larger than 64 KiB';
  const others = (st.mode & 0o022) !== 0; // group or other write bit
  if (st.uid === 0) return others ? 'is owned by root but writable by group or others' : null;
  const me = process.getuid?.();
  const writable = st.uid === me ? (st.mode & 0o200) !== 0 : others;
  return writable ? 'is writable by the current user' : null;
}

function add(sites: Set<string>, problems: string[], raw: unknown, from: string): void {
  const c = typeof raw === 'string' ? canonicalTarget(raw) : null;
  if (c === null) problems.push(`${from}: ignored an invalid site entry`);
  else sites.add(c);
}

/** The allowed sites (canonical, de-duplicated) and one problem line per ignored file or entry. Never throws. */
export function readAllowlist(env: Env = process.env, stat: StatFn = fs.lstatSync): { sites: string[]; problems: string[] } {
  const sites = new Set<string>(), problems: string[] = [];
  const file = path.join(managedDir(env), ALLOWLIST_FILE);
  let present = true;
  try { stat(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') present = false; }
  if (present) {
    try {
      const why = untrustworthy(stat(file));
      if (why) problems.push(`${file} ${why}: ignored`);
      else {
        const j: unknown = JSON.parse(readCapped(file, MAX_BYTES, { follow: false }));
        const list = j && typeof j === 'object' && !Array.isArray(j) && Object.hasOwn(j, 'sites') ? (j as { sites: unknown }).sites : null;
        if (!Array.isArray(list)) problems.push(`${file} must be {"sites": [...]}: ignored`);
        else for (const s of list) add(sites, problems, s, file);
      }
    } catch (e) { problems.push(`${file} could not be read (${(e as NodeJS.ErrnoException).code ?? 'invalid JSON'}): ignored`); }
  }
  for (const s of (env.PLANGRAPH_ALLOWED_SITES ?? '').split(',').map((x) => x.trim()).filter(Boolean)) add(sites, problems, s, 'PLANGRAPH_ALLOWED_SITES');
  return { sites: [...sites], problems };
}
