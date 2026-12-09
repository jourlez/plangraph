// plangraph scenario over the solver seam (ctx.solve): the command runs here with a fake solver run in place of bin/plangraph-solve-run, so every branch of
// src/commands/scenario.ts is covered on a machine with no uv and no OR-Tools (the unit job). test/scenario.test.ts drives the real launcher with a stub script
// and skips without uv. Covered: a normal run, the solver missing (exit 3), a refused plan (exit 2, with and without the --default-sp hint), INFEASIBLE with and
// without the frozen-history hint, a timeout, a result with no meta, a schedule before the first sprint, the solver arguments, and --json.
// NOT covered: a real solver (test/scenario.test.ts and the acceptance run of docs/SOLVER.md).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { genPlan } from './fixtures/gen.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { git, jl, made, run, tmp } from './helpers/cli-fixture.ts';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import type { SolveRun } from '../src/context.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

async function plan(): Promise<string> {
  const d = tmp();
  git(d, 'init', '-q'); git(d, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'init');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  const p = genPlan({ n: 4, people: 2, seed: 3, cap: 10 }), b = path.join(d, '.plangraph');
  fs.writeFileSync(path.join(b, 'tickets.jsonl'), jl(p.tickets)); fs.writeFileSync(path.join(b, 'edges.jsonl'), jl(p.edges)); fs.writeFileSync(path.join(b, 'schedule.jsonl'), jl(p.schedule));
  fs.writeFileSync(path.join(b, 'config.json'), JSON.stringify(p.config));
  adoptPlanDir(b);
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  return d;
}

type Answer = { status: number | null; stdout?: string; stderr?: string; error?: Error; meta?: object; schedule?: object[] };
/** Runs `plangraph scenario ...` in `d` with `answer(cap, args)` standing in for the solver; returns the exit code, the lines printed and the arguments each run got. */
async function scenario(d: string, argv: string[], answer: (cap: number, args: string[]) => Answer) {
  const out: string[] = [], err: string[] = [], calls: string[][] = [], data: unknown[] = [];
  const solve: SolveRun = (args) => {
    calls.push(args);
    const get = (n: string) => args[args.indexOf(n) + 1] as string;
    const cap = (JSON.parse(fs.readFileSync(get('--config'), 'utf8')) as { caps: { default: number } }).caps.default;
    const a = answer(cap, args);
    if (a.schedule) fs.writeFileSync(get('--out'), JSON.stringify(a.schedule));
    if (a.meta) fs.writeFileSync(`${get('--out')}.meta.json`, JSON.stringify(a.meta));
    return { status: a.status, stdout: a.stdout ?? '', stderr: a.stderr ?? '', ...(a.error ? { error: a.error } : {}) };
  };
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')), data: (x: unknown) => data.push(x) };
  const prev = process.cwd();
  process.chdir(d);
  try {
    const code = await main(argv, { io, env: { PATH: process.env.PATH, HOME: process.env.HOME, PLANGRAPH_DIR: '', LC_ALL: 'C', TZ: 'UTC', SOURCE_DATE_EPOCH: '1795305600' }, cwd: d, makeContext: (o: never) => makeContext({ ...(o as object), solve }) } as never);
    return { code, text: out.join('\n'), err: err.join('\n'), calls, data };
  } finally { process.chdir(prev); }
}
const feasible = (cap: number): Answer => ({ status: 0, meta: { status: 'FEASIBLE', proved: false, verified: true, end_sprint: 50 - cap, end_sprint_proved: false, owner_changes: 2, wall_s: 1.5, target_met: true, explanation: null }, schedule: [{ item: 'T-1', owner: 'Ana', sprint: 1 }, { item: 'T-2', owner: 'Ana', sprint: 2 }] });

test('scenario seam: one row per capacity, the solver arguments, the solver files line and --json', async () => {
  const d = await plan();
  const r = await scenario(d, ['scenario', '--caps', '40,60', '--end', '30', '--time', '5', '--seed', '7', '--default-sp', 'epic-median', '--json'], (cap) => feasible(cap));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls.length, 2);
  for (const c of r.calls) {
    assert.ok(c.includes('--end') && c.includes('30') && c.includes('--default-sp') && c.includes('epic-median'), c.join(' '));
    assert.equal(c[c.indexOf('--seed') + 1], '7');
    assert.equal(c[c.indexOf('--time') + 1], '5');
  }
  const env = JSON.parse(r.text) as { cmd: string; ok: boolean; data: { rows: unknown[] } };
  assert.deepEqual([env.cmd, env.ok, env.data.rows.length], ['scenario', true, 2]);
  const plain = await scenario(d, ['scenario', '--caps', '40'], (cap) => feasible(cap));
  assert.equal(plain.code, 0);
  assert.match(plain.text, /solver files: \.plangraph\/cache\/scenario\//);
});

test('scenario seam: a missing solver (status 3, or a launcher that cannot start) is exit 3 with one line', async () => {
  const d = await plan();
  const a = await scenario(d, ['scenario', '--caps', '40'], () => ({ status: 3, stderr: 'plangraph-solve: OR-Tools is not installed.' }));
  assert.equal(a.code, 3);
  assert.match(a.err, /scenario: the solver is not available: plangraph-solve: OR-Tools is not installed\. \(see docs\/SOLVER\.md\)/);
  const b = await scenario(d, ['scenario', '--caps', '40'], () => ({ status: null, error: new Error('spawn ENOENT') }));
  assert.equal(b.code, 3);
  assert.match(b.err, /spawn ENOENT/);
});

test('scenario seam: a refused plan is exit 2, with the --default-sp hint only when the solver asks for sizes', async () => {
  const d = await plan();
  const a = await scenario(d, ['scenario', '--caps', '40'], () => ({ status: 2, stdout: 'ticket T-9 needs an sp' }));
  assert.equal(a.code, 2);
  assert.match(a.err, /the solver refused the plan: ticket T-9 needs an sp \(pass --default-sp epic-median or --default-sp N\)/);
  const b = await scenario(d, ['scenario', '--caps', '40'], () => ({ status: 2, stderr: 'bad model' }));
  assert.equal(b.code, 2);
  assert.match(b.err, /the solver refused the plan: bad model$/m);
  assert.doesNotMatch(b.err, /--default-sp/);
});

test('scenario seam: INFEASIBLE names the frozen-history hint, and --first-sprint drops it', async () => {
  const d = await plan();
  const infeasible = (): Answer => ({ status: 1, stdout: 'INFEASIBLE', meta: { status: 'INFEASIBLE', proved: true, explanation: { n_links: 1, end: 9, links: ['T-2>T-1'] } } });
  const a = await scenario(d, ['scenario', '--caps', '40'], infeasible);
  assert.equal(a.code, 1);
  assert.match(a.text, /frozen history may be the cause: try --first-sprint \d+/);
  const b = await scenario(d, ['scenario', '--caps', '40', '--first-sprint', '1'], infeasible);
  assert.equal(b.code, 1);
  assert.doesNotMatch(b.text, /frozen history may be the cause/);
});

test('scenario seam: a timeout and a result with no meta each leave a note, and a schedule before the first sprint is reported', async () => {
  const d = await plan();
  const a = await scenario(d, ['scenario', '--caps', '40'], () => ({ status: null }));
  assert.match(a.text, /the solver did not finish within its time limit/);
  const b = await scenario(d, ['scenario', '--caps', '40'], () => ({ status: 5, stdout: 'solver crashed' }));
  assert.match(b.text, /solver crashed/);
  const early = await scenario(d, ['scenario', '--caps', '40'], (cap) => ({ ...feasible(cap), schedule: [{ item: 'T-1', owner: 'Ana', sprint: 0 }, { item: 'T-2', owner: 'Ana', sprint: 2 }] }));
  assert.equal(early.code, 0);
  assert.match(early.text, /before the plan first sprint|before the first sprint|sprint before/i);
  const c = await scenario(d, ['scenario', '--caps', '40', '--first-sprint', '3'], (cap) => feasible(cap));
  assert.equal(c.code, 0);
  const cfg = JSON.parse(fs.readFileSync(path.join(d, '.plangraph', 'cache', 'scenario', fs.readdirSync(path.join(d, '.plangraph', 'cache', 'scenario')).sort().at(-1) as string, 'cap-40.json'), 'utf8')) as { first_sprint: number };
  assert.equal(cfg.first_sprint, 3);
});
