// Checks what `git archive HEAD` (the release tarball and the plugin install both ship it) contains: nothing that must stay private or local,
// and every file the plugin needs to start. Usage: node scripts/check-package.ts   (exit 1 on a forbidden or a missing path)
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

/** directory names that never ship */
const FORBIDDEN_DIRS = new Set(['.baseline', '.superpowers', 'node_modules', 'coverage']);
/** files the installed plugin cannot start without */
export const REQUIRED = Object.freeze(['.claude-plugin/plugin.json', 'bin/plangraph', 'src/entry.js', 'hooks/hooks.json', 'LICENSE', 'README.md']);

/** Whether one archive path is forbidden: a forbidden directory anywhere in it, a sqlite or db file (with journal suffixes), or a .env file (not .env.example). */
function forbidden(p: string): boolean {
  const parts = p.split('/'), base = parts[parts.length - 1] ?? '';
  if (parts.slice(0, -1).some((d) => FORBIDDEN_DIRS.has(d)) || FORBIDDEN_DIRS.has(base)) return true;
  if (/\.(sqlite3?|db)(-wal|-shm|-journal)?$/i.test(base)) return true;
  return /^\.env(\..+)?$/.test(base) && !/\.(example|sample)$/.test(base);
}

/** Forbidden and missing paths of an archive listing (directory entries ending in / are ignored). */
export function checkArchive(paths: readonly string[]): { forbidden: string[]; missing: string[] } {
  const files = paths.map((p) => p.replace(/^\.\//, '')).filter((p) => p !== '' && !p.endsWith('/'));
  const set = new Set(files);
  return { forbidden: files.filter(forbidden), missing: REQUIRED.filter((r) => !set.has(r)) };
}

type Pkg = { version?: unknown; packages?: Record<string, { version?: unknown } | undefined> };
/** Every place that carries the release version, read from a checkout root; a missing or unreadable one reads as null. */
export function versionsIn(root: string): Record<string, string | null> {
  const text = (p: string): string => { try { return fs.readFileSync(path.join(root, p), 'utf8'); } catch { return ''; } };
  const field = (p: string, pick: (j: Pkg) => unknown): string | null => { try { const v = pick(JSON.parse(text(p))); return typeof v === 'string' ? v : null; } catch { return null; } };
  return {
    'package.json': field('package.json', (j) => j.version),
    'package-lock.json version': field('package-lock.json', (j) => j.version),
    'package-lock.json packages[""].version': field('package-lock.json', (j) => j.packages?.['']?.version),
    '.claude-plugin/plugin.json': field('.claude-plugin/plugin.json', (j) => j.version),
    'src/mcp.ts SERVER_VERSION': /export const SERVER_VERSION = '([^']+)'/.exec(text('src/mcp.ts'))?.[1] ?? null,
  };
}
/** Mismatch lines: empty when all version pins equal package.json's version. */
export function checkVersions(root: string): string[] {
  const v = versionsIn(root), want = v['package.json'];
  if (!want) return ['package.json has no version'];
  return Object.entries(v).filter(([, x]) => x !== want).map(([where, x]) => `version pin mismatch: ${where} is ${x ?? 'missing'}, package.json is ${want}`);
}

if (import.meta.main) {
  const root = path.join(import.meta.dirname, '..');
  const tar = spawnSync('git', ['archive', '--format=tar', 'HEAD'], { cwd: root, maxBuffer: 1 << 29 });
  if (tar.status !== 0) { console.error(`git archive failed: ${String(tar.stderr).trim()}`); process.exit(2); }
  const ls = spawnSync('tar', ['-tf', '-'], { input: tar.stdout, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (ls.status !== 0) { console.error(`tar -t failed: ${ls.stderr.trim()}`); process.exit(2); }
  const r = checkArchive(ls.stdout.split('\n'));
  for (const f of r.forbidden) console.error(`forbidden in the archive: ${f}`);
  for (const f of r.missing) console.error(`missing from the archive: ${f}`);
  const bad = checkVersions(root);
  for (const m of bad) console.error(m);
  if (r.forbidden.length || r.missing.length || bad.length) process.exit(1);
  console.log('package contents ok');
}
