// lib/history/parse.ts: `git log -M --numstat -z` output to commit facts. Pure, no I/O.
// Format asked of git (LOG_FORMAT): each commit starts with a \x01 header `<sha>\t<epoch>\t<email>` ended by NUL, then numstat entries each
// ended by NUL; a rename entry is `<a>\t<d>\t` NUL old NUL new NUL. Tokens are read by state, so a path can never be mistaken for a header.
// The email (mailmap applied by git, %aE) becomes a hash ref and is never kept. The author name (%aN) follows the email in the header; it is kept
// only beside that hash ref (`names`), one line, control and bidirectional characters dropped, 80 characters at most, so a git author can be paired
// with a tracker person. Paths with control characters are dropped (data, never printed).
import crypto from 'node:crypto';

export const LOG_FORMAT = '%x01%H%x09%at%x09%aE%x09%aN';
interface FileFact { path: string; added: number; deleted: number; renamedFrom?: string }
export interface CommitFact { sha: string; at: string; author: string; files: FileFact[] }

/** `git:` plus 16 hex of the HMAC-SHA256, under `key`, of the lowercased, trimmed email (lib/history/key.ts says why it is keyed). The email is hashed here and never stored. */
export const emailRef = (email: string, key: Buffer | string): string => `git:${crypto.createHmac('sha256', key).update(email.trim().toLowerCase()).digest('hex').slice(0, 16)}`;
/** The ref earlier versions stored: a plain sha256 of the email. Used only to move identity-map entries to the keyed ref; never stored. */
export const legacyEmailRef = (email: string): string => `git:${crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 16)}`;

const HEADER = /^\x01([0-9a-f]{40}|[0-9a-f]{64})\t(\d{1,12})\t([^\t\0]*)(?:\t([^\0]*))?$/;
const NAME_DROP = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const MAX_NAME = 80;
/** One line of a git author name, or '' when nothing printable is left. */
export const cleanName = (s: string): string => [...s.replace(NAME_DROP, '').trim()].slice(0, MAX_NAME).join('').trim();
const NUMSTAT = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const MAX_PATH = 500;
const okPath = (p: string): boolean => p.length > 0 && p.length <= MAX_PATH && !CONTROL.test(p);
const isoSeconds = (epoch: number): string => new Date(epoch * 1000).toISOString().replace('.000Z', 'Z');

/** Incremental reader: push() one NUL-delimited token at a time (a streaming log), finish() for the commits in input order. */
export class LogParser {
  private readonly key: Buffer | string;
  constructor(key: Buffer | string) { this.key = key; }
  readonly commits: CommitFact[] = [];
  /** keyed ref to the plain-hash ref of the same email, for moving identity-map entries; held in memory only. */
  readonly legacy = new Map<string, string>();
  /** `git:<hash>` to the author name, first seen wins (git lists newest first, so this is the current spelling). */
  readonly names = new Map<string, string>();
  private cur: CommitFact | null = null;
  private renameOf: { a: number; d: number; from?: string } | null = null;
  push(tok: string): void {
    if (this.renameOf) {
      const r = this.renameOf;
      if (r.from === undefined) { r.from = tok; return; }
      this.renameOf = null;
      if (this.cur && okPath(r.from) && okPath(tok)) this.cur.files.push({ path: tok, added: r.a, deleted: r.d, renamedFrom: r.from });
      return;
    }
    if (tok.startsWith('\x01')) {
      const h = HEADER.exec(tok);
      this.cur = h ? { sha: h[1] as string, at: isoSeconds(Number(h[2])), author: emailRef(h[3] as string, this.key), files: [] } : null;
      if (h && this.cur) this.legacy.set(this.cur.author, legacyEmailRef(h[3] as string));
      if (h && h[4] !== undefined) { const n = cleanName(h[4]), ref = (this.cur as CommitFact).author; if (n && !this.names.has(ref)) this.names.set(ref, n); }
      if (this.cur) this.commits.push(this.cur);
      return;
    }
    const t = tok.startsWith('\n') ? tok.slice(1) : tok;
    if (!t) return;
    const m = NUMSTAT.exec(t);
    if (!m || !this.cur) return;
    const a = m[1] === '-' ? 0 : Number(m[1]), d = m[2] === '-' ? 0 : Number(m[2]), p = m[3] as string;
    if (p === '') { this.renameOf = { a, d }; return; }
    if (okPath(p)) this.cur.files.push({ path: p, added: a, deleted: d });
  }
}

export function parseLog(text: string, key: Buffer | string): CommitFact[] {
  const p = new LogParser(key);
  for (const tok of text.split('\0')) p.push(tok);
  return p.commits;
}
