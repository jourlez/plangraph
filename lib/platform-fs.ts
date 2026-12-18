// Platform rules for the file system, in one place (Node built-ins only; no printing, no process.exit).
//
// rename: POSIX rename(2) replaces its target atomically whatever else has it open. Windows refuses (EPERM, EACCES or EBUSY) while another handle without
// the delete share mode holds the target or the source: an antivirus scan, the search indexer, a backup agent or another plangraph process reading the
// old file. Those holds last milliseconds, so the rename is retried briefly (the same remedy graceful-fs and npm use) and the last error is thrown when
// the hold outlasts the budget. Other errors (ENOENT, EXDEV, ...) and every error on POSIX are thrown at once.
import fs from 'node:fs';

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const BACKOFF_MS = [5, 10, 20, 40, 80, 120, 160, 200, 250]; // about 0.9 s in all
/** The short budget (about 0.9 s) for an index swap made while the store lock is held: a build that cannot replace the index in that time leaves the old one, stale, rather than keep every other writer waiting. */
export const LOCKED_INDEX_BACKOFF_MS: readonly number[] = Object.freeze([...BACKOFF_MS]);
/** The longer budget of the index swap (about 10 s): the target can be held open by a reader that is mid-query, or by an antivirus scan of the 100 MB index. */
export const INDEX_BACKOFF_MS: readonly number[] = Object.freeze([...BACKOFF_MS, ...Array<number>(18).fill(500)]);

const sleep = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export function renameReplaceSync(from: string, to: string, f: Pick<typeof fs, 'renameSync'> = fs, platform: string = process.platform, backoff: readonly number[] = BACKOFF_MS): void {
  for (let i = 0; ; i++) {
    try { f.renameSync(from, to); return; }
    catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (platform !== 'win32' || typeof code !== 'string' || !BUSY.has(code) || i >= backoff.length) throw e;
      sleep(backoff[i] as number);
    }
  }
}

/**
 * Whether two stats name the same file. POSIX: the pair (dev, ino) is the identity, and `ctime` (when asked) catches an in-place rewrite.
 * Windows: Node derives `dev` and `ctimeMs` from different calls for a path stat and a handle stat, so they can differ for one unchanged file;
 * the NTFS file index (`ino`) is the identity and a rename or replace gives the new file a new index. A volume without file indexes (FAT: `ino` 0)
 * falls back to creation time and size.
 */
export function sameFile(a: fs.Stats, b: fs.Stats, { ctime = false, platform = process.platform }: { ctime?: boolean; platform?: NodeJS.Platform } = {}): boolean {
  if (platform === 'win32') return a.ino === b.ino && (a.ino !== 0 || (a.birthtimeMs === b.birthtimeMs && a.size === b.size));
  return a.dev === b.dev && a.ino === b.ino && (!ctime || a.ctimeMs === b.ctimeMs);
}

/**
 * open(2) that never follows a link at `file`. POSIX: O_NOFOLLOW does it (a link fails the open with ELOOP). Windows has no O_NOFOLLOW, so a link (symlink or junction: Node's
 * lstat reports both) is refused by name before the open (ELOOP, as POSIX), and the opened handle must be the file the lstat saw (`sameFile`), which closes the swap between the two.
 */
export function openNoFollow(file: string | Buffer, flags: number, mode?: number, f: typeof fs = fs, platform: NodeJS.Platform = process.platform): number {
  if (platform !== 'win32') return f.openSync(file, flags | (fs.constants.O_NOFOLLOW ?? 0), mode);
  const loop = (): never => { throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, open '${file}'`), { code: 'ELOOP', syscall: 'open', path: file }); };
  let pre: fs.Stats | null = null;
  try { pre = f.lstatSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  if (pre?.isSymbolicLink()) loop();
  const fd = f.openSync(file, flags, mode);
  if (pre !== null) { try { if (!sameFile(f.fstatSync(fd), pre)) loop(); } catch (e) { f.closeSync(fd); throw e; } }
  return fd;
}
