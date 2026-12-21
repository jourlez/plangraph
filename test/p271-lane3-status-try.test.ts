// 2.7.1 lane 3, items 5a and 5b (each through the real command line, isolated env):
//  5a status --ready over a person or a sprint leaves out a task the tracker closed (as ticket and flow next do) and says how many;
//  5b try KEY --sprint N / --to PERSON into a cell of unsized tickets says capacity cannot be checked, not OK (exit 1, as try --relieve).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
let BASE = '', n = 0;
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', NODE_DISABLE_COMPILE_CACHE: '1' });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 120000 });
const jl = (rows: readonly object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-p271l3-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

function project(files: Record<string, readonly object[]>): string {
  const d = path.join(BASE, `r${++n}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  for (const [f, rows] of Object.entries(files)) put(d, `.plangraph/${f}`, jl(rows));
  adoptPlanDir(path.join(d, '.plangraph'));
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  return d;
}

test('5a: status --ready --person leaves out the task the tracker closed and counts it as done', () => {
  const d = project({
    'tickets.jsonl': [{ key: 'sp:p/1', sp: 1 }, { key: 'sp:p/2', sp: 1 }, { key: 'sp:p/3', sp: 1 }],
    'schedule.jsonl': [1, 2, 3].map((i) => ({ key: `sp:p/${i}`, owner: 'ana', sprint: 1 })),
    'xrefs.jsonl': [{ type: 'ticket', id: 'sp:p/1', sys: 'jira', xid: 'PRJ-487' }],
    'cache/jira.jsonl': [{ sys: 'jira:acme', xid: 'PRJ-487', type: 'ticket', links: [], fp: '0123456789abcdef', seen: '2026-11-22', fields: { status: 'Done' } }],
  });
  assert.doesNotMatch(run(d, ['check', '--drift']).stdout, /DRIFT_DONE/, 'format 6: the plan stores no status of its own, so a task the tracker closed is not a drift'); // was DRIFT_DONE sp:p/1 PRJ-487 while the plan kept a stored status
  const r = run(d, ['status', '--ready', '--person', 'ana']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ready: sp:p\/2 sp:p\/3$/m, r.stdout);
  assert.match(r.stdout, /ready 2 of 3/);
  assert.match(r.stdout, /done 1/, r.stdout); // a task the tracker closed counts as done (the tracker overlay), it is not left unlisted
  const s = run(d, ['status', '--ready', '--sprint', '1']);
  assert.match(s.stdout, /^ready: sp:p\/2 sp:p\/3$/m, s.stdout);
  const j = JSON.parse(run(d, ['status', '--ready', '--person', 'ana', '--json']).stdout);
  assert.equal(j.data.done?.length ?? j.data.trackerDone, 1);
  assert.deepEqual(j.data.ready, ['sp:p/2', 'sp:p/3']);
});

test('5a: with no closed task in the tracker the bulk view prints no such line', () => {
  const d = project({ 'tickets.jsonl': [{ key: 'sp:p/1', sp: 1 }], 'schedule.jsonl': [{ key: 'sp:p/1', owner: 'ana', sprint: 1 }] });
  const r = run(d, ['status', '--ready', '--person', 'ana']);
  assert.equal(r.status, 0, r.stdout);
  assert.ok(!/tracker-Done/.test(r.stdout), r.stdout);
});

const CELL = { 'tickets.jsonl': [{ key: 'sp:p/1' }, { key: 'sp:p/2' }, { key: 'sp:p/3', sp: 1 }], 'schedule.jsonl': [
  { key: 'sp:p/1', owner: 'ana', sprint: 3 }, { key: 'sp:p/2', owner: 'ana', sprint: 3 }, { key: 'sp:p/3', owner: 'ben', sprint: 2 }] };

test('5b: try KEY --sprint N into a cell of unsized tickets says capacity cannot be checked, exit 1', () => {
  const d = project(CELL);
  const r = run(d, ['try', 'sp:p/3', '--sprint', '3', '--to', 'ana']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /capacity cannot be checked: 2 tickets unsized/);
  assert.ok(!/^OK/m.test(r.stdout), r.stdout);
  const j = JSON.parse(run(d, ['try', 'sp:p/3', '--sprint', '3', '--to', 'ana', '--json']).stdout);
  assert.equal(j.data.capacity, 'unknown');
  assert.equal(j.data.unsized, 2);
});

test('5b: try KEY --to PERSON counts the moved ticket too when it has no size', () => {
  const d = project({ 'tickets.jsonl': [{ key: 'sp:p/1' }, { key: 'sp:p/2' }], 'schedule.jsonl': [{ key: 'sp:p/1', owner: 'ana', sprint: 3 }, { key: 'sp:p/2', owner: 'ben', sprint: 3 }] });
  const r = run(d, ['try', 'sp:p/2', '--to', 'ana']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /capacity cannot be checked: 2 tickets unsized/);
});

test('5b: a move into a cell of sized tickets is still OK, exit 0', () => {
  const d = project({ 'tickets.jsonl': [{ key: 'sp:p/1', sp: 1 }, { key: 'sp:p/2', sp: 1 }], 'schedule.jsonl': [{ key: 'sp:p/1', owner: 'ana', sprint: 3 }, { key: 'sp:p/2', owner: 'ben', sprint: 2 }] });
  const r = run(d, ['try', 'sp:p/2', '--to', 'ana', '--sprint', '3']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^OK: /);
});
