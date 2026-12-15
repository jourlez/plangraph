// Per-sprint capacity rows, person nodes and the active flag reach the solver and the verifier (Task 18 of the 2026-12-09 launch audit).
// The solver tests run the real solver through bin/plangraph-solve-run with --jsonl-dir (they skip only when neither uv nor a python3 with ortools exists);
// the command tests run the CLI on a built plan.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { genPlan } from './fixtures/gen.ts';
import { adoptPlanDir, writePlanDir } from './helpers/plan-dir.ts';
import { seedKey } from './helpers/git-key.ts';

const ROOT = path.join(import.meta.dirname, '..');
const RUN = path.join(ROOT, 'bin', 'plangraph-solve-run'), BRAIN = path.join(ROOT, 'bin', 'plangraph');
type Row = { item: string; owner: string; sprint: number };
type Plan = { tickets: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>>; schedule: Array<Record<string, unknown>>; config: Record<string, unknown>; people?: object[]; capacity?: object[] };
const has = (cmd: string, args: string[]) => { try { return spawnSync(cmd, args, { stdio: 'ignore', timeout: 120000 }).status === 0; } catch { return false; } };
const SKIP = has('uv', ['--version']) || has('python3', ['-c', 'import ortools']) ? false : 'skipped: neither uv nor a python3 with ortools is available, solver tests cannot run';
if (SKIP) console.log(SKIP);
const tmpRoot = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'plangraph-caprows-')), made: string[] = [tmpRoot];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
spawnSync('git', ['init', '-q'], { cwd: tmpRoot });
let counter = 0;
before(() => { if (!SKIP) { const w = spawnSync(RUN, ['--help'], { encoding: 'utf8', timeout: 600000 }); if (w.status !== 0) throw new Error(`solver warm-up failed: ${String(w.stderr).slice(0, 300)}`); } }, { timeout: 630000 });

const wjl = (f: string, rows: readonly unknown[]) => fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
/** The solver on `plan` (people.jsonl and capacity.jsonl written when the plan has them); always --fresh: these tests are about who and when, not about stability. */
function solve(plan: Plan, args: string[] = []) {
  const dir = path.join(tmpRoot, `p${counter++}`); fs.mkdirSync(dir, { recursive: true });
  wjl(path.join(dir, 'tickets.jsonl'), plan.tickets); wjl(path.join(dir, 'edges.jsonl'), plan.edges); wjl(path.join(dir, 'schedule.jsonl'), plan.schedule);
  if (plan.people) wjl(path.join(dir, 'people.jsonl'), plan.people);
  if (plan.capacity) wjl(path.join(dir, 'capacity.jsonl'), plan.capacity);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(plan.config));
  const out = path.join(dir, 'out.json');
  const r = spawnSync(RUN, ['--jsonl-dir', dir, '--out', out, '--time', '20', '--fresh', '--deterministic', ...args], { encoding: 'utf8', timeout: 300000, cwd: tmpRoot });
  const raw = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null, metaRaw = fs.existsSync(`${out}.meta.json`) ? fs.readFileSync(`${out}.meta.json`, 'utf8') : null;
  return { code: r.status, stdout: r.stdout, schedule: (raw ? JSON.parse(raw) : []) as Row[], meta: (metaRaw ? JSON.parse(metaRaw) : {}) as Record<string, unknown> };
}
const tk = (key: string, owner: string, sp: number, status = 'To Do') => ({ key, summary: key, epic: 'E', sp, jira_status: status, owner: owner, verdict: 'READY' });
const at = (key: string, owner: string, sprint: number) => ({ version: 'current', key, owner, sprint });
const cfg = (caps: Record<string, number>, extra: object = {}) => ({ first_sprint: 1, end_sprint: 8, caps, min_per_sprint: {}, ignore_link_kinds: [], ...extra });

test('a capacity row of 0 keeps a person out of that sprint (cap 40, row 0 in sprint 2)', { skip: SKIP, timeout: 300000 }, () => {
  const p = genPlan({ n: 24, people: 2, density: 0.05, seed: 7, cap: 40, maxSp: 5 }) as unknown as Plan;
  p.capacity = [{ person: 'Ana', sprint: 2, sp: 0 }];
  const r = solve(p);
  assert.ok(r.code === 0 || r.code === 4, r.stdout);
  assert.deepEqual(r.schedule.filter((x) => x.owner === 'Ana' && x.sprint === 2), []);
  assert.ok(r.schedule.some((x) => x.owner === 'Ana'), 'Ana still has work in the other sprints');
  assert.equal(r.meta.capacity_rows, 1);
});

test('a row above the cap changes nothing, a row below it lowers that sprint only (min of the two)', { skip: SKIP, timeout: 300000 }, () => {
  const p: Plan = { tickets: [tk('A', 'Ana', 3), tk('B', 'Ana', 3)], edges: [], schedule: [at('A', 'Ana', 1), at('B', 'Ana', 1)], config: cfg({ default: 4 }) };
  const up = solve({ ...p, capacity: [{ person: 'Ana', sprint: 1, sp: 99 }] });   // cap stays 4: 3 + 3 does not fit one sprint
  assert.equal(new Set(up.schedule.map((x) => x.sprint)).size, 2, JSON.stringify(up.schedule));
  const plain = solve({ ...p, config: cfg({ default: 10 }) });   // 10 holds both tickets in S1: the plan ends in sprint 1
  const low = solve({ ...p, config: cfg({ default: 10 }), capacity: [{ person: 'Ana', sprint: 1, sp: 3 }] }); // the row lowers S1 to 3: one ticket in S1, the other later
  assert.equal(plain.meta.end_sprint, 1); assert.equal(low.meta.end_sprint, 2);
  assert.ok(low.schedule.filter((x) => x.sprint === 1).length <= 1, JSON.stringify(low.schedule));
});

test('a person with a cap and no ticket is a person, not a MODEL_INVALID, and may receive work', { skip: SKIP, timeout: 300000 }, () => {
  const p: Plan = { tickets: ['A', 'B', 'C', 'D'].map((k) => tk(k, 'Ana', 5)), edges: [], schedule: ['A', 'B', 'C', 'D'].map((k, i) => at(k, 'Ana', 1 + i)), config: cfg({ default: 5, Ana: 5, Cleo: 5 }) };
  const r = solve(p);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.meta.people, ['Ana', 'Cleo']);
  assert.ok(r.schedule.some((x) => x.owner === 'Cleo'), JSON.stringify(r.schedule)); // four 5-point tickets finish sooner with two people
});

test('a person node with active false keeps the closed tickets and takes no open one', { skip: SKIP, timeout: 300000 }, () => {
  const p: Plan = {
    tickets: [tk('A', 'Ben', 3, 'Done'), tk('B', 'Ben', 3), tk('C', 'Ben', 3), tk('D', 'Ana', 3)], edges: [],
    schedule: [at('A', 'Ben', 1), at('B', 'Ben', 2), at('C', 'Ben', 3), at('D', 'Ana', 2)], config: cfg({ default: 10 }), people: [{ id: 'Ana', name: 'Ana' }, { id: 'Ben', name: 'Ben', active: false }],
  };
  const r = solve(p);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.schedule.filter((x) => x.owner === 'Ben').map((x) => x.item), ['A']);
  assert.deepEqual(r.meta.inactive, ['Ben']);
});

test('every person inactive is a model error with a fixed message', { skip: SKIP, timeout: 300000 }, () => {
  const p: Plan = { tickets: [tk('A', 'Ana', 3)], edges: [], schedule: [at('A', 'Ana', 1)], config: cfg({ default: 10 }), people: [{ id: 'Ana', active: false }] };
  const r = solve(p);
  assert.equal(r.code, 2); assert.equal(r.stdout, 'MODEL_INVALID: every person of the plan is inactive: nobody can take an open ticket\n');
});

test('capacity rows and inactive people are part of the input hash', { skip: SKIP, timeout: 300000 }, () => {
  const p: Plan = { tickets: [tk('A', 'Ana', 3), tk('B', 'Ben', 3)], edges: [], schedule: [at('A', 'Ana', 1), at('B', 'Ben', 1)], config: cfg({ default: 10 }) };
  const base = solve(p).meta.input_hash, row = solve({ ...p, capacity: [{ person: 'Ana', sprint: 3, sp: 1 }] }).meta.input_hash, off = solve({ ...p, people: [{ id: 'Ana' }, { id: 'Ben', active: false }] }).meta.input_hash;
  assert.equal(new Set([base, row, off]).size, 3);
});

// ---------------------------------------------------------------------------------------------------------------- the CLI
const DATA = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-caprows-data-'))); made.push(DATA); seedKey(DATA);
/** A built plan: three tickets for gwen (S5 and S6, 4 SP each) and two for ana (S6, 3 SP), caps 8; `extra` writes more before the build. */
function world() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-caprows-'))); made.push(base);
  for (const d of ['home', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo');
  const env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: DATA, PLANGRAPH_CONFIG_DIR: DATA, LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 180000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  const B = path.join(repo, '.plangraph'); fs.mkdirSync(B);
  const p = genPlan({ n: 1, people: 1, seed: 1, cap: 8 });
  writePlanDir(B, { ...p, tickets: [tk('T-1', 'gwen', 4), tk('T-2', 'gwen', 4), tk('T-3', 'ana', 3)] as never, edges: [], schedule: [at('T-1', 'gwen', 5), at('T-2', 'gwen', 6), at('T-3', 'ana', 6)] as never, config: { ...p.config, caps: { default: 8 } } });
  adoptPlanDir(B);
  assert.equal(run('maintain', 'build').status, 0);
  return { run, B, repo };
}

test('record capacity writes one row per sprint, creates the person, and status --sprint shows the lowered cap', () => {
  const w = world();
  const r = w.run('record', 'capacity', 'gwen', '--sprint', '6-7', '--cap', '0', '--note', 'leave');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^capacity: gwen S6-S7 cap 0 \(person added\); the configured cap is 8$/m);
  assert.match(r.stdout, /^run plangraph maintain build: the index and the solver input read the rows$/m);
  assert.equal(w.run('maintain', 'build').status, 0);
  assert.match(w.run('status', '--sprint', '6').stdout, /^gwen: 4 SP \/ cap 0 \(1 tickets\)$/m);
  assert.match(w.run('status', '--sprint', '5').stdout, /^gwen: 4 SP \/ cap 8 \(1 tickets\)$/m);
  const input = path.join(w.B, 'cache', 'solver-input');
  assert.deepEqual(fs.readFileSync(path.join(input, 'capacity.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((x: Row & { sp: number; person: string }) => [x.person, x.sprint, x.sp]), [['gwen', 6, 0], ['gwen', 7, 0]]);
  assert.match(fs.readFileSync(path.join(input, 'people.jsonl'), 'utf8'), /"id":"gwen"/);
});

test('record capacity: a second run replaces the row of that sprint, a row above the cap says it changes nothing', () => {
  const w = world();
  assert.equal(w.run('record', 'capacity', 'ana', '--sprint', '6', '--cap', '1').status, 0);
  const again = w.run('record', 'capacity', 'ana', '--sprint', '6', '--cap', '20');
  assert.match(again.stdout, /^capacity: ana S6 cap 20; the configured cap is 8 \(a row above it changes nothing: rows only lower a cap\)$/m);
  assert.equal(w.run('maintain', 'build').status, 0);
  assert.match(w.run('status', '--sprint', '6').stdout, /^ana: 3 SP \/ cap 8 \(1 tickets\)$/m);
});

test('record capacity is checked: sprint and cap are required and bounded, nothing is written on a refusal', () => {
  const w = world();
  for (const argv of [['gwen', '--cap', '0'], ['gwen', '--sprint', '6'], ['gwen', '--sprint', '7-6', '--cap', '0'], ['gwen', '--sprint', '1-99', '--cap', '0'], ['gwen', '--sprint', 'x', '--cap', '0'], ['gwen', '--sprint', '6', '--cap', '-1']]) {
    const r = w.run('record', 'capacity', ...argv); assert.equal(r.status, 2, argv.join(' '));
  }
  assert.equal(fs.existsSync(path.join(w.B, 'nodes', 'person', 'gwen.pg')), false);
});

test('check, check --independent and status --sprint read the rows: ten points on a zero-capacity sprint are an error', () => {
  const w = world();
  assert.equal(w.run('record', 'capacity', 'gwen', '--sprint', '6', '--cap', '0').status, 0);
  assert.equal(w.run('maintain', 'build').status, 0);
  const file = path.join(w.repo, 'proposal.json');
  fs.writeFileSync(file, JSON.stringify([{ item: 'T-1', owner: 'gwen', sprint: 5 }, { item: 'T-2', owner: 'gwen', sprint: 6 }, { item: 'T-3', owner: 'ana', sprint: 6 }]));
  const v = w.run('check', '--independent', file);
  assert.equal(v.status, 1, v.stdout);
  assert.match(v.stdout, /CAPACITY gwen S6/);
  assert.match(v.stdout, /4\/0/);
  const c = w.run('check', '-v');
  assert.equal(c.status, 1, c.stdout);
  assert.match(c.stdout, /OVER_CAP gwen S6: 4 points, cap 0/);
});
