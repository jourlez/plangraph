// The world and the readers shared by the graph-size test files (split so that no one file holds all the tests with thousands of files).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeWorld } from './delivery-world.ts';
import type { World } from './delivery-world.ts';
import { initGraphRepo } from '../../lib/workspace.ts';
import { openIndex, INDEX_FILE } from '../../src/db.ts';

export const ISO = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() };
export const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, ...ISO, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const counts = (dir: string): { loose: number; packs: number } => { const t = git(dir, 'count-objects', '-v'); return { loose: Number(/^count: (\d+)$/m.exec(t)?.[1]), packs: Number(/^packs: (\d+)$/m.exec(t)?.[1]) }; };
// thousands of files: on a Windows runner one commit or one packing of them takes minutes, so these tests have their own limits
export const COMMAND_MS = 600_000, MANY_FILES = { timeout: 1_200_000 };
export const KEYS = ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6'], PEOPLE = ['ana', 'ben', 'cy'];
/** a project of six tickets and three people; `workspace` makes the graph directory its own repository (as `setup init --workspace` does), `keep` sets schedules.keep_versions */
export function world({ workspace = false, keep }: { workspace?: boolean; keep?: number } = {}): World {
  const w = makeWorld({ timeoutMs: COMMAND_MS, tickets: KEYS.map((key) => ({ key, sp: 2 })), people: PEOPLE.map((id) => ({ id })), config: keep === undefined ? {} : { schedules: { keep_versions: keep } } });
  if (workspace) initGraphRepo(w.dir, ISO);
  return w;
}
/** schedule load number `v`: every ticket placed, one ticket moves with each load, so every load is a new version */
export const load = (w: World, v: number) => w.runAt(`2026-12-${String(v).padStart(2, '0')}T10:00:00Z`, 'maintain', 'schedule', w.file(`plan-${v}.json`, KEYS.map((item, i) => ({ item, owner: PEOPLE[i % 3], sprint: 1 + ((i + (i === v % 6 ? v : 0)) % 6) }))), `plan-${v}`);
export const versions = (w: World): string[] => fs.readdirSync(path.join(w.dir, 'schedules')).filter((f) => f.endsWith('.jsonl')).sort();
export const junk = (dir: string, n: number): void => { const d = path.join(dir, 'attachments'); fs.mkdirSync(d, { recursive: true }); for (let i = 0; i < n; i++) fs.writeFileSync(path.join(d, `n${i}.txt`), `note ${i * 7919}\n`); };
/** what a reader of the plan sees: the checks, the versions, what changed, the project (without the line that names the fingerprint of the files), and the text of the current schedule */
export const reads = (w: World): string => [w.run('check'), w.run('status', '--versions'), w.run('status', '--changes', '--since', 'plan-2'), w.run('status')].map((r) => `${r.status}\n${r.stdout.replace(/^fresh: .*\n/m, '')}`).join('\n--\n') + JSON.stringify(w.scheduleLines());
/** every row of every table of the index built from the plan (the two tables that describe the source files left out), and the two stamps of the index */
export function index(w: World): { rows: string; fingerprint: string; digest: string } {
  using h = openIndex(path.join(w.dir, INDEX_FILE), { readOnly: true, dir: w.dir });
  const meta = (k: string): string => String((h.get('SELECT v FROM index_meta WHERE k = ?', k) as { v: unknown } | undefined)?.v ?? '');
  const tables = (h.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('index_meta', 'source_file') ORDER BY name") as Array<{ name: string }>).map((t) => t.name);
  return { rows: JSON.stringify(tables.map((t) => [t, (h.all(`SELECT * FROM "${t}"`) as unknown[]).map((r) => JSON.stringify(r)).sort()])), fingerprint: meta('source_fingerprint'), digest: meta('content_digest') };
}
export const ok = (r: { status: number | null; stdout: string; stderr: string }): typeof r => { assert.equal(r.status, 0, r.stdout + r.stderr); return r; };
