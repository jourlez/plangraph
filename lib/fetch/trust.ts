// lib/fetch/trust.ts: the local list of fetch targets the user trusts. It lives OUTSIDE the work tree (CLAUDE_PLUGIN_DATA when set, else the
// user config directory: PLANGRAPH_CONFIG_DIR, $XDG_CONFIG_HOME/plangraph, ~/.config/plangraph), one file per user (`trusted-sites.json`), keyed by the
// site, not by the repository, mode 0600. A repository cannot commit its own trust: a target named only by committed config is never fetched until it is
// here, so a hostile repository cannot point the user's credentials at a target of its choice. The file is read as a trust root, with the rule of
// the Jira registry (src/jira-tenant.ts readRegistryText): the file and its directory must belong to the current user and carry no group or world
// write bit, and the file is opened with O_NOFOLLOW and checked on the open descriptor. A symlinked, oversized, foreign-owned or group or world
// writable file trusts nothing (fail closed), and trustProblems says why in one line (paths only, never content).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAtomicSafe } from '../fsafe.ts';
import { readAllowlist } from './allowlist.ts';

type Env = Readonly<Record<string, string | undefined>>;
// `<sys>:<target>`: a system name, a colon, then a target made of plain characters (no URL, no `..`, no control character).
const TARGET_RE = /^[a-z][a-z0-9-]{0,23}:[A-Za-z0-9._#@/-][A-Za-z0-9._#@/ -]{0,199}$/;
// The host of a `jira:` or `confluence:` target: non-empty dot-separated labels of lowercase letters, digits and hyphens, (the default port 443 is already stripped; no userinfo, no space, no empty label).
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
/** The shape of a `github:` repository (`owner/name`): no space, no flag, no shell character. The one shape `ingest fetch`, `setup connect` and the messages share. */
export const REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const targetOk = (t: unknown): t is string => typeof t === 'string' && TARGET_RE.test(t) && !t.includes('..') && !t.includes('://') && t === t.trim();

/** The user config directory: PLANGRAPH_CONFIG_DIR, else $XDG_CONFIG_HOME/plangraph, else ~/.config/plangraph, made absolute. The one rule of the trust list and the consent tokens (lib/consent/token.ts consentDir). */
export function userConfigDir(env: Env = process.env): string {
  if (env.PLANGRAPH_CONFIG_DIR) return path.resolve(env.PLANGRAPH_CONFIG_DIR);
  return path.join(env.XDG_CONFIG_HOME ? path.resolve(env.XDG_CONFIG_HOME) : path.join(env.HOME || os.homedir(), '.config'), 'plangraph');
}
/** The directory that holds the trust lists: CLAUDE_PLUGIN_DATA (absolute), else the user config directory. */
function trustDir(env: Env = process.env): string {
  const data = env.CLAUDE_PLUGIN_DATA;
  if (data && path.isAbsolute(data)) return path.join(data, 'trust');
  return path.join(userConfigDir(env), 'trust');
}
/** The one trust file of this user: `<trustDir>/trusted-sites.json`. */
export const trustFile = (env: Env = process.env): string => path.join(trustDir(env), 'trusted-sites.json');

/** The canonical form of a target, or null when its shape is invalid. For `jira:` and `confluence:` the host is lower-cased and loses a trailing dot and the default port (443). */
export function canonicalTarget(target: string): string | null {
  if (typeof target !== 'string' || target.includes('..')) return null; // checked before the host loses a dot: `jira:../x` must not become `jira:./x`
  const i = target.indexOf(':');
  if (i < 1) return targetOk(target) ? target : null;
  const sys = target.slice(0, i), rest = target.slice(i + 1);
  let out = target;
  if (sys === 'github' && !REPO_RE.test(rest)) return null;
  if (sys === 'jira' || sys === 'confluence') {
    const slash = rest.indexOf('/');
    let host = (slash < 0 ? rest : rest.slice(0, slash)).toLowerCase();
    if (host.endsWith(':443')) host = host.slice(0, -4);
    if (host.endsWith('.')) host = host.slice(0, -1);
    if (!HOST_RE.test(host)) return null;
    out = `${sys}:${host}${slash < 0 ? '' : rest.slice(slash)}`;
  }
  return targetOk(out) ? out : null;
}

const MAX_FILE = 1024 * 1024;
/**
 * The targets of this user's trust file. `problem`: why the file was not read (one line, paths only, never content), null when it was read or
 * is missing. `unsafe`: the file or its directory is not this user's alone (or is a symlink): trust() must not rewrite it either.
 */
function load(env: Env): { targets: string[]; problem: string | null; unsafe: boolean } {
  const f = trustFile(env), dir = path.dirname(f), none = (problem: string | null, unsafe = false) => ({ targets: [], problem, unsafe });
  const posix = process.platform !== 'win32' && typeof process.getuid === 'function';
  const foreign = (st: fs.Stats): boolean => posix && (st.uid !== (process.getuid as () => number)() || (st.mode & 0o022) !== 0);
  try { const d = fs.statSync(dir); if (!d.isDirectory() || foreign(d)) return none(`${dir} is not owned by you or is writable by group or others: trusted-sites.json ignored`, true); }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? none(null) : none(`${dir} cannot be read: trusted-sites.json ignored`, true); }
  let fd: number | undefined, text: string;
  try {
    fd = fs.openSync(f, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return none(`${f} is not a regular file: ignored`, true);
    if (foreign(st)) return none(`${f} is not owned by you or is writable by group or others: ignored`, true);
    if (st.size > MAX_FILE) return none(`${f} is larger than 1 MiB: ignored`);
    text = fs.readFileSync(fd, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return none(null);
    return code === 'ELOOP' ? none(`${f} is a symlink: ignored`, true) : none(`${f} cannot be read (${code ?? 'error'}): ignored`);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  let j: unknown;
  try { j = JSON.parse(text); } catch { return none(`${f} is not valid JSON: ignored`); }
  const t = j && typeof j === 'object' && !Array.isArray(j) && Object.hasOwn(j, 'targets') ? (j as { targets: unknown }).targets : null;
  if (!Array.isArray(t)) return none(`${f} must be {"targets": [...]}: ignored`);
  const bad = t.findIndex((x) => !targetOk(x));
  return bad >= 0 ? none(`${f}: entry ${bad + 1} is not a valid site, so the whole file is ignored`) : { targets: t as string[], problem: null, unsafe: false }; // one bad entry makes the whole file untrusted
}

/** True only when the canonical `target` is recorded in this user's list or in the organisation allowlist. A missing, symlinked, oversized, damaged or foreign-owned file trusts nothing. */
export function isTrusted(target: string, env: Env = process.env, stat?: Parameters<typeof readAllowlist>[1]): boolean {
  const c = canonicalTarget(target);
  return c !== null && (load(env).targets.includes(c) || readAllowlist(env, stat).sites.includes(c));
}

/** Why a trust source was ignored: the personal trust file (above) and the organisation allowlist (lib/fetch/allowlist.ts). One line each, paths and entry numbers only. Never throws. */
export function trustProblems(env: Env = process.env, stat?: Parameters<typeof readAllowlist>[1]): string[] {
  const p = load(env).problem;
  return [...(p === null ? [] : [p]), ...readAllowlist(env, stat).problems];
}

/** Record a target (canonical, idempotent, sorted); returns the file written. Throws on a malformed target, and when the trust file or its directory is not this user's alone (nothing written). */
export function trust(target: string, env: Env = process.env): string {
  const c = canonicalTarget(target);
  if (c === null) throw new Error('trust: "target" must be <system>:<target> with plain characters');
  const cur = load(env);
  if (cur.unsafe) throw new Error(`trust: refused: ${cur.problem}`);
  const list = [...new Set([...cur.targets, c])].sort();
  const f = trustFile(env);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  writeAtomicSafe(f, `${JSON.stringify({ targets: list })}\n`, { mode: 0o600 });
  return f;
}

/** The exact line the user must run to trust a target. */
export const trustLine = (target: string): string => `plangraph setup trust ${target}`;
