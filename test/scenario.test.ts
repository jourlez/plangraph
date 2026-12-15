// plangraph scenario: the pure helpers (parseCaps, rowFromMeta, renderTable) and the command over a tiny generated plan.
// The solver is replaced the way test/solver.test.ts replaces it for its mutation check: PLANGRAPH_SOLVE_SCRIPT points the real launcher
// bin/plangraph-solve-run at a stub script that reads the per-capacity config the command wrote and answers from STUB_MODE. The stub tests skip only
// when neither uv nor a python3 with ortools exists (as the solver tests). Covered: the capacity list rules, the row for FEASIBLE, INFEASIBLE, a missed
// target, a sprint before the first sprint and provisional sizes, the aligned table, exit codes 0, 1, 2 and 3, the config copy per capacity inside the
// repository, the solver arguments, and that config.json and every plan file stay byte for byte as they were.
// NOT covered: a real OR-Tools run (the acceptance run of docs/SOLVER.md does that) and --json output.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { genPlan } from './fixtures/gen.ts';
import { adoptPlanDir, readTree } from './helpers/plan-dir.ts';
import { git, jl, made, run, tmp } from './helpers/cli-fixture.ts';
import { parseCaps, parseScales, renderTable, rowFromMeta } from '../lib/scenario.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const has = (cmd: string, args: string[]) => { try { return spawnSync(cmd, args, { stdio: 'ignore', timeout: 120000 }).status === 0; } catch { return false; } };
const SKIP = has('uv', ['--version']) || has('python3', ['-c', 'import ortools']) ? false : 'skipped: neither uv nor a python3 with ortools is available, the stub solver cannot run';
if (SKIP) console.log(SKIP);

// ---------------------------------------------------------------------------------------------------------------- pure helpers
test('rowFromMeta reads the solver total_sp written as a numeric string', () => {
  assert.match(rowFromMeta(80, { status: 'FEASIBLE', estimated_sp: { total_sp: '1320' } }, 0).note, /sizes are provisional/);
  assert.equal(rowFromMeta(80, { status: 'FEASIBLE', estimated_sp: { total_sp: 'x' } }, 0).note, '');
});

test('parseCaps: a comma list with spaces gives the numbers in order', () => {
  assert.deepEqual(parseCaps('40, 60,100'), [40, 60, 100]);
  assert.deepEqual(parseCaps('12.5'), [12.5]);
});

test('parseCaps: empty, zero, negative, non-numeric, more than 12 values and duplicates are refused with a usage text', () => {
  for (const bad of ['', '  ', '40,', ',40', '0', '40,0', '-5', 'abc', '40,x', '1e3', '40,40', '40,40.0']) assert.throws(() => parseCaps(bad), /--caps/, `"${bad}"`);
  assert.deepEqual(parseCaps(Array.from({ length: 12 }, (_, i) => String(i + 1)).join(',')).length, 12);
  assert.throws(() => parseCaps(Array.from({ length: 13 }, (_, i) => String(i + 1)).join(',')), /at most 12/);
});

test('rowFromMeta: a FEASIBLE meta gives its figures and an empty note', () => {
  const r = rowFromMeta(60, { status: 'FEASIBLE', verified: true, end_sprint: 28, end_sprint_proved: false, owner_changes: 7, wall_s: 120.04 }, 0);
  assert.deepEqual(r, { cap: 60, status: 'FEASIBLE', endSprint: 28, endProved: false, ownerChanges: 7, wallS: 120.04, verified: true, placedBeforeFirst: 0, estimatedSp: 0, movedSprint: null, note: '' });
  assert.equal(rowFromMeta('x0.8', { status: 'FEASIBLE', moved_sprint: 12 }, 0).movedSprint, 12);
});

test('rowFromMeta: INFEASIBLE (exit 1) carries the solver explanation on one line of at most 160 characters', () => {
  const links = Array.from({ length: 30 }, (_, i) => `TICKET-${1000 + i}>TICKET-${2000 + i}`);
  const r = rowFromMeta(40, { status: 'INFEASIBLE', proved: true, explanation: { n_links: 30, end: 9, links, note: 'x\ny' } }, 1);
  assert.equal(r.status, 'INFEASIBLE');
  assert.equal(r.verified, false);
  assert.equal(r.endSprint, null);
  assert.ok(r.note.length > 0 && r.note.length <= 160, r.note);
  assert.ok(!r.note.includes('\n'));
  assert.match(r.note, /^30 links cannot hold/);
  assert.equal(rowFromMeta(40, { status: 'INFEASIBLE', explanation: { note: 'a\nb' } }, 1).note, 'a b');
  assert.equal(rowFromMeta(40, { status: 'INFEASIBLE', explanation: null }, 1).note, 'no schedule exists at this capacity');
});

test('rowFromMeta: exit 4 (target end sprint missed) keeps the schedule figures and says so', () => {
  const r = rowFromMeta(100, { status: 'FEASIBLE', verified: true, end_sprint: 19, target_met: false, owner_changes: 3 }, 4);
  assert.equal(r.endSprint, 19);
  assert.equal(r.verified, true);
  assert.equal(r.note, 'target end sprint missed');
});

test('rowFromMeta: a sprint before the first sprint and provisional sizes add their notes, in that order', () => {
  const r = rowFromMeta(80, { status: 'FEASIBLE', verified: true, end_sprint: 12, placed_before_first: 3, estimated_sp: { mode: 'epic-median', tickets: 264, total_sp: 900 } }, 0);
  assert.equal(r.placedBeforeFirst, 3);
  assert.equal(r.estimatedSp, 900);
  assert.equal(r.note, 'uses a sprint before the first sprint; sizes are provisional');
  assert.equal(rowFromMeta(80, { status: 'FEASIBLE', placed_before_first: 0, estimated_sp: { total_sp: 0 } }, 0).note, '');
});

test('rowFromMeta: no meta file (unknown, verifier rejection) still gives a row', () => {
  const r = rowFromMeta(40, {}, 5);
  assert.equal(r.status, 'NO_RESULT');
  assert.equal(r.verified, false);
  assert.match(r.note, /time budget/);
  assert.match(rowFromMeta(40, {}, 6).note, /verifier/);
});

test('renderTable: a header row, columns aligned, no trailing space', () => {
  const rows = [
    rowFromMeta(40, { status: 'FEASIBLE', verified: true, end_sprint: 41, owner_changes: 12, wall_s: 120.1 }, 0),
    rowFromMeta(100, { status: 'INFEASIBLE', explanation: { note: 'frozen load above the cap' } }, 1),
  ];
  const lines = renderTable(rows);
  assert.equal(lines.length, 3);
  assert.match(lines[0] as string, /^cap\s+status\s+end\s+proved\s+owner changes\s+moved\s+wall s\s+verified\s+note$/);
  assert.match(renderTable(rows, 'scenario')[0] as string, /^scenario\s+status\s+end\s/);
  const col = (l: string, word: string) => l.indexOf(word);
  assert.equal(col(lines[1] as string, 'FEASIBLE'), col(lines[0] as string, 'status'));
  assert.equal(col(lines[2] as string, 'INFEASIBLE'), col(lines[0] as string, 'status'));
  assert.equal(col(lines[1] as string, '41'), col(lines[0] as string, 'end'));
  assert.ok(lines.every((l) => l === l.trimEnd()));
  assert.match(lines[2] as string, /frozen load above the cap$/);
  assert.equal(renderTable([]).length, 1);
});

// ---------------------------------------------------------------------------------------------------------------- the command
/** The stub solver (stdlib Python): reads the config the command wrote, logs its arguments next to --out, and answers from STUB_MODE. */
const STUB = `
import json, os, sys
a = sys.argv[1:]
def opt(n): return a[a.index(n) + 1] if n in a else None
out, cfgp = opt('--out'), opt('--config')
mode = os.environ.get('STUB_MODE', 'ok')
cfg = json.load(open(cfgp))
cap = cfg['caps']['default']
with open(os.path.join(os.path.dirname(out), 'args-%s.json' % cap), 'w') as f: json.dump({'args': a, 'config': cfg}, f)
if mode == 'nosolver':
    print('plangraph-solve: OR-Tools is not installed.', file=sys.stderr); sys.exit(3)
meta = {'status': 'FEASIBLE', 'proved': False, 'verified': True, 'end_sprint': 50 - int(cap), 'end_sprint_proved': False, 'owner_changes': 2, 'wall_s': 1.5, 'target_met': True, 'explanation': None}
if '--default-sp' in a: meta['estimated_sp'] = {'mode': opt('--default-sp'), 'tickets': 4, 'keys': [], 'total_sp': 12}
code = 0
if mode == 'infeasible' and cap < 50:
    meta = {'status': 'INFEASIBLE', 'proved': True, 'explanation': {'n_links': 1, 'end': 9, 'links': ['T-2>T-1']}}
    json.dump(meta, open(out + '.meta.json', 'w')); print('INFEASIBLE'); sys.exit(1)
sprint = 0 if mode == 'early' else 1
json.dump([{'item': 'T-1', 'owner': 'Ana', 'sprint': sprint}, {'item': 'T-2', 'owner': 'Ana', 'sprint': 2}], open(out, 'w'))
json.dump(meta, open(out + '.meta.json', 'w'))
print('FEASIBLE'); sys.exit(code)
`;
const stubFile = (() => { const f = path.join(tmp(), 'stub-solve.py'); fs.writeFileSync(f, STUB); return f; })();

/** A git repository with an initialised, built plan of 4 tickets (genPlan); `sized: false` drops every sp. */
async function plan(sized = true): Promise<string> {
  const d = tmp();
  git(d, 'init', '-q'); git(d, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'init');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  const p = genPlan({ n: 4, people: 2, seed: 3, cap: 10 }), b = path.join(d, '.plangraph');
  const tickets = sized ? p.tickets : p.tickets.map(({ sp: _sp, ...t }) => t);
  fs.writeFileSync(path.join(b, 'tickets.jsonl'), jl(tickets)); fs.writeFileSync(path.join(b, 'edges.jsonl'), jl(p.edges)); fs.writeFileSync(path.join(b, 'schedule.jsonl'), jl(p.schedule));
  fs.writeFileSync(path.join(b, 'config.json'), JSON.stringify(p.config));
  adoptPlanDir(b);
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  return d;
}
const stub = (mode: string): Record<string, string> => ({ PLANGRAPH_SOLVE_SCRIPT: stubFile, STUB_MODE: mode, HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '' }); // the launcher needs the real home for its uv and Python, and TMPDIR for the uv cache when the home cache cannot be written (a sandbox)
/** Every file of the graph directory except the scenario cache, by name and bytes. */
const planBytes = (d: string): Record<string, string> => Object.fromEntries(Object.entries(readTree(path.join(d, '.plangraph'))).filter(([k]) => !k.startsWith('cache/scenario/')));
/** The command's output as lines: the shell hands the collected text over as one string. */
const lines = (r: { out: string[] }): string[] => r.out.join('\n').split('\n');
const runDirs = (d: string): string[] => { const p = path.join(d, '.plangraph', 'cache', 'scenario'); return fs.existsSync(p) ? fs.readdirSync(p) : []; };

test('scenario: --caps is required and a bad list is a usage error (exit 2), and nothing is written', async () => {
  const d = await plan();
  for (const argv of [['scenario'], ['scenario', '--caps', ''], ['scenario', '--caps', '0'], ['scenario', '--caps', '40,40'], ['scenario', '--caps', 'a'], ['scenario', '--caps', '40', '--default-sp', 'big'], ['scenario', '--caps', '40', '--time', '99999']]) {
    const r = await run(d, argv);
    assert.equal(r.code, 2, argv.join(' '));
  }
  assert.deepEqual(runDirs(d), []);
});

test('scenario: tickets without sp exit 2 with the --default-sp hint, no stack trace, nothing written', async () => {
  const d = await plan(false), before = planBytes(d);
  const r = await run(d, ['scenario', '--caps', '40,60']);
  assert.equal(r.code, 2);
  const text = [...r.out, ...r.err].join('\n');
  assert.match(text, /--default-sp epic-median/);
  assert.match(text, /no sp/);
  assert.ok(!/\bat .*\.ts:\d+/.test(text), 'no stack trace');
  assert.deepEqual(runDirs(d), []);
  assert.deepEqual(planBytes(d), before);
});

test('scenario: one row per capacity in the order given, exit 0, a config copy per capacity inside the repository, the plan untouched', { skip: SKIP, timeout: 600000 }, async () => {
  const d = await plan(), before = planBytes(d), cfgBefore = fs.readFileSync(path.join(d, '.plangraph', 'config.json'));
  const r = await run(d, ['scenario', '--caps', '40, 20', '--time', '30', '--seed', '7', '--end', '12'], stub('ok'));
  assert.equal(r.code, 0, r.err.join('\n') + r.out.join('\n'));
  assert.match(lines(r)[0] as string, /^cap\s+status\s+end\s+proved\s+owner changes\s+moved\s+wall s\s+verified\s+note$/);
  assert.match(lines(r)[1] as string, /^40\s+FEASIBLE\s+10\s+no\s+2\s+-\s+1\.5\s+yes$/);
  assert.match(lines(r)[2] as string, /^20\s+FEASIBLE\s+30\s+no\s+2\s+-\s+1\.5\s+yes$/);
  assert.ok(lines(r).some((l) => /^solver files: \.plangraph\/cache\/scenario\/\d{8}T\d{6}Z-s7/.test(l)), r.out.join('\n'));
  const [id] = runDirs(d);
  assert.equal(runDirs(d).length, 1);
  const dir = path.join(d, '.plangraph', 'cache', 'scenario', id as string);
  for (const cap of [40, 20]) {
    const logged = JSON.parse(fs.readFileSync(path.join(dir, `args-${cap}.json`), 'utf8')) as { args: string[]; config: { caps: Record<string, number>; first_sprint: number } };
    assert.deepEqual(logged.config.caps, { default: cap });
    const cfgPath = logged.args[logged.args.indexOf('--config') + 1] as string;
    assert.equal(cfgPath, path.join(dir, `cap-${cap}.json`));
    assert.ok(fs.realpathSync.native(cfgPath).startsWith(fs.realpathSync.native(d) + path.sep), 'the config copy lives inside the repository');
    for (const [flag, val] of [['--time', '30'], ['--workers', '8'], ['--seed', '7'], ['--end', '12']] as const) assert.equal(logged.args[logged.args.indexOf(flag) + 1], val, flag);
    assert.ok(!logged.args.includes('--default-sp'));
    assert.equal(logged.config.first_sprint, 1);
  }
  assert.deepEqual(fs.readFileSync(path.join(d, '.plangraph', 'config.json')), cfgBefore, 'config.json bytes are identical');
  assert.deepEqual(planBytes(d), before, 'no plan file changed');
});

test('scenario: INFEASIBLE exits 1, names the solver explanation and the frozen-history hint, and --first-sprint drops the hint', { skip: SKIP, timeout: 600000 }, async () => {
  const d = await plan();
  const r = await run(d, ['scenario', '--caps', '20,60', '--time', '30'], stub('infeasible'));
  assert.equal(r.code, 1);
  assert.match(lines(r)[1] as string, /^20\s+INFEASIBLE\s+-\s+no\s+-\s+-\s+-\s+no\s+1 link cannot hold with end sprint 9: T-2>T-1; frozen history may be the cause: try --first-sprint 0$/);
  assert.match(lines(r)[2] as string, /^60\s+FEASIBLE\s/);
  const again = await run(d, ['scenario', '--caps', '20', '--time', '30', '--first-sprint', '0'], stub('infeasible'));
  assert.equal(again.code, 1);
  assert.ok(!again.out.join('\n').includes('frozen history may be the cause'));
  assert.equal(runDirs(d).length, 2, 'each run has its own directory');
});

test('scenario: a schedule that uses a sprint before the plan first sprint says so, and --first-sprint reaches the config copy', { skip: SKIP, timeout: 600000 }, async () => {
  const d = await plan();
  const r = await run(d, ['scenario', '--caps', '60', '--time', '30', '--first-sprint', '0'], stub('early'));
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(lines(r)[1] as string, /uses a sprint before the first sprint$/);
  const dir = path.join(d, '.plangraph', 'cache', 'scenario', runDirs(d)[0] as string);
  assert.equal((JSON.parse(fs.readFileSync(path.join(dir, 'args-60.json'), 'utf8')) as { config: { first_sprint: number } }).config.first_sprint, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, '.plangraph', 'config.json'), 'utf8')).first_sprint, 1);
});

test('scenario: --default-sp sizes the plan for the run only, passes through, and marks the rows provisional', { skip: SKIP, timeout: 600000 }, async () => {
  const d = await plan(false), before = planBytes(d);
  const r = await run(d, ['scenario', '--caps', '60', '--time', '30', '--default-sp', 'epic-median'], stub('ok'));
  assert.equal(r.code, 0, r.err.join('\n') + r.out.join('\n'));
  assert.match(lines(r)[1] as string, /sizes are provisional$/);
  const dir = path.join(d, '.plangraph', 'cache', 'scenario', runDirs(d)[0] as string);
  const logged = JSON.parse(fs.readFileSync(path.join(dir, 'args-60.json'), 'utf8')) as { args: string[] };
  assert.equal(logged.args[logged.args.indexOf('--default-sp') + 1], 'epic-median');
  assert.deepEqual(planBytes(d), before);
});

test('scenario: a missing solver (the solver exits 3) is exit 3 with one line, and the plan is untouched', { skip: SKIP, timeout: 600000 }, async () => {
  const d = await plan(), before = planBytes(d);
  const r = await run(d, ['scenario', '--caps', '40,60', '--time', '30'], stub('nosolver'));
  assert.equal(r.code, 3);
  assert.equal(r.err.filter((l) => /solver is not available/.test(l)).length, 1);
  assert.deepEqual(planBytes(d), before);
});

test('scenario is listed by explain with its options and as a command that writes files, not plan data', async () => {
  const d = await plan();
  const r = await run(d, ['explain', 'scenario']);
  assert.equal(r.code, 0);
  const text = r.out.join('\n');
  for (const opt of ['--caps', '--end', '--time', '--default-sp', '--first-sprint', '--seed']) assert.ok(text.includes(opt), opt);
  assert.match(text, /writes: file/);
});

test('scenario: the infeasible note keeps the frozen-consumer cause even when the link ids are long', () => {
  const long = 'sp:2026-10-18-experiencia-y-capacitacion';
  const row = rowFromMeta(40, { status: 'INFEASIBLE', explanation: { n_links: 1, end: 78, links: [`${long}/15>${long}/12B`], pinned: 1, done_pinned: 1 } }, 1);
  assert.match(row.note, /1 link cannot hold with end sprint 78: .*15>.*12B; 1 need a free producer before a frozen consumer, which no later end sprint fixes; 1 consumer is Done but needs an open producer: drop that needs link or close the producer$/);
});

// ---------------------------------------------------------------------------------------------------------------- per-person caps, scale, without, drop-epic
test('parseCaps: named sets laid over the configured caps, one set per `;`', () => {
  assert.deepEqual(parseCaps('ana=300,ben=280'), [{ ana: 300, ben: 280 }]);
  assert.deepEqual(parseCaps('ana=300,ben=280;ana=260'), [{ ana: 300, ben: 280 }, { ana: 260 }]);
  assert.deepEqual(parseCaps(' a = 0 ; b=12.5 '), [{ a: 0 }, { b: 12.5 }]);
  for (const bad of ['a=1;', ';a=1', '=3', 'a=x', 'a=-1', 'a=1,a=2', 'a=1;a=1', '40,a=1', 'a=100001', 'a', 'a=1,,b=2', Array.from({ length: 13 }, (_, i) => `p${i}=1`).join(';')]) assert.throws(() => parseCaps(bad), /--caps/, bad);
  assert.deepEqual(parseCaps('40,60'), [40, 60]);
});

test('parseScales: positive factors up to 10, no duplicates', () => {
  assert.deepEqual(parseScales('0.8, 1.0,1.25'), [0.8, 1, 1.25]);
  for (const bad of ['', '0', '-1', '11', 'a', '0.8,0.8', '1,', Array.from({ length: 13 }, (_, i) => String(i + 1)).join(',')]) assert.throws(() => parseScales(bad), /--scale/, bad);
});

/** Stub for the rows that change tickets: logs the config, the solver arguments and the input directory it was given, under the name of its --out. */
const STUB2 = `
import json, os, sys
a = sys.argv[1:]
def opt(n): return a[a.index(n) + 1] if n in a else None
out, cfgp, jd = opt('--out'), opt('--config'), opt('--jsonl-dir')
cfg = json.load(open(cfgp))
def text(f):
    p = os.path.join(jd, f) if jd else None
    return open(p).read() if p and os.path.exists(p) else None
with open(os.path.join(os.path.dirname(out), 'log-%s.json' % os.path.basename(out)[4:-5]), 'w') as f:
    json.dump({'args': a, 'config': cfg, 'tickets': text('tickets.jsonl'), 'edges': text('edges.jsonl'), 'schedule': text('schedule.jsonl'), 'people': text('people.jsonl')}, f)
json.dump([{'item': 'T-1', 'owner': 'Ana', 'sprint': 1}], open(out, 'w'))
json.dump({'status': 'FEASIBLE', 'verified': True, 'end_sprint': 7, 'end_sprint_proved': False, 'owner_changes': 1, 'moved_sprint': 3, 'wall_s': 2.0, 'target_met': True, 'explanation': None}, open(out + '.meta.json', 'w'))
print('FEASIBLE'); sys.exit(0)
`;
const stubFile2 = (() => { const f = path.join(tmp(), 'stub2-solve.py'); fs.writeFileSync(f, STUB2); return f; })();
const stub2 = (): Record<string, string> => ({ PLANGRAPH_SOLVE_SCRIPT: stubFile2, HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '' });
type Log = { args: string[]; config: { caps: Record<string, number>; min_per_sprint?: Record<string, number>; minimize_load_of?: string }; tickets: string | null; edges: string | null; schedule: string | null; people: string | null };
const logOf = (d: string, key: string): Log => { const dir = path.join(d, '.plangraph', 'cache', 'scenario', runDirs(d)[0] as string); return JSON.parse(fs.readFileSync(path.join(dir, `log-${key}.json`), 'utf8')) as Log; };
const jrows = (text: string | null): Array<Record<string, unknown>> => (text ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

/** The plan() of this file with per-person caps in config.json (Ana 12, Ben 9, default 10) and the tickets of genPlan seed 3 (owners and epics E0..E3). */
async function planCaps(): Promise<string> {
  const d = await plan();
  const f = path.join(d, '.plangraph', 'config.json'), c = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, JSON.stringify({ ...c, caps: { default: 10, Ana: 12, Ben: 9 }, min_per_sprint: { Ben: 2 }, minimize_load_of: 'Ben' }));
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  return d;
}

test('scenario --caps with named sets: each set is laid over the configured caps, the others keep theirs', { skip: SKIP, timeout: 600000 }, async () => {
  const d = await planCaps(), before = planBytes(d);
  const r = await run(d, ['scenario', '--caps', 'Ana=15;Ben=3,Ana=20', '--time', '30'], stub2());
  assert.equal(r.code, 0, r.err.join('\n') + r.out.join('\n'));
  assert.match(lines(r)[0] as string, /^scenario\s+status\s+end\s+proved\s+owner changes\s+moved\s+wall s\s+verified\s+note$/);
  assert.match(lines(r)[1] as string, /^Ana=15\s+FEASIBLE\s+7\s+no\s+1\s+3\s+2\.0\s+yes$/);
  assert.match(lines(r)[2] as string, /^Ben=3,Ana=20\s+FEASIBLE\s+7\s+no\s+1\s+3\s+2\.0\s+yes$/);
  assert.deepEqual(logOf(d, 's1').config.caps, { default: 10, Ana: 15, Ben: 9 });
  assert.deepEqual(logOf(d, 's2').config.caps, { default: 10, Ana: 20, Ben: 3 });
  assert.ok(logOf(d, 's1').args.includes('--db') && !logOf(d, 's1').args.includes('--jsonl-dir'), 'caps rows read the index');
  assert.deepEqual(planBytes(d), before);
});

test('scenario --caps with an unknown person is a usage error that names who the plan knows; nothing is written', { skip: SKIP, timeout: 600000 }, async () => {
  const d = await planCaps();
  const r = await run(d, ['scenario', '--caps', 'Zed=3']);
  assert.equal(r.code, 2);
  assert.match(r.err.join('\n'), /--caps: unknown person "Zed" \(the plan knows: Ana, Ben\)/);
  assert.deepEqual(runDirs(d), []);
});

test('scenario --scale multiplies every configured cap, the default included', { skip: SKIP, timeout: 600000 }, async () => {
  const d = await planCaps();
  const r = await run(d, ['scenario', '--scale', '0.5,2', '--time', '30'], stub2());
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(lines(r)[1] as string, /^x0\.5\s+FEASIBLE/); assert.match(lines(r)[2] as string, /^x2\s+FEASIBLE/);
  assert.deepEqual(logOf(d, 's1').config.caps, { default: 5, Ana: 6, Ben: 4.5 });
  assert.deepEqual(logOf(d, 's2').config.caps, { default: 20, Ana: 24, Ben: 18 });
});

test('scenario --without removes a person from the config, frees their open tickets and marks them inactive', { skip: SKIP, timeout: 600000 }, async () => {
  const d = await planCaps(), before = planBytes(d);
  const input = jrows(fs.readFileSync(path.join(d, '.plangraph', 'cache', 'solver-input', 'tickets.jsonl'), 'utf8')), benKeys = input.filter((t) => t.owner === 'Ben').map((t) => String(t.key));
  assert.ok(benKeys.length > 0, 'the fixture gives Ben a ticket');
  const r = await run(d, ['scenario', '--without', 'Ben', '--time', '30'], stub2());
  assert.equal(r.code, 0, r.err.join('\n') + r.out.join('\n'));
  assert.match(lines(r)[1] as string, /^without Ben\s+FEASIBLE/);
  const log = logOf(d, 's1');
  assert.deepEqual(log.config.caps, { default: 10, Ana: 12 }); assert.deepEqual(log.config.min_per_sprint, {}); assert.equal(log.config.minimize_load_of, '');
  assert.ok(log.args.includes('--jsonl-dir') && !log.args.includes('--db'));
  assert.deepEqual(jrows(log.tickets).filter((t) => benKeys.includes(String(t.key))).map((t) => t.owner), benKeys.map(() => ''));
  assert.deepEqual(jrows(log.schedule).filter((x) => benKeys.includes(String(x.key)) && x.version === 'current'), []);
  assert.deepEqual(jrows(log.people).filter((p) => p.id === 'Ben').map((p) => p.active), [false]);
  assert.deepEqual(planBytes(d), before, 'the plan and config.json are as they were');
  const unknown = await run(d, ['scenario', '--without', 'Zed']);
  assert.equal(unknown.code, 2);
});

test('scenario --drop-epic removes the open tickets of the epic, their links and rows from a copy', { skip: SKIP, timeout: 600000 }, async () => {
  const d = await planCaps(), before = planBytes(d);
  const input = jrows(fs.readFileSync(path.join(d, '.plangraph', 'cache', 'solver-input', 'tickets.jsonl'), 'utf8')), gone = input.filter((t) => t.epic === 'E1').map((t) => String(t.key));
  assert.ok(gone.length > 0);
  const r = await run(d, ['scenario', '--drop-epic', 'E1', '--time', '30'], stub2());
  assert.equal(r.code, 0, r.err.join('\n') + r.out.join('\n'));
  assert.match(lines(r)[1] as string, /^drop E1\s+FEASIBLE/);
  const log = logOf(d, 's1');
  assert.deepEqual(jrows(log.tickets).filter((t) => gone.includes(String(t.key))), []);
  assert.equal(jrows(log.tickets).length, input.length - gone.length);
  assert.ok(jrows(log.edges).every((e) => !gone.includes(String(e.consumer)) && !gone.includes(String(e.producer))));
  assert.ok(jrows(log.schedule).every((x) => !gone.includes(String(x.key))));
  assert.deepEqual(planBytes(d), before);
  for (const bad of ['E9']) assert.equal((await run(d, ['scenario', '--drop-epic', bad])).code, 2);
});

test('scenario: exactly one of --caps, --scale, --without and --drop-epic', { skip: SKIP, timeout: 600000 }, async () => {
  const d = await planCaps();
  for (const argv of [['scenario', '--caps', '40', '--scale', '1'], ['scenario', '--without', 'Ben', '--drop-epic', 'E1'], ['scenario']]) assert.equal((await run(d, argv)).code, 2, argv.join(' '));
  assert.deepEqual(runDirs(d), []);
  const ex = await run(d, ['explain', 'scenario']);
  for (const opt of ['--scale', '--without', '--drop-epic']) assert.ok(ex.out.join('\n').includes(opt), opt);
});
// The usage errors are decided before the solver is ever started, so these run on every machine (no uv, no ortools): a runner without a solver
// still reaches the branches of src/commands/scenario.ts that refuse a bad request, which keeps its per-file branch floor from resting on the solver tests.
test('scenario, no solver needed: an unknown person, a second axis or an unknown epic is a usage error (exit 2) and nothing is written', async () => {
  const d = await planCaps(), before = planBytes(d);
  const bad: Array<[string[], RegExp]> = [
    [['scenario', '--caps', 'Zed=3'], /--caps: unknown person "Zed" \(the plan knows: Ana, Ben\)/],
    [['scenario', '--without', 'Zed'], /unknown person "Zed"/],
    [['scenario', '--caps', '40', '--scale', '1'], /scenario takes one of --caps, --scale, --without and --drop-epic/],
    [['scenario', '--without', 'Ben', '--drop-epic', 'E1'], /scenario takes one of/],
    [['scenario', '--drop-epic', 'E9'], /--drop-epic: no ticket belongs to "E9"/],
  ];
  for (const [argv, re] of bad) {
    const r = await run(d, argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err.join('\n'), re, argv.join(' '));
  }
  assert.deepEqual(runDirs(d), []);
  assert.deepEqual(planBytes(d), before);
});
