// The automatic migration: a graph whose format is older than the one this tool writes, but inside the range lib/migrate/steps.ts can convert, is migrated in
// place the first time a command meets it, so an upgrade of the plugin never asks the owner to do anything and never rebuilds (wipes) a graph.
// The restore point is a copy of the files that change, in the temp directory: no commit is made in the owner's repository. A graph below the oldest
// migratable format, or one with no format.json, is left to the caller (it is refused, or rebuilt by `setup takeover`).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FORMAT_VERSION, readFormat } from '../store.ts';
import { migrateGraph } from './run.ts';
import { STEPS, oldestSupported } from './steps.ts';

export interface AutoMigration { from: number; to: number; backup: string | null }

/** Whether the graph in `dir` is older than the current format and can be migrated by the registered steps. */
export function migratable(dir: string): boolean {
  let v: number; try { v = readFormat(dir).format_version; } catch { return false; }
  return v >= 1 && v < FORMAT_VERSION && v >= oldestSupported(STEPS, FORMAT_VERSION);
}

/** Migrates `dir` to the current format when it is older and migratable; null when there was nothing to do. Throws what `migrateGraph` throws. */
export async function migrateIfOlder(dir: string): Promise<AutoMigration | null> {
  if (!migratable(dir)) return null;
  const from = readFormat(dir).format_version, root = path.join(os.tmpdir(), 'plangraph-restore-points');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const backupDir = fs.mkdtempSync(path.join(root, `format-${from}-`));
  const r = await migrateGraph(dir, { backupDir: path.join(backupDir, 'files') });
  return r.status === 'migrated' ? { from: r.from, to: r.to, backup: r.backup } : null;
}
