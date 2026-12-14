// Measuring helpers for the storage tests: run the CLI as a child with the open-count preload, build a generated plan world, and count `.pg` opens
// inside the current process.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { genPlan } from '../fixtures/gen.ts';
import { adoptPlanDir, writePlanDir } from './plan-dir.ts';

export const ENTRY = path.join(import.meta.dirname, '..', '..', 'src', 'entry.js');
export const PRELOAD = new URL('./open-count-preload.ts', import.meta.url).href;
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
export interface Counted { code: number | null; stdout: string; stderr: string; opens: number; files: number; max: number }

/** Runs `plangraph ARGV` in `cwd` as a child process with the preload; opens/files/max count the `.pg` files it opened. */
export function countPgOpens(cwd: string, argv: readonly string[], env: Record<string, string> = {}): Counted {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-open-')), file = path.join(tmp, 'count.json');
  try {
    const r = spawnSync(process.execPath, ['--import', PRELOAD, ENTRY, ...argv], { cwd, encoding: 'utf8', timeout: 120000, env: { PATH: process.env.PATH, HOME: cwd, LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', PLANGRAPH_OPEN_COUNT_FILE: file, ...GIT, ...env } });
    const c = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { opens: number; files: number; max: number }) : { opens: 0, files: 0, max: 0 };
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, ...c };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const worlds: string[] = [];
export const cleanupWorlds = (): void => { for (const d of worlds.splice(0)) fs.rmSync(d, { recursive: true, force: true }); };
/** A git repository with a generated plan of `n` tickets (T-1 .. T-n, 3 people, a few edges) and a built index. */
export function planWorld(n: number): { root: string; dir: string } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-world-'))), dir = path.join(root, '.plangraph');
  worlds.push(root);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: { ...process.env, ...GIT } });
  writePlanDir(dir, genPlan({ n, people: 3, seed: 5, density: 0.02, cap: 1000 }));
  adoptPlanDir(dir);
  fs.writeFileSync(path.join(dir, '.gitignore'), 'cache/\nplangraph.sqlite*\n.txn/\n');
  // The index re-hashes a source file modified within RACY_MS of the index file (src/db.ts); age the files so a status in the test reads none of them.
  const past = new Date(Date.now() - 3600_000), age = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) age(p); else fs.utimesSync(p, past, past); } };
  age(dir);
  const b = countPgOpens(root, ['maintain', 'build']);
  if (b.code !== 0) throw new Error(`planWorld: build exited ${b.code}: ${b.stderr}`);
  return { root, dir };
}

/** Number of `.pg` files opened by `fn` in this process (fs.openSync is wrapped for the duration). */
export function opensDuring(fn: () => void): number {
  const real = fs.openSync; let n = 0;
  (fs as { openSync: unknown }).openSync = (p: unknown, ...rest: unknown[]) => { if (typeof p === 'string' && p.endsWith('.pg')) n++; return (real as (...a: unknown[]) => number)(p as string, ...(rest as [])); };
  try { fn(); } finally { (fs as { openSync: unknown }).openSync = real; }
  return n;
}
