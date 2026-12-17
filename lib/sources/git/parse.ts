// Pure parsers of git output and commit text for the git source: the log, ref listings, the tree listing, `cat-file --batch`, ticket keys.
// git output and commit messages are untrusted data: only fields matched by strict patterns reach a row.

export interface RawCommit {
  sha: string; parents: string[]; authorName: string; authorEmail: string; committerName: string; committerEmail: string;
  /** author time and commit time, seconds since the epoch */
  at: number; ct: number; body: string;
  /** numstat totals; absent for a merge (git lists no files for it) and when statistics were not requested */
  files?: number; insertions?: number; deletions?: number;
  /** the paths the commit changed (the new name of a rename), at most MAX_PATHS of them, each at most MAX_PATH_CHARS; absent for a merge and when file lists were not requested */
  paths?: string[];
}
export const MAX_PATHS = 200;
const MAX_PATH_CHARS = 300;
/** One path from a numstat or name-only line: a rename (`dir/{old => new}/f`, `old => new`) gives the new name; control characters and over-long paths are dropped. */
export function cleanPath(raw: string): string | null {
  let p = raw.trim();
  const brace = /^(.*)\{[^{}]* => ([^{}]*)\}(.*)$/.exec(p);
  if (brace) p = `${brace[1]}${brace[2]}${brace[3]}`.replace(/\/\//g, '/');
  else if (p.includes(' => ')) p = p.slice(p.indexOf(' => ') + 4);
  if (p === '' || p.length > MAX_PATH_CHARS || /[\x00-\x1f\x7f]/.test(p)) return null;
  return p;
}

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const isSha = (s: string): boolean => SHA.test(s);

/** The `--format` of the commit log: a record starts at 0x01, fields are split by 0x1f, the message ends at 0x1e, numstat lines follow it. */
export const LOG_FORMAT = '%x01%H%x1f%P%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%at%x1f%ct%x1f%B%x1e';
/** The lighter format used to aggregate a repository without reading messages and files. */
export const AGG_FORMAT = '%x01%H%x1f%an%x1f%ae%x1f%at';

const NUMSTAT = /^(\d+|-)\t(\d+|-)\t(.*)$/;
const sec = (s: string): number => { const n = Number(s); return Number.isSafeInteger(n) && n >= 0 && n < 1e11 ? n : 0; };

/** How much of each commit's change the log carries: `lines` (`--numstat`: files, insertions, deletions; the slow one, it diffs every file), `files` (`--name-only`: the number of files only, a tree comparison), `none`. */
export type StatsMode = 'lines' | 'files' | 'none';
/** The commits of `git log --format=LOG_FORMAT` output (with the option of `statsArg(mode)`), in the order git printed them. */
export function* parseLog(text: string, mode: StatsMode): Generator<RawCommit> {
  let at = text.indexOf('\x01');
  while (at >= 0) {
    const next = text.indexOf('\x01', at + 1), rec = text.slice(at + 1, next < 0 ? text.length : next);
    at = next;
    const end = rec.indexOf('\x1e');
    if (end < 0) continue;
    const f = rec.slice(0, end).split('\x1f');
    if (f.length < 9 || !isSha(f[0] as string)) continue;
    const body = f.slice(8).join('\x1f'), parents = (f[1] as string).split(' ').filter(isSha);
    const c: RawCommit = { sha: f[0] as string, parents, authorName: f[2] as string, authorEmail: f[3] as string, committerName: f[4] as string, committerEmail: f[5] as string, at: sec(f[6] as string), ct: sec(f[7] as string), body };
    if (mode === 'lines' && parents.length < 2) {
      let files = 0, ins = 0, del = 0;
      const paths: string[] = [];
      for (const line of rec.slice(end + 1).split('\n')) {
        const m = NUMSTAT.exec(line);
        if (!m) continue;
        files++;
        const cp = cleanPath(m[3] as string);
        if (cp !== null && paths.length < MAX_PATHS) paths.push(cp);
        if (m[1] !== '-') ins += Number(m[1]);
        if (m[2] !== '-') del += Number(m[2]);
      }
      c.files = files; c.insertions = ins; c.deletions = del; if (paths.length) c.paths = paths;
    } else if (mode === 'files' && parents.length < 2) {
      const lines = rec.slice(end + 1).split('\n').filter((l) => l.trim() !== '');
      c.files = lines.length;
      const paths = lines.map(cleanPath).filter((x): x is string => x !== null).slice(0, MAX_PATHS);
      if (paths.length) c.paths = paths;
    }
    yield c;
  }
}

export interface AggCommit { sha: string; name: string; email: string; at: number }
export function* parseAgg(text: string): Generator<AggCommit> {
  let at = text.indexOf('\x01');
  while (at >= 0) {
    const next = text.indexOf('\x01', at + 1), f = text.slice(at + 1, next < 0 ? text.length : next).split('\x1f');
    at = next;
    if (f.length >= 4 && isSha(f[0] as string)) yield { sha: f[0] as string, name: f[1] as string, email: f[2] as string, at: sec((f[3] as string).trim()) };
  }
}

// ---------- refs ----------
export const REF_FORMAT = '%(refname)%1f%(objectname)%1f%(*objectname)%1f%(objecttype)%1f%(symref)%1f%(HEAD)%1f%(creatordate:unix)%1f%(*objecttype)';
export interface RefInfo { name: string; kind: 'branch' | 'remote' | 'tag'; /** the commit the ref points at (a tag is peeled) */ tip: string; short: string; date: number; symref: string; head: boolean }
/** The refs of `git for-each-ref --format=REF_FORMAT`: local branches, remote-tracking branches and tags; anything else (stash, notes, pull refs) is left out. */
export function parseRefs(text: string): RefInfo[] {
  const out: RefInfo[] = [];
  for (const line of text.split('\n')) {
    const f = line.split('\x1f');
    if (f.length < 8) continue;
    const name = f[0] as string, tip = (f[2] as string) || (f[1] as string);
    let kind: RefInfo['kind'], short: string;
    if (name.startsWith('refs/heads/')) { kind = 'branch'; short = name.slice(11); }
    else if (name.startsWith('refs/remotes/')) { kind = 'remote'; const rest = name.slice(13), i = rest.indexOf('/'); short = i < 0 ? rest : rest.slice(i + 1); }
    else if (name.startsWith('refs/tags/')) { kind = 'tag'; short = name.slice(10); }
    else continue;
    const commitish = f[3] === 'commit' || (f[3] === 'tag' && f[7]?.trim() === 'commit');
    if (!isSha(tip) || !commitish) continue; // a tag on a tree or a blob has no history
    out.push({ name, kind, tip, short, date: sec((f[6] as string).trim()), symref: f[4] as string, head: f[5] === '*' });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// ---------- tree ----------
export interface TreeEntry { path: string; oid: string; size: number; mode: string; type: string }
/** `git ls-tree -r -z -l` output. */
export function parseTree(text: string): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const rec of text.split('\0')) {
    const m = /^(\d+) (\w+) ([0-9a-f]{40,64}) +(\d+|-)\t([\s\S]+)$/.exec(rec);
    if (m) out.push({ mode: m[1] as string, type: m[2] as string, oid: m[3] as string, size: m[4] === '-' ? 0 : Number(m[4]), path: m[5] as string });
  }
  return out;
}

/** `git cat-file --batch` output: for each requested object `<oid> <type> <size>\n<bytes>\n`, or `<oid> missing\n`. Returns the content by oid. */
export function parseBatch(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const head = buf.toString('utf8', pos, nl).split(' ');
    if (head[1] === 'missing') { pos = nl + 1; continue; }
    const size = Number(head[2]);
    if (!Number.isSafeInteger(size) || size < 0 || nl + 1 + size > buf.length) break;
    out.set(head[0] as string, buf.subarray(nl + 1, nl + 1 + size));
    pos = nl + 1 + size + 1;
  }
  return out;
}

// ---------- ticket keys ----------
/** Words that look like a ticket key and are not: encodings, hashes, advisories, standards. */
const NOT_A_TICKET = new Set(['UTF', 'SHA', 'CVE', 'ISO', 'HTTP', 'HTTPS', 'RFC', 'AES', 'TLS', 'SSL', 'MD', 'UTC', 'PEP', 'ASCII', 'ECMA', 'IPV', 'TCP', 'UDP', 'GMT', 'RSA', 'EC', 'HS', 'RS', 'ES', 'PS', 'X', 'NET', 'WIN', 'NODE', 'PYTHON', 'COVID', 'OAUTH', 'SMTP', 'IMAP', 'POP', 'OPENID', 'SQL', 'ARM', 'GPT']);
const KEY = /(?<![A-Za-z0-9_])([A-Za-z][A-Za-z0-9]{1,9})-([1-9]\d{0,6})(?![A-Za-z0-9_]|-\d)/g;

export interface KeyOptions {
  /** The tracker's project keys. When given, only these are keys, and a lower-case key (a branch name such as `acme-12-fix`) is accepted. */
  projects?: ReadonlySet<string> | undefined;
}
/** The ticket keys named in `text`, upper case, sorted, at most `max`. Without a project list a key is two to ten upper-case letters or digits, a dash and a number. */
export function ticketKeys(text: string, o: KeyOptions = {}, max = 20): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(KEY)) {
    const proj = m[1] as string, up = proj.toUpperCase();
    if (o.projects) { if (!o.projects.has(up)) continue; }
    else if (proj !== up || NOT_A_TICKET.has(up)) continue;
    found.add(`${up}-${m[2]}`);
    if (found.size >= max) break;
  }
  return [...found].sort();
}

/** An instant in seconds as the ISO 8601 UTC time the rows use. */
export const isoOf = (s: number): string => new Date(s * 1000).toISOString();
