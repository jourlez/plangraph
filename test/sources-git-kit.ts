// Shared by test/sources-git-*.test.ts and test/sources-docs-*.test.ts: acme clones in temp folders, a git runner for fixture repositories, a person resolver.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GitExec } from '../lib/sources/git/exec.ts';
import { nodeGitExec } from '../lib/sources/git/exec.ts';
import { validateRow } from '../lib/history/validate.ts';
import type { HistoryRowDraft, IdentityObservation, SourceContext } from '../lib/sources/port.ts';
import { buildAcmeRepos } from './helpers/acme.ts';
import type { MemorySink } from './helpers/memory-sink.ts';

export const NOW = '2026-06-15T00:00:00.000Z';
export const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-srcgit-'));

const ENV = { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C', TZ: 'UTC', GIT_TERMINAL_PROMPT: '0' };
/** Runs git in a fixture repository (never in the plangraph repository). */
export const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });

/** Runs git in a fixture repository with text on stdin. */
export const gitInput = (cwd: string, input: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: ENV, input, stdio: ['pipe', 'pipe', 'pipe'] });

let built: { root: string; api: string; web: string } | undefined;
/** Fresh copies of the two acme repositories (built once per test process, copied per call so a test may change its copy). */
export function acme(): { root: string; api: string; web: string } {
  built ??= (() => { const root = tmp(), r = buildAcmeRepos(root); return { root, ...r }; })();
  const root = tmp();
  fs.cpSync(built.root, root, { recursive: true });
  return { root, api: path.join(root, 'acme-api'), web: path.join(root, 'acme-web') };
}

/** A commit with the given files (null deletes) at a fixed time, on the current branch. Returns the sha. */
export function commit(dir: string, message: string, files: Record<string, string | null> = {}, opts: { name?: string; email?: string; at?: string } = {}): string {
  for (const [p, c] of Object.entries(files)) {
    const f = path.join(dir, p);
    if (c === null) { fs.rmSync(f, { force: true }); git(dir, 'rm', '-q', '--cached', '--ignore-unmatch', p); continue; }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, c);
    git(dir, 'add', '-f', p);
  }
  const at = opts.at ?? '2026-05-01T10:00:00Z', name = opts.name ?? 'Test Author', email = opts.email ?? 'test.author@acme.example';
  execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', message], {
    cwd: dir, env: { ...ENV, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: at, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: at }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return git(dir, 'rev-parse', 'HEAD').trim();
}
/** A new, empty repository with one initial commit. */
export function newRepo(root: string, name: string, files: Record<string, string> = { 'README.md': `# ${name}\n` }): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  commit(dir, 'Initial commit', files);
  return dir;
}

/** The person resolver the tests use: the id is a slug of the email, else the login, else the name; every observation is recorded. */
export function makeCtx(now: string = NOW): SourceContext & { observed: IdentityObservation[] } {
  const observed: IdentityObservation[] = [];
  return {
    observed, now: () => new Date(now),
    person: (o) => { observed.push(o); const k = (o.email ?? o.login ?? o.name ?? 'unknown').toLowerCase(); return `person:${k.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`; },
  };
}
/** The id `makeCtx` gives an email. */
export const personOf = (email: string): string => `person:${email.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;

/** Every row of every kind the sink holds, as a draft problem list (empty when every draft passes validateRow). */
export function problems(sink: MemorySink): string[] {
  const out: string[] = [];
  for (const k of sink.kinds()) for (const r of sink.rows(k)) { const p = validateRow(k, r, { draft: true }); if (p) out.push(`${k} ${r.id}: ${p}`); }
  return out;
}
export const dump = (sink: MemorySink): string => JSON.stringify(sink.kinds().map((k) => [k, sink.rows(k)]));

/** A git runner that records every call and refuses anything that is not a read of a local repository. */
export function recordingExec(under: string, inner: GitExec = nodeGitExec): GitExec & { calls: Array<{ cwd: string; args: readonly string[]; input?: string }> } {
  const calls: Array<{ cwd: string; args: readonly string[]; input?: string }> = [];
  const READ = new Set(['log', 'rev-list', 'for-each-ref', 'ls-tree', 'cat-file', 'config', 'rev-parse']);
  const f: GitExec = async (cwd, args, opts) => {
    const sub = args.filter((a, i) => !(a === '-c' || args[i - 1] === '-c'))[0] as string;
    calls.push({ cwd, args, ...(opts?.input === undefined ? {} : { input: opts.input }) });
    if (!READ.has(sub)) throw new Error(`not a read-only git command: ${sub}`);
    if (path.relative(under, cwd).startsWith('..')) throw new Error(`outside the clone folder: ${cwd}`);
    return inner(cwd, args, opts);
  };
  return Object.assign(f, { calls });
}
export type Draft = HistoryRowDraft;
