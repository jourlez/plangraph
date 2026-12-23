// handoff_delay everywhere it used to be a literal 1 (Task 19 of the 2026-12-09 launch audit): the solver's constructions and repair hint, its per-link
// boolean, its input hash, the list-scheduling heuristic, `try --find` against `try`, and the JSON value 2.0 and a bad value in `check`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildModel } from '../lib/model.ts';
import { whatif, findSlots } from '../lib/whatif.ts';
import { listSchedule } from '../lib/heuristic.ts';
import { handoffDelayProblem } from '../lib/handoff.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { seedKey } from './helpers/git-key.ts';

const ROOT = path.join(import.meta.dirname, '..');
const RUN = path.join(ROOT, 'bin', 'plangraph-solve-run'), BRAIN = path.join(ROOT, 'bin', 'plangraph');
const has = (cmd: string, args: string[]) => { try { return spawnSync(cmd, args, { stdio: 'ignore', timeout: 120000 }).status === 0; } catch { return false; } };
const SKIP = has('uv', ['--version']) || has('python3', ['-c', 'import ortools']) ? false : 'skipped: neither uv nor a python3 with ortools is available, solver tests cannot run';
if (SKIP) console.log(SKIP);
const tmpRoot = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'plangraph-hd19-')), made: string[] = [tmpRoot];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
spawnSync('git', ['init', '-q'], { cwd: tmpRoot });
let counter = 0;
before(() => { if (!SKIP) { const w = spawnSync(RUN, ['--help'], { encoding: 'utf8', timeout: 600000 }); if (w.status !== 0) throw new Error(`solver warm-up failed: ${String(w.stderr).slice(0, 300)}`); } }, { timeout: 630000 });

const wjl = (f: string, rows: readonly unknown[]) => fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
const tk = (key: string, owner: string, sp = 1) => ({ key, summary: key, epic: 'E', sp, jira_status: 'To Do', owner: owner, verdict: 'READY' });
/** Three tickets of three owners in a chain C needs B needs A, all in S1 (a plan that breaks any handoff above 0). `configText` is the raw config.json. */
function solveChain(configText: string, args: string[] = []) {
  const dir = path.join(tmpRoot, `p${counter++}`); fs.mkdirSync(dir, { recursive: true });
  wjl(path.join(dir, 'tickets.jsonl'), [tk('A', 'Ana'), tk('B', 'Ben'), tk('C', 'Cleo')]);
  wjl(path.join(dir, 'edges.jsonl'), [{ consumer: 'B', producer: 'A', kind: 'plan_need', note: '' }, { consumer: 'C', producer: 'B', kind: 'plan_need', note: '' }]);
  wjl(path.join(dir, 'schedule.jsonl'), ['A', 'B', 'C'].map((k, i) => ({ version: 'current', key: k, owner: ['Ana', 'Ben', 'Cleo'][i], sprint: 1 })));
  fs.writeFileSync(path.join(dir, 'config.json'), configText);
  const out = path.join(dir, 'out.json');
  const r = spawnSync(RUN, ['--jsonl-dir', dir, '--out', out, '--time', '20', '--fresh', '--deterministic', ...args], { encoding: 'utf8', timeout: 300000, cwd: tmpRoot });
  const meta = JSON.parse(fs.readFileSync(`${out}.meta.json`, 'utf8')) as Record<string, unknown>;
  return { code: r.status, stdout: r.stdout, schedule: JSON.parse(fs.readFileSync(out, 'utf8')) as Array<{ item: string; sprint: number }>, meta };
}
const config = (extra: string) => `{"first_sprint": 1, "end_sprint": 6, "caps": {"default": 10}, "min_per_sprint": {}, "ignore_link_kinds": []${extra}}`;

const HEAD = `
import importlib.machinery, importlib.util, json, sys, types
loader = importlib.machinery.SourceFileLoader('brain_solve', sys.argv[1]); spec = importlib.util.spec_from_loader('brain_solve', loader)
m = importlib.util.module_from_spec(spec); loader.exec_module(m)
`;
const py = (body: string): unknown => {
  const r = spawnSync('python3', ['-I', '-c', HEAD + body, path.join(ROOT, 'bin', 'plangraph-solve')], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop() as string);
};

test('the constructions pass the verifier at every handoff_delay (Python unit): a literal +1 broke delays 0, 2 and 3', { skip: has('python3', ['--version']) ? false : 'skipped: no python3' }, () => {
  const out = py(`
a = types.SimpleNamespace(baseline='current', freeze=None, freeze_file=None, repair=None, end=None, balance=False, default_sp=None, fresh=True)
tickets = [{'key': k, 'sp': 1, 'jira_status': 'To Do', 'owner': o} for k, o in (('A', 'Ana'), ('B', 'Ben'), ('C', 'Cleo'))]
edges = [('B', 'A', 'plan_need'), ('C', 'B', 'plan_need')]
sched = {'current': {'A': ('Ana', 1), 'B': ('Ben', 1), 'C': ('Cleo', 1)}}
res = {}
for hd in (0, 1, 2, 3):
    pr = m.prepare(a, tickets, edges, sched, {'first_sprint': 1, 'end_sprint': 8, 'caps': {'default': 10}, 'handoff_delay': hd})
    g = m.construct(pr)
    res[hd] = [m.verify(pr, m.names(pr, g)), m.verify(pr, m.names(pr, m.construct_free(pr))), max(s for _, s in g.values())]
print(json.dumps(res))`);
  // construct keeps the three owners, so the chain needs S1, S1+d, S1+2d
  assert.deepEqual(out, { 0: [[], [], 1], 1: [[], [], 3], 2: [[], [], 5], 3: [[], [], 7] });
});

test('handoff_delay 0: the three owners share sprint 1; the model has no per-link boolean to decide it', { skip: SKIP, timeout: 300000 }, () => {
  const r = solveChain(config(', "handoff_delay": 0'));
  assert.equal(r.code, 0, r.stdout); assert.equal(r.meta.end_sprint, 1);
  assert.equal(r.meta.link_booleans, 0, 'one boolean per link only when the delay can matter');
  assert.equal(solveChain(config('')).meta.link_booleans, 2, 'the default delay keeps one per link (the chain has two)');
});

test('input_hash covers handoff_delay: 0, 1 and 2 differ, an explicit 1 equals the default', { skip: SKIP, timeout: 600000 }, () => {
  const h = (extra: string) => solveChain(config(extra)).meta.input_hash;
  const d0 = h(', "handoff_delay": 0'), d1 = h(', "handoff_delay": 1'), d2 = h(', "handoff_delay": 2'), none = h('');
  assert.equal(new Set([d0, d1, d2]).size, 3);
  assert.equal(d1, none);
});

test('handoff_delay 2.0 in config.json is 2 in the solver, as it is in JavaScript', { skip: SKIP, timeout: 300000 }, () => {
  assert.equal(solveChain(config(', "handoff_delay": 2.0')).meta.handoff_delay, 2);
  for (const bad of ['"2"', '2.5', '4', 'true', 'null']) assert.equal(solveChain(config(`, "handoff_delay": ${bad}`)).meta.handoff_delay, 1, bad);
});

test('listSchedule: the handoff option sets the owner hop (default 1); a three-owner chain at 0 has lowerBound 1 and ends in sprint 1', () => {
  const items = [{ key: 'A', owner: 'Ana', sp: 1, deps: [] }, { key: 'B', owner: 'Ben', sp: 1, deps: ['A'] }, { key: 'C', owner: 'Cleo', sp: 1, deps: ['B'] }];
  const d = listSchedule(items, { cap: 10 }), z = listSchedule(items, { cap: 10, handoff: 0 }), two = listSchedule(items, { cap: 10, handoff: 2 });
  assert.deepEqual([d.lowerBound, d.end], [3, 3]);
  assert.deepEqual([z.lowerBound, z.end], [1, 1]);
  assert.deepEqual([two.lowerBound, two.end], [5, 5]);
});

test('try KEY --find and try KEY --sprint N --owner P print the same load for the same slot (the load after the move)', () => {
  const m = buildModel({
    tickets: [{ key: 'A', sp: 2 }, { key: 'B', sp: 3 }, { key: 'C', sp: 3 }], edges: [],
    schedule: [{ key: 'A', owner: 'Ana', sprint: 1 }, { key: 'B', owner: 'Ana', sprint: 2 }, { key: 'C', owner: 'Ben', sprint: 2 }], config: { first_sprint: 1, end_sprint: 6, caps: { default: 10 } },
  });
  const slot = findSlots(m, 'A', { allowOwnerChange: true }).slots.find((s) => s.owner === 'Ben' && s.sprint === 2);
  assert.ok(slot);
  const w = whatif(m, { key: 'A', to: 'Ben', sprint: 2 }, { noSuggest: true });
  assert.equal((w.load.Ben as Record<number, { before: number; after: number }>)[2]?.after, 5);
  assert.equal(slot.load, 5);
  assert.equal(slot.loadBefore, 3);
});

test('handoffDelayProblem: null for a valid or absent value, one sentence naming the value for any other', () => {
  for (const ok of [undefined, 0, 1, 2, 3]) assert.equal(handoffDelayProblem({ handoff_delay: ok }), null, String(ok));
  assert.equal(handoffDelayProblem({ handoff_delay: '2' }), 'handoff_delay "2" is not a whole number from 0 to 3; the default 1 is used');
  assert.equal(handoffDelayProblem({ handoff_delay: 2.5 }), 'handoff_delay 2.5 is not a whole number from 0 to 3; the default 1 is used');
  assert.equal(handoffDelayProblem({ handoff_delay: 4 }), 'handoff_delay 4 is not a whole number from 0 to 3; the default 1 is used');
  assert.equal(handoffDelayProblem({ handoff_delay: null }), 'handoff_delay null is not a whole number from 0 to 3; the default 1 is used');
  assert.ok((handoffDelayProblem({ handoff_delay: 'x'.repeat(500) }) as string).length < 140);
});

// ---------------------------------------------------------------------------------------------------------------- check
const DATA = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-hd19-data-'))); made.push(DATA); seedKey(DATA);
function world(rawExtra: string) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-hd19-'))); made.push(base);
  for (const d of ['home', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo');
  const env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: DATA, PLANGRAPH_CONFIG_DIR: DATA, LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 180000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  const B = path.join(repo, '.plangraph'); fs.mkdirSync(B);
  fs.writeFileSync(path.join(B, 'config.json'), `{"caps": {"default": 50}${rawExtra}}`);
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), [tk('A-1', 'Ana'), tk('A-2', 'Ben')].map((t) => JSON.stringify(t)).join('\n') + '\n');
  fs.writeFileSync(path.join(B, 'edges.jsonl'), JSON.stringify({ consumer: 'A-2', producer: 'A-1', kind: 'plan_need', note: '' }) + '\n');
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), [{ version: 'current', key: 'A-1', owner: 'Ana', sprint: 1 }, { version: 'current', key: 'A-2', owner: 'Ben', sprint: 2 }].map((r) => JSON.stringify(r)).join('\n') + '\n');
  adoptPlanDir(B);
  assert.equal(run('maintain', 'build').status, 0);
  return run;
}

test('check says once that a bad handoff_delay reads as the default, and a good one or none is silent', () => {
  const bad = world(', "handoff_delay": "2"')('check');
  assert.equal(bad.status, 0, bad.stdout);
  assert.equal(bad.stdout.split('\n').filter((l) => l.startsWith('warning: CONFIG')).length, 1);
  assert.match(bad.stdout, /^warning: CONFIG handoff_delay "2" is not a whole number from 0 to 3; the default 1 is used$/m);
  for (const ok of ['', ', "handoff_delay": 1', ', "handoff_delay": 2.0']) assert.doesNotMatch(world(ok)('check').stdout, /warning: CONFIG/, ok);
});

test('a lag on a link that a longer path implies still binds: the reduction keeps it, and the solve passes its own verifier', { skip: SKIP, timeout: 300000 }, () => {
  const dir = path.join(tmpRoot, `p${counter++}`); fs.mkdirSync(dir, { recursive: true });
  wjl(path.join(dir, 'tickets.jsonl'), ['A', 'M', 'C'].map((k) => tk(k, 'Ana')));
  wjl(path.join(dir, 'edges.jsonl'), [{ consumer: 'M', producer: 'A', kind: 'plan_need', note: '' }, { consumer: 'C', producer: 'M', kind: 'plan_need', note: '' }, { consumer: 'C', producer: 'A', kind: 'plan_need', note: '', lag: 1 }]);
  wjl(path.join(dir, 'schedule.jsonl'), ['A', 'M', 'C'].map((k) => ({ version: 'current', key: k, owner: 'Ana', sprint: 1 })));
  fs.writeFileSync(path.join(dir, 'config.json'), config(''));
  const out = path.join(dir, 'out.json');
  const r = spawnSync(RUN, ['--jsonl-dir', dir, '--out', out, '--time', '20', '--fresh', '--deterministic'], { encoding: 'utf8', timeout: 300000, cwd: tmpRoot });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const at = new Map((JSON.parse(fs.readFileSync(out, 'utf8')) as Array<{ item: string; sprint: number }>).map((x) => [x.item, x.sprint]));
  assert.ok((at.get('C') as number) >= (at.get('A') as number) + 1, JSON.stringify([...at]));
});

test('a due date binds: the task and what it needs are placed by the sprint that holds the day, whatever else wants that sprint', { skip: SKIP, timeout: 300000 }, () => {
  const dir = path.join(tmpRoot, `p${counter++}`); fs.mkdirSync(dir, { recursive: true });
  wjl(path.join(dir, 'tickets.jsonl'), [tk('A', 'Ana', 10), tk('B', 'Ana', 10), { ...tk('Z', 'Ana', 10), due: '2026-01-09' }]);
  wjl(path.join(dir, 'edges.jsonl'), []);
  wjl(path.join(dir, 'sprints.jsonl'), [{ n: 1, start: '2026-01-05', end: '2026-01-16' }]);
  wjl(path.join(dir, 'schedule.jsonl'), ['A', 'B', 'Z'].map((k, i) => ({ version: 'current', key: k, owner: 'Ana', sprint: i + 1 })));
  fs.writeFileSync(path.join(dir, 'config.json'), config(''));
  const out = path.join(dir, 'out.json');
  const r = spawnSync(RUN, ['--jsonl-dir', dir, '--out', out, '--time', '20', '--deterministic'], { encoding: 'utf8', timeout: 300000, cwd: tmpRoot });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal((JSON.parse(fs.readFileSync(out, 'utf8')) as Array<{ item: string; sprint: number }>).find((x) => x.item === 'Z')?.sprint, 1);
});
