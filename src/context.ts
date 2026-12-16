// Context: the capabilities a command gets, instead of globals. Built once per run by the shell (src/cli.ts or a test).
// Directory precedence matches bin/plangraph: --dir, else env PLANGRAPH_DIR (when non-empty), else {"dir": "..."} in <root>/.plangraphrc, else .plangraph.
// Unlike bin/plangraph, the directory is confined to the repository (lib/fsafe.ts resolveBrainDir): absolute or escaping dirs are REFUSED.
import fs from 'node:fs';
import path from 'node:path';
import { makeGit } from '../lib/gitsafe.ts';
import { readCapped, readStreamCapped } from '../lib/jsonl.ts';
import { resolveBrainDir } from '../lib/fsafe.ts';
import { findWorkspaceRoot } from '../lib/workspace.ts';
import { readConfig } from '../lib/model.ts';
import { sourceNow } from '../lib/clock.ts';
import { PlangraphError } from './errors.ts';
import { openIndex, INDEX_FILE } from './db.ts';
import type { IndexHandle } from './db.ts';
import { createTracker } from './tracker-factory.ts';
import type { PlanConfig } from '../lib/model.ts';
import type { TrackerProvider } from '../lib/tracker.ts';
import type { Exec, FetchLike } from '../lib/jira.ts';
import type { ProcReader } from '../lib/consent/ancestry.ts';

// IO: out(line) takes exactly ONE line (src/cli.ts makeCollector: a line break is a programmer error); outBlock(lines) is the explicit
// multi-line form (an array of single lines, such as a fence block); raw(text) is prepared text printed as is (card, bundle).
export interface IO { out(line: string): void; outBlock?(lines: string[]): void; err(line: string): void; raw?(text: string): void; data?(d: unknown, opts?: { next?: string[] }): void }
/** readTty (the real stdin has it): one line read from the controlling terminal /dev/tty, never from fd 0; throws when it cannot be opened. readLine (the real stdin has it): one line of at most `max` bytes, without waiting for the end of the input; a test double may omit it. */
export interface Stdin { readonly isTTY: boolean; read(max: number): string; readLine?(max: number): string; readTty?(max: number): string }
/** The parsed command line of one command. `values` holds what src/args.ts parse() produced for the command's option spec (string, boolean,
 * number, or an array of them for a `multiple` option); a handler names the options it reads in V. */
export interface Args<V extends object = Record<string, unknown>> { values: V; positionals: string[] }
type GitRun = (...args: string[]) => string;
/** The capabilities a command gets (built by makeContext): exactly the members the commands use. */
export interface Ctx {
  root: string; dir: string; cwd?: string; config(): PlanConfig; env: Record<string, string | undefined>;
  io: IO & { raw(text: string): void; outBlock(lines: string[]): void }; git: GitRun; now(): Date; stdin: Stdin;
  /** The index, read-only. A stale index (the text changed since the build) is REFUSED here, in this one place: exit 4 and the command that rebuilds it. `tolerateStale` (the session card only) answers from it with one STALE line on stderr; the global --if-present answers silently. */
  db(opts?: { tolerateStale?: boolean }): IndexHandle; flags: Record<string, unknown>;
  /** Closes this run's read handle on the index (a later db() opens a new one). Windows cannot replace a file another handle holds open, so whatever is about to rebuild the index calls this first. */
  release?(): void;
  /** the tracker provider (tracker.kind of config.json, default jira); memoized, replaceable only through makeContext({ tracker }) */
  tracker(): TrackerProvider;
  /** credential-helper seam (op, security, secret-tool): absent means the real process runner */
  exec?: Exec;
  /** process-table seam of the consent gate (lib/consent/ancestry.ts): absent means the real `ps`, read only when the context runs on the real process environment */
  procs?: ProcReader;
  /** solver seam of `scenario` (tests): absent means bin/plangraph-solve-run run as a child process */
  solve?: SolveRun;
  /** network seam of the tracker client: absent means globalThis.fetch */
  fetch?: FetchLike;
}
/** What the shell (src/cli.ts) may also use of a context: the --json `fresh` object and disposal; a test double may omit both. */
export type ShellCtx = Ctx & { fresh?(): { fp: string; built: string | null } | null; [Symbol.dispose]?(): void };
/** One solver run: the launcher's arguments, and what the child process gave back (the fields `scenario` reads). */
export type SolveRun = (args: string[], opts: { cwd: string; env: Record<string, string>; timeout: number }) => { status: number | null; stdout?: string | null; stderr?: string | null; error?: Error };
export interface ContextOptions { cwd?: string; env?: Record<string, string | undefined>; flags?: Record<string, unknown>; io?: IO; now?: () => Date; root?: string;
  git?: (root: string) => GitRun; stdin?: Stdin; tracker?: TrackerProvider; exec?: Exec; fetch?: FetchLike; procs?: ProcReader; solve?: SolveRun }

const RC_MAX = 64 * 1024;

// Small JSON object file: capped, regular files only; missing -> undefined. Messages are fixed and never echo the content.
function readJsonObject(file: string, label: string, max: number): Record<string, unknown> | undefined {
  let text: string;
  try { text = readCapped(file, max); }
  catch (e) { // readCapped throws an Error with a code (an fs errno or its own refusal)
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; // fs and the readers throw errno-style errors with a code
    if ((e as NodeJS.ErrnoException).code === 'TOO_LARGE' || (e as NodeJS.ErrnoException).code === 'NOT_A_FILE') throw new PlangraphError('DATA', `${label}: ${(e as Error).message}`, { cause: e }); // fs and the readers throw errno-style errors with a code
    throw e;
  }
  let v: unknown;
  try { v = JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw new PlangraphError('DATA', `${label}: not valid JSON`, { cause: e }); }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new PlangraphError('DATA', `${label}: must be a JSON object`);
  return v as Record<string, unknown>; // a non-null, non-array object: checked on the line above
}

// config.json through the one reader of lib/model.ts (64 KiB, regular file, no symlink, JSON object); its IngestError becomes a DATA error
// (exit 2) with the same fixed base-name message, so every command refuses a bad config the same way.
function configOf(dir: string): PlanConfig {
  try { return readConfig(path.join(dir, 'config.json')); }
  catch (e) { if ((e as Error | undefined)?.name === 'IngestError') throw new PlangraphError('DATA', (e as Error).message, { cause: e }); throw e; } // whatever was thrown: an IngestError is an Error
}

// The repository root: the nearest ancestor of cwd holding a `.git` entry (a directory, or the file of a linked worktree or submodule),
// as its real path, which is what `git rev-parse --show-toplevel` answers in those layouts, without starting a process (about 12 ms).
// With GIT_DIR or GIT_WORK_TREE set the layout is the environment's, so git itself is asked. No repository: cwd.
// A workspace marker comes first (lib/workspace.ts findWorkspaceRoot: the first directory above cwd with .plangraph/format.json or a .plangraphrc, or the
// parent of a .plangraph directory the cwd is inside); only when nothing marks one does the rule above apply.
function findRoot(cwd: string, gitFactory: (root: string) => GitRun, env: Record<string, string | undefined>): string {
  const workspace = findWorkspaceRoot(cwd);
  if (workspace !== null) return workspace;
  if (env.GIT_DIR || env.GIT_WORK_TREE) {
    try { const top = gitFactory(cwd)('rev-parse', '--show-toplevel').trim(); return top ? path.resolve(top) : cwd; } catch { return cwd; } // git prints C:/x on Windows: the root is kept as a native path
  }
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    try { fs.lstatSync(path.join(d, '.git')); return fs.realpathSync.native(d); } catch { /* not here */ }
    if (path.dirname(d) === d) return cwd;
  }
}

function brainDir(root: string, flags: Record<string, unknown>, env: Record<string, string | undefined>): string {
  let dir = typeof flags.dir === 'string' ? flags.dir : env.PLANGRAPH_DIR || undefined;
  if (dir === undefined) {
    const rc = readJsonObject(path.join(root, '.plangraphrc'), '.plangraphrc', RC_MAX);
    if (rc && Object.hasOwn(rc, 'dir')) {
      if (typeof rc.dir !== 'string' || !rc.dir) throw new PlangraphError('DATA', '.plangraphrc: "dir" must be a non-empty string');
      dir = rc.dir;
    }
  }
  try { return resolveBrainDir(root, dir ?? '.plangraph'); }
  catch (e) { // lib/fsafe.ts throws an Error with a code
    if ((e as NodeJS.ErrnoException).code === 'OUTSIDE_REPO') throw new PlangraphError('REFUSED', 'graph directory is outside the repository', { hint: 'use a relative --dir inside the repository', cause: e }); // fs and the readers throw errno-style errors with a code
    if ((e as NodeJS.ErrnoException).code === 'BAD_DIR_NAME') throw new PlangraphError('REFUSED', (e as Error).message, { hint: 'use a plain relative --dir such as .plangraph', cause: e }); // fs and the readers throw errno-style errors with a code
    throw e;
  }
}

// The single staleness policy of every index-reading command (ctx.db()): an index whose source fingerprint no longer matches the
// text is REFUSED (exit 4, `plangraph maintain build` as the try line); nothing is printed from it. Two ways to read it anyway, both explicit:
// the session card asks `tolerateStale` (it prints its own STALE line, and the warning below goes to stderr), and the global --if-present
// (the session-start hook) answers silently. The handle is query-only in those cases.
export const STALE_REFUSAL = 'the index is stale: the text files changed since it was built, so no answer was read from it';
export const STALE_WARNING = 'STALE: the text files changed since the index was built; run `plangraph maintain build`';

// An IO given without outBlock (a test sink) gets one that prints each line through out().
const withBlock = (io: IO | undefined) => (io && !io.outBlock ? { ...io, outBlock: (ls: string[]) => { for (const l of ls) io.out(l); } } : io);

const processStdin = (): Stdin => ({
  get isTTY() { return Boolean(process.stdin.isTTY); },
  read: (max: number) => readStreamCapped(0, max),
  readTty: (max: number) => { const fd = fs.openSync('/dev/tty', fs.constants.O_RDONLY); try { const b = Buffer.alloc(max), n = fs.readSync(fd, b, 0, max, null); return b.subarray(0, n).toString('utf8').split(/\r?\n/)[0] as string; } finally { fs.closeSync(fd); } },
  readLine: (max: number) => { const b = Buffer.alloc(max), n = fs.readSync(0, b, 0, max, null); return b.subarray(0, n).toString('utf8').split(/\r?\n/)[0] as string; }, // one read of a terminal in line mode returns one line
});

export function makeContext({ cwd = process.cwd(), env = process.env, flags = {}, io, now = () => sourceNow(env), root, git = makeGit, stdin = processStdin(), tracker, exec, fetch, procs, solve }: ContextOptions = {}): Ctx & { cwd: string; fresh(): { fp: string; built: string | null } | null; [Symbol.dispose](): void } {
  root ??= findRoot(cwd, git, env);
  const dir = brainDir(root, flags, env);
  const run = git(root);
  let cfg: PlanConfig | undefined, handle: IndexHandle | undefined, trk: TrackerProvider | undefined = tracker;
  let warned = false;
  const gate = (h: IndexHandle, opts?: { tolerateStale?: boolean }): IndexHandle => { // a command that opens the index runs with an io
    if (!h.stale || flags['if-present']) return h;
    if (opts?.tolerateStale === true) { if (!warned) { warned = true; (io as IO).err(STALE_WARNING); } return h; }
    throw new PlangraphError('STALE', STALE_REFUSAL, { hint: 'run `plangraph maintain build`' });
  };
  const ctx: Ctx & { cwd: string; fresh(): { fp: string; built: string | null } | null; [Symbol.dispose](): void } = Object.freeze({
    root, dir, cwd, env, flags, ...(exec ? { exec } : {}), ...(procs ? { procs } : {}), ...(solve ? { solve } : {}), ...(fetch ? { fetch } : {}), io: (withBlock(io) as Ctx['io']), now, stdin, // the shell always passes an io with raw(); withBlock adds outBlock
    git: (...args: string[]) => run(...args), // execFile argv, no shell; callers check refs and paths with lib/gitsafe.ts
    config: () => (cfg ??= configOf(dir)),
    db: (opts?: { tolerateStale?: boolean }) => gate(handle ??= openIndex(path.join(dir, INDEX_FILE), { readOnly: true, dir }), opts),
    // The `fresh` object of the --json envelope: first 8 hex of the fingerprint of the text now (fp) and of the text the index was
    // built from (built; null for an index without one). null when this run opened no index.
    fresh: () => (handle?.fingerprint ? { fp: handle.fingerprint.slice(0, 8), built: handle.builtFingerprint ? String(handle.builtFingerprint).slice(0, 8) : null } : null),
    tracker: () => (trk ??= createTracker(ctx)),
    release() { handle?.close(); handle = undefined; },
    [Symbol.dispose]() { handle?.close(); },
  });
  return ctx;
}
