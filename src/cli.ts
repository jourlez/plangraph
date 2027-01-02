// The CLI runner: argv -> command (registry Map) -> strict args -> Context -> run -> bounded output -> exit code.
// main() never calls process.exit and never replaces console.*: commands write through ctx.io.out (exactly ONE line per call; see
// makeCollector) and ctx.io.outBlock (an array of lines), the collected lines are rendered once
// (clean, terse bound of 40 lines plus one "... N more" marker, -v unbounded, --json the v2 envelope of lib/render.ts), and the exit
// code is data. A command with a data builder hands its structured answer to ctx.io.data(data, { next }); --json prints that instead of
// the collected lines (the text output is unchanged).
// Only the entry point at the bottom touches the process, and only to set process.exitCode.
// ctx.io.raw(text) is the one exception to collection: card and bundle print their prepared text as is (no bound), in order, exactly as
// bin/plangraph always did; with --json those lines go into the envelope as { lines } instead, so --json always prints JSON.
import fs from 'node:fs';
import path from 'node:path';
import { clean, envelope } from '../lib/render.ts';
import { oneLine, guardOutput, sanitizeText } from '../lib/sanitize.ts';
import { FormatError, checkFormat, acquireLock } from '../lib/store.ts';
import { migrateIfOlder, needsManualMigration } from '../lib/migrate/auto.ts';
import { PlangraphError, EXIT, exitCodeOf, errorLines, didYouMean } from './errors.ts';
import { registry as defaultRegistry, resolveCommand } from './registry.ts';
import { parse } from './args.ts';
import { makeContext as defaultMakeContext, STALE_WARNING } from './context.ts';
import { syncIndexAfterWrite } from './db.ts';
import { commitGraph, isWorkspaceGraph, packGraph } from '../lib/workspace.ts';
import { keepScheduleVersions } from './graph-size.ts';
import type { Ctx, ShellCtx, IO, ContextOptions } from './context.ts';
import type { Command } from './registry.ts';


export const GLOBAL_OPTIONS = Object.freeze({ json: { type: 'boolean' }, verbose: { type: 'boolean', short: 'v' }, dir: { type: 'string' }, 'if-present': { type: 'boolean' } });
export const OUTPUT_LIMIT = 40;
const MAX_STORED = 10000;

const MAX_NEXT = 3;
// The output contract: ctx.io.out(line) receives exactly ONE line. A line break of any kind in it (LF, CR, VT, FF, NEL, U+2028, U+2029)
// is a programmer error: a value from the data reached an output line without oneLine/fence and could forge a line of our own. In strict
// mode (tests: PLANGRAPH_STRICT_OUT=1, or under node --test) it throws a TypeError, so the command fails with exit 5; in production every run
// of breaks becomes one space, so the line stays one line (never silently several). Intended multi-line output (a fence block, a report)
// goes through ctx.io.outBlock(lines): an array of single lines, each held to the same rule.
const BREAK = /[\n\r\u000b\u000c\u0085\u2028\u2029]/, BREAKS = /[\n\r\u000b\u000c\u0085\u2028\u2029]+/g;
export const strictOutput = (env: Record<string, string | undefined>): boolean => env.PLANGRAPH_STRICT_OUT === '1' || (env.PLANGRAPH_STRICT_OUT !== '0' && process.env.NODE_TEST_CONTEXT !== undefined);
/** Collects output lines, one per out() call (outBlock: one per element). Memory is bounded: past maxStored lines are only counted.
 * data(d, { next }) keeps the last structured answer of the command and at most 3 next commands (strings). */
interface Structured { data: unknown; next: string[] }
export function makeCollector({ maxStored = MAX_STORED, strict = false }: { maxStored?: number; strict?: boolean } = {}) {
  const lines: string[] = []; let dropped = 0, structured: Structured | null = null;
  const one = (line: unknown) => {
    let l = String(line);
    if (BREAK.test(l)) {
      if (strict) throw new TypeError('io.out takes exactly one line (it got a line break): use io.outBlock(lines) for multi-line output');
      l = l.replace(BREAKS, ' ');
    }
    if (lines.length < maxStored) lines.push(l); else dropped++;
  };
  return {
    lines,
    get dropped() { return dropped; },
    get structured() { return structured; },
    out: one,
    outBlock(block: unknown) {
      if (!Array.isArray(block)) { if (strict) throw new TypeError('io.outBlock takes an array of lines'); one(block); return; }
      for (const l of block) one(l);
    },
    data(d: unknown, { next = [] }: { next?: unknown } = {}) { structured = { data: d, next: (Array.isArray(next) ? next : []).filter((c) => typeof c === 'string').slice(0, MAX_NEXT) }; },
  };
}

/** The text to print for collected output, or '' when there is none. --json: ALWAYS the v2 envelope (docs/CONTRACT.md: on any command),
 * with the command's structured data when it gave one, else { lines } (an empty list when the command printed nothing or failed first). */
export function render(col: ReturnType<typeof makeCollector>, { name, code, json = false, verbose = false, fresh = null, error }: { name: string | undefined; code: number; json?: unknown; verbose?: unknown; fresh?: unknown; error?: string }): string {
  // guardOutput (lib/sanitize.ts) over all collected lines at once (a fence may span several out() calls): a fence tag that is not part
  // of one of our own fences is neutralized here, whatever the command printed.
  const text = clean(guardOutput(col.lines.join('\n'))), st = col.structured;
  if (json && error !== undefined) return envelope(name, { lines: text ? text.split('\n') : [], error }, { ok: false, exit: code, fresh }); // a failure carries its one-line message in the envelope as well as on stderr
  if (json && st) return envelope(name, st.data, { ok: code === 0, exit: code, fresh, next: st.next });
  const all = text ? text.split('\n') : [];
  if (json) return envelope(name, { lines: col.dropped ? [...all, `... ${col.dropped} more`] : all }, { ok: code === 0, exit: code, fresh });
  if (!text) return '';
  const total = all.length + col.dropped, limit = verbose ? Math.min(all.length, MAX_STORED) : OUTPUT_LIMIT;
  return total <= limit ? all.join('\n') : [...all.slice(0, limit), `... ${total - limit} more`].join('\n');
}

const processIo = (): IO => ({ out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`) });

/** A format message names the plan dir by its absolute path (lib/store.ts); printed, it names it relative to the repository root. */
export const relDir = (ctx: { dir?: string; root?: string } | null | undefined, msg: unknown): string => (ctx?.dir && ctx?.root ? String(msg).split(ctx.dir).join(path.relative(ctx.root, ctx.dir) || '.') : String(msg));

/** The data-format guard of one command (see GUARDS in src/registry.ts). Runs only when the plan dir exists. */
export function formatGuard(ctx: Ctx, cmd: Pick<Command, 'guard'>, values: Record<string, unknown>): void {
  const mode = typeof cmd.guard === 'function' ? cmd.guard(values) : cmd.guard;
  if (mode === 'none' || !fs.existsSync(ctx.dir)) return;
  try { checkFormat(ctx.dir); } catch (e) {
    if (!(e instanceof FormatError)) throw e;
    throw new PlangraphError('DATA', relDir(ctx, e.message), { cause: e });
  }
}
// The envelope's fresh object, read after the run (the handle's fingerprints outlive its close).
/** An older graph that the registered steps can convert is migrated in place before the command runs; one line on stderr says so. A failure leaves the graph as it was and the guard below refuses it as before. */
async function autoMigrate(ctx: Ctx, say: (l: string) => void): Promise<void> {
  try {
    if (needsManualMigration(ctx.dir)) { say('plangraph: this graph needs a migration that removes stored data, so it is never run automatically: run plangraph maintain migrate --dry-run, then plangraph maintain migrate'); return; }
    const m = await migrateIfOlder(ctx.dir);
    if (m) say(`plangraph: migrated the graph from data format ${m.from} to ${m.to}; nothing was removed (restore point: ${m.backup ?? 'none'})`);
  } catch { /* the format guard names the problem */ }
}
const freshOf = (ctx: Pick<ShellCtx, 'fresh'> | null | undefined) => { try { return typeof ctx?.fresh === 'function' ? ctx.fresh() : null; } catch { return null; } };
// Raw passthrough: the prepared text is printed as given (one trailing newline is the line end of io.out), after sanitizeText (no escape
// sequence, control character or U+2028/2029 can reach the terminal; prepared text has none, so its bytes are unchanged) and the guard.
// With --json the same lines go into the envelope instead (`{ lines }`), so --json always prints JSON.
const rawText = (text: unknown): string => { const s = guardOutput(sanitizeText(text, { max: Infinity })); return s.endsWith('\n') ? s.slice(0, -1) : s; };
const rawOf = (io: IO) => (text: unknown): void => { const s = rawText(text); if (s) io.out(s); };

/** Workspace graphs (setup init --workspace: the graph directory holds its own .git): ONE commit in that repository after a command that wrote and succeeded
 * (`plangraph: <command> (<a> added, <c> changed, <g> gone)`, lib/workspace.ts commitGraph). Never for another kind of graph, never in another repository, off with
 * config.json `workspace.autocommit: false`. A failure is one fixed warning (none in a hook, which must never print) and never changes the exit code.
 * A hook does not wait for another plangraph process that commits or packs: it leaves its change for the next commit.
 * After the commit the repository is packed when it holds too many loose objects or packs (lib/workspace.ts packGraph): never in a hook (a hook has seconds, and a killed
 * packing is what once stopped git's own for good), one line on stderr first, because a batch can take a while. The commit and the packing of two
 * plangraph processes never overlap: both run under `.txn/git.lock`. */
function commitWorkspace(ctx: ShellCtx, name: string, env: Record<string, string | undefined>, warn: ((line: string) => void) | null): void {
  try {
    if (!isWorkspaceGraph(ctx.dir)) return;
    let on = true;
    try { const ws = ctx.config().workspace; on = !(ws !== null && typeof ws === 'object' && (ws as Record<string, unknown>).autocommit === false); } catch { /* an unreadable config: the default (on) stands */ }
    if (!on) return;
    fs.mkdirSync(path.join(ctx.dir, '.txn'), { recursive: true });
    using _git = acquireLock(path.join(ctx.dir, '.txn', 'git.lock'), { retries: warn === null ? 5 : 250, waitMs: 20 }); // a hook (warn === null) has a time limit of 5 seconds in all
    commitGraph(ctx.dir, name, env);
    if (warn === null) return;
    try { packGraph(ctx.dir, env, { say: (f) => warn(`plangraph: packing the graph repository (${f.loose} loose objects, ${f.packs} pack${f.packs === 1 ? '' : 's'}): ${f.how === 'gc' ? 'git gc makes one pack of all, which can take minutes' : 'one batch now, the rest after the next commands that write'}`) }); }
    catch { warn('warning: packing the graph repository failed (nothing was lost; see `git -C <graph directory> fsck`)'); }
  } catch { warn?.('warning: the automatic commit in the graph repository failed (nothing was lost; see `git -C <graph directory> status`)'); }
}

/** Run one command line. Returns the exit code; never exits the process. */
export async function main(argv: string[], { registry = defaultRegistry, makeContext = defaultMakeContext, io = processIo(), env = process.env, cwd = process.cwd() }:
  { registry?: Map<string, Command>; makeContext?: (opts: ContextOptions) => ShellCtx; io?: IO; env?: Record<string, string | undefined>; cwd?: string } = {}): Promise<number> {
  if (argv.length === 1 && argv[0] === '--version') { io.out(`plangraph ${(await import('./mcp.ts')).SERVER_VERSION}`); return 0; } // the build that runs: a PATH that still holds an older plugin version shows here
  // `plangraph [COMMAND] --help|-h` is `plangraph explain [COMMAND]`: the flag is read before the options of the command (a command that
  // declares its own --help or -h keeps it), and never after `--`.
  const helpAt = argv.findIndex((t) => t === '--' || t === '--help' || t === '-h');
  if (helpAt >= 0 && argv[helpAt] !== '--') {
    const hit = resolveCommand(registry, argv), own = hit?.command.options ?? {};
    const words = hit ? hit.name.split(' ') : argv.slice(0, helpAt).filter((t) => !t.startsWith('-'));
    // a command with subcommands that are its first argument (`flow next`, `docs check`): that word goes to explain, which answers for the subcommand when the summary names it
    const sub = hit ? hit.rest.slice(0, hit.rest.indexOf(argv[helpAt] as string) < 0 ? undefined : hit.rest.indexOf(argv[helpAt] as string))[0] : undefined;
    if (sub !== undefined && words.length < 3 && /^[a-z][a-z-]{0,39}$/.test(sub)) words.push(sub);
    if (!Object.hasOwn(own, 'help') && !(argv[helpAt] === '-h' && Object.values(own).some((o) => o.short === 'h')) && (hit || words.length === 0 || (words.length === 1 && [...registry.keys()].some((k) => k.startsWith(`${words[0]} `))))) return main(['explain', ...words], { registry, makeContext, io, env, cwd });
  }
  const resolved = resolveCommand(registry, argv);
  const name: string | undefined = resolved?.name ?? argv[0], rest: string[] = resolved ? resolved.rest : argv.slice(1);
  // The SessionStart hook runs `maintain card --if-present --refresh`: it must never print and never exit non-zero. Any failure there (a bad
  // .plangraphrc, a refused plan dir, a corrupt index, a bad option, any thrown error) returns 0 with no output; success prints the card.
  const hook = (name === 'maintain card' && rest.includes('--if-present')) || name === 'maintain hook' || (name === 'maintain refresh' && rest.includes('--quiet')) || (name === 'maintain bootstrap' && rest.includes('--hook-json')); // the hook commands obey the same rule
  const col = makeCollector({ strict: strictOutput(env) });
  let values: Record<string, unknown> = Object.create(null), code: number, shown: ShellCtx | undefined, command: string | undefined;
  // --json seen on the command line: an error before or during option parsing still prints the envelope (cmd: a registered name or null)
  const cmdName = resolved ? name : undefined, jsonAsked = () => (values.json === undefined ? rest.includes('--json') || (!resolved && argv.includes('--json')) : Boolean(values.json));
  try {
    const cmd = resolved?.command;
    if (!cmd) {
      // No command list here (that is `plangraph explain`): a near name is suggested, and the try line explains it.
      const flag = typeof name === 'string' && name.startsWith('-') ? name.replace(/^-+/, '').split('=')[0] as string : '';
      if (Object.hasOwn(GLOBAL_OPTIONS, flag) || (flag === 'v' && name === '-v')) { // a global flag first: it goes after the command
        const at = argv.findIndex((_, i) => i > 0 && resolveCommand(registry, argv.slice(i))), hit = at > 0 ? resolveCommand(registry, argv.slice(at)) : undefined;
        throw new PlangraphError('USAGE', `global flags go after the command: plangraph ${hit ? `${hit.name} ${argv.slice(0, at).join(' ')}` : `COMMAND ${argv[0]}`}`);
      }
      const group = typeof name === 'string' && /^[a-z][a-z-]{0,39}$/.test(name) ? [...registry.keys()].filter((k) => k.startsWith(`${name} `)) : [];
      if (group.length) throw new PlangraphError('USAGE', `${name} needs a subcommand: ${group.map((k) => k.slice(String(name).length + 1)).join(', ')}`, { hint: `\`plangraph explain ${name}\`` });
      const near = didYouMean(name, registry.keys());
      command = near ?? undefined;
      throw new PlangraphError('USAGE', name === undefined ? 'no command' : `unknown command ${oneLine(String(name), 40)}${near ? `; did you mean ${near}?` : ''}`);
    }
    command = name;
    const args = parse({ options: { ...GLOBAL_OPTIONS, ...cmd.options }, positionals: cmd.positionals }, rest);
    values = args.values;
    using scope = new DisposableStack();
    const ctx = makeContext({ cwd, env, flags: values, io: { out: col.out, outBlock: col.outBlock, err: io.err, raw: values.json ? (t: unknown) => { const s = rawText(t); if (s) col.outBlock(s.split('\n')); } : rawOf(io), data: col.data } });
    if (typeof ctx?.[Symbol.dispose] === 'function') scope.use(ctx as Disposable); // its dispose method is checked on this line
    shown = ctx;
    if (cmd.guard !== undefined && ctx?.dir) {
      if (!hook && (typeof cmd.guard === 'function' ? cmd.guard(values) : cmd.guard) !== 'none' && fs.existsSync(ctx.dir)) await autoMigrate(ctx, io.err); // an older graph is migrated, never refused or rebuilt
      formatGuard(ctx, cmd, values);
    }
    const r = await cmd.run(ctx, args);
    code = r === undefined ? EXIT.OK : typeof r === 'number' && Number.isSafeInteger(r) && r >= 0 && r <= 6 ? r : EXIT.UNKNOWN;
    // schedule versions past schedules.keep_versions leave the disk (src/graph-size.ts), before the index follows the text and before the commit, so both hold the removal; never in a hook, which has no time for the index build that follows
    const pruned = !hook && code === EXIT.OK && cmd.writes !== 'none' && !values['dry-run'] && ctx?.dir ? keepScheduleVersions(ctx) : 0;
    if (pruned > 0) io.err(`plangraph: removed ${pruned} old schedule version${pruned === 1 ? '' : 's'} from disk (git holds ${pruned === 1 ? 'it' : 'them'}; schedules.keep_versions in config.json sets how many stay)`);
    if (code === EXIT.OK && (cmd.writes === 'text' || pruned > 0) && !values['dry-run'] && ctx?.dir && (ctx.release?.(), syncIndexAfterWrite(ctx.dir)) === 'failed' && !hook) io.err(STALE_WARNING); // the text is written; the index could not follow (bad data): it says so, as flow link did
    if (code === EXIT.OK && cmd.writes !== 'none' && !values['dry-run'] && ctx?.dir) commitWorkspace(ctx, name as string, env, hook ? null : io.err);
    if (hook && code !== EXIT.OK) return EXIT.OK;
  } catch (e) {
    if (hook) return EXIT.OK;
    // --if-present on any command: no graph directory is a silent exit 0 (no envelope); a plan with no index, or any other error, still fails
    if ((values['if-present'] ?? rest.includes('--if-present')) && e instanceof PlangraphError && e.code === 'NO_PLANGRAPH') return EXIT.OK;
    code = exitCodeOf(e);
    if (e instanceof FormatError) e.message = relDir(shown, e.message); // doctor: lib format errors thrown by the command itself
    const lines = errorLines(e, { command, root: shown?.root }), message = (lines[0] ?? '').replace(/^error: /, '');
    const out = render(col, { name: cmdName, code, json: jsonAsked(), verbose: values.verbose, fresh: freshOf(shown), error: message });
    if (out) io.out(out);
    for (const l of lines) io.err(l);
    return code;
  }
  const out = render(col, { name: cmdName, code, json: values.json, verbose: values.verbose, fresh: freshOf(shown) });
  if (out) io.out(out);
  return code;
}

// Not a top-level await: a command may load a module that imports this one (the consent tools), and a module that is still awaiting cannot be imported (exit 13).
if (import.meta.main) void main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
