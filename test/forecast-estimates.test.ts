// Tests for the estimate honesty of forecast, forecast --risk, status --sprint/--person and check (plangraph 2.7.0 task 4).
// An empty schedule is "not placed", never "done"; sizes that are not there give no probability; a null size is never printed as a number or read as 0.
// NOT covered: the numeric value of a probability (test/forecast.test.ts). Real runs of bin/plangraph in mkdtemp repos, an isolated plugin data dir.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { forecast } from '../lib/forecast.ts';
import { buildModel } from '../lib/model.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { seedKey } from './helpers/git-key.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), made: string[] = [];
// one data directory for every run: the first CLI run fills its compile cache (about 40 s cold), the rest reuse it
const DATA = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-est-data-'))); made.push(DATA); seedKey(DATA);
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const hist = (n: number) => Array.from({ length: n }, (_, i) => ({ sprint: i + 1, planned: 40, done: 36 + (i % 3), added: 0, carried: 3 }));
const tk = (key: string, sp: number | null) => ({ key, summary: `s ${key}`, epic: 'E', sp, verdict: 'READY' });
const at = (key: string, owner: string, sprint: number) => ({ version: 'current', key, owner, sprint });

function plan(tickets: object[], schedule: object[], history = 0) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-est-'))); made.push(base);
  for (const d of ['home', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: DATA, PLANGRAPH_CONFIG_DIR: DATA, LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, ...GIT };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 180000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  const B = path.join(repo, '.plangraph'); fs.mkdirSync(B); // no `setup init`: adoptPlanDir stamps the format, config.json is written here
  fs.writeFileSync(path.join(B, 'config.json'), JSON.stringify({ caps: { default: 50 } }));
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl(tickets)); fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl(schedule));
  if (history) fs.writeFileSync(path.join(B, 'history.jsonl'), jl(hist(history)));
  adoptPlanDir(B);
  const b = run('maintain', 'build'); assert.equal(b.status, 0, b.stderr);
  return run;
}
const five = (sizes: Array<number | null>) => sizes.map((s, i) => tk(`T-${i + 1}`, s));
const placed = (n: number) => Array.from({ length: n }, (_, i) => at(`T-${i + 1}`, 'Ana', 1 + (i % 3)));
const model = (sizes: Array<number | null>, sched = true) => buildModel({ tickets: five(sizes), schedule: sched ? placed(sizes.length) : [], config: { caps: { default: 50 } } });

test('empty schedule is refused as not placed, not as done', () => {
  const r = forecast({ history: hist(8), model: model([3, 3, 3, 3, 3], false) });
  assert.equal(r.state, 'REFUSED'); assert.equal(r.cause, 'not-placed');
  assert.match(r.text, /no ticket is placed in a sprint/); assert.match(r.text, /ingest plan --owner O --sprint N/); assert.doesNotMatch(r.text, /every planned ticket is done/);
  const done = forecast({ history: hist(8), model: buildModel({ tickets: [{ ...tk('T-1', 3), jira_status: 'Done' }], schedule: [at('T-1', 'Ana', 1)], config: {} }) });
  assert.equal(done.cause, 'all-done'); assert.match(done.text, /every planned ticket is done/);
});

test('all sizes null gives no probability and exit 4', () => {
  const run = plan(five([null, null, null, null, null]), placed(5), 8);
  const f = run('forecast'); assert.equal(f.status, 4, f.stderr); assert.match(f.stdout, /no estimates: 5 of 5/); assert.doesNotMatch(f.stdout, /by S\d/);
  const r = run('forecast', '--risk'); assert.equal(r.status, 4, r.stderr); assert.match(r.stdout, /no estimates: 5 of 5/);
});

test('30% unsized refuses, 20% unsized prints a range plus the median note', () => {
  const bad = forecast({ history: hist(8), model: buildModel({ tickets: five([3, 3, 3, 3, 3, 3, 3, null, null, null]), schedule: placed(10), config: { caps: { default: 50 } } }) });
  assert.equal(bad.state, 'REFUSED'); assert.equal(bad.cause, 'no-estimates'); assert.match(bad.text, /no estimates: 3 of 10/);
  const sizes = [3, 5, 3, 5, 3, 5, 3, 5, null, null];
  const ok = forecast({ history: hist(8), model: buildModel({ tickets: five(sizes), schedule: placed(10), config: { caps: { default: 50 } } }) });
  assert.notEqual(ok.state, 'REFUSED'); assert.match(ok.text, /by S\d+: \d+-\d+%/); assert.match(ok.text, /2 of 10 open tickets have no size: the median size is used for them/);
});

test('simulate with null sizes refuses', () => {
  const run = plan(five([null, null, null, 2, 2]), placed(5));
  const s = run('forecast', '--risk'); assert.equal(s.status, 4, s.stderr); assert.match(s.stdout, /no estimates: 3 of 5/);
  const none = plan(five([2, 2, 2]), [])('forecast', '--risk'); assert.equal(none.status, 4); assert.match(none.stdout, /no ticket is placed in a sprint/);
});

test('status --sprint with null sizes prints no estimate, never null SP', () => {
  const run = plan(five([null, null, null, 2, 2]), [at('T-1', 'Ana', 1), at('T-2', 'Ana', 1), at('T-3', 'Ben', 1), at('T-4', 'Cy', 1)]);
  const s = run('status', '--sprint', '1'); assert.equal(s.status, 0, s.stderr);
  assert.match(s.stdout, /Ana: no estimate \(2 tickets unsized\) \/ cap/); assert.match(s.stdout, /Cy: 2 SP \//); assert.doesNotMatch(s.stdout, /null/);
  const p = run('status', '--person', 'Ana'); assert.equal(p.status, 0); assert.match(p.stdout, /total: no estimate \(2 tickets unsized\)/); assert.doesNotMatch(p.stdout, /null/);
});

test('status --sprint 99 exits 1', () => {
  const run = plan(five([1, 1, 1, 1, 1]), placed(5));
  const s = run('status', '--sprint', '99'); assert.equal(s.status, 1); assert.match(s.stdout, /no tickets/);
});

test('check names unsized tickets when capacity cannot be checked', () => {
  const run = plan(five([null, null, 2, 2, 2]), placed(5));
  const c = run('check'); assert.equal(c.status, 0, c.stdout); assert.match(c.stdout, /capacity not checked: 2 tickets have no size/); assert.match(c.stdout, /^scheduled 5 of 5 tickets \| links/m);
  const empty = plan(five([2, 2, 2, 2, 2]), [])('check');
  assert.match(empty.stdout, /scheduled 0 of 5 tickets: run record schedule tracker or ingest plan --owner O --sprint N/);
  const ind = plan([tk('T-1', 2)], [])('check', '--independent'); assert.doesNotMatch(ind.stdout, /OK plan valid/); // an unplaced ticket is a violation, never "valid"
});
