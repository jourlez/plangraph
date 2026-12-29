// A small project for the delivery-lead tests (schedule load, sprints, changes, drop, documents, daily views, review): a git repository with an
// initialised graph directory, built through the real CLI. Every command runs as a child process of bin/plangraph with an isolated HOME and
// plugin data directory, a fixed clock and no network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { adoptPlanDir, readPlanFile, readTree, writePlanFile } from './plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '..', '..', 'bin', 'plangraph');
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const jl = (rows: object[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
const epochOf = (iso: string): string => String(Math.floor(Date.parse(iso) / 1000));

/** One ticket row: `key`, then any field. Defaults: summary `ticket <key>`, sp 1, jira_status `To Do`, verdict READY (so the ticket is ready once its producers are done). */
export type TicketSpec = { key: string; sp?: number; summary?: string; epic?: string; jira_status?: string; verdict?: string; impl_status?: string; [extra: string]: unknown };
export interface WorldSpec {
  tickets: TicketSpec[];
  /** [consumer, producer] pairs: the consumer needs the producer */
  edges?: Array<[string, string]>;
  /** [key, owner, sprint] rows of the current schedule */
  schedule?: Array<[string, string, number]>;
  /** merged over { first_sprint: 1, end_sprint: 8, handoff_delay: 1, caps: { default: 40 } } */
  config?: Record<string, unknown>;
  people?: Array<{ id: string; name?: string; active?: boolean }>;
  sprints?: Array<{ n: number; state?: string; start?: string; end?: string; name?: string }>;
  /** any other plan kind by its old file name, for example { 'xrefs.jsonl': [...], 'open-items.jsonl': [...] } */
  kinds?: Record<string, object[]>;
  /** rows of .plangraph/cache/jira.jsonl (the fetched tracker cache) */
  cache?: object[];
  /** repo-relative files written before the first build */
  files?: Record<string, string>;
  /** the clock of every command, an ISO date-time; default 2026-12-09T12:00:00Z */
  now?: string;
  /** the time limit of one command; default 120000 */
  timeoutMs?: number;
}
export interface World {
  base: string; repo: string; dir: string;
  run(...args: string[]): SpawnSyncReturns<string>;
  /** like run, with the clock set to `iso` for this one command */
  runAt(iso: string, ...args: string[]): SpawnSyncReturns<string>;
  /** runs the command with --json and returns the parsed envelope { v, cmd, ok, exit, data, fresh, next } */
  json(...args: string[]): { ok: boolean; exit: number; data: any; next: string[] };
  /** the canonical text of a plan kind under its old file name, for example text('schedule.jsonl') */
  text(name: string): string;
  /** the rows of text(name), parsed */
  rows(name: string): Array<Record<string, any>>;
  /** the lines of the current schedule version file (schedules/CURRENT names it), parsed: header rows first, then rows */
  scheduleLines(): Array<Record<string, any>>;
  /** every file under the graph directory (the index and the transaction directory left out) with its text */
  tree(): Record<string, string>;
  /** writes a JSON file outside the graph directory (a schedule file for maintain schedule) and returns its path */
  file(name: string, value: unknown): string;
}
const made: string[] = [];

export function makeWorld(spec: WorldSpec): World {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-world-'))); made.push(base);
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), dir = path.join(repo, '.plangraph');
  const env = (iso: string) => ({ PATH: process.env.PATH as string, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', TMPDIR: base, SOURCE_DATE_EPOCH: epochOf(iso), ...GIT });
  const now = spec.now ?? '2026-12-09T12:00:00Z';
  const runAt = (iso: string, ...args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd: repo, env: env(iso), encoding: 'utf8', timeout: spec.timeoutMs ?? 120000 });
  const run = (...args: string[]) => runAt(now, ...args);
  execFileSync('git', ['init', '-q'], { cwd: repo, env: env(now) });
  for (const [rel, text] of Object.entries(spec.files ?? {})) { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); }
  const init = run('setup', 'init'); if (init.status !== 0) throw new Error(`setup init failed: ${init.stderr}`);
  writePlanFile(dir, 'tickets.jsonl', jl(spec.tickets.map((t) => ({ summary: `ticket ${t.key}`, epic: '', sp: 1, jira_status: 'To Do', verdict: 'READY', ...t }))));
  writePlanFile(dir, 'edges.jsonl', jl((spec.edges ?? []).map(([consumer, producer]) => ({ consumer, producer, kind: 'plan_need', note: '' }))));
  writePlanFile(dir, 'schedule.jsonl', jl((spec.schedule ?? []).map(([key, owner, sprint]) => ({ version: 'current', key, owner, sprint }))));
  if (spec.people) writePlanFile(dir, 'people.jsonl', jl(spec.people));
  if (spec.sprints) writePlanFile(dir, 'sprints.jsonl', jl(spec.sprints));
  for (const [name, rows] of Object.entries(spec.kinds ?? {})) writePlanFile(dir, name, jl(rows));
  if (spec.cache) { fs.mkdirSync(path.join(dir, 'cache'), { recursive: true }); fs.writeFileSync(path.join(dir, 'cache', 'jira.jsonl'), jl(spec.cache)); }
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify({ first_sprint: 1, end_sprint: 8, handoff_delay: 1, caps: { default: 40 }, ...(spec.config ?? {}) }, null, 2)}\n`);
  adoptPlanDir(dir);
  const b = run('maintain', 'build'); if (b.status !== 0) throw new Error(`maintain build failed: ${b.stdout}${b.stderr}`);
  const text = (name: string) => readPlanFile(dir, name);
  return {
    base, repo, dir, run, runAt,
    json: (...args) => JSON.parse(run(...args, '--json').stdout),
    text,
    rows: (name) => text(name).split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    scheduleLines: () => fs.readFileSync(path.join(dir, 'schedules', `${fs.readFileSync(path.join(dir, 'schedules', 'CURRENT'), 'utf8').trim()}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    tree: () => readTree(dir),
    file: (name, value) => { const f = path.join(base, name); fs.writeFileSync(f, JSON.stringify(value)); return f; },
  };
}
/** removes every world made by this process; call it from after() */
export function cleanupWorlds(): void { for (const b of made.splice(0)) fs.rmSync(b, { recursive: true, force: true }); }
