// forecast from demonstrated throughput (Task 10 of the 2026-12-09 launch audit): one to four finished sprints give a low-confidence range instead of a refusal,
// --velocity LO,HI forecasts from an owner-given pace, and a plan that asks more per sprint than the team delivered says so.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { seedKey } from './helpers/git-key.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), made: string[] = [];
const DATA = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-tp-data-'))); made.push(DATA); seedKey(DATA);
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** 69 open tickets, 6826 points in all (68 of 100 and one of 26), placed in sprints 5 to 15 for Ana and Ben; the history rows are the caller's. */
function world(history: Array<{ sprint: number; planned: number; done: number | null }> | null, extra: { config?: object; tickets?: (t: Record<string, unknown>, i: number) => Record<string, unknown> } = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-tp-'))); made.push(base);
  for (const d of ['home', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo');
  const env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: DATA, PLANGRAPH_CONFIG_DIR: DATA, LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 180000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  const B = path.join(repo, '.plangraph'); fs.mkdirSync(B);
  const tickets = Array.from({ length: 69 }, (_, i) => { const t = { key: `T-${i + 1}`, summary: `s ${i + 1}`, epic: 'E', sp: i === 68 ? 26 : 100, verdict: 'READY', jira_status: 'To Do' }; return extra.tickets ? extra.tickets(t, i) : t; });
  fs.writeFileSync(path.join(B, 'config.json'), JSON.stringify({ caps: { default: 700 }, ...extra.config }));
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl(tickets));
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl(tickets.map((t, i) => ({ version: 'current', key: t.key, owner: i % 2 ? 'Ben' : 'Ana', sprint: 5 + (i % 11) }))));
  if (history) fs.writeFileSync(path.join(B, 'history.jsonl'), jl(history.map((h) => ({ added: 0, carried: 0, ...h }))));
  adoptPlanDir(B);
  const b = run('maintain', 'build'); assert.equal(b.status, 0, b.stderr);
  return { run, B };
}
const SPRINT_HISTORY = [283, 509, 251, 625].map((done, i) => ({ sprint: i + 1, planned: done, done }));

test('four finished sprints: exit 0, a LOW-CONFIDENCE range from the delivered pace, not a refusal', () => {
  const r = world(SPRINT_HISTORY).run('forecast');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const l = r.stdout.split('\n');
  assert.equal(l[0], 'FORECAST [LOW-CONFIDENCE n=4] remaining 6826 pts, resampled from 4 finished sprints (251 to 625 per sprint, median 396): P50 17 | P85 19 | P95 21 sprints from now (S21 | S23 | S25), model-conditional, not a prediction');
  assert.equal(l[1], 'range if every coming sprint is as fast as the fastest and as slow as the slowest finished sprint: 11 to 27 sprints from now (S15 to S31)');
  assert.equal(l[2], 'note: 4 finished sprints give a wide range from resampling with an assumed spread (log-sd 0.36), not a calibrated probability; plangraph record history --write adds finished sprints');
  assert.equal(l[3], 'planned load 620.5 per sprint (S5 to S15) against delivered median 396 (4 finished sprints)');
  assert.equal(l[4], 'warning: the plan asks 57% more per sprint than was delivered; at the delivered pace the open work ends near S21, not S15');
});

test('the same seed gives the same text; another seed may differ', () => {
  const w = world(SPRINT_HISTORY);
  assert.equal(w.run('forecast', '--seed', '5').stdout, w.run('forecast', '--seed', '5').stdout);
});

test('one finished sprint: no range line (one pace), the label says n=1', () => {
  const r = world([{ sprint: 1, planned: 400, done: 400 }]).run('forecast');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^FORECAST \[LOW-CONFIDENCE n=1\] remaining 6826 pts, resampled from 1 finished sprint \(400 per sprint\): P50 \d+ \| P85 \d+ \| P95 \d+ sprints from now \(S\d+ \| S\d+ \| S\d+\), model-conditional, not a prediction$/m);
  assert.doesNotMatch(r.stdout, /^range if/m);
  assert.match(r.stdout, /^note: 1 finished sprint gives a wide range from resampling with an assumed spread \(log-sd 0\.37\), not a calibrated probability; plangraph record history --write adds finished sprints$/m);
});

test('no finished sprint: still exit 4, and the output names the two ways to go on', () => {
  const r = world(null).run('forecast');
  assert.equal(r.status, 4);
  const l = r.stdout.split('\n');
  assert.equal(l[0], 'FORECAST [REFUSED n=0] plan 6826 pts: no probability: insufficient history');
  assert.equal(l[1], 'no finished sprint is recorded: run plangraph record history --write to derive them from the tracker or flow events, or give a pace yourself: plangraph forecast --velocity LO,HI (points per sprint)');
});

test('--velocity 300,500 on a plan with no history: exit 0, OWNER-RANGE, uniform draws between the two', () => {
  const r = world(null).run('forecast', '--velocity', '300,500');
  assert.equal(r.status, 0, r.stderr);
  const l = r.stdout.split('\n');
  assert.match(l[0] as string, /^FORECAST \[OWNER-RANGE\] remaining 6826 pts at 300 to 500 points per sprint \(given with --velocity, uniform\): P50 18 \| P85 18 \| P95 19 sprints from now, model-conditional, not a prediction$/);
  assert.equal(l[1], 'range if every coming sprint is as fast as the fastest and as slow as the slowest pace given: 14 to 23 sprints from now');
  assert.equal(l[2], 'planned load 620.5 per sprint (S5 to S15) against delivered median 400 (the middle of --velocity 300,500)');
  assert.match(l[3] as string, /^warning: the plan asks 55% more per sprint than was delivered; at the delivered pace the open work ends near 18 sprints from now, not S15$/);
});

test('--velocity is checked: two numbers, 0 < LO <= HI', () => {
  const w = world(null);
  for (const bad of ['300', '500,300', '0,5', 'a,b', '300,', '1,2,3', '-1,5']) {
    const r = w.run('forecast', `--velocity=${bad}`);
    assert.equal(r.status, 2, bad); assert.match(r.stderr, /^error: --velocity: expected LO,HI points per sprint, such as 300,500/m);
  }
  assert.equal(w.run('forecast', '--risk', '--velocity', '300,500').status, 2, '--velocity goes with the plain forecast');
});

test('four identical sprints do not give a zero-width answer', () => {
  const r = world([1, 2, 3, 4].map((sprint) => ({ sprint, planned: 400, done: 400 }))).run('forecast');
  assert.equal(r.status, 0, r.stderr);
  const m = /P50 (\d+) \| P85 (\d+) \| P95 (\d+)/.exec(r.stdout); assert.ok(m, r.stdout);
  assert.ok(Number(m[3]) > Number(m[1]), r.stdout);
  assert.match(r.stdout, /^note: all 4 finished sprints delivered 400 points: the spread above is an assumed log-sd of 0\.30, not a measurement$/m);
});

test('five identical sprints take the same path (the plan-graph model would show no spread)', () => {
  const r = world([1, 2, 3, 4, 5].map((sprint) => ({ sprint, planned: 400, done: 400 }))).run('forecast');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^FORECAST \[LOW-CONFIDENCE n=5\] /m);
  const m = /P50 (\d+) \| P85 (\d+) \| P95 (\d+)/.exec(r.stdout); assert.ok(m && Number(m[3]) > Number(m[1]), r.stdout);
});

test('a plan within the delivered pace prints the load line and no warning', () => {
  const r = world([{ sprint: 1, planned: 700, done: 700 }, { sprint: 2, planned: 700, done: 700 }]).run('forecast');
  assert.match(r.stdout, /^planned load 525\.1 per sprint \(S3 to S15\) against delivered median 700 \(2 finished sprints\)$/m);
  assert.doesNotMatch(r.stdout, /^warning:/m);
});

test('closed statuses come from config.closed_statuses, not the literal Done', () => {
  const w = world(SPRINT_HISTORY, { config: { closed_statuses: ['Done', 'Closed'] }, tickets: (t, i) => (i < 10 ? { ...t, jira_status: 'Closed' } : t) });
  const r = w.run('forecast');
  assert.match(r.stdout, /remaining 5826 pts/, r.stdout); // the ten Closed tickets of 100 points are finished work, not future work
});

test('five or more sprints with some spread keep the plan-graph forecast and add the load lines', () => {
  const hist = [300, 420, 380, 510, 450, 400].map((done, i) => ({ sprint: i + 1, planned: done, done }));
  const r = world(hist).run('forecast');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^FORECAST \[PRIOR-ONLY n=6, model-conditional, not a prediction\]/m);
  assert.match(r.stdout, /^planned load \d+(\.\d)? per sprint \(S7 to S15\) against delivered median 410 \(6 finished sprints\)$/m);
  assert.match(r.stdout, /^warning: the plan asks \d+% more per sprint than was delivered; at the delivered pace the open work ends near S\d+ \(P85 S\d+\), not S15$/m);
});

test('finished sprints that delivered nothing give no pace: a refusal, exit 4', () => {
  const r = world([{ sprint: 1, planned: 400, done: 0 }, { sprint: 2, planned: 400, done: 0 }]).run('forecast');
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stdout, /^FORECAST \[REFUSED n=2\] plan 6826 pts: no probability: throughput history is all zero$/m);
});

test('a range of paces whose rounded sprint counts are equal prints no range line', async () => {
  const { paceOf, throughputLines } = await import('../lib/throughput.ts');
  const l = throughputLines({ pace: paceOf([269, 272, 270, 271], 10), remaining: 1536, seed: 1, load: null });
  assert.match(l[0] as string, /^FORECAST \[LOW-CONFIDENCE n=4\] remaining 1536 pts, resampled from 4 finished sprints \(269 to 272 per sprint, median 270\.5\): /);
  assert.ok(!l.some((x) => x.startsWith('range if')), l.join('\n'));
});
