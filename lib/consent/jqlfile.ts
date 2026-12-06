// lib/consent/jqlfile.ts: the query file of `setup connect jira --jql-file FILE`, read the same way by the command (src/commands/connect.ts) and the
// consent hook (src/commands/consent.ts). The consent token binds the digest of THIS text (lib/consent/connect.ts connectBinding), so the query that
// was approved is the query that is stored, whatever quoting the person or an agent used: a file has none. The path is relative to the folder the
// command runs in (the hook's cwd is the command's cwd; the token binds that folder too) and must stay inside it; a symlink, a directory and a file
// over 8 KiB are refused. Returns the trimmed text, or the reason it cannot be used (a fixed sentence: never file content).
import fs from 'node:fs';
import path from 'node:path';
import { readCapped } from '../jsonl.ts';

const MAX_JQL_FILE = 8 * 1024;
export function readJqlFile(file: string, cwd: string): { ok: string } | { error: string } {
  try {
    if (!path.isAbsolute(cwd) || file === '' || file.includes('\0')) return { error: '--jql-file: needs a file path and the folder of the command' };
    const root = fs.realpathSync.native(cwd), abs = path.resolve(root, file), rel = path.relative(root, abs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return { error: '--jql-file: the file must be inside the folder the command runs in' };
    const real = fs.realpathSync.native(abs); // a symlink out of the folder is caught here, one inside it is read as the file it points to
    const back = path.relative(root, real);
    if (back.startsWith('..') || path.isAbsolute(back)) return { error: '--jql-file: the file must be inside the folder the command runs in' };
    return { ok: readCapped(real, MAX_JQL_FILE, { follow: false }).replace(/^\uFEFF/, '').trim() };
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    return { error: code === 'TOO_LARGE' ? `--jql-file: larger than ${MAX_JQL_FILE} bytes` : '--jql-file: cannot read the file (a regular file inside the folder, one query on one line)' };
  }
}
