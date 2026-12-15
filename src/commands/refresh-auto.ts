// The unattended refresh the hooks run (never a user command): policy from the environment and one user file, the lock, the refresh marker, the stat fingerprint
// of what can change the graph without a plangraph command (`git pull`, a commit, a hand edit), and the one routine that refreshes the index and rebuilds only stale
// document regions. It writes only the index, cache/ and the live documents, prints nothing, and is bounded by its budget.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { policyOf } from '../../lib/bootstrap/policy.ts';
import type { Policy } from '../../lib/bootstrap/policy.ts';
import type { Ctx } from '../context.ts';
import { quietIo } from './shared.ts';
import { openNoFollow } from '../../lib/platform-fs.ts';

const LOCK_STALE_MS = 60_000, FP_MAX_ENTRIES = 20_000;
/** The time an unattended refresh may take: the index step, then the stale documents only while it is not spent. */
export const AUTO_REFRESH_BUDGET_MS = 20_000;

/** The policy of this run. The user file `<config>/plangraph/auto` is read capped (64 bytes), regular file only. */
export function policyFor(env: Record<string, string | undefined>): Policy {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(env.HOME || os.homedir(), '.config');
  return policyOf(env, (name) => {
    const f = path.join(base, 'plangraph', name);
    const st = fs.lstatSync(f, { throwIfNoEntry: false });
    if (!st?.isFile()) return null;
    const fd = openNoFollow(f, fs.constants.O_RDONLY);
    try { const b = Buffer.alloc(64); return b.toString('utf8', 0, fs.readSync(fd, b, 0, 64, 0)); } finally { fs.closeSync(fd); }
  });
}

const cacheDir = (ctx: Ctx): string => path.join(ctx.dir, 'cache');
const ensureCache = (ctx: Ctx): void => { fs.mkdirSync(cacheDir(ctx), { recursive: true, mode: 0o700 }); };

/** Seconds since the last completed refresh, or null when none. */
export function lastRefreshAgeSeconds(ctx: Ctx): number | null {
  try { const t = Date.parse(fs.readFileSync(path.join(cacheDir(ctx), 'refresh.at'), 'utf8').trim()); return Number.isFinite(t) ? Math.max(0, (ctx.now().getTime() - t) / 1000) : null; } catch { return null; }
}
export function markRefreshed(ctx: Ctx): void { try { ensureCache(ctx); fs.writeFileSync(path.join(cacheDir(ctx), 'refresh.at'), `${ctx.now().toISOString().slice(0, 19)}Z\n`, { mode: 0o600 }); } catch { /* the marker is best effort */ } }

/** Runs `fn` while holding cache/refresh.lock (O_EXCL; stale after 60 s). Returns false at once when a live run holds it. The lock is removed in a finally. */
export async function withLock(ctx: Ctx, fn: () => Promise<void>): Promise<boolean> {
  const lock = path.join(cacheDir(ctx), 'refresh.lock');
  try { ensureCache(ctx); } catch { return false; }
  const take = (): boolean => { try { fs.closeSync(fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)); return true; } catch { return false; } };
  if (!take()) {
    try { if (Date.now() - fs.statSync(lock).mtimeMs <= LOCK_STALE_MS) return false; fs.rmSync(lock, { force: true }); } catch { return false; }
    if (!take()) return false;
  }
  try { await fn(); } finally { try { fs.rmSync(lock, { force: true }); } catch { /* gone */ } }
  return true;
}

const stat = (f: string): string => { try { const s = fs.statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return '-'; } };
/** A stat fingerprint of `.git/HEAD`, the ref file it points to, `.git/index`, the graph directory (name, mtime, size of every entry outside cache and the index) and cache/jira.jsonl. No file is read except HEAD (256 bytes). */
export function fingerprint(ctx: Ctx): string {
  const parts: string[] = [], git = path.join(ctx.root, '.git');
  if (fs.lstatSync(git, { throwIfNoEntry: false })?.isDirectory()) {
    parts.push(`HEAD ${stat(path.join(git, 'HEAD'))}`);
    try {
      const head = fs.readFileSync(path.join(git, 'HEAD'), 'utf8').slice(0, 256).trim(), ref = /^ref: (refs\/[\w./-]{1,200})$/.exec(head)?.[1];
      if (ref && !ref.split('/').includes('..')) parts.push(`ref ${stat(path.join(git, ref))}`, `packed ${stat(path.join(git, 'packed-refs'))}`);
    } catch { /* detached or unreadable */ }
    parts.push(`index ${stat(path.join(git, 'index'))}`);
  }
  let n = 0;
  const walk = (dir: string, rel: string, depth: number): void => {
    let ents: fs.Dirent[]; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (++n > FP_MAX_ENTRIES) return;
      if (depth === 0 && (e.name === 'cache' || e.name.startsWith('plangraph.sqlite') || e.name === '.txn')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 5) { parts.push(`d ${rel}${e.name}`); walk(p, `${rel}${e.name}/`, depth + 1); } else parts.push(`f ${rel}${e.name} ${stat(p)}`);
    }
  };
  walk(ctx.dir, '', 0);
  parts.push(`jira ${stat(path.join(cacheDir(ctx), 'jira.jsonl'))}`);
  return crypto.createHash('sha1').update(parts.join('\n')).digest('hex');
}
export const storedFingerprint = (ctx: Ctx): string | null => { try { return fs.readFileSync(path.join(cacheDir(ctx), 'refresh.fp'), 'utf8').trim(); } catch { return null; } };
export function storeFingerprint(ctx: Ctx): void { try { ensureCache(ctx); fs.writeFileSync(path.join(cacheDir(ctx), 'refresh.fp'), `${fingerprint(ctx)}\n`, { mode: 0o600 }); } catch { /* best effort */ } }


/** Index refresh (no fetch) then the rebuild of stale regions of documents that already exist (never an edited one, never forced), under the lock, within `budgetMs`. Writes the marker and the fingerprint. Never throws. */
export async function autoRefresh(ctx: Ctx, { budgetMs = AUTO_REFRESH_BUDGET_MS }: { budgetMs?: number } = {}): Promise<boolean> {
  if (!fs.existsSync(ctx.dir)) return false;
  try {
    return await withLock(ctx, async () => {
      const R = await import('./refresh.ts'), start = Date.now();
      const quiet = { ...ctx, io: quietIo() } as Ctx;
      try { await R.runRefresh(quiet, { fast: true, docs: false, budgetMs }); } catch { return; }
      if (Date.now() - start < budgetMs) {
        try {
          const { checkOut } = await import('../../lib/docs/registry.ts');
          if (fs.existsSync(path.join(ctx.root, checkOut(ctx.config())))) (await import('./docs-build.ts')).docsAuto(quiet, { quiet: true }); // no document built yet: nothing to rebuild, and the model for the check is the slow part
        } catch { /* a stale index or an unbuilt document: nothing to rebuild */ }
      }
      markRefreshed(ctx); storeFingerprint(ctx);
    });
  } catch { return false; }
}

/** The hook form of a refresh: nothing unless the policy allows it and the fingerprint changed. */
export async function refreshIfChanged(ctx: Ctx): Promise<void> {
  if (!policyFor(ctx.env).autoRefresh || !fs.existsSync(ctx.dir)) return;
  if (fingerprint(ctx) === storedFingerprint(ctx)) return;
  await autoRefresh(ctx);
}
