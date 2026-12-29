// Shared by test/ingest-source-units.test.ts and test/ingest-source-lock.test.ts: a workspace of git clones (the only source, so no service and no credential), a way to start
// `plangraph ingest source` in this process without waiting for it, and a git runner that holds a run inside its load until the test lets it go.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import type { ContextOptions } from '../src/context.ts';
import { readHistory } from '../lib/history/index.ts';
import { JiraError } from '../lib/jira/error.ts';
import type { SourceDeps } from '../lib/sources/build.ts';
import { nodeGitExec } from '../lib/sources/git/exec.ts';
import type { GitExec } from '../lib/sources/git/exec.ts';
import { commit, newRepo } from './sources-git-kit.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-runs-'))); made.push(d); return d; };
/** Removes every workspace made here (call it in the test file's `after`). */
export const cleanup = (): void => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); };
const EMPTY_STDIN = { isTTY: false, read: (): string => '', readLine: (): string => '', readTty: (): string => '' };
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
export type Json = Record<string, any>;
export interface Live { out: string[]; err: string[]; done: Promise<number> }
export interface Result { code: number; out: string[]; err: string[]; data: Json }
const PEOPLE = ['Ana Torres', 'Ben Okafor', 'Cy Lindqvist'];
export const idOf = (i: number): string => `local/repo-${i}`;

export interface Space { ws: string; dir: string; env: Record<string, string>; calls: Array<{ dir: string; args: readonly string[] }>; start(argv: string[], exec?: GitExec): Live; run(argv: string[], exec?: GitExec, extra?: Json): Promise<Result>; live(kind: string): Json[]; marks(): Record<string, string>; lock: string }
/** A workspace with `n` clones `repo-0`..: each has one commit of its own author, so each run names a different person. */
export async function space(n: number): Promise<Space> {
  const ws = tmp(), home = tmp(), cfgDir = tmp();
  fs.writeFileSync(path.join(ws, '.plangraphrc'), '{}\n');
  for (let i = 0; i < n; i++) { const name = PEOPLE[i % PEOPLE.length] as string; commit(newRepo(ws, `repo-${i}`), `work of ${name}`, { 'a.txt': `${i}\n` }, { name, email: `${name.toLowerCase().replace(/ /g, '.')}@acme.example` }); }
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', HOME: home, PLANGRAPH_CONFIG_DIR: cfgDir, PLANGRAPH_STRICT_OUT: '1', TZ: 'UTC', LC_ALL: 'C', ...GIT_ENV };
  const calls: Space['calls'] = [];
  const start = (argv: string[], exec: GitExec = nodeGitExec, extra: Json = {}): Live => {
    const out: string[] = [], err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
    const deps: SourceDeps = { jira: async () => { throw new JiraError('bad_config', 'no Jira in this test'); }, proof: () => null, az: () => { throw new Error('no service in this test'); }, gitExec: (d, a, o) => { calls.push({ dir: d, args: a }); return exec(d, a, o); } };
    const done = main(argv, { io, env, cwd: ws, makeContext: (c: ContextOptions) => ({ ...makeContext({ stdin: EMPTY_STDIN, ...c, now: () => new Date('2026-06-15T00:00:00.000Z') }), sourceDeps: deps, ...extra }) } as never) as Promise<number>;
    return { out, err, done };
  };
  const run = async (argv: string[], exec?: GitExec, extra?: Json): Promise<Result> => { const l = start(argv, exec, extra), code = await l.done; return { code, out: l.out.flatMap((x) => x.split('\n')), err: l.err, data: argv.includes('--json') ? (JSON.parse(l.out.join('\n')) as { data: Json }).data : {} }; };
  assert.equal((await run(['setup', 'init'])).code, 0);
  const dir = path.join(ws, '.plangraph'), cfg = path.join(dir, 'config.json');
  fs.writeFileSync(cfg, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), sources: { git: {} } }, null, 2)}\n`);
  return {
    ws, dir, env, calls, start, run, lock: path.join(dir, '.txn', 'ingest-source.lock'),
    live: (kind) => (readHistory(dir, kind) as Json[]).filter((r) => r.gone === undefined || r.gone === null),
    marks: () => { try { return (JSON.parse(fs.readFileSync(path.join(dir, 'cache', 'source-watermarks.json'), 'utf8')) as { marks: Record<string, string> }).marks; } catch { return {}; } },
  };
}
export const reposOf = (s: Space): string[] => [...new Set(s.live('commit_ref').map((r) => String(r.repo)))].sort();
export const until = async (what: string, ok: () => boolean, ms = 20_000): Promise<void> => { for (const t0 = Date.now(); !ok(); ) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); } };
/** A git runner that stops every read of `repo` (after the plan's `config` questions) until `open()` is called, and says when the first one arrived. */
export function gate(repo: string): { exec: GitExec; reached: Promise<void>; open(): void } {
  let arrived!: () => void, release!: () => void;
  const reached = new Promise<void>((r) => { arrived = r; }), opened = new Promise<void>((r) => { release = r; });
  return { reached, open: () => { release(); }, exec: async (d, a, o) => { if (path.basename(d) === repo && a[0] !== 'config') { arrived(); await opened; } return nodeGitExec(d, a, o); } };
}
