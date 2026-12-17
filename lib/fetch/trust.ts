// lib/fetch/trust.ts: the local list of fetch targets the user trusts. It lives OUTSIDE the work tree (CLAUDE_PLUGIN_DATA when set, else the
// user config directory: PLANGRAPH_CONFIG_DIR, $XDG_CONFIG_HOME/plangraph, ~/.config/plangraph), one file per user (`trusted-sites.json`), keyed by the
// site, not by the repository, mode 0600. Inside Claude Code the place is fixed (configRoot below): `<account home>/.config/plangraph`, with
// the account home taken from the operating system, never from the environment; a directory the environment names elsewhere is not read. A repository cannot commit its own trust: a target named only by committed config is never fetched until it is
// here, so a hostile repository cannot point the user's credentials at a target of its choice. The file is read as a trust root, with the rule of
// the Jira registry (src/jira-tenant.ts readRegistryText): the file and its directory must belong to the current user and carry no group or world
// write bit, and the file is opened with O_NOFOLLOW and checked on the open descriptor. A symlinked, oversized, foreign-owned or group or world
// writable file trusts nothing (fail closed), and trustProblems says why in one line (paths only, never content).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAtomicSafe } from '../fsafe.ts';
import { readAllowlist } from './allowlist.ts';
import { ignoredTrustLine, insideClaudeCode } from '../trustenv.ts';
import { openNoFollow } from '../platform-fs.ts';

type Env = Readonly<Record<string, string | undefined>>;
// `<sys>:<target>`: a system name, a colon, then a target made of plain characters (no URL, no `..`, no control character).
const TARGET_RE = /^[a-z][a-z0-9-]{0,23}:[A-Za-z0-9._#@/-][A-Za-z0-9._#@/ -]{0,199}$/;
// The host of a `jira:` or `confluence:` target: non-empty dot-separated labels of lowercase letters, digits and hyphens, (the default port 443 is already stripped; no userinfo, no space, no empty label).
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
/** The shapes of the targets of the Azure sources (lib/fetch/az.ts): an Azure DevOps organization name (letters, digits, hyphen; 1 to 50), and a subscription or tenant GUID (stored lower-case). */
const ADO_ORG_RE = /^[A-Za-z0-9-]{1,50}$/;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The shape of a `github:` repository (`owner/name`): no space, no flag, no shell character. The one shape `ingest fetch`, `setup connect` and the messages share. */
export const REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
// A `jira:` or `confluence:` target whose host carries a port other than the default (a Data Center host such as `jira.corp.example:8443`): the one form with a second colon.
const PORT_TARGET_RE = /^(?:jira|confluence):[a-z0-9.-]{1,253}:[1-9]\d{0,4}(?:\/[A-Za-z0-9._#@/ -]{0,199})?$/;
const targetOk = (t: unknown): t is string => typeof t === 'string' && (TARGET_RE.test(t) || PORT_TARGET_RE.test(t)) && !t.includes('..') && !t.includes('://') && t === t.trim();

/** The user config directory the environment names: PLANGRAPH_CONFIG_DIR, else $XDG_CONFIG_HOME/plangraph, else ~/.config/plangraph, made absolute. The one rule of the trust list, the Jira registry (src/jira-tenant.ts) and the consent tokens (lib/consent/token.ts consentDir). Every reader and writer of a file in it checks configRoot(env).problem first. */
export function userConfigDir(env: Env = process.env): string {
  if (env.PLANGRAPH_CONFIG_DIR) return path.resolve(env.PLANGRAPH_CONFIG_DIR);
  return path.join(env.XDG_CONFIG_HOME ? path.resolve(env.XDG_CONFIG_HOME) : path.join(env.HOME || os.homedir(), '.config'), 'plangraph');
}

const osHome = (): string | null => { try { return os.userInfo().homedir || null; } catch { return null; } };
let homeOf: (env: Env) => string | null = osHome;
/**
 * The home directory of the operating system account (the password database through os.userInfo, never $HOME): the anchor of configRoot.
 * setAccountHome replaces it for tests, in process only: nothing in the environment, on the command line or in a file can set it, so
 * using it needs code that already runs as the person. `null` puts the real one back.
 */
export function setAccountHome(fn: ((env: Env) => string | null) | null): void { homeOf = fn ?? osHome; }
/** The account home (see setAccountHome), or null when the operating system gives none. */
export const accountHome = (env: Env = process.env): string | null => homeOf(env);

/** The real path of `p`: of its deepest existing ancestor, then the remaining names (a path that does not exist yet still compares). */
function realish(p: string): string {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; ) {
    try { return path.join(fs.realpathSync.native(cur), ...rest); } catch { /* not there: try its parent */ }
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(p);
    rest.unshift(path.basename(cur)); cur = up;
  }
}

/**
 * The config directory and, inside Claude Code, why it must not be used (else null). Inside Claude Code the environment cannot move a trust
 * root: a repository (the `env` block of a committed .claude/settings.json) or an agent (`PLANGRAPH_CONFIG_DIR=/tmp/x plangraph ...`) could
 * otherwise point plangraph at a directory that holds a registry and a trust list of its own making. The only directory read or written
 * there is `<account home>/.config/plangraph` (the same real path counts, so a link from there to another directory of yours works). A
 * directory the environment names elsewhere is refused, not replaced: nothing is read from it and nothing is written, and the line says so.
 * Outside Claude Code (a terminal, CI) the environment decides as before and `problem` is always null.
 */
export function configRoot(env: Env = process.env): { dir: string; problem: string | null } {
  const dir = userConfigDir(env);
  if (!insideClaudeCode(env)) return { dir, problem: null };
  const home = homeOf(env);
  if (!home || !path.isAbsolute(home)) return { dir, problem: 'the home directory of your account cannot be determined, so inside Claude Code no plangraph config directory is read or written' };
  const fixed = path.join(home, '.config', 'plangraph');
  if (realish(dir) === realish(fixed)) return { dir, problem: null };
  return { dir, problem: `inside Claude Code plangraph reads and writes its trust files only in ${fixed}; the environment (PLANGRAPH_CONFIG_DIR, XDG_CONFIG_HOME or HOME) names ${dir}, which is not read or written. Unset the variable, or make ${fixed} a link to that directory` };
}

/** The directory that holds the trust list: CLAUDE_PLUGIN_DATA (absolute) outside Claude Code, else the user config directory. Inside Claude Code CLAUDE_PLUGIN_DATA does not move it (configRoot). */
function trustDir(env: Env = process.env): string { return path.join(secretsDir(env), 'trust'); }
/** Where plangraph keeps what is secret or personal to the user: CLAUDE_PLUGIN_DATA (absolute) outside Claude Code, else the user config directory. The trust list and the pseudonym key live under it, so a test that isolates one isolates the other. */
export function secretsDir(env: Env = process.env): string {
  const data = env.CLAUDE_PLUGIN_DATA;
  return data && path.isAbsolute(data) && !insideClaudeCode(env) ? data : userConfigDir(env);
}
/** The one trust file of this user: `<trustDir>/trusted-sites.json`. */
export const trustFile = (env: Env = process.env): string => path.join(trustDir(env), 'trusted-sites.json');

/** The canonical form of a target, or null when its shape is invalid. For `jira:` and `confluence:` the host is lower-cased and loses a trailing dot and the default port (443); another port (1 to 65535) is kept, so a host on a port is its own target. */
export function canonicalTarget(target: string): string | null {
  if (typeof target !== 'string' || target.includes('..')) return null; // checked before the host loses a dot: `jira:../x` must not become `jira:./x`
  const i = target.indexOf(':');
  if (i < 1) return targetOk(target) ? target : null;
  const sys = target.slice(0, i), rest = target.slice(i + 1);
  let out = target;
  if (sys === 'github' && !REPO_RE.test(rest)) return null;
  if (sys === 'ado') { if (!ADO_ORG_RE.test(rest)) return null; }
  if (sys === 'azure' || sys === 'entra' || sys === 'sharepoint') { const g = rest.toLowerCase(); if (!GUID_RE.test(g)) return null; out = `${sys}:${g}`; }
  if (sys === 'jira' || sys === 'confluence') {
    const slash = rest.indexOf('/');
    let host = (slash < 0 ? rest : rest.slice(0, slash)).toLowerCase(), port = '';
    const pm = /^([^:]*):([1-9]\d{0,4})$/.exec(host);
    if (pm) { host = pm[1] as string; if (Number(pm[2]) > 65535) return null; port = pm[2] === '443' ? '' : `:${pm[2]}`; } // both groups matched
    if (host.endsWith('.')) host = host.slice(0, -1);
    if (!HOST_RE.test(host)) return null;
    out = `${sys}:${host}${port}${slash < 0 ? '' : rest.slice(slash)}`;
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
  const root = configRoot(env).problem;
  if (root !== null) return none(`${root}: trusted-sites.json ignored`, true); // before any file of that directory is touched
  const posix = process.platform !== 'win32' && typeof process.getuid === 'function';
  const foreign = (st: fs.Stats): boolean => posix && (st.uid !== (process.getuid as () => number)() || (st.mode & 0o022) !== 0);
  try { const d = fs.statSync(dir); if (!d.isDirectory() || foreign(d)) return none(`${dir} is not owned by you or is writable by group or others: trusted-sites.json ignored`, true); }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? none(null) : none(`${dir} cannot be read: trusted-sites.json ignored`, true); }
  let fd: number | undefined, text: string;
  try {
    fd = openNoFollow(f, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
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

declare const PROOF: unique symbol; // type-only: no object carries the brand without a cast, and a cast is not in PROVEN
/**
 * Proof that a canonical target was trusted when it was asked: the ONLY thing that unlocks a credential (src/jira-tenant.ts
 * tenantCredentials) or the `gh` runner (src/fetch-runners.ts). Only proveTrusted makes one, and only after isTrusted said yes.
 */
export type SiteProof = { readonly target: string; readonly [PROOF]: true };
const PROVEN = new WeakSet<object>(); // by identity: a copy, a spread or a hand-built object is not a proof
/** The proof for `target`, or null when it is malformed or not trusted (this user's trust file or the organisation allowlist). */
export function proveTrusted(target: string, env: Env = process.env, stat?: Parameters<typeof readAllowlist>[1]): SiteProof | null {
  const c = canonicalTarget(target);
  if (c === null || !isTrusted(c, env, stat)) return null;
  const p = Object.freeze({ target: c }) as SiteProof; // as SiteProof: the brand is type-only; the object is recorded on the next line
  PROVEN.add(p);
  return p;
}
/** true only for an object proveTrusted returned. */
export const isSiteProof = (p: unknown): p is SiteProof => typeof p === 'object' && p !== null && PROVEN.has(p);

/** Why a trust source was ignored: the personal trust file (above), the organisation allowlist (lib/fetch/allowlist.ts) and the trust variables that do not count inside Claude Code (lib/trustenv.ts). One line each, paths, names and entry numbers only. Never throws. */
export function trustProblems(env: Env = process.env, stat?: Parameters<typeof readAllowlist>[1]): string[] {
  const p = load(env).problem, ignored = ignoredTrustLine(env);
  return [...(p === null ? [] : [p]), ...readAllowlist(env, stat).problems, ...(ignored === null ? [] : [ignored])];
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
