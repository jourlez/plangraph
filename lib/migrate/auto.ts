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
import type { MigrationStep } from './steps.ts';

export interface AutoMigration { from: number; to: number; backup: string | null }

/** The registry and the format to measure against; tests inject synthetic steps. */
export interface AutoOptions { steps?: readonly MigrationStep[]; latest?: number }

/** The steps that would run for the graph in `dir`, or null when its format is outside the range the steps convert. */
function chainFor(dir: string, o: AutoOptions): readonly MigrationStep[] | null {
  const steps = o.steps ?? STEPS, latest = o.latest ?? FORMAT_VERSION;
  let v: number; try { v = readFormat(dir).format_version; } catch { return null; }
  if (!(v >= 1 && v < latest && v >= oldestSupported(steps, latest))) return null;
  return steps.filter((s) => s.from >= v && s.to <= latest);
}

/** Whether the graph in `dir` is older than the current format and can be migrated unattended: the registered steps convert it and none of them removes data. */
export function migratable(dir: string, o: AutoOptions = {}): boolean {
  const chain = chainFor(dir, o);
  return chain !== null && !chain.some((s) => s.dropsData === true);
}

/** Whether the graph in `dir` is older and in range but a step on the way removes data: only `plangraph maintain migrate` may convert it. */
export function needsManualMigration(dir: string, o: AutoOptions = {}): boolean {
  return chainFor(dir, o)?.some((s) => s.dropsData === true) ?? false;
}

/** Migrates `dir` to the current format when it is older and migratable; null when there was nothing to do. Throws what `migrateGraph` throws. */
export async function migrateIfOlder(dir: string, o: AutoOptions = {}): Promise<AutoMigration | null> {
  if (!migratable(dir, o)) return null;
  const from = readFormat(dir).format_version, root = path.join(os.tmpdir(), 'plangraph-restore-points');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const backupDir = fs.mkdtempSync(path.join(root, `format-${from}-`));
  const r = await migrateGraph(dir, { backupDir: path.join(backupDir, 'files'), ...(o.steps ? { steps: o.steps } : {}), ...(o.latest === undefined ? {} : { latest: o.latest }) });
  return r.status === 'migrated' ? { from: r.from, to: r.to, backup: r.backup } : null;
}
