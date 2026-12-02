// lib/fetch/trust.ts: the local list of fetch targets the user trusts. It lives OUTSIDE the work tree (CLAUDE_PLUGIN_DATA when set, else the
// user config directory: PLANGRAPH_CONFIG_DIR, $XDG_CONFIG_HOME/plangraph, ~/.config/plangraph), one file per user (`trusted-sites.json`), keyed by the
// site, not by the repository, mode 0600. A repository cannot commit its own trust: a target named only by committed config is never fetched until it is
// here, so a hostile repository cannot point the user's credentials at a target of its choice. A symlinked or oversized file trusts nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAtomicSafe } from '../fsafe.ts';
import { readCapped } from '../jsonl.ts';
import { readAllowlist } from './allowlist.ts';

type Env = Readonly<Record<string, string | undefined>>;
// `<sys>:<target>`: a system name, a colon, then a target made of plain characters (no URL, no `..`, no control character).
const TARGET_RE = /^[a-z][a-z0-9-]{0,23}:[A-Za-z0-9._#@/-][A-Za-z0-9._#@/ -]{0,199}$/;
// The host of a `jira:` or `confluence:` target: non-empty dot-separated labels of lowercase letters, digits and hyphens, (the default port 443 is already stripped; no userinfo, no space, no empty label).
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
/** The shape of a `github:` repository (`owner/name`): no space, no flag, no shell character. The one shape `ingest fetch`, `setup connect` and the messages share. */
export const REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const targetOk = (t: unknown): t is string => typeof t === 'string' && TARGET_RE.test(t) && !t.includes('..') && !t.includes('://') && t === t.trim();

/** The directory that holds the trust lists: CLAUDE_PLUGIN_DATA (absolute), else the user config directory. */
function trustDir(env: Env = process.env): string {
  const data = env.CLAUDE_PLUGIN_DATA;
  if (data && path.isAbsolute(data)) return path.join(data, 'trust');
  const base = env.PLANGRAPH_CONFIG_DIR ? path.resolve(env.PLANGRAPH_CONFIG_DIR) : path.join(env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : path.join(env.HOME || os.homedir(), '.config'), 'plangraph');
  return path.join(base, 'trust');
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

function load(env: Env): string[] {
  try {
    const j: unknown = JSON.parse(readCapped(trustFile(env), 1024 * 1024, { follow: false }));
    if (!j || typeof j !== 'object' || Array.isArray(j)) return [];
    const t = Object.hasOwn(j, 'targets') ? (j as { targets: unknown }).targets : null;
    return Array.isArray(t) && t.every(targetOk) ? t : []; // one bad entry makes the whole file untrusted
  } catch { return []; }
}

/** True only when the canonical `target` is recorded in this user's list or in the organisation allowlist. A missing, symlinked, oversized or damaged file trusts nothing. */
export function isTrusted(target: string, env: Env = process.env, stat?: Parameters<typeof readAllowlist>[1]): boolean {
  const c = canonicalTarget(target);
  return c !== null && (load(env).includes(c) || readAllowlist(env, stat).sites.includes(c));
}

/** Record a target (canonical, idempotent, sorted); returns the file written. Throws on a malformed target. */
export function trust(target: string, env: Env = process.env): string {
  const c = canonicalTarget(target);
  if (c === null) throw new Error('trust: "target" must be <system>:<target> with plain characters');
  const list = [...new Set([...load(env), c])].sort();
  const f = trustFile(env);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  writeAtomicSafe(f, `${JSON.stringify({ targets: list })}\n`, { mode: 0o600 });
  return f;
}

/** The exact line the user must run to trust a target. */
export const trustLine = (target: string): string => `plangraph setup trust ${target}`;
