// A re-solve keeps the plan stable (docs/SOLVER.md, "Stability"): sprint_moves and tie_break stages, --fresh, the baseline counts in the meta,
// started tickets that keep their slot. Real solver through the launcher with --jsonl-dir, as test/solver.test.ts. Skips only when neither uv nor a
// python3 with ortools exists.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { genPlan, rng } from './fixtures/gen.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN = path.join(ROOT, 'bin', 'plangraph-solve-run');
const SOLVE = path.join(ROOT, 'bin', 'plangraph-solve');
type Row = { item: string; owner: string; sprint: number };
type Meta = { [k: string]: unknown; status: string; stage_order: string[]; moved_sprint: number; moved_owner: number; moved_later: number; stable: boolean; started_pinned: number; started_released?: number; objective: Record<string, number> };
type Plan = { tickets: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>>; schedule: Array<Record<string, unknown>>; config: Record<string, unknown> };
const has = (cmd: string, args: string[]) => { try { return spawnSync(cmd, args, { stdio: 'ignore', timeout: 120000 }).status === 0; } catch { return false; } };
const SKIP = has('uv', ['--version']) || has('python3', ['-c', 'import ortools']) ? false : 'skipped: neither uv nor a python3 with ortools is available, solver tests cannot run';
if (SKIP) console.log(SKIP);
const HAVE_PY3 = has('python3', ['--version']);
const tmpRoot = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'plangraph-stability-'));
process.on('exit', () => fs.rmSync(tmpRoot, { recursive: true, force: true }));
spawnSync('git', ['init', '-q'], { cwd: tmpRoot }); // the solver confines paths to the git root of its cwd
let counter = 0;
before(() => { if (!SKIP) { const w = spawnSync(RUN, ['--help'], { encoding: 'utf8', timeout: 600000 }); if (w.status !== 0) throw new Error(`solver warm-up failed: ${String(w.stderr).slice(0, 300)}`); } }, { timeout: 630000 });

const wjl = (f: string, rows: readonly unknown[]) => fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
/** The solver run on `plan` with the given extra flags; nothing is added by default (a stable re-solve is the default mode). */
function solve(plan: Plan, args: string[] = [], time = 30) {
  const dir = path.join(tmpRoot, `p${counter++}`); fs.mkdirSync(dir, { recursive: true });
  wjl(path.join(dir, 'tickets.jsonl'), plan.tickets); wjl(path.join(dir, 'edges.jsonl'), plan.edges); wjl(path.join(dir, 'schedule.jsonl'), plan.schedule);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(plan.config));
  const out = path.join(dir, 'out.json');
  const r = spawnSync(RUN, ['--jsonl-dir', dir, '--out', out, '--time', String(time), ...args], { encoding: 'utf8', timeout: 300000, cwd: tmpRoot });
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
  const raw = read(out), metaRaw = read(`${out}.meta.json`);
  return { code: r.status, stdout: r.stdout, raw, metaRaw, schedule: (raw ? JSON.parse(raw) : null) as Row[], meta: (metaRaw ? JSON.parse(metaRaw) : null) as Meta };
}
const gen = (o: Parameters<typeof genPlan>[0]): Plan => genPlan(o) as unknown as Plan;
/** The same plan with `rows` (a solver output) as its current schedule. */
const withSchedule = (p: Plan, rows: readonly Row[]): Plan => ({ ...p, schedule: rows.map((r) => ({ version: 'current', key: r.item, owner: r.owner, sprint: r.sprint })) });
/** `n` new tickets (keys N-1...), each needing one existing ticket T-1..T-120, owners spread over Ana, Ben, Cleo. */
function addTickets(p: Plan, n: number, seed: number): Plan {
  const r = rng(seed), owners = ['Ana', 'Ben', 'Cleo'];
  const extra = Array.from({ length: n }, (_, i) => ({ key: `N-${i + 1}`, summary: `new ${i + 1}`, epic: 'E0', sp: 1 + Math.floor(r() * 3), jira_status: 'To Do', owner: owners[Math.floor(r() * 3)], verdict: 'READY' }));
  const edges = extra.map((t) => ({ consumer: t.key, producer: `T-${1 + Math.floor(r() * 120)}`, kind: 'plan_need', note: '' }));
  return { ...p, tickets: [...p.tickets, ...extra], edges: [...p.edges, ...edges] };
}
/** A 120-ticket plan solved once with --fresh --deterministic: the plan a team has after its first solve. */
let solved: { base: Plan; first: Row[] } | undefined;
function solvedPlan(): { base: Plan; first: Row[] } {
  if (solved) return solved; // solved once: the first solve is the slow part
  const p = gen({ n: 120, people: 3, density: 0.08, seed: 11, cap: 40 });
  const first = solve(p, ['--fresh', '--deterministic']);
  assert.ok(first.code === 0 || first.code === 4, first.stdout);
  return (solved = { base: withSchedule(p, first.schedule), first: first.schedule });
}

test('a re-solve of an unchanged valid plan moves nothing and says so', { skip: SKIP, timeout: 600000 }, () => {
  const { base, first } = solvedPlan();
  const again = solve(base);
  assert.equal(again.code, 0, again.stdout);
  assert.equal(again.meta.stable, true);
  assert.equal(again.meta.moved_sprint, 0); assert.equal(again.meta.moved_owner, 0); assert.equal(again.meta.moved_later, 0);
  assert.deepEqual(again.schedule, first);
  assert.match(again.stdout, /, sprint moves 0; wrote /);
});

test('adding 10 tickets moves at most the tickets that must move', { skip: SKIP, timeout: 600000 }, () => {
  const { base } = solvedPlan();
  const r = solve(addTickets(base, 10, 3));
  assert.equal(r.code, 0, r.stdout);
  assert.ok(r.meta.moved_sprint <= 10, `moved_sprint ${r.meta.moved_sprint}`);
  assert.ok(r.meta.moved_owner <= 10, `moved_owner ${r.meta.moved_owner}`);
  assert.equal(r.schedule.length, 130);
});

test('two runs on the same input reach the same objective values; --deterministic gives the same bytes', { skip: SKIP, timeout: 900000 }, () => {
  const { base } = solvedPlan(), more = addTickets(base, 10, 3);
  // 120 s, not 30: the limit is a ceiling (the solver stops once it has the proof). `npm test` starts the long files first, so this runs beside the heaviest ones and 30 s
  // ended with FEASIBLE in two full runs out of two.
  const a = solve(more, [], 120), b = solve(more, [], 120);
  assert.equal(a.meta.status, 'OPTIMAL'); assert.equal(b.meta.status, 'OPTIMAL');
  assert.deepEqual(a.meta.objective, b.meta.objective);
  const c = solve(more, ['--deterministic']), d = solve(more, ['--deterministic']);
  assert.equal(c.raw, d.raw);
  assert.equal(c.metaRaw, d.metaRaw);
});

test('--fresh restores the first-solve stage order, a plan with a baseline gets the stable one', { skip: SKIP, timeout: 600000 }, () => {
  const { base } = solvedPlan();
  assert.deepEqual(solve(base).meta.stage_order, ['end_sprint', 'sprint_moves', 'owner_changes', 'tie_break']);
  const f = solve(base, ['--fresh']);
  assert.deepEqual(f.meta.stage_order, ['end_sprint', 'owner_changes']);
  assert.equal(f.meta.stable, false);
});

test('a stage_order from config.json keeps its order, sprint_moves goes after shortfall and tie_break last', { skip: SKIP, timeout: 600000 }, () => {
  const { base } = solvedPlan();
  const r = solve({ ...base, config: { ...base.config, stage_order: ['end_sprint', 'shortfall', 'load_of', 'peak_load', 'owner_changes'] } });
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.meta.stage_order, ['end_sprint', 'sprint_moves', 'owner_changes', 'tie_break']);
  const named = solve({ ...base, config: { ...base.config, stage_order: ['sprint_moves', 'end_sprint'] } });
  assert.equal(named.code, 0, named.stdout);
  assert.equal(named.meta.stage_order[0], 'sprint_moves');
});

test('a ticket In Progress keeps its owner and sprint, also under --fresh; started_statuses: [] turns the pin off', { skip: SKIP, timeout: 600000 }, () => {
  const p = gen({ n: 60, people: 3, density: 0.1, seed: 4, cap: 40 }), started = ['T-5', 'T-17', 'T-33'];
  for (const t of p.tickets) if (started.includes(t.key as string)) t.jira_status = 'In Progress';
  const r = solve(p, ['--fresh', '--deterministic']);
  assert.ok(r.code === 0 || r.code === 4, r.stdout);
  for (const k of started) {
    const was = p.schedule.find((s) => s.key === k) as Record<string, unknown>, now = r.schedule.find((s) => s.item === k) as Row;
    assert.deepEqual([now.owner, now.sprint], [was.owner, was.sprint], k);
  }
  assert.equal(r.meta.started_pinned, 3);
  assert.equal(solve({ ...p, config: { ...p.config, started_statuses: [] } }, ['--fresh', '--deterministic']).meta.started_pinned, 0);
});

test('started tickets are released, and the result says how many, when keeping them leaves no schedule', { skip: SKIP, timeout: 600000 }, () => {
  // C (In Progress, pinned to Ben S1) needs P, which only Ana can hold: with C fixed, P would have to be in S0, before the first sprint
  const p: Plan = {
    tickets: [{ key: 'P', sp: 5, jira_status: 'To Do', owner: 'Ana' }, { key: 'C', sp: 1, jira_status: 'In Progress', owner: 'Ben' }],
    edges: [{ consumer: 'C', producer: 'P', kind: 'plan_need', note: '' }],
    schedule: [{ version: 'current', key: 'P', owner: 'Ana', sprint: 1 }, { version: 'current', key: 'C', owner: 'Ben', sprint: 1 }],
    config: { first_sprint: 1, end_sprint: 4, caps: { Ana: 10, Ben: 3 }, min_per_sprint: {}, ignore_link_kinds: [] },
  };
  const r = solve(p, [], 10);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.meta.started_released, 1);
  assert.equal(r.meta.started_pinned, 0);
  const c = r.schedule.find((s) => s.item === 'C') as Row, pr = r.schedule.find((s) => s.item === 'P') as Row;
  assert.ok(c.sprint >= pr.sprint + (c.owner === pr.owner ? 0 : 1), JSON.stringify(r.schedule)); // the released ticket is placed by the model again, under the handoff rule
});

test('started_statuses must be a list of status names', { skip: SKIP, timeout: 300000 }, () => {
  const p = gen({ n: 5, people: 2, density: 0.2, seed: 3, cap: 10 });
  for (const bad of ['In Progress', [1], { a: 1 }]) {
    const r = solve({ ...p, config: { ...p.config, started_statuses: bad } }, [], 5);
    assert.equal(r.code, 2, r.stdout); assert.equal(r.stdout, 'MODEL_INVALID: started_statuses must be a list of status names\n'); assert.equal(r.raw, null);
  }
});

test('a plan within the target is not compressed: the end-sprint stage counts max(end, target)', { skip: SKIP, timeout: 600000 }, () => {
  // two independent tickets of one person in S1 and S3, target 5: a fresh solve moves B to S1 or S2; a stable one keeps both
  const p: Plan = {
    tickets: [{ key: 'A', sp: 3, jira_status: 'To Do', owner: 'Ana' }, { key: 'B', sp: 3, jira_status: 'To Do', owner: 'Ana' }], edges: [],
    schedule: [{ version: 'current', key: 'A', owner: 'Ana', sprint: 1 }, { version: 'current', key: 'B', owner: 'Ana', sprint: 3 }],
    config: { first_sprint: 1, end_sprint: 5, caps: { default: 5 }, min_per_sprint: {}, ignore_link_kinds: [] },
  };
  const s = solve(p, ['--deterministic'], 10), f = solve(p, ['--fresh', '--deterministic'], 10);
  assert.deepEqual(s.schedule, [{ item: 'A', owner: 'Ana', sprint: 1 }, { item: 'B', owner: 'Ana', sprint: 3 }]);
  assert.equal(s.meta.end_floor, 5); assert.equal(s.meta.end_sprint, 3);
  assert.ok((f.schedule.find((r) => r.item === 'B') as Row).sprint <= 2, JSON.stringify(f.schedule));
});

const HEAD = `
import importlib.machinery, importlib.util, json, sys, types
loader = importlib.machinery.SourceFileLoader('brain_solve', sys.argv[1]); spec = importlib.util.spec_from_loader('brain_solve', loader)
m = importlib.util.module_from_spec(spec); loader.exec_module(m)
`;
const py = (body: string): unknown => {
  const r = spawnSync('python3', ['-I', '-c', HEAD + body, SOLVE], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop() as string);
};

test('sprint_moves is the sum of the sprint distances over free tickets with a baseline, tie_break the sum of the sprint indexes (Python unit)', { skip: HAVE_PY3 ? false : 'skipped: no python3' }, () => {
  const out = py(`
pr = types.SimpleNamespace(frozen={2: (0, 9)}, base_sprint=[1, 5, 4, None], end_floor=None)
a = {0: (0, 3), 1: (0, 5), 2: (0, 9), 3: (0, 2)}   # ticket 0 moved by 2, ticket 1 kept, ticket 2 frozen, ticket 3 new (no baseline)
print(json.dumps([m.stage_value(pr, 'sprint_moves', a), m.stage_value(pr, 'tie_break', a)]))`);
  assert.deepEqual(out, [2, 10]); // |3-1| = 2 (a count would say 1); tie_break = 3 + 5 + 2 (the frozen ticket is left out)
});

test('order_stages: the default, a listed order, sprint_moves after shortfall, tie_break last, and the 2.11 order when not stable (Python unit)', { skip: HAVE_PY3 ? false : 'skipped: no python3' }, () => {
  const out = py(`
f = m.order_stages
print(json.dumps([f(None, True), f(None, False), f(['end_sprint', 'shortfall', 'load_of', 'peak_load', 'owner_changes'], True), f(['owner_changes', 'end_sprint'], True),
                  f(['owner_changes', 'end_sprint'], False), f(['load_of'], True), f(['tie_break', 'end_sprint'], True)]))`) as string[][];
  assert.deepEqual(out[0], ['end_sprint', 'shortfall', 'sprint_moves', 'owner_changes', 'load_of', 'peak_load', 'tie_break']);
  assert.deepEqual(out[1], ['end_sprint', 'shortfall', 'load_of', 'peak_load', 'owner_changes']);
  assert.deepEqual(out[2], ['end_sprint', 'shortfall', 'sprint_moves', 'load_of', 'peak_load', 'owner_changes', 'tie_break']);
  assert.deepEqual(out[3], ['owner_changes', 'end_sprint', 'sprint_moves', 'shortfall', 'load_of', 'peak_load', 'tie_break']);
  assert.deepEqual(out[4], ['owner_changes', 'end_sprint', 'shortfall', 'load_of', 'peak_load']);
  assert.deepEqual(out[5], ['sprint_moves', 'load_of', 'end_sprint', 'shortfall', 'owner_changes', 'peak_load', 'tie_break']);
  assert.deepEqual(out[6], ['tie_break', 'end_sprint', 'sprint_moves', 'shortfall', 'owner_changes', 'load_of', 'peak_load']);
});
