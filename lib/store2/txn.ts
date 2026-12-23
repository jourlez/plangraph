// Staged multi-file writes for the graph directory (spec 4.0 rule 6). `root` is the graph directory.
// withTxn stages every write under <root>/.txn/<id>/, writes a journal (the commit point), renames the staged files into place and removes
// the staging directory. The store lock (lib/store.ts acquireLock, <root>/.txn/lock) is held for the whole call, so two processes in one clone
// serialize. A transaction found on disk at the start of the next call is finished or undone: with a journal it is rolled FORWARD (the rename
// list is idempotent), without one it is rolled BACK (nothing had been applied). Node built-ins and lib/fsafe.ts only.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeAtomicSafe, assertInside } from '../fsafe.ts';
import { readCapped } from '../jsonl.ts';
import { withLock } from '../store.ts';
import { makeGit } from '../gitsafe.ts';
import { execFileSync } from 'node:child_process';
import { renameReplaceSync } from '../platform-fs.ts';

const TXN = '.txn';
const fail = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });

export interface Txn {
  /** Stage a whole-file write; the last operation on a path wins. `rel` is relative to the graph directory. */
  write(rel: string, text: string): void;
  /** Stage a removal (a missing file is fine). */
  remove(rel: string): void;
}
/** Failure injection for tests: a throw from a hook leaves the transaction on disk exactly as a kill at that point would. */
interface TxnHooks { beforeJournal?: () => void; beforeApply?: () => void; afterOp?: (index: number) => void }
/** durable: false skips the fsync of every staged file (a bulk conversion of fixtures, where a crash means starting again); the journal commit point is still written the same way. */
export interface TxnOptions { hooks?: TxnHooks; lock?: { retries?: number; waitMs?: number }; durable?: boolean }
const NO_FSYNC = { ...fs, fsyncSync: (): void => {} } as unknown as typeof fs;

// Group commit: a flush per staged file costs two forced disk writes each (the file and its directory), which on macOS also forces the drive cache: 80,000 files took
// 7 minutes. From GROUP staged files on, they are written unflushed, the system is told once to write everything out (`sync`), and then one forced flush of the staging
// directory empties the drive cache, all BEFORE the journal (the commit point) is written and flushed. A crash before the journal rolls the transaction back as before;
// after it, every staged byte is already on disk. Where `sync` cannot run (Windows), every file is flushed by itself.
const GROUP = 64;
function flushAll(dir: string): boolean {
  if (process.platform === 'win32') return false;
  try { execFileSync('/bin/sync', [], { stdio: 'ignore', timeout: 600_000 }); } catch { return false; }
  let fd: number | undefined;
  try { fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd); return true; } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
type Op = { op: 'write'; path: string; stage: string } | { op: 'remove'; path: string };
interface Journal { id: string; ops: Op[] }

/** POSIX reports ENOTDIR for `file/child`; Windows reports ENOENT, which would let the failure surface only when the staged file is applied. The nearest existing ancestor must be a directory. */
function assertParentsAreDirs(root: string, dest: string): void {
  for (let p = path.dirname(dest); p.length >= root.length && p !== path.dirname(p); p = path.dirname(p)) {
    let st: fs.Stats; try { st = fs.statSync(p); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e; }
    if (!st.isDirectory()) throw Object.assign(new Error(`ENOTDIR: not a directory, open '${path.basename(dest)}'`), { code: 'ENOTDIR' });
    return;
  }
}

/** A path relative to the graph directory: no absolute path, no `..`, no empty or NUL part, never inside the staging area. */
function checkRel(rel: string): string {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel)) throw fail('BAD_PATH', 'transaction path must be a relative path inside the graph directory');
  const parts = rel.split(/[\\/]/);
  if (parts.some((p) => !p || p === '.' || p === '..') || parts[0] === TXN) throw fail('BAD_PATH', 'transaction path must be a relative path inside the graph directory');
  return parts.join('/');
}

function applyOp(root: string, dir: string, op: Op): void {
  const dest = path.join(root, op.path);
  if (op.op === 'remove') { assertInside(root, dest); fs.rmSync(dest, { force: true }); return; }
  const staged = path.join(dir, op.stage);
  if (!fs.existsSync(staged)) return; // already renamed by an earlier, interrupted pass
  assertInside(root, path.dirname(dest)); // before mkdir: a symlinked directory must not get new directories made through it
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  assertInside(root, dest);
  try { if (fs.lstatSync(dest).isSymbolicLink()) throw fail('SYMLINK', `refusing to write through a symlink: ${path.basename(dest)}`); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } // whatever was thrown: read its code
  renameReplaceSync(staged, dest);
}

function rollForward(root: string, dir: string, journal: Journal, hooks?: TxnHooks): void {
  hooks?.beforeApply?.();
  journal.ops.forEach((op, i) => { applyOp(root, dir, op); hooks?.afterOp?.(i); });
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
}

const STAGE = /^f\d{1,6}$/;
/** The journal as the writer would have made it, or null: its id is the directory name, every op is a write or a remove of a path checkRel accepts,
 * and a write names a staged file `f<digits>` of its own directory. A journal read from disk is untrusted (a repository can commit one). */
function validJournal(j: unknown, id: string): Journal | null {
  if (!j || typeof j !== 'object' || (j as Journal).id !== id || !Array.isArray((j as Journal).ops)) return null;
  const ops: Op[] = [];
  for (const o of (j as Journal).ops as unknown[]) {
    if (!o || typeof o !== 'object') return null;
    const { op, path: p, stage } = o as { op?: unknown; path?: unknown; stage?: unknown };
    try {
      if (op === 'remove') ops.push({ op, path: checkRel(p as string) });
      else if (op === 'write' && typeof stage === 'string' && STAGE.test(stage)) ops.push({ op, path: checkRel(p as string), stage });
      else return null;
    } catch { return null; } // whatever checkRel threw: the path is refused
  }
  return { id, ops };
}

/** The first path components under `.txn` that git tracks (a tracked journal is repository data, never ours). Empty outside a repository. */
function trackedTxn(root: string): Set<string> {
  try {
    const out = makeGit(root, { timeoutMs: 5000 })('-c', 'core.fsmonitor=false', 'ls-files', '-z', '--', TXN);
    return new Set(out.split('\0').filter(Boolean).map((f) => f.split('/')[1] as string));
  } catch { return new Set(); } // not a repository, or no git
}

/** A directory that cannot be recovered is moved to `.txn/<id>.bad[.n]` (kept for inspection, never read again) so one bad entry never blocks every writer. */
function quarantine(base: string, n: string): void {
  let to = path.join(base, `${n}.bad`);
  for (let i = 1; fs.existsSync(to); i++) to = path.join(base, `${n}.bad.${i}`);
  fs.renameSync(path.join(base, n), to);
}

function recoverLocked(root: string): void {
  const base = path.join(root, TXN);
  let names: string[];
  try { names = fs.readdirSync(base).sort(); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; } // whatever was thrown: read its code
  let tracked: Set<string> | null = null;
  for (const n of names) {
    if (n.includes('.bad')) continue; // quarantined
    const dir = path.join(base, n);
    let st: fs.Stats; try { st = fs.lstatSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue; // the lock file
    tracked ??= trackedTxn(root);
    if (tracked.has(n)) continue; // committed to the repository: not a transaction of this machine
    let journal: Journal | null = null, bad = false;
    try { journal = validJournal(JSON.parse(readCapped(path.join(dir, 'journal.json'), 16 << 20, { follow: false })), n); bad = journal === null; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') bad = true; } // unreadable, a symlink or not JSON: never guessed at
    if (bad) { quarantine(base, n); continue; }
    if (journal) rollForward(root, dir, journal);
    else fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); // never committed: roll back
  }
}

const lockOpts = (o?: TxnOptions) => ({ retries: o?.lock?.retries ?? 1500, waitMs: o?.lock?.waitMs ?? 20 });
const lockPath = (root: string): string => { fs.mkdirSync(path.join(root, TXN), { recursive: true }); return path.join(root, TXN, 'lock'); };

/** Finish or undo an interrupted transaction (called by every withTxn; commands call it at start-up). */
export function recoverTxn(root: string, opts?: TxnOptions): void {
  if (!fs.existsSync(path.join(root, TXN))) return;
  withLock(lockPath(root), () => recoverLocked(root), lockOpts(opts));
}

export function withTxn(root: string, fn: (tx: Txn) => void, opts?: TxnOptions): void {
  withLock(lockPath(root), () => {
    recoverLocked(root);
    const id = `${Date.now().toString(36)}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    const dir = path.join(root, TXN, id);
    fs.mkdirSync(dir);
    const ops = new Map<string, { op: 'write'; text: string } | { op: 'remove' }>();
    const list: Op[] = [];
    try { // a failure here (fn threw, bad path, symlink) applied nothing: remove the staging directory
      fn({
        write(rel, text) { ops.set(checkRel(rel), { op: 'write', text: String(text) }); },
        remove(rel) { ops.set(checkRel(rel), { op: 'remove' }); },
      });
      let i = 0;
      const grouped = opts?.durable !== false && process.platform !== 'win32' && ops.size >= GROUP, unflushed: Array<[string, string]> = [];
      for (const p of [...ops.keys()].sort()) {
        const o = ops.get(p) as { op: 'write'; text: string } | { op: 'remove' };
        const dest = path.join(root, p);
        assertInside(root, dest); // refuse an escaping or dangling path before anything is staged for it
        if (o.op === 'remove') { list.push({ op: 'remove', path: p }); continue; }
        try { if (fs.lstatSync(dest).isSymbolicLink()) throw fail('SYMLINK', `refusing to write through a symlink: ${path.basename(dest)}`); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; assertParentsAreDirs(root, dest); } // whatever was thrown: read its code
        const stage = `f${i++}`;
        writeAtomicSafe(path.join(dir, stage), o.text, opts?.durable === false || grouped ? { root, fsImpl: NO_FSYNC } : { root });
        if (grouped) unflushed.push([stage, o.text]);
        list.push({ op: 'write', path: p, stage });
      }
      // the group flush, or every file by itself when it cannot run
      if (grouped && !flushAll(dir)) for (const [stage, text] of unflushed) writeAtomicSafe(path.join(dir, stage), text, { root });
    } catch (e) { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); throw e; }
    opts?.hooks?.beforeJournal?.(); // test seam: a throw here leaves the staged directory behind, as a kill would
    const journal: Journal = { id, ops: list };
    writeAtomicSafe(path.join(dir, 'journal.json'), `${JSON.stringify(journal)}\n`, { root }); // the commit point
    rollForward(root, dir, journal, opts?.hooks);
  }, lockOpts(opts));
}
