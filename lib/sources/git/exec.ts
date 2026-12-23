// The injected git runner of the git and docs sources. An adapter never starts a process itself: it calls `exec(cloneDir, args)`, which runs
// `git -C <cloneDir> <args>` and returns stdout. Tests pass a recorded or in-process runner, so no test needs a network or the real clone folder.
// The real runner is lib/gitsafe.ts `gitBytesAsync`, the one place that starts git (safe flags, allowlisted environment, no shell).
import { gitBytesAsync } from '../../gitsafe.ts';

export interface GitCall {
  /** Text written to the child's stdin (a list of revisions or object names). */
  input?: string;
  /** Output over this many bytes fails the call (default 512 MiB). */
  maxBytes?: number;
}
export type GitExec = (cwd: string, args: readonly string[], opts?: GitCall) => Promise<Buffer>;

const DEFAULT_MAX = 512 * 1024 * 1024;

/** The real runner: one local git process per call; it never contacts a remote. */
export const nodeGitExec: GitExec = async (cwd, args, opts = {}) =>
  gitBytesAsync(cwd, args, { maxBuffer: opts.maxBytes ?? DEFAULT_MAX, ...(opts.input === undefined ? {} : { input: opts.input }) });

/** stdout as text, or null when git fails (a missing config key or ref exits non-zero: that is an answer, not an error). */
export async function tryText(exec: GitExec, cwd: string, args: readonly string[], opts?: GitCall): Promise<string | null> {
  try { return (await exec(cwd, args, opts)).toString('utf8'); } catch { return null; }
}
