// Forecast history, exit code of a refusal and the --risk limit (plangraph 2.7.5).
// `record history` derives history.jsonl rows from what the plan can prove: the fetched tracker sprints and the `flow done` events. It never invents
// a sprint: only completed sprints, only points that are there. A refused forecast exits 4 and is ok:false in --json. The --risk limit never lies below the plan.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendEvent } from '../lib/store2/batches.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { seedKey } from './helpers/git-key.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), made: string[] = [];
const DATA = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-hist-data-'))); made.push(DATA); seedKey(DATA);
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const tk = (key: string, sp: number | null) => ({ key, summary: `s ${key}`, epic: 'E', sp, verdict: 'READY' });
const at = (key: string, owner: string, sprint: number) => ({ version: 'current', key, owner, sprint });
const NOW = String(Math.floor(Date.parse('2026-12-01T00:00:00Z') / 1000)); // after every sprint but the last of the flow fixture

interface Fixture { run: (...a: string[]) => import("node:child_process").SpawnSyncReturns<string>; B: string; read: (name: string) => string }
function plan(o: { tickets?: object[]; schedule?: object[]; sprints?: object[]; config?: object; history?: object[]; cache?: object[]; after?: (B: string) => void } = {}): Fixture {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-hist-'))); made.push(base);
  for (const d of ['home', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: DATA, PLANGRAPH_CONFIG_DIR: DATA, LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, SOURCE_DATE_EPOCH: NOW, ...GIT };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 180000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  const B = path.join(repo, '.plangraph'); fs.mkdirSync(B);
  fs.writeFileSync(path.join(B, 'config.json'), JSON.stringify({ caps: { default: 50 }, ...o.config }));
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl(o.tickets ?? [])); fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl(o.schedule ?? []));
  if (o.sprints) fs.writeFileSync(path.join(B, 'sprints.jsonl'), jl(o.sprints));
  if (o.history) fs.writeFileSync(path.join(B, 'history.jsonl'), jl(o.history));
  if (o.cache) { fs.mkdirSync(path.join(B, 'cache')); fs.writeFileSync(path.join(B, 'cache/jira.jsonl'), jl(o.cache)); }
  adoptPlanDir(B);
  o.after?.(B);
  const b = run('maintain', 'build'); assert.equal(b.status, 0, b.stderr);
  return { run, B, read: (n) => fs.readFileSync(path.join(B, n), 'utf8') };
}
const lines = (text: string) => text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

// ---------- the exit code of a refusal ----------
test('a forecast refused for thin history exits 4 and is ok:false in --json; a refusal is one rule, not only the not-placed causes', () => {
  const f = plan({ tickets: [tk('T-1', 3), tk('T-2', 3)], schedule: [at('T-1', 'Ana', 1), at('T-2', 'Ana', 2)] });
  const r = f.run('forecast');
  assert.match(r.stdout, /FORECAST \[REFUSED n=0\]/); assert.equal(r.status, 4, r.stderr);
  const j = f.run('forecast', '--json'); assert.equal(j.status, 4);
  const env = JSON.parse(j.stdout) as { ok: boolean; exit: number }; assert.equal(env.ok, false); assert.equal(env.exit, 4);
});

test('a forecast that answers (PRIOR-ONLY) still exits 0', () => {
  const history = Array.from({ length: 6 }, (_, i) => ({ sprint: i + 1, planned: 40, done: 36 + (i % 3), added: 0, carried: 3 }));
  const f = plan({ tickets: [tk('T-1', 3), tk('T-2', 3)], schedule: [at('T-1', 'Ana', 7), at('T-2', 'Ana', 8)], history });
  const r = f.run('forecast'); assert.match(r.stdout, /PRIOR-ONLY/); assert.equal(r.status, 0, r.stderr);
});

// ---------- one source for the --risk limit ----------
test('forecast --risk: tickets placed after end_sprint never get a limit below their own sprint', () => {
  const f = plan({ config: { end_sprint: 12 }, tickets: [tk('T-1', 3), tk('T-2', 3)], schedule: [at('T-1', 'Ana', 14), at('T-2', 'Ana', 15)] });
  const r = f.run('forecast', '--risk', '--runs', '50', '--sigma', '0'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /probability of finishing by sprint 15: \d+% \| by 16: \d+% \| by the limit 17: /);
  assert.match(r.stdout, /note: 2 ticket\(s\) are placed after end_sprint 12 in config\.json/);
  const own = f.run('forecast', '--risk', '--runs', '50', '--sigma', '0', '--limit', '30'); assert.match(own.stdout, /by the limit 30: /);
});

test('forecast --risk inside the configured range keeps end_sprint + 2', () => {
  const f = plan({ config: { end_sprint: 12 }, tickets: [tk('T-1', 3)], schedule: [at('T-1', 'Ana', 5)] });
  const r = f.run('forecast', '--risk', '--runs', '50', '--sigma', '0'); assert.match(r.stdout, /by the limit 14: /); assert.doesNotMatch(r.stdout, /after end_sprint/);
});

test('forecast --risk simulates open work only: a ticket the tracker or a closed status finished is not future work, as in plain forecast', () => {
  const f = plan({ config: { end_sprint: 12 }, tickets: [{ ...tk('T-1', 3), jira_status: 'Done' }, tk('T-2', 3), tk('T-3', 3)], schedule: [at('T-1', 'Ana', 14), at('T-2', 'Ana', 3), at('T-3', 'Ana', 4)] });
  const r = f.run('forecast', '--risk', '--runs', '50', '--sigma', '0'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /planned 4\)/, 'the Done ticket in S14 does not move the planned end'); assert.doesNotMatch(r.stdout, /after end_sprint/);
});

// ---------- record history: the tracker cache ----------
const obs = (xid: string, f: Record<string, string>) => ({ sys: 'jira:eco', xid, type: 'ticket', fields: { summary: `about ${xid}`, ...f }, links: [], fp: Buffer.from(xid).toString('hex').padEnd(16, '0').slice(0, 16), seen: '2026-12-04' });
const sp = (name: string, state: string, status: string, pts?: string) => ({ status, sprint_name: name, sprint_state: state, ...(pts === undefined ? {} : { story_points: pts }) });
const CACHE = [
  obs('E-1', sp('Team Sprint 1', 'closed', 'Done', '3')), obs('E-2', sp('Team Sprint 1', 'closed', 'Done', '2')), obs('E-3', sp('Team Sprint 1', 'closed', 'To Do', '4')),
  obs('E-4', sp('Team Sprint 2', 'closed', 'Done', '5')), obs('E-5', sp('Team Sprint 2', 'closed', 'To Do', '3')), obs('E-6', sp('Team Sprint 2', 'closed', 'Done')),
  obs('E-7', sp('Team Sprint 3', 'active', 'Done', '8')), obs('E-8', sp('Team Sprint 4', 'closed', 'To Do')),
];

test('record history from the tracker cache: dry run writes nothing, --write writes one row per closed sprint with points, and forecast counts them', () => {
  const f = plan({ cache: CACHE });
  const dry = f.run('record', 'history'); assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^S1: planned 9, done 5 \(tracker\)$/m); assert.match(dry.stdout, /^S2: planned 8, done 5 \(tracker; 1 done ticket without points\)$/m);
  assert.match(dry.stdout, /S4: skipped, no story points/); assert.doesNotMatch(dry.stdout, /S3/); assert.match(dry.stdout, /dry run: nothing written/);
  assert.ok(!fs.existsSync(path.join(f.B, 'history.jsonl')));
  const w = f.run('record', 'history', '--write'); assert.equal(w.status, 0, w.stderr);
  assert.deepEqual(lines(f.read('history.jsonl')).map((r) => [r.sprint, r.planned, r.done, r.source]), [[1, 9, 5, 'tracker'], [2, 8, 5, 'tracker']]);
  assert.ok(!('added' in lines(f.read('history.jsonl'))[0]!), 'scope added during the sprint is unknown, so it is not written as 0');
  assert.match(f.run('forecast').stdout, /FORECAST \[REFUSED n=2\]/); // n is what was derived: still below the gate, never padded
});

test('record history keeps an existing sprint row unless --overwrite, and never touches rows of other sprints', () => {
  const mine = { sprint: 1, planned: 40, done: 36, added: 2, carried: 6 };
  const f = plan({ cache: CACHE, history: [mine, { sprint: 9, planned: 30, done: 30, added: 0, carried: 0 }] });
  const w = f.run('record', 'history', '--write'); assert.equal(w.status, 0, w.stderr);
  assert.match(w.stdout, /S1: kept your row \(stored planned 40, done 36; --overwrite would write planned 9, done 5\)/);
  const rows = lines(f.read('history.jsonl')); assert.deepEqual(rows.map((r) => r.sprint), [1, 2, 9]); assert.equal(rows[0]!.planned, 40);
  const o = f.run('record', 'history', '--write', '--overwrite'); assert.equal(o.status, 0, o.stderr);
  assert.equal(lines(f.read('history.jsonl'))[0]!.planned, 9); assert.equal(lines(f.read('history.jsonl'))[2]!.sprint, 9);
});

test('record history with no cache and no flow event says what is missing and exits 1', () => {
  const f = plan({}); const r = f.run('record', 'history');
  assert.equal(r.status, 1); assert.match(r.stdout, /no completed sprint to derive: run plangraph ingest fetch, or close tasks with plangraph flow done/);
});

// ---------- record history: flow done events ----------
const SPRINTS = [{ n: 1, start: '2026-10-01', end: '2026-10-14' }, { n: 2, start: '2026-10-15', end: '2026-10-28' }, { n: 3, start: '2026-10-29', end: '2026-11-11' }, { n: 4, start: '2026-12-10', end: '2026-12-23' }];
const T8 = Array.from({ length: 8 }, (_, i) => tk(`T-${i + 1}`, 3)), SCHED = [1, 1, 1, 2, 2, 3, 3, 4].map((s, i) => at(`T-${i + 1}`, 'Ana', s));
const close = (B: string, key: string, day: string) => {
  appendEvent(B, 'ana', { task: key, to: 'claimed', by: 'ana', evidence: [] }, { now: new Date('2026-08-01T00:00:00Z'), branch: 'main' });
  appendEvent(B, 'ana', { task: key, to: 'done', by: 'ana', evidence: ['commit:abc1234'] }, { now: new Date(`${day}T12:00:00Z`), branch: 'main' });
};
const flowPlan = (extra: { history?: object[] } = {}) => plan({ tickets: T8, schedule: SCHED, sprints: SPRINTS, ...extra, after: (B) => {
  for (const [k, d] of [['T-1', '2026-10-10'], ['T-2', '2026-10-10'], ['T-3', '2026-10-20'], ['T-4', '2026-10-25'], ['T-5', '2026-10-25'], ['T-6', '2026-11-05']] as const) close(B, k, d);
} });

test('flow done events feed history: a task counts in the completed sprint whose dates hold its done event; an unfinished sprint gets no row', () => {
  const f = flowPlan();
  assert.match(f.run('forecast').stdout, /REFUSED n=0/);
  assert.match(f.run('forecast').stdout, /3 completed sprint\(s\) can be derived: run plangraph record history --write/);
  const w = f.run('record', 'history', '--write'); assert.equal(w.status, 0, w.stderr);
  assert.deepEqual(lines(f.read('history.jsonl')).map((r) => [r.sprint, r.planned, r.done, r.source]), [[1, 9, 6, 'flow'], [2, 9, 9, 'flow'], [3, 6, 3, 'flow']]);
  assert.match(f.run('forecast').stdout, /LOW-CONFIDENCE n=3\b/);
});

test('a completed sprint in which no task was closed gets no row: nothing says what it delivered, so it is not a sprint that delivered 0', () => {
  const f = plan({ tickets: T8, schedule: SCHED, sprints: SPRINTS, after: (B) => { close(B, 'T-1', '2026-10-10'); close(B, 'T-2', '2026-10-10'); } });
  const r = f.run('record', 'history'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^S1: planned 9, done 6 \(flow\)$/m);
  assert.doesNotMatch(r.stdout, /^S[23]: planned/m, 'sprints 2 and 3 are over and had tasks scheduled, but no flow done event closed one');
  assert.match(r.stdout, /^S2: skipped, no task was closed with flow done in it$/m); assert.match(r.stdout, /^S3: skipped, no task was closed with flow done in it$/m);
  assert.equal(f.run('record', 'history', '--write').status, 0);
  assert.deepEqual(lines(f.read('history.jsonl')).map((x) => [x.sprint, x.planned, x.done, x.source]), [[1, 9, 6, 'flow']]);
  const fc = f.run('forecast').stdout; assert.match(fc, /LOW-CONFIDENCE n=1\b/); assert.doesNotMatch(fc, /can be derived/, 'the hint counts only sprints that record history would write');
});

test('a task closed on a day no sprint covers is counted as unplaced, not guessed into a sprint', () => {
  const f = plan({ tickets: T8, schedule: SCHED, sprints: SPRINTS, after: (B) => { close(B, 'T-1', '2026-10-10'); close(B, 'T-2', '2026-09-01'); } });
  const r = f.run('record', 'history'); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^S1: planned 9, done 3 \(flow\)$/m); assert.match(r.stdout, /1 closed task\(s\) fall outside every sprint's dates/);
});

test('the tracker row wins over the flow row of the same sprint', () => {
  const f = plan({ tickets: T8, schedule: SCHED, sprints: SPRINTS, cache: CACHE, after: (B) => { close(B, 'T-1', '2026-10-10'); } });
  const r = f.run('record', 'history', '--write'); assert.equal(r.status, 0, r.stderr);
  const rows = lines(f.read('history.jsonl')); assert.equal(rows.find((x) => x.sprint === 1)!.source, 'tracker');
});
