// lib/consent/token.ts: the single-use consent token behind the three gated actions (`setup trust`, `setup doctor --fix --alias`, `setup
// connect`). The consent hook (src/commands/consent.ts) mints one only when it answers "ask" for a command it can safely rewrite, and appends
// `--consent <token>` to that command through updatedInput; the person sees the rewritten command in Claude Code's dialog. The command then
// consumes it (src/commands/shared.ts consentGate). Controller ruling (Task 4): inside Claude Code (even on a terminal) and wherever stdin
// is not an interactive terminal, the gated actions require a valid token.
// A token is 128 random bits (32 lowercase hex), stored as the file `<user config dir>/consent/<token>` (directory 0700, file 0600, created
// exclusively), valid for 30 seconds from its creation and used once: consuming renames the file away first (only one caller can win the
// rename), then reads and deletes it. The file holds what the token approves: the action (`trust jira:host`, `alias NAME`, `connect TARGET`)
// and the real path of the folder the hook saw; a token for another action or folder is refused, and it is consumed by that attempt too
// (any presented token is spent, so a guess or a mismatch never leaves a usable token behind). A malformed token is refused before any path
// is built. Every error fails closed (no token minted: the hook asks without one; a token not consumed: the command refuses). The token is
// a bearer secret for its 30 seconds: nothing here prints or logs it.
// What it does: a gated command run where the hook cannot see it (inside a script, `npm test`, a shape the hook cannot rewrite) or because
// an agent followed a printed hint fails closed; and the command's own parsing must agree with what the dialog named (the binding).
// Inside Claude Code the token directory is the fixed one (lib/fetch/trust.ts configRoot): the environment cannot move it.
// What it does NOT do: stop a script written to defeat it. Such a script runs as the person and can write a token file here itself, or
// edit trusted-sites.json directly. And the hook mints at "ask" time, before the person decides: after a Deny the token stays valid on disk
// for up to 30 seconds, and a script that lists this directory can spend it on the very site that was refused.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configRoot } from '../fetch/trust.ts';

type Env = Readonly<Record<string, string | undefined>>;
/** What a token approves: the action (`trust jira:host`, `alias NAME`, `connect TARGET`) and the real path of the folder it runs in. */
export interface ConsentBinding { action: string; cwd: string }

const TOKEN_RE = /^[0-9a-f]{32}$/;
export const TOKEN_TTL_MS = 30_000;
const MAX_FILE = 8 * 1024;
const MAX_SWEEP = 256; // entries looked at per mint: a crowded directory cannot slow the hook down
const SKEW_MS = 5_000; // a token stamped this far in the future (clock step) is still refused beyond it

/** `<user config dir>/consent`: PLANGRAPH_CONFIG_DIR, else $XDG_CONFIG_HOME/plangraph, else ~/.config/plangraph, made absolute (lib/fetch/trust.ts userConfigDir, shared with the trust list). @throws inside Claude Code when the environment names a directory other than the fixed one (lib/fetch/trust.ts configRoot): no token is minted there and none is accepted from there. */
export function consentDir(env: Env = process.env): string {
  const root = configRoot(env);
  if (root.problem !== null) throw new Error(`consent: ${root.problem}`);
  return path.join(root.dir, 'consent');
}
const uid = (): number | null => (process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : null);
/** The token directory as a real directory of this user with no group or world bit (win32: owner and mode not checked). */
function dirOk(dir: string): boolean {
  const st = fs.lstatSync(dir), me = uid();
  return st.isDirectory() && (me === null || (st.uid === me && (st.mode & 0o077) === 0));
}

/** The action a classification or a command approves, as stored in the token: `trust T`, `alias NAME` or `connect T`. */
export function consentAction(kind: 'trust' | 'approve-alias' | 'connect' | 'harden' | 'workspace', subject: string): string {
  return `${kind === 'approve-alias' ? 'alias' : kind} ${subject}`;
}

/** Delete expired or unreadable entries (best effort, bounded). */
function sweep(dir: string, now: number): void {
  let names: string[] = [];
  try { names = fs.readdirSync(dir).slice(0, MAX_SWEEP); } catch { return; }
  for (const n of names) {
    try {
      const f = path.join(dir, n), st = fs.lstatSync(f);
      if (!st.isFile() || now - st.mtimeMs > TOKEN_TTL_MS || (TOKEN_RE.test(n) && expiredIn(f, now))) fs.unlinkSync(f);
    } catch { /* gone already, or not ours to remove */ }
  }
}
function expiredIn(file: string, now: number): boolean {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { created?: unknown }; return typeof j.created !== 'number' || now - j.created > TOKEN_TTL_MS; } catch { return true; }
}

/**
 * Mint a token valid for 30 seconds, optionally bound to what it approves (`opts.binding`; the hook always binds). Sweeps expired tokens
 * first. Throws on any error (the hook then asks without a token): never a token whose file was not written.
 */
export function mintConsentToken(env: Env = process.env, opts: { binding?: ConsentBinding; now?: number } = {}): string {
  const dir = consentDir(env), now = opts.now ?? Date.now();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!dirOk(dir)) throw new Error('consent: the token directory is not a private directory of this user');
  sweep(dir, now);
  const token = crypto.randomBytes(16).toString('hex'), file = path.join(dir, token);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try { fs.writeSync(fd, JSON.stringify({ v: 1, created: now, ...(opts.binding ? { action: opts.binding.action, cwd: opts.binding.cwd } : {}) })); }
  catch (e) { fs.closeSync(fd); try { fs.unlinkSync(file); } catch { /* best effort */ } throw e; }
  fs.closeSync(fd);
  return token;
}

/**
 * Consume `token`: true only when it is well formed, its file exists in the token directory (a regular file of this user, 0600, one link), it is at
 * most 30 seconds old, and (when `opts.expect` is given) it was bound to exactly that action and folder. A token minted with a binding is
 * refused without `opts.expect`. Any presented token is spent: the file is renamed away before it is read, so a second use, a concurrent
 * use, a mismatch and an expired token all leave nothing usable. Never throws.
 */
export function consumeConsentToken(token: string, env: Env = process.env, opts: { expect?: ConsentBinding; now?: number; why?: { reason?: string; unwritable?: string } } = {}): boolean {
  const no = (reason: string): false => { if (opts.why) opts.why.reason = reason; return false; }; // `why` (optional) receives the one reason a token was refused, for the message: never the token; `why.unwritable` is set when the token directory cannot be written here (a sandbox, a read-only mount), so the caller can name the route that works (src/commands/shared.ts routeText)
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return no('it is not a 32-character lowercase hex token'); // before any path is built
  let claimed = '';
  try {
    const dir = consentDir(env), now = opts.now ?? Date.now();
    try { if (!dirOk(dir)) return no(`the token directory ${dir} is not a private directory of this user`); }
    catch { return no(`the token directory ${dir} does not exist: the consent hook has not minted a token there, so the hook and this command read different config directories (the hook and the shell must see the same HOME, XDG_CONFIG_HOME and PLANGRAPH_CONFIG_DIR)`); }
    claimed = path.join(dir, `.used-${token}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    try { fs.renameSync(path.join(dir, token), claimed); } catch (e) { claimed = ''; const c = (e as NodeJS.ErrnoException)?.code; if (c === 'EPERM' || c === 'EACCES' || c === 'EROFS') { if (opts.why) opts.why.unwritable = c; return no(`the token directory ${dir} is not writable here (${c}): a sandbox or a read-only mount blocks the claim, so the token cannot be spent. Run it in your own terminal with the full path of this launcher (${process.argv[1] ?? 'plangraph'}; a plain terminal may not have plangraph on PATH). Or, if settings.json already lists the command in sandbox.excludedCommands (plangraph setup harden --apply adds the entries), restart Claude Code so the exclusion is read, then run it again and approve the dialog`); } return no(`it is unknown or was already used (a token works once, and the hook mints it only when it asks; looked in ${dir})`); } // the atomic claim: one winner; a missing file (used, never minted) throws
    const st = fs.lstatSync(claimed), me = uid();
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_FILE || (me !== null && (st.uid !== me || (st.mode & 0o077) !== 0))) return no('its file is not a private file of this user');
    const j = JSON.parse(fs.readFileSync(claimed, 'utf8')) as { v?: unknown; created?: unknown; action?: unknown; cwd?: unknown };
    if (j.v !== 1 || typeof j.created !== 'number' || !Number.isFinite(j.created)) return no('its file is damaged');
    if (j.created - now > SKEW_MS) return no(`it was minted ${Math.round((j.created - now) / 1000)} seconds in the future of this command's clock: the hook and this command read different clocks (a sandbox or container with its own time), so the age of a token cannot be told`); // never "answered too late": nobody was late
    if (now - j.created > TOKEN_TTL_MS) return no(`it is ${Math.round((now - j.created) / 1000)} seconds old and a token lives ${TOKEN_TTL_MS / 1000} (the dialog was answered too late, or the clock moved)`);
    const bound = j.action !== undefined || j.cwd !== undefined;
    if (!opts.expect) return bound ? no('it was approved for a specific command') : true;
    if (j.action !== opts.expect.action) { // name what differs: the query (the digests of both) or the command
      const split = (x: string): [string, string] => { const k = x.lastIndexOf(' jql:'); return k < 0 ? [x, ''] : [x.slice(0, k), x.slice(k + 5, k + 13)]; }, [a0, a1] = split(String(j.action)), [b0, b1] = split(opts.expect.action);
      return no(a0 === b0 && a1 !== b1 ? `it was approved for another query (digest ${a1}, this command's is ${b1}): the query of the command is not the one the dialog showed` : `it was approved for "${a0.slice(0, 80)}" but this command is "${b0.slice(0, 80)}"`);
    }
    if (j.cwd !== opts.expect.cwd) return no(`it was approved for the folder ${String(j.cwd).slice(0, 200)} but this command runs in ${opts.expect.cwd.slice(0, 200)}`);
    return true;
  } catch (e) { const m = String((e as Error)?.message ?? ''); return no(m.startsWith('consent: ') ? m.slice(9) : 'its file could not be read'); } // `consent: ...` is consentDir's own reason (a config directory the environment moved inside Claude Code)
  finally { if (claimed) try { fs.unlinkSync(claimed); } catch { /* never claimed, or gone */ } }
}
