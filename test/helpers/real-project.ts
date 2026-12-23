// A synthetic, deterministic Jira project of about 1500 tickets with the shapes a real one has (no private data, no network), and a world to
// run the real CLI over it: a temporary git repository, a temporary account home, and a Jira that is a fetch stand-in loaded into the
// subprocess (test/helpers/fake-jira-preload.ts). Used by test/e2e-real-project.test.ts and test/e2e-real-project-timing.test.ts.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { main } from '../../src/cli.ts';
import { makeContext } from '../../src/context.ts';
import { readStoreAt } from '../../lib/planstore.ts';
import { writePlanDir, adoptPlanDir } from './plan-dir.ts';
import type { Row } from '../../lib/planstore.ts';
import type { GenPlan } from '../fixtures/gen.ts';
import type { Ticket } from '../../lib/model.ts';

const ROOT = path.join(import.meta.dirname, '../..');
export const ENTRY = path.join(ROOT, 'src/entry.js');
const PRELOAD = new URL('./fake-jira-preload.ts', import.meta.url).href;

export const SPRINT_FIELD = 'customfield_10020', POINTS_FIELD = 'customfield_10016';
export const SPRINTS = 14; // sprints in the project; how many of them are closed is a parameter of generate()
export const PEOPLE = ['Felix Rossi', 'Giulia Bianchi', 'Marco Verdi', 'Elena Neri', 'Paolo Gallo', 'Sara Conti', 'Luca Fontana', 'Anna Riva'];
const SIZES = [1, 2, 3, 5, 8];
const sprintId = (n: number): number => 100 + n; // the tracker's sprint id is not the number in the sprint's name
export const sprintNumber = (id: number): number => id - 100;

export type Issue = { key: string; fields: Record<string, unknown> };
type SprintVal = { id: number; name: string; state: string; boardId: number };
export interface Model {
  issues: Issue[];
  fields: unknown[];
  /** every key with no sprint at all, every key in two sprints, every key without points, every key with a differently cased assignee, every unassigned key */
  odd: { noSprint: string[]; twoSprints: string[]; noPoints: string[]; casing: string[]; unassigned: string[] };
}

/** n tickets PRJ-1..PRJ-n, deterministic: no random numbers, every shape comes from the key's number. `closed` sprints are closed, the next one is active, the rest are future. */
export function generate(n = 1500, { closed = 12, project = 'PRJ' }: { closed?: number; project?: string } = {}): Model {
  const issues: Issue[] = [];
  const odd: Model['odd'] = { noSprint: [], twoSprints: [], noPoints: [], casing: [], unassigned: [] };
  for (let i = 1; i <= n; i++) {
    const key = `${project}-${i}`, home = 1 + Math.floor(((i - 1) * SPRINTS) / n);
    const noSprint = i % 13 === 0, carried = !noSprint && i % 11 === 0 && home > 1;
    const member = noSprint ? [] : carried ? [home - 1, home] : [home];
    if (carried && i % 22 === 0) member.reverse(); // the list order is not the sprint order: the highest id still decides
    const sprintVal: SprintVal[] | null = noSprint ? null : member.map((s) => ({ id: sprintId(s), name: `${project} Sprint ${s}`, state: s <= closed ? 'closed' : s === closed + 1 ? 'active' : 'future', boardId: 7 }));
    const status = noSprint ? (i % 2 ? 'Done' : 'To Do') : home <= closed ? (i % 6 ? 'Done' : i % 12 === 0 ? 'To Do' : 'In Progress') : home === closed + 1 ? (i % 3 ? 'In Progress' : 'Done') : 'To Do';
    const points = i % 7 === 0 ? null : (SIZES[i % SIZES.length] as number);
    const person = PEOPLE[i % PEOPLE.length] as string;
    const name = i % 17 === 0 ? null : i % 5 === 0 ? person.toUpperCase() : person; // the same person in two casings; some tickets unassigned
    const day = new Date(Date.UTC(2026, 0, 1) + (i * 86400000) / 6).toISOString().replace('Z', '+0000');
    const links = i % 9 === 0 && i < n ? [{ type: { name: 'Blocks', outward: 'blocks', inward: 'is blocked by' }, outwardIssue: { key: `${project}-${i + 1}` } }] : [];
    const summary = i % 101 === 0 ? `Ticket ${i}: "quoted" & accénted ✓` : `Ticket ${i} of the ${project} project`;
    issues.push({ key, fields: {
      summary, status: { name: status }, updated: day, resolutiondate: status === 'Done' ? day : null,
      assignee: name === null ? null : { displayName: name, accountId: `acct-${person.split(' ')[0]?.toLowerCase()}` },
      issuelinks: links, [SPRINT_FIELD]: sprintVal, [POINTS_FIELD]: points,
    } });
    if (noSprint) odd.noSprint.push(key); else if (carried) odd.twoSprints.push(key);
    if (points === null) odd.noPoints.push(key);
    if (name === null) odd.unassigned.push(key); else if (name !== person) odd.casing.push(key);
  }
  const fields = [
    { id: 'summary', name: 'Summary', custom: false },
    { id: SPRINT_FIELD, name: 'Sprint', custom: true, schema: { type: 'array', items: 'json', custom: 'com.pyxis.greenhopper.jira:gh-sprint', customId: 10020 } },
    { id: POINTS_FIELD, name: 'Story point estimate', custom: true, schema: { type: 'number', custom: 'com.pyxis.greenhopper.jira:jsw-story-points', customId: 10016 } },
  ];
  return { issues, fields, odd };
}

/** The sprint an issue is in now: the active one, else the earliest future one, else the latest closed one (the fixture's ids grow with the sprint number). */
export function sprintNow(it: { fields: Record<string, unknown> }): SprintVal | null {
  const s = [...((it.fields[SPRINT_FIELD] as SprintVal[] | null) ?? [])].sort((a, b) => a.id - b.id);
  return s.find((x) => x.state === 'active') ?? s.find((x) => x.state === 'future') ?? s.at(-1) ?? null;
}

/** What `status --velocity` must print, computed from the raw tracker issues alone (not from the tool): sprint number -> finished tickets, their points, finished tickets without points.
 *  A ticket counts once, in the highest-id sprint it belongs to; only a closed sprint counts; only Done is finished. */
export function expectedVelocity(issues: readonly Issue[]): Map<number, { done: number; pts: number; unsized: number }> {
  const v = new Map<number, { done: number; pts: number; unsized: number }>();
  for (const it of issues) {
    const sprints = (it.fields[SPRINT_FIELD] as SprintVal[] | null) ?? [];
    if (!sprints.length) continue;
    const last = sprints.reduce((a, b) => (b.id > a.id ? b : a));
    if (last.state !== 'closed' || (it.fields.status as { name: string }).name !== 'Done') continue;
    const row = v.get(sprintNumber(last.id)) ?? { done: 0, pts: 0, unsized: 0 }, pts = it.fields[POINTS_FIELD] as number | null;
    row.done++; if (pts === null) row.unsized++; else row.pts += pts;
    v.set(sprintNumber(last.id), row);
  }
  return v;
}
/** The `Sn: D done, P pts (U without points)` lines of status --velocity for these rows, in sprint order. */
export const velocityLines = (v: ReturnType<typeof expectedVelocity>): string[] => [...v].sort(([a], [b]) => a - b).map(([n, r]) => `S${n}: ${r.done} done, ${r.pts} pts${r.unsized ? ` (${r.unsized} without points)` : ''}`);

/** The issues with `patch` laid over the fields of the given keys and `updated` moved to `at`: a change made in Jira after the first fetch (a newer copy wins at the next fetch). */
export function touch(issues: readonly Issue[], keys: readonly string[], patch: (f: Record<string, unknown>) => Record<string, unknown>, at = '2026-09-01T10:00:00.000+0000'): Issue[] {
  const want = new Set(keys);
  return issues.map((it) => (want.has(it.key) ? { key: it.key, fields: { ...it.fields, ...patch(it.fields), updated: at } } : it));
}

export interface RunResult { code: number | null; out: string; err: string; json: unknown }
export interface World {
  base: string; repo: string; home: string; env: Record<string, string>; dataFile: string; logFile: string;
  /** the real CLI as a subprocess (node src/entry.js), in the repository, with the fake Jira loaded */
  cli(args: string[], opts?: { env?: Record<string, string>; cwd?: string }): RunResult;
  /** a shell pipeline of the real CLI: `plangraph ARGS | true`, then the exit code of the plangraph side (a reader that closes the pipe at once) */
  piped(args: string[]): { code: number; stdout: string; stderr: string };
  /** an in-process command with a terminal on stdin: only `setup connect` needs one, outside Claude Code */
  connect(args: string[]): Promise<{ code: number; text: string }>;
  /** replaces the issues the fake Jira serves */
  serve(m: Pick<Model, 'issues' | 'fields'>): void;
  /** the requests the fake Jira has seen */
  requests(): Array<{ method: string; path: string; jql: string | null; fields: string[] | null }>;
  readConfig(): Record<string, unknown>;
  writeConfig(c: Record<string, unknown>): void;
  /** number of observation rows in the tracker cache */
  cacheRows(): number;
  cleanup(): void;
}

const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
export const ECO_JQL = 'project = PRJ AND cf[10099] = "PRJ - Eco Muni"'; // queries with quotes, as the tester's
export const BETA_JQL = 'project = PRJ AND cf[10099] = "TEAM - Beta Unit"';

/** A temporary repository with `plangraph setup init` done, an account home of its own, and the site alpha.atlassian.net connected as alias `alpha` (through `setup connect`). */
export async function makeWorld(model: Pick<Model, 'issues' | 'fields'>): Promise<World> {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-e2e-')));
  const repo = path.join(base, 'repo'), home = path.join(base, 'home');
  for (const d of [repo, home, path.join(home, 'data')]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const dataFile = path.join(base, 'jira.json'), logFile = path.join(base, 'jira.log');
  const env: Record<string, string> = {
    PATH: process.env.PATH as string, HOME: home, CLAUDE_PLUGIN_DATA: path.join(home, 'data'), PLANGRAPH_CONFIG_DIR: path.join(home, '.config', 'plangraph'),
    PLANGRAPH_DIR: '', LC_ALL: 'C', TZ: 'UTC', NODE_DISABLE_COMPILE_CACHE: '1', SOURCE_DATE_EPOCH: '1795305600', PLANGRAPH_STRICT_OUT: '1',
    E2E_MAIL: 'tester@example.invalid', E2E_TOKEN: 'e2e-secret-token', E2E_FAKE_JIRA: dataFile, E2E_FAKE_JIRA_LOG: logFile, ...GIT_ENV,
  };
  const world: World = {
    base, repo, home, env, dataFile, logFile,
    cli(args, o = {}) {
      const r = spawnSync(process.execPath, ['--import', PRELOAD, ENTRY, ...args], { cwd: o.cwd ?? repo, env: { ...env, ...o.env }, encoding: 'utf8', timeout: 240000, maxBuffer: 256 * 1024 * 1024 });
      let json: unknown = null; if (args.includes('--json')) { try { json = JSON.parse(r.stdout); } catch { json = null; } }
      return { code: r.status, out: r.stdout, err: r.stderr, json };
    },
    piped(args) {
      const quoted = args.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(' ');
      const r = spawnSync('bash', ['-c', `"$NODE" "$ENTRY" ${quoted} | true; echo "code=\${PIPESTATUS[0]}"`], { cwd: repo, env: { ...env, NODE: process.execPath, ENTRY }, encoding: 'utf8' });
      const m = /code=(\d+)\n$/.exec(r.stdout);
      return { code: m ? Number(m[1]) : -1, stdout: r.stdout.replace(/code=\d+\n$/, ''), stderr: r.stderr };
    },
    async connect(args) {
      const out: string[] = [], err: string[] = [];
      const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) };
      const code = await main(args, { io, env, cwd: repo, makeContext: (o) => makeContext({ ...o, stdin: { isTTY: true, read: () => '' } }) });
      return { code: Number(code), text: [...out, ...err].join('\n') };
    },
    serve(m) { fs.writeFileSync(dataFile, JSON.stringify({ fields: m.fields, issues: m.issues })); },
    requests() { return fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; },
    readConfig() { return JSON.parse(fs.readFileSync(path.join(repo, '.plangraph', 'config.json'), 'utf8')); },
    writeConfig(c) { fs.writeFileSync(path.join(repo, '.plangraph', 'config.json'), `${JSON.stringify(c, null, 2)}\n`); },
    cacheRows() { const f = path.join(repo, '.plangraph', 'cache', 'jira.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).length : 0; },
    cleanup() { fs.rmSync(base, { recursive: true, force: true }); },
  };
  world.serve(model);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
  fs.writeFileSync(path.join(repo, 'README.md'), '# e2e\n');
  execFileSync('git', ['add', '-A'], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
  const init = world.cli(['setup', 'init']);
  if (init.code !== 0) throw new Error(`setup init failed: ${init.out}${init.err}`);
  const c = await connectAlias(world, 'alpha', 'alpha.atlassian.net', ECO_JQL);
  if (c.code !== 0) throw new Error(`setup connect failed: ${c.text}`);
  return world;
}

/** `setup connect jira` for an alias, with the query in a file (a query with quotes goes in a file so no shell quoting decides what is approved). */
export async function connectAlias(w: World, alias: string, host: string, jql: string): Promise<{ code: number; text: string }> {
  const file = path.join(w.repo, 'jql.txt'); // --jql-file must be inside the folder the command runs in
  fs.writeFileSync(file, `${jql}\n`);
  try { return await w.connect(['setup', 'connect', 'jira', '--host', host, '--jql-file', file, '--alias', alias, '--email-env', 'E2E_MAIL', '--token-env', 'E2E_TOKEN']); } finally { fs.rmSync(file); }
}

/** The first name of a tracker assignee, lower case: the plan person id (the plan says `felix`, the tracker says `Felix Rossi` or `FELIX ROSSI`). */
export const personId = (display: string): string => (display.split(' ')[0] as string).toLowerCase();

export interface PlanOpts { endSprint?: number; requirements?: number; satisfied?: number; /** write the sprint rows with their dates (default true: flow done events are placed in a sprint by date); false writes none */ dated?: boolean }
export interface PlanFacts { tickets: number; requirements: number; satisfied: number; sprintOf: Map<string, number>; ownerOf: Map<string, string> }
/** The first day of plan sprint n and its last (14-day sprints from 2026-01-05). */
export const sprintWindow = (n: number): { start: string; end: string } => {
  const day = (d: number): string => new Date(Date.UTC(2026, 0, 5) + d * 86400000).toISOString().slice(0, 10);
  return { start: day((n - 1) * 14), end: day((n - 1) * 14 + 13) };
};
/**
 * The plan of the project, as the planning skills write it: one ticket per Jira issue (same key), owner and sprint from the tracker, one
 * `plan_need` edge per "blocks" link, a schedule, config.json (caps, sprint range) and a requirements list in which only some
 * are met by a ticket (and dated sprints). Written through the plan store (the library) and adopted; every later step runs through the CLI.
 */
export function writePlan(w: World, m: Pick<Model, 'issues'>, o: PlanOpts = {}): PlanFacts {
  const dir = path.join(w.repo, '.plangraph'), cfg = w.readConfig();
  // Creating 1500 entity files is slow (each is made durably: tens of seconds on a laptop disk), and several worlds of one test file want the same plan:
  // the first call writes it, the others copy it. The key is the plan's content (issues and options), never the world.
  const key = createHash('sha256').update(JSON.stringify([m.issues, { ...o, endSprint: o.endSprint ?? SPRINTS + 2 }])).digest('hex').slice(0, 16), hit = TEMPLATES.get(key);
  if (hit) { fs.cpSync(hit.dir, dir, { recursive: true, force: true, filter: (f) => path.basename(f) !== 'config.json' }); fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify({ ...hit.config, jira: cfg.jira }, null, 2)}\n`); return hit.facts; }
  const facts = writePlanFresh(w, m, o, cfg);
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-e2e-plan-')); TEMPLATE_DIRS.push(copy);
  fs.cpSync(dir, copy, { recursive: true, filter: (f) => !/(^|[\\/])(cache|plangraph\.sqlite[^\\/]*)$/.test(f) }); // the path is native: `\` on Windows, and the cache of a fetched world must not travel into the template
  TEMPLATES.set(key, { dir: copy, facts, config: JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) });
  return facts;
}
const TEMPLATES = new Map<string, { dir: string; facts: PlanFacts; config: Record<string, unknown> }>(), TEMPLATE_DIRS: string[] = [];
process.on('exit', () => { for (const d of TEMPLATE_DIRS) fs.rmSync(d, { recursive: true, force: true }); });
function writePlanFresh(w: World, m: Pick<Model, 'issues'>, o: PlanOpts, cfg: Record<string, unknown>): PlanFacts {
  const dir = path.join(w.repo, '.plangraph');
  const tickets: Ticket[] = [], schedule: GenPlan['schedule'] = [], edges: GenPlan['edges'] = [];
  const sprintOf = new Map<string, number>(), ownerOf = new Map<string, string>();
  const placed = (f: Record<string, unknown>, i: number): number => { const now = sprintNow({ fields: f }); return now ? sprintNumber(now.id) : 1 + Math.floor((i * SPRINTS) / m.issues.length); };
  for (const [idx, it] of m.issues.entries()) {
    const f = it.fields, who = (f.assignee as { displayName: string } | null)?.displayName, owner = personId(who ?? (PEOPLE[idx % PEOPLE.length] as string));
    const sprint = placed(f, idx), pts = f[POINTS_FIELD] as number | null;
    sprintOf.set(it.key, sprint); ownerOf.set(it.key, owner);
    tickets.push({ key: it.key, summary: f.summary as string, epic: `E${idx % 12}`, ...(pts === null ? {} : { sp: pts }), ...((f.status as { name: string }).name === 'Done' ? { jira_status: 'Done' } : {}), owner: owner, sprint: sprint, verdict: 'READY', verdict_source: 'audit', first_verdict: 'READY' } as unknown as Ticket);
    schedule.push({ version: 'current', key: it.key, owner, sprint });
    for (const l of f.issuelinks as Array<{ outwardIssue?: { key: string } }>) if (l.outwardIssue) edges.push({ consumer: l.outwardIssue.key, producer: it.key, kind: 'plan_need', note: '' });
  }
  const nReq = o.requirements ?? Math.floor(m.issues.length / 5), nSat = o.satisfied ?? Math.min(Math.floor(nReq * 0.18), Math.floor(m.issues.length / 3)); // 300 requirements, 54 of them met, for 1500 tickets
  const requirement = Array.from({ length: nReq }, (_, i) => ({ id: `R-${i + 1}`, text: `The system does thing ${i + 1}`, status: 'accepted' }));
  const link = requirement.slice(0, nSat).map((r, i) => ({ from: m.issues[i * 3]?.key as string, from_type: 'ticket', rel: 'satisfies', to: r.id, to_type: 'requirement' }));
  const sprint = Array.from({ length: SPRINTS }, (_, i) => ({ n: i + 1, name: `Sprint ${i + 1}`, ...sprintWindow(i + 1) }));
  const plan = { tickets, edges, schedule, config: { ...cfg, first_sprint: 1, end_sprint: o.endSprint ?? SPRINTS + 2, caps: { default: 200 }, min_per_sprint: {}, ignore_link_kinds: [], weights: { shortfall: 10000, load: 2, owner_change: 1 } } } as unknown as GenPlan;
  const xref = m.issues.map((it) => ({ type: 'ticket', id: it.key, sys: 'jira', xid: it.key })); // the plan ticket is linked to the issue of the same key: the tracker's status is read through this link
  writePlanDir(dir, plan, { requirement, link, xref, ...(o.dated === false ? {} : { sprint }) }, { track: false });
  adoptPlanDir(dir, { track: false }); // format 6: the plan stores no status; the statuses come from the tracker (`ingest fetch`), as in a real project
  return { tickets: tickets.length, requirements: nReq, satisfied: nSat, sprintOf, ownerOf };
}

/** Rows of a plan kind written next to what writePlan wrote (open items, findings): the same store the commands read. */
export function addRows(w: World, kind: 'openitem' | 'finding', rows: readonly Row[]): void {
  readStoreAt(path.join(w.repo, '.plangraph')).writeKind(kind, rows);
}
