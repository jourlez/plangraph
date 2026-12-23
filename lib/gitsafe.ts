// lib/gitsafe.ts: refs and paths that come from committed data are untrusted. Pure helpers, no I/O except makeGit.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';

const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9_.\/@^~{}+-]*$/; // never starts with '-', no spaces, no ':' (path separator in `ref:path`)
export type SafeRef = string & { readonly __brand: 'SafeRef' };
export function checkRef(ref: unknown): SafeRef {
  if (typeof ref !== 'string' || ref.length > 200 || !SAFE_REF.test(ref) || ref.includes('..')) throw new TypeError(`invalid git ref: ${JSON.stringify(String(ref)).slice(0, 60)}`);
  return ref as SafeRef; // the guards above proved a safe string
}
export function checkRepoPath(p: unknown): string {
  if (typeof p !== 'string' || !p || p.length > 500 || /[\u0000-\u001f\u007f]/.test(p) || p.startsWith('/') || p.startsWith('-') || p.split('/').includes('..')) throw new TypeError(`invalid repo path: ${JSON.stringify(String(p)).slice(0, 60)}`);
  return p;
}
/** Flags in front of every git child: a repository's own config (a hostile `.git/config`) must never start a program. `core.fsmonitor` is run by `ls-files`
 * and `check-ignore` (reproduced with a canary), `core.hooksPath` by commands that run hooks. A command-line `-c` outranks every config file and every
 * GIT_CONFIG_* variable. `diff` is the one command here that also needs `--no-textconv` (lib/spec-untracked.ts). */
export const GIT_SAFE_FLAGS: readonly string[] = Object.freeze(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']);

// The environment of a git child, by allowlist. GIT_CONFIG_COUNT/KEY_n/VALUE_n/PARAMETERS inject any config key, GIT_EXEC_PATH runs other programs, and a
// token (JIRA_API_TOKEN, GH_TOKEN, ...) must not be in the environment of a program a repository can name.
const GIT_PLAIN = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LANGUAGE', 'TMPDIR', 'TZ', 'XDG_CONFIG_HOME', 'SYSTEMROOT', 'USERPROFILE']);
const GIT_NAMES = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE', 'GIT_NO_LAZY_FETCH', 'GIT_OPTIONAL_LOCKS']);
/** Config switches that can only turn configuration off (the tests isolate git from the host with them): passed only with those values. */
const GIT_OFF: Readonly<Record<string, readonly string[]>> = { GIT_CONFIG_GLOBAL: ['/dev/null'], GIT_CONFIG_SYSTEM: ['/dev/null'], GIT_CONFIG_NOSYSTEM: ['1', 'true'] };
/** The environment for a git child: the allowlisted names of `env`, then `extra` (for example GIT_NO_LAZY_FETCH), then GIT_TERMINAL_PROMPT=0 and LC_ALL=C. */
export function gitEnv(env: Readonly<Record<string, string | undefined>> = process.env, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string' || v === '') continue;
    if (GIT_PLAIN.has(k) || GIT_NAMES.has(k) || (k.startsWith('LC_') && k !== 'LC_ALL') || GIT_OFF[k]?.includes(v)) out[k] = v;
  }
  return { ...out, ...extra, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}

export interface GitRun { maxBuffer?: number; timeoutMs?: number; input?: string; stderr?: 'pipe' | 'ignore'; env?: Readonly<Record<string, string>> }
/** Runs `git -C root <GIT_SAFE_FLAGS> args` (no shell, gitEnv environment) and returns the raw bytes of stdout. The ONE place that starts git (test/git-hostile-config.test.ts):
 * a failure throws what execFileSync throws (its `code`, `status` and `stderr` fields). Stdin is closed unless `input` is given. */
export function gitBytes(root: string, args: readonly string[], { maxBuffer = 1 << 28, timeoutMs, input, stderr = 'pipe', env = {} }: GitRun = {}): Buffer {
  return execFileSync('git', ['-C', root, ...GIT_SAFE_FLAGS, ...args], { maxBuffer, ...(timeoutMs ? { timeout: timeoutMs } : {}), stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', stderr], env: gitEnv(process.env, env), ...(input === undefined ? {} : { input }) });
}
/** gitBytes without blocking the process, so several clones are read at once. Same flags, environment and limits. */
export function gitBytesAsync(root: string, args: readonly string[], { maxBuffer = 1 << 28, timeoutMs, input, env = {} }: GitRun = {}): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile('git', ['-C', root, ...GIT_SAFE_FLAGS, ...args], { maxBuffer, encoding: 'buffer', ...(timeoutMs ? { timeout: timeoutMs } : {}), env: gitEnv(process.env, env) }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr })); else resolve(stdout);
    });
    child.stdin?.on('error', () => {}); // git may exit before it has read its stdin: the exit is the error that counts
    child.stdin?.end(input ?? '');
  });
}
export const makeGit = (root: string, { timeoutMs = 30000 }: { timeoutMs?: number } = {}): ((...args: string[]) => string) => (...args: string[]) =>
  gitBytes(root, args, { timeoutMs }).toString('utf8');

// Streaming line reader over spawn: no shell, no timeout, no buffering of the whole output. `git` is the executable (argv is everything after
// it, `-C root` included). onLine gets each line without its terminator (delimiter default "\n"; a NUL delimiter suits `-z` output). Output
// over maxBytes (default 64 MiB) kills the child and rejects with code TOO_LARGE; one token over lineMax (default 1 MiB, no delimiter seen) kills it and rejects with LINE_TOO_LONG; a non-zero exit rejects with the first stderr bytes.
export function spawnLines(git: string, argv: readonly string[], onLine: (line: string) => void, { maxBytes = 64 * 1024 * 1024, delimiter = '\n', lineMax = 1024 * 1024 }: { maxBytes?: number; delimiter?: string; lineMax?: number } = {}): Promise<void> {
  const sep = delimiter.charCodeAt(0);
  return new Promise<void>((resolve, reject) => {
    const child = spawn(git, [...(git === 'git' ? GIT_SAFE_FLAGS : []), ...argv], { stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv(process.env) });
    let total = 0, pending: Buffer[] = [], pendingLen = 0, stderr = '', done = false; // pending: the chunks of the unfinished token (each byte is scanned once)
    const fail = (e: Error) => { if (done) return; done = true; child.kill('SIGKILL'); reject(e); };
    child.stderr.on('data', (d: Buffer) => { if (stderr.length < 400) stderr += d.toString('utf8').slice(0, 400); });
    child.stdout.on('data', (d: Buffer) => {
      if (done) return;
      total += d.length;
      if (total > maxBytes) { fail(Object.assign(new Error(`output over ${maxBytes} bytes`), { code: 'TOO_LARGE' })); return; }
      const tooLong = (): void => fail(Object.assign(new Error(`line over ${lineMax} bytes`), { code: 'LINE_TOO_LONG' }));
      let from = 0, i = d.indexOf(sep, 0);
      try {
        while (i !== -1) {
          if (pendingLen + (i - from) > lineMax) { tooLong(); return; }
          onLine(pendingLen ? Buffer.concat([...pending, d.subarray(from, i)]).toString('utf8') : d.toString('utf8', from, i));
          pending = []; pendingLen = 0; from = i + 1; i = d.indexOf(sep, from);
        }
      } catch (e) { fail(e as Error); return; }
      if (from < d.length) {
        if (pendingLen + (d.length - from) > lineMax) { tooLong(); return; }
        pending.push(from ? Buffer.from(d.subarray(from)) : d); pendingLen += d.length - from;
      }
    });
    child.on('error', (e) => fail(e));
    child.on('close', (code) => {
      if (done) return;
      done = true;
      if (code !== 0) { reject(Object.assign(new Error(`git exited ${code}: ${stderr.trim().slice(0, 200)}`), { code: 'GIT_FAILED' })); return; }
      try { if (pendingLen) onLine(Buffer.concat(pending).toString('utf8')); } catch (e) { reject(e as Error); return; }
      resolve();
    });
  });
}

// Heading template grammar (not a regex): optional leading ^, literal text and '#', fixed `#{a}` runs, at most ONE variable `#{a,b}` run
// (a < b), and exactly one {id}.
// Anything else is rejected, so config can never inject a backtracking pattern.
export interface HeadingMatcher { find(text: string, id: unknown): { start: number; end: number } | null; nextIndex(text: string): number }
export function compileHeading(template: unknown): HeadingMatcher {
  if (typeof template !== 'string' || template.length > 200) throw new TypeError('ref_heading: must be a string of at most 200 characters');
  const m = /^(\^?)((?:[A-Za-z0-9 :.\-_]|#(?:\{\d{1,2}(?:,\d{1,2})?\})?)*)\{id\}([A-Za-z0-9 :.\-_]*)$/.exec(template);
  if (!m) throw new TypeError('ref_heading: only literal text, #{a,b} repetitions and one {id} are allowed (for example "^#{2,3} Task {id}:")');
  let variable = 0;
  for (const q of template.matchAll(/#\{(\d{1,2})(?:,(\d{1,2}))?\}/g)) {
    if (q[2] !== undefined && +(q[1] as string) > +q[2]) throw new TypeError('ref_heading: #{a,b} needs a <= b'); // group 1 (\d{1,2}) is not optional
    if (q[2] !== undefined && +(q[1] as string) < +q[2]) variable++; // group 1 (\d{1,2}) is not optional
  }
  // Two variable-width runs of '#' (even with literal text between them) let the regex engine try every split of a long run of '#':
  // with three of them, about 2 s per 1000 '#' of plan text. One is linear (at most 99 steps per position).
  if (variable > 1) throw new TypeError('ref_heading: at most one #{a,b} repetition with a < b is allowed');
  const re = (s: string) => s.replace(/#(?:\{(\d{1,2})(?:,(\d{1,2}))?\})?/g, (_: string, a: string | undefined, b: string | undefined) => (a ? `#{${a}${b ? ',' + b : ''}}` : '#')).replace(/[.\-_ :]/g, (c: string) => (c === ' ' ? ' ' : '\\' + c));
  const head = re(m[2] as string), tail = re(m[3] as string), anchored = m[1] === '^' ? '^' : ''; // groups 2 and 3 are starred, not optional: they always participate (maybe empty)
  let prefix: RegExp;
  try { prefix = new RegExp(`${anchored}${head}`, 'm'); new RegExp(`${anchored}${head}x${tail}`, 'm'); } catch { throw new TypeError('ref_heading: template does not compile to a valid pattern'); }
  return {
    find(text: string, id: unknown): { start: number; end: number } | null {
      const safe = String(id).replace(/[^A-Za-z0-9]/g, (c: string) => '\\' + c);
      const rx = new RegExp(`${anchored}${head}${safe}${tail}`, 'm'); // head/tail contain only literals and bounded '#' runs: no nested quantifiers
      const hit = rx.exec(text); return hit ? { start: hit.index, end: hit.index + hit[0].length } : null;
    },
    // Index of the next heading of the same shape (the literal text before {id}) in `text`, or -1.
    nextIndex: (/** @type {string} */ text) => text.search(prefix),
  };
}

/** The real path of the git common directory of the repository at cwd (shared by its worktrees); null outside a git repository. */
export function gitCommonDir(cwd: string): string | null {
  try {
    const out = makeGit(cwd)('rev-parse', '--git-common-dir').replace(/\r?\n$/, '');
    return out ? fs.realpathSync.native(path.resolve(cwd, out)) : null;
  } catch { return null; }
}
