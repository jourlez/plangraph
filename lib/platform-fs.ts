// Platform rules for the file system, in one place (Node built-ins only; no printing, no process.exit).
//
// rename: POSIX rename(2) replaces its target atomically whatever else has it open. Windows refuses (EPERM, EACCES or EBUSY) while another handle without
// the delete share mode holds the target or the source: an antivirus scan, the search indexer, a backup agent or another plangraph process reading the
// old file. Those holds last milliseconds, so the rename is retried briefly (the same remedy graceful-fs and npm use) and the last error is thrown when
// the hold outlasts the budget. Other errors (ENOENT, EXDEV, ...) and every error on POSIX are thrown at once.
import fs from 'node:fs';

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const BACKOFF_MS = [5, 10, 20, 40, 80, 120, 160, 200, 250]; // about 0.9 s in all

const sleep = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export function renameReplaceSync(from: string, to: string, f: Pick<typeof fs, 'renameSync'> = fs, platform: string = process.platform): void {
  for (let i = 0; ; i++) {
    try { f.renameSync(from, to); return; }
    catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (platform !== 'win32' || typeof code !== 'string' || !BUSY.has(code) || i >= BACKOFF_MS.length) throw e;
      sleep(BACKOFF_MS[i] as number);
    }
  }
}
