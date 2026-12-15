// A PATH that holds only node and git, so a child never finds uv, python or a keychain helper on the host.
// POSIX: a directory of two symlinks. Windows: a link needs a privilege and an exe needs its own folder next to its DLLs, so PATH names the two folders instead.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function privatePath(dir: string): string {
  if (process.platform === 'win32') {
    const gitExe = execFileSync('where', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0]!.trim();
    return [path.dirname(process.execPath), path.dirname(gitExe)].join(path.delimiter);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(dir, 'node'));
  fs.symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), path.join(dir, 'git'));
  return dir;
}
/** The extra variable a Windows child needs to start at all. */
export const winBase = (): Record<string, string> => (process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows' } : {});
