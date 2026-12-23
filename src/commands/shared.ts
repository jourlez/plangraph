// Helpers shared by the command groups in src/commands/. Commands take (ctx, args), print through ctx.io, return an exit code.
// Heavy library modules are imported on first use inside the command, so a command never pays for modules it does not need.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readCapped } from '../../lib/jsonl.ts';
import { hasClaudeAncestor } from '../../lib/consent/ancestry.ts';
import { openStore, kindFile, SRC_KINDS, GRAPH_KINDS } from '../../lib/planstore.ts';
import { oneLine, fence } from '../../lib/sanitize.ts';
import { buildModel } from '../../lib/model.ts';
import { assertInside } from '../../lib/fsafe.ts';
import { PlangraphError, errText } from '../errors.ts';
import { INDEX_FILE, NO_PLANGRAPH_MESSAGE } from '../db.ts';
import { hasSteer } from '../../lib/steer.ts';
import { indexRows } from '../db.ts';
import type { Ctx, Args } from '../context.ts';
import type { Model, Ticket, Edge, ScheduleRow, PlanRecord } from '../../lib/model.ts';
import { parseSnapshotJsonl, toLegacyMap } from '../../lib/tracker.ts';
import type { LegacyIssue } from '../../lib/tracker.ts';
import type { CapacityRow, Sprint } from '../../lib/graph/files.ts';
import type { OpenItem } from '../../lib/openitems.ts';
import { readIdentityMap, autoIdentities, IDENTITY_FILE } from '../../lib/identity.ts';
import { historyObs } from './history-obs.ts';
import { loadRegistry } from '../jira-tenant.ts';
import { effectiveStatuses } from './done-source.ts';
import { consumeConsentToken } from '../../lib/consent/token.ts';
import { configRoot } from '../../lib/fetch/trust.ts';
import { insideClaudeCode } from '../../lib/trustenv.ts';
import type { IdentityMap } from '../../lib/identity.ts';
import { relPosix } from '../../lib/relpath.ts';
/** A Map that the code reads only with keys it holds (built from the same key list, or checked with has() first): get() is never undefined. */
export type Dense<K, V> = Omit<Map<K, V>, 'get'> & { get(key: K): V };

export { capOf } from '../../lib/model.ts';
/** An io that drops everything: the unattended refresh, the card and the bootstrap run commands whose output nobody reads. */
const noop = (): void => {};
export const quietIo = (): Ctx['io'] => ({ out: noop, err: noop, raw: noop, outBlock: noop, data: noop });
export const SEED = path.join(import.meta.dirname, '../../seed/learnings.seed.jsonl');
export const CUR = "version='current'";
export const KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/;
export { isTicketKey } from './keys.ts';
export const MAX_DATA = 64 * 1024 * 1024;
// Every file the index and the open-items list are derived from (the card's freshness line and `card --line` use the same list).
export const SRC_FILES = Object.freeze(SRC_KINDS.map(kindFile));
/** The seven graph files (the same list as GRAPH_FILES in lib/graph/files.ts, which a test pins; a literal here keeps that module off the start-up path).
 * Kept apart from SRC_FILES: a graph file adds to the card digest only when it is present, so a directory without one keeps its 0.3.0 digest. */
export const GRAPH_SRC_FILES = Object.freeze(GRAPH_KINDS.map(kindFile));

const SAID_BAD = new WeakMap<object, Set<string>>();
/** Prints `BAD_CONFIG <key>` lines once per run: a run is the context's `flags` object, which `setup takeover` shares with every command it calls, so a bad key is named once, not once per command. */
export function sayBadConfig(ctx: Ctx, lines: readonly string[]): void {
  const k = (ctx.flags ?? ctx) as object, seen = SAID_BAD.get(k) ?? new Set<string>();
  SAID_BAD.set(k, seen);
  for (const l of lines) if (!seen.has(l)) { seen.add(l); ctx.io.out(l); }
}
export const dbFile = (ctx: Ctx): string => path.join(ctx.dir, INDEX_FILE);
export const rel = (ctx: Ctx, p: string): string => relPosix(ctx.root, p) || '.';
export const verbose = (args: Args): boolean => Boolean(args.values.verbose);
export const isPlaced = (s: { owner?: unknown; sprint?: unknown } | null | undefined): s is { owner: string; sprint: number } => !!s && typeof s.owner === 'string' && s.owner !== '' && Number.isInteger(s.sprint);

/** One fence around already-prepared lines of untrusted text (each line should come from oneLine, so no record spans two lines and no
 * tag can be forged). The nonce is derived from the body, as in lib/integrations/openwolf.ts, so the same input gives the same bytes and
 * no entry can predict its own fence. The body is never cut here: callers bound the number and length of lines first. */
export function fenceLines(src: string, lines: string[]): string {
  const body = lines.join('\n');
  return fence(src, body, { src, nonce: crypto.createHash('sha256').update(body).digest('hex').slice(0, 8), max: body.length + 16 });
}
/** The same fence as fenceLines, as an array of single lines for ctx.io.outBlock (an item may hold an intended second line). */
export const fenceBlock = (src: string, lines: string[]): string[] => fenceLines(src, lines).split('\n');
/** Lines for a capped list, one output line each: the fence (opener, body lines, closing tag) around the first `max` items, then
 * `... N more <what>` OUTSIDE the fence when some were left out. */
export function fencedList<T>(src: string, items: T[], max: number, line: (item: T) => string, what: string): string[] {
  if (!items.length) return [];
  const out = fenceBlock(src, items.slice(0, max).map(line));
  if (items.length > max) out.push(`... ${items.length - max} more ${what}`);
  return out;
}

// ---------- exact follow-up commands (the `next` array of the --json envelope) ----------
// A data value (a key, an owner, a kind) is used only when it is shell-safe as is: bare letters, digits and `:._/-`, or a short name
// with single spaces, which is double-quoted. Anything else drops the whole command (no escaping games with untrusted text).
const BARE = /^[A-Za-z0-9][A-Za-z0-9:._\/-]{0,119}$/, SPACED = /^[A-Za-z0-9][A-Za-z0-9._-]*(?: [A-Za-z0-9._-]+){1,5}$/;
export const shellArg = (s: unknown): string | null => { const t = typeof s === 'string' || typeof s === 'number' ? String(s) : ''; return BARE.test(t) ? t : t.length <= 60 && SPACED.test(t) ? `"${t}"` : null; };
/** `plangraph <words>`: a plain string word is our own literal; a word given as [value] is data and must pass shellArg. null when unsafe. */
export function nextCommand(words: Array<string | unknown[]>): string | null {
  const out: string[] = [];
  for (const x of words) { const a = Array.isArray(x) ? shellArg(x[0]) : x; if (a === null) return null; out.push(a); }
  return `plangraph ${out.join(' ')}`;
}
/** A string our own library composed (a rule detail, a fix) for --json data: one sanitized line, capped, `<untrusted` neutralized,
 * other characters (such as `<=`) kept. Names that came straight from data use oneLine instead. */
export const dataText = (s: unknown, max = 200): string => errText(String(s ?? ''), max);
/** The first `max` distinct non-null commands. */
export const nextList = (cmds: Array<string | null | undefined>, max = 3): string[] => [...new Set((cmds.filter(Boolean) as string[]))].slice(0, max); // filter(Boolean) dropped null and undefined

/** No graph directory: exit 2 with `try: plangraph setup init` (src/errors.ts NO_PLANGRAPH). Throws when ctx.dir is not a directory. */
export function needBrain(ctx: Ctx): void {
  let ok = false; try { ok = fs.statSync(ctx.dir).isDirectory(); } catch { /* missing */ }
  if (!ok) throw new PlangraphError('NO_PLANGRAPH', NO_PLANGRAPH_MESSAGE);
}
// The repo's own CLAUDE.md files (root and .claude/): read only (plangraph never writes them), through readCapped (regular file, 1 MiB), and
// only when the real path stays inside the repository (a symlink leaving it, a directory, an oversized or unreadable file are skipped).
// Nothing from the text is printed: the result is two booleans. A file swapped between the realpath check and the open could be read once.
export function claudeSteer(ctx: Ctx): { exists: boolean; steered: boolean } {
  let exists = false, steered = false;
  for (const f of [path.join(ctx.root, 'CLAUDE.md'), path.join(ctx.root, '.claude', 'CLAUDE.md')]) {
    let text: string; try { assertInside(ctx.root, f); text = readCapped(f, 1024 * 1024); } catch { continue; }
    exists = true; if (hasSteer(text, rel(ctx, ctx.dir))) steered = true;
  }
  return { exists, steered };
}
/** A usage or data error with a long-standing message and no hint (the message already says what to do). */
export const usage = (message: string): PlangraphError => new PlangraphError('USAGE', message);

/**
 * The other two routes to a gated action, named in a refusal of the token path: the plangraph MCP tool (src/mcp-consent.ts; Claude Code shows its
 * permission prompt on every call in every permission mode, and the server runs outside the Bash sandbox, so it works where the sandbox stops the token
 * claim) and the exact command for a plain terminal outside Claude Code. `input` is the tool input that names what is granted.
 */
export interface GateRoute { tool: string; input: Record<string, string>; terminal: string }
/** The callable name Claude Code gives a tool of the plugin's server: `mcp__plugin_<plugin>_<server>__<tool>` (https://code.claude.com/docs/en/mcp, "Tools from a plugin-bundled MCP server"). */
export const PLUGIN_TOOL_PREFIX = 'mcp__plugin_plangraph_plangraph__';
/**
 * One sentence naming the MCP tool, its input, and the terminal command; it leads the refusal because an error line is cut at 400 characters
 * (src/errors.ts errorLines). A `folder` is shown as a placeholder: errorLines prints the repository path as `.`, which the tool would refuse.
 */
export function routeText(r: GateRoute): string {
  const input = Object.hasOwn(r.input, 'folder') ? { ...r.input, folder: '<absolute path of this repository>' } : r.input;
  return `use the MCP tool ${PLUGIN_TOOL_PREFIX}${r.tool} ${JSON.stringify(input)} (it asks you each call and works in the sandbox) or, in a terminal outside Claude Code, ${r.terminal}`;
}
/** A shell word for a terminal command shown to the person: plain words as they are, anything else single-quoted. */
export const shellWord = (s: string): string => (/^[A-Za-z0-9._:/@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/**
 * How a gated action learns that a person agreed: `approve(command, action)` returns true when the agreement came from a dialog or a prompt (no further
 * question), false when the command's own terminal path must still ask, and throws (exit 2, nothing written) when there is no agreement. The CLI passes
 * tokenApprover (the consent token or a terminal, consentGate); the MCP tools pass promptApprover (the person answered Claude Code's prompt for the call).
 * The work of each gated action is one function that takes an Approver (src/commands/trust.ts trustSite, connect.ts connectSite, plan.ts
 * approveAliasHere, harden.ts applyHardening), so the two routes run the same code.
 */
export type Approver = (command: string, action: string, opts?: { elsewhere?: string; invalidTail?: string; route?: GateRoute }) => boolean;
/** The CLI route: the consent token the hook appended (`--consent TOKEN`), or a terminal outside Claude Code (consentGate). */
export const tokenApprover = (ctx: Ctx, token: unknown): Approver => (command, action, o = {}) => consentGate(ctx, command, action, token, o.elsewhere, o.invalidTail, o.route);
/**
 * The MCP route: the person approved Claude Code's prompt for a tool call whose input named `approved` (the same consentAction string the command
 * computes). The command recomputes its action from what it parsed and must reach exactly this string, or it refuses: the prompt cannot approve one
 * thing and the server do another. Inside Claude Code a config directory the environment moved is refused first, as consentGate does.
 */
export function promptApprover(ctx: Ctx, approved: string): Approver {
  return (command, action) => {
    const root = configRoot(ctx.env).problem;
    if (root !== null) throw usage(`${command}: ${root}; nothing was written`);
    if (action !== approved) throw usage(`${command}: this request would do something other than what was approved (${oneLine(action, 120)}); nothing was written`);
    return true;
  };
}

const ALLOWLIST_HINT = 'In CI or a script, list the site in the organisation allowlist (PLANGRAPH_ALLOWED_SITES or the managed plangraph-allowed-sites.json) instead';
/**
 * The consent rule of the four gated actions: `setup trust`, `setup doctor --fix --alias`, `setup connect` and `setup harden --apply` (controller ruling, Task 4;
 * lib/consent/token.ts). `action` is what the command is about to approve (consentAction: `trust jira:host`, `alias NAME`, `connect T`, `harden settings`).
 * - `--consent TOKEN` given: the token must be valid, unused, at most 30 s old and bound to this action and this folder (its real path), or
 *   the command refuses (exit 2) and writes nothing. The token is spent by the attempt either way. Returns true (approved by the dialog).
 * - No token inside Claude Code (lib/trustenv.ts insideClaudeCode: CLAUDECODE or CLAUDE_CODE_ENTRYPOINT): refuses (exit 2), even with a terminal on stdin (a pseudo-terminal from
 *   script(1) is not a person). A `!` command the person types has no dialog: the message says to use a terminal outside Claude Code.
 * - No token, outside Claude Code, an interactive terminal on stdin: returns false; the command's own terminal path runs unchanged.
 * - No token and no terminal (a script, CI): refuses (exit 2), naming what to do. The organisation allowlist
 *   (PLANGRAPH_ALLOWED_SITES, the managed plangraph-allowed-sites.json; lib/fetch/allowlist.ts) is read by ingest fetch itself and needs no
 *   command, so CI keeps working through it (inside Claude Code only the managed file counts: lib/trustenv.ts).
 * - Inside Claude Code, a config directory the environment moved away from the fixed one (lib/fetch/trust.ts configRoot): refuses first.
 * Never prints the token.
 */
export function consentGate(ctx: Ctx, command: string, action: string, token: unknown, elsewhere = ALLOWLIST_HINT, invalidTail = '', route?: GateRoute): boolean {
  const root = configRoot(ctx.env).problem; // inside Claude Code the environment cannot move the trust files: said before the token is looked at
  if (root !== null) throw usage(`${command}: ${root}; nothing was written`);
  if (token !== undefined) {
    let cwd = ''; try { cwd = fs.realpathSync.native(path.resolve(ctx.cwd ?? process.cwd())); } catch { cwd = ''; }
    const why: { reason?: string; unwritable?: string } = {};
    if (typeof token === 'string' && cwd && consumeConsentToken(token, ctx.env, { expect: { action, cwd }, why })) return true;
    const reason = typeof token !== 'string' ? 'it is not a string' : why.reason ?? 'the folder of the command cannot be resolved';
    if (why.unwritable !== undefined && route) throw usage(`${command}: the consent token directory is not writable here (${why.unwritable}, a sandbox): ${routeText(route)}. Nothing was written. Details: ${reason}`); // a sandbox: no token can ever be spent here, so the MCP tool is the route that works
    throw usage(`${command}: the consent token is not valid: ${reason}; nothing was written. Inside Claude Code, run the command again and approve the dialog: the plangraph consent hook adds a new token${invalidTail}`);
  }
  // Inside Claude Code a terminal proves nothing (a script wrapped in script(1) has a pseudo-terminal): refuse without a token, even on a TTY.
  // An agent can unset the markers and run the command under a pseudo-terminal (`env -u CLAUDECODE script -q /dev/null plangraph ...`): a terminal on stdin proves
  // nothing while a Claude Code process is an ancestor (lib/consent/ancestry.ts). A chain that cannot be read keeps the terminal path. The real `ps` is read only on the real environment.
  if (insideClaudeCode(ctx.env) || (ctx.stdin?.isTTY && (ctx.procs !== undefined || ctx.env === process.env) && hasClaudeAncestor(ctx.procs))) throw usage(`${command} needs your approval inside Claude Code: ${route ? `${routeText(route)}. Or ask Claude to run it as one plain command so the dialog appears (a ! command gets none). Nothing was written` : 'ask Claude to run it as a plain command so the permission dialog appears; approving the dialog adds the consent token. A command you type with ! gets no dialog: approve it in your own terminal outside Claude Code instead. Nothing was written'}${invalidTail}`); // with a route, the tool leads: an error line stops at 400 characters (src/errors.ts)
  if (ctx.stdin?.isTTY) return false;
  throw usage(`${command} needs an interactive terminal on stdin or a consent token from the Claude Code dialog; nothing was written. ${elsewhere}`);
}
export const dataError = (message: string, hint?: string): PlangraphError => new PlangraphError('DATA', message, hint ? { hint } : {});

/** A small JSON input file named by the user (schedule.json, issue JSON): capped read, short fixed messages that never echo content. */
export function readJsonInput(file: string, what: string, max: number = MAX_DATA, bad?: { expect: string; hint?: string }): unknown { // bad: what a file that is not JSON should have been (said in the first error)
  const shown = oneLine(path.basename(String(file)), 80);
  let text: string;
  try { text = readCapped(file, max); }
  catch (e) { // readCapped's coded refusals
    if ((e as NodeJS.ErrnoException).code === 'TOO_LARGE') throw dataError(`${what} ${shown} is too large`); // fs and the readers throw errno-style errors with a code
    if ((e as NodeJS.ErrnoException).code === 'NOT_A_FILE') throw dataError(`${what} ${shown} is not a regular file`); // fs and the readers throw errno-style errors with a code
    throw dataError(`cannot read ${what} ${shown}`, 'check the path');
  }
  try { return JSON.parse(text.replace(/^﻿/, '')); } catch { throw dataError(`${what} ${shown} is not valid JSON${bad ? `; ${bad.expect}` : ''}`, bad?.hint); }
}

/** A Jira input of `ingest saved` and `ingest jira import`: issue JSON (an export, the connector's result, one issue), or the snapshot JSONL that `ingest jira pull --out`
 *  and `ingest jira import --out` write (line 1 {schema, meta}, then one issue per line), read as {schema, meta, issues}. The fetch cache
 *  (cache/jira.jsonl, one observation per line) is refused: it already is what this command writes. */
export function readJiraInput(file: string, max: number, what = 'input file'): unknown {
  const shown = oneLine(path.basename(String(file)), 80);
  let text: string;
  try { text = readCapped(file, max); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'TOO_LARGE') throw dataError(`${what} ${shown} is too large`);
    throw dataError(`cannot read ${what} ${shown}`, 'check the path');
  }
  text = text.replace(/^\uFEFF/, '');
  let first: unknown = null; // by the first line: a snapshot or the cache is JSONL, and one line of it is also one JSON value
  try { first = JSON.parse(text.split('\n', 1)[0] ?? ''); } catch { /* a JSON document over several lines */ }
  const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
  if (isObj(first) && first.schema === 1 && isObj(first.meta)) {
    try { const s = parseSnapshotJsonl(text); return { schema: s.schema, meta: s.meta, issues: s.issues }; } catch { throw dataError(`${what} ${shown} is a damaged Jira snapshot`, 'write it again with plangraph ingest jira pull --out FILE'); }
  }
  if (isObj(first) && typeof first.sys === 'string' && typeof first.xid === 'string') throw dataError(`${what} ${shown} is the fetch cache (one observation per line): it already is what ingest saved writes`, 'nothing to import; plangraph maintain build reads the cache');
  try { return JSON.parse(text); } catch { /* neither one JSON value nor a snapshot */ }
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean); // JSON lines: one issue object per line
  // an issue has a key and fields: other objects are not Jira input
  if (lines.length) { try { const rows = lines.map((l) => JSON.parse(l) as unknown); if (rows.every((r) => isObj(r) && typeof r.key === 'string' && isObj(r.fields))) return rows; } catch { /* not JSON lines either */ } }
  throw dataError(`${what} ${shown} is not a Jira input: expected issue JSON ({issues:[...]}, an array, JSON lines or one issue) or the snapshot written by \`plangraph ingest jira pull --out FILE\` or \`plangraph ingest jira import --out FILE\``);
}

/** The query model read from the index, so schedule-load and whatif --write changes are respected. */
// The columns of these tables the index holds as JSON text (objects and lists); a row read back from the index must give them as the text does.
const JSON_COLUMNS: Readonly<Record<string, readonly string[]>> = { link: ['attrs'], ref: ['plans', 'files'], repo: ['langs', 'frameworks', 'cmds', 'entry', 'owners', 'paths'], requirement: ['acceptance', 'fields'], decision: ['affects'] };
const decoded = (v: unknown): unknown => { if (typeof v !== 'string' || !/^[[{]/.test(v)) return v; try { return JSON.parse(v); } catch { return v; } };

/** loadExtras' `index` reader over this run's index. */
export const indexKind = (ctx: Ctx): ((kind: string) => Array<Record<string, unknown>>) => (kind) => indexRows(ctx.db() as never, kind, 'rowid').map((r) => {
  for (const c of JSON_COLUMNS[kind] ?? []) if (r[c] !== undefined) r[c] = decoded(r[c]);
  return r;
});

export function modelFromDb(ctx: Ctx): Model {
  const d = ctx.db();
  const eff = effectiveStatuses(ctx), tickets = (d.all('SELECT * FROM ticket') as Ticket[]).map((t) => { const e = eff.get(t.key); return e !== undefined && e.status !== t.jira_status ? { ...t, jira_status: e.status } : t; }); // the one definition of done (lib/done.ts): every reader of the model sees the effective status
  return buildModel({ tickets, edges: d.all('SELECT * FROM edge') as Edge[], schedule: d.all('SELECT * FROM schedule') as ScheduleRow[], config: ctx.config(), findings: d.all('SELECT * FROM finding') as PlanRecord[], evidence: d.all('SELECT * FROM evidence') as PlanRecord[], learnings: d.all('SELECT * FROM learning') as PlanRecord[], capacity: d.all('SELECT person, sprint, sp FROM capacity') as CapacityRow[], sprints: d.all('SELECT * FROM sprint') as Sprint[] }); // an index built by 0.3.0 has no capacity table (it opens stale and answers v1 questions) // index rows: the records build wrote, one column each
}

/** open-items.jsonl (capped read; absent -> no items). */
export async function readItems(ctx: Ctx) {
  const OI = await import('../../lib/openitems.ts');
  const text = openStore(ctx).readText('openitem', { maxBytes: MAX_DATA, bare: true });
  return { OI, items: text !== null ? OI.parseItems(text) as OpenItem[] : [] }; // a symlink is refused, as in build (also one swapped in); the open-items.jsonl validator makes key and kind strings, owner a string or absent and status a non-empty string; the other OpenItem fields are unchecked (pre-existing)
}

/** A Jira snapshot file: .jsonl or a JSON map of key to issue. */
export async function loadJiraSnap(file: string): Promise<Record<string, LegacyIssue>> {
  if (/\.jsonl$/.test(file)) {
    let text: string;
    try { text = readCapped(file, MAX_DATA); } catch { throw dataError(`cannot read the Jira snapshot ${oneLine(path.basename(file), 80)}`, 'check the --jira path'); }
    try { return toLegacyMap(parseSnapshotJsonl(text)); } catch (e) {
      if (!(e instanceof Error) || e.name !== 'JiraError' || (e as Error & { code: string }).code !== 'bad_snapshot') throw e;
      // the fetch cache (one observation per line, no schema line) is the file people mistake for a snapshot
      const cache = /^\{"sys":"[^"]*","xid":"/.test(text);
      throw dataError(`${oneLine(path.basename(file), 80)} is not a Jira snapshot${cache ? ' (it is the fetch cache, which has no schema line)' : ''}`, cache ? 'the cache is not a snapshot: `plangraph record fingerprints --from-cache`' : 'pass the file `plangraph ingest jira pull` wrote (--out FILE)');
    }
  }
  return readJsonInput(file, 'Jira snapshot') as Record<string, LegacyIssue>; // the JSON map: unchecked
}

/** A library error with a fixed vocabulary (JiraError) becomes a typed PlangraphError: credentials, config and network are ENV (3),
 * bad input data is DATA (2). Anything else is rethrown unchanged. */
const JIRA_DATA = new Set(['bad_input', 'bad_snapshot', 'bad_key', 'bad_json', 'bad_jql', 'unbounded_jql', 'bad_fields', 'too_large', 'not_found', 'bad_request']); // a Jira answer about the input (no such issue, a request it refused) is data; credentials, trust, network and quota are the environment
export function jiraErrors(e: unknown): never {
  if (e instanceof Error && e.name === 'JiraError') throw new PlangraphError(JIRA_DATA.has((e as Error & { code: string }).code) ? 'DATA' : 'ENV', e.message, { cause: e }); // a JiraError has a code
  throw e;
}

// ---------- confined state writes ----------
export { refuseWrite, precheckTargets, writeState } from '../../lib/planstore.ts'; // the confined write helpers live with the PlanStore

/** The local identity map; a malformed one is a data error (exit 2, one line naming the file) and never an internal error. */
/** alias -> the Jira site it names, from the user's own registry: `cloud:<id>` or the base URL's host, lowercased. An alias with neither is left out, so it is never the same site as another. */
export function aliasSites(ctx: Ctx): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  let reg: ReturnType<typeof loadRegistry>;
  try { reg = loadRegistry(ctx.env); } catch { return out; } // an unreadable registry: no alias is known to be the same site as another
  for (const [name, a] of Object.entries(reg.aliases)) {
    let site = '';
    if (typeof a.cloud_id === 'string' && a.cloud_id.trim() !== '') site = `cloud:${a.cloud_id.trim().toLowerCase()}`;
    else if (typeof a.base_url === 'string') { try { site = `host:${new URL(a.base_url).host.toLowerCase()}`; } catch { /* not a URL: no site */ } }
    if (site !== '') out[name] = site;
  }
  return out;
}
/** The identity map every reader uses: the file plus which aliases are one site (never written back). */
export function identityMapOf(ctx: Ctx): IdentityMap {
  let map: IdentityMap;
  try { map = readIdentityMap(ctx.dir); } catch (e) { if (e instanceof PlangraphError) throw e; throw new PlangraphError('DATA', `${IDENTITY_FILE}: ${oneLine((e as Error).message, 160)}`, { hint: 'fix or delete the file' }); }
  return { ...map, sites: aliasSites(ctx), auto: autoOf(ctx) };
}
/** The unambiguous tracker-assignee -> plan person matches (lib/identity.ts autoIdentities), from the assignees of the history tier and the plan people. Never stored. */
function autoOf(ctx: Ctx): Record<string, string> {
  try {
    const displays = historyObs(ctx).map((o) => String(o.fields.assignee ?? '')).filter((d) => d !== '');
    return displays.length ? autoIdentities(displays, openStore(ctx).readKind('person', { defaults: false })) : {};
  } catch { return {}; }
}
