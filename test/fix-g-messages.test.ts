// 2.7.0 messages that stated something false or called a plan answer a failure (each through the real command line, isolated env):
//  M1 ingest jira text: a key the export does not hold writes nothing, is named, and exits 1 when none was found;
//  M2 try --relieve / --find: a cell with unsized tickets has unknown capacity, never "within capacity";
//  M3 setup takeover: check exiting 1 (plan findings) is the step's finding, not a failed step;
//  M6 ready / ticket / flow next: a task whose tracker issue is Done while the plan has it open says so and is not offered as work.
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
before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-fixg-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

/** A git repo with `setup init` done and the given plan files, adopted and built. */
function project(files: Record<string, readonly object[]>, build = true): string {
  const d = path.join(BASE, `r${++n}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  for (const [f, rows] of Object.entries(files)) put(d, `.plangraph/${f}`, jl(rows));
  adoptPlanDir(path.join(d, '.plangraph'));
  if (build) assert.equal(run(d, ['maintain', 'build']).status, 0);
  return d;
}
const issue = (key: string) => ({ key, fields: { summary: `about ${key}`, status: { name: 'To Do' }, updated: '2026-11-20T10:00:00.000+0000' } });

test('M1: a key absent from the export writes nothing, is named, and exits 1 when none was found', () => {
  const d = path.join(BASE, `t${++n}`); fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'jx.json'), JSON.stringify({ 'PRJ-1': issue('PRJ-1') }));
  const none = run(d, ['ingest', 'jira', 'text', 'PRJ-9999999', '--from-json', 'jx.json', '--out', 'jtext']);
  assert.equal(none.status, 1, none.stdout + none.stderr);
  assert.match(none.stdout, /not found in the export, nothing written: PRJ-9999999/);
  assert.ok(!/wrote/.test(none.stdout), none.stdout);
  assert.ok(!fs.existsSync(path.join(d, 'jtext', 'PRJ-9999999.txt')), 'no empty ticket file');
  const some = run(d, ['ingest', 'jira', 'text', 'PRJ-1', 'PRJ-2', '--from-json', 'jx.json', '--out', 'jtext']);
  assert.equal(some.status, 0, some.stdout + some.stderr);
  assert.match(some.stdout, /^wrote 1 files$/m);
  assert.match(some.stdout, /not found in the export, nothing written: PRJ-2/);
  assert.deepEqual(fs.readdirSync(path.join(d, 'jtext')), ['PRJ-1.txt']);
});

test('M1: one issue file (not a map) still answers the key it names, and not another', () => {
  const d = path.join(BASE, `t${++n}`); fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'one.json'), JSON.stringify(issue('PRJ-1')));
  assert.equal(run(d, ['ingest', 'jira', 'text', 'PRJ-1', '--from-json', 'one.json', '--out', 'jt']).status, 0);
  assert.ok(fs.existsSync(path.join(d, 'jt', 'PRJ-1.txt')));
  const other = run(d, ['ingest', 'jira', 'text', 'PRJ-5', '--from-json', 'one.json', '--out', 'jt']);
  assert.equal(other.status, 1, other.stdout);
  assert.ok(!fs.existsSync(path.join(d, 'jt', 'PRJ-5.txt')));
});

const UNSIZED = { 'tickets.jsonl': [{ key: 'sp:p/1' }, { key: 'sp:p/2' }, { key: 'sp:p/3' }], 'schedule.jsonl': [
  { key: 'sp:p/1', owner: 'ana', sprint: 3 }, { key: 'sp:p/2', owner: 'ana', sprint: 3 }, { key: 'sp:p/3', owner: 'ana', sprint: 2 }] };

test('M2: try --relieve on a cell of unsized tickets says capacity is unknown, not OK, exit 1', () => {
  const d = project(UNSIZED);
  const r = run(d, ['try', '--relieve', 'ana', '--sprint', '3']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /capacity is unknown \(2 tickets unsized/);
  assert.ok(!/^OK|within capacity/m.test(r.stdout), r.stdout);
});

test('M2: try --find marks the slots whose cell holds unsized tickets as capacity unknown', () => {
  const d = project(UNSIZED);
  const r = run(d, ['try', 'sp:p/3', '--find']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /S3 ana \(no change\): slip 1, load 0\/\d+ \(capacity unknown: 3 tickets unsized\)/); // the two of the cell and the moved one
});

test('M2: a sized cell still says within capacity', () => {
  const d = project({ 'tickets.jsonl': [{ key: 'sp:p/1', sp: 2 }], 'schedule.jsonl': [{ key: 'sp:p/1', owner: 'ana', sprint: 3 }] });
  const r = run(d, ['try', '--relieve', 'ana', '--sprint', '3']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /OK: ana S3 is within capacity \(2\/\d+\)/);
});

test('M3: setup takeover with a plan that breaks a strict rule reports the check finding, no failed step, exit 0', () => {
  const d = project({
    'tickets.jsonl': [{ key: 'sp:p/1', sp: 1 }, { key: 'sp:p/2', sp: 1 }],
    'edges.jsonl': [{ consumer: 'sp:p/1', producer: 'sp:p/2', kind: 'needs' }],
    'schedule.jsonl': [{ key: 'sp:p/1', owner: 'ana', sprint: 1 }, { key: 'sp:p/2', owner: 'ana', sprint: 2 }], // the consumer runs before its producer
  });
  assert.equal(run(d, ['check']).status, 1, 'the fixture breaks a strict rule');
  const r = run(d, ['setup', 'takeover', '--no-fetch']);
  assert.match(r.stdout, /^check: ok \(1 strict-rule violation\(s\)\)$/m, r.stdout);
  assert.ok(!/failed/.test(r.stdout), r.stdout);
  assert.ok(!/run it again/.test(r.stdout), r.stdout);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

function drifted(): string {
  return project({
    'tickets.jsonl': [{ key: 'sp:p/1', sp: 1 }, { key: 'sp:p/2', sp: 1 }],
    'schedule.jsonl': [{ key: 'sp:p/1', owner: 'ana', sprint: 1 }, { key: 'sp:p/2', owner: 'ana', sprint: 1 }],
    'xrefs.jsonl': [{ type: 'ticket', id: 'sp:p/1', sys: 'jira', xid: 'PRJ-487' }],
    'cache/jira.jsonl': [{ sys: 'jira:acme', xid: 'PRJ-487', type: 'ticket', links: [], fp: '0123456789abcdef', seen: '2026-11-22', fields: { status: 'Done' } }],
  });
}

test('M6: status --ready and ticket say a task the tracker closed is done; flow next does not offer it', () => {
  const d = drifted();
  assert.doesNotMatch(run(d, ['check', '--drift']).stdout, /DRIFT_DONE/, 'format 6: the plan stores no status of its own, so a task the tracker closed is not a drift'); // was DRIFT_DONE sp:p/1 PRJ-487
  const rd = run(d, ['status', '--ready', 'sp:p/1']);
  assert.match(rd.stdout, /^DONE sp:p\/1 \(status Done\)/); // the tracker's Done counts as done
  assert.ok(!rd.stdout.includes('READY TO START'), rd.stdout);
  const t = run(d, ['ticket', 'sp:p/1']);
  assert.match(t.stdout, /\bDone\b/);
  assert.ok(!t.stdout.includes('READY TO START'), t.stdout);
  const nx = run(d, ['flow', 'next']);
  assert.ok(!nx.stdout.includes('sp:p/1'), nx.stdout);
  assert.ok(nx.stdout.includes('sp:p/2'), nx.stdout);
  assert.equal(run(d, ['status', '--ready', 'sp:p/2']).stdout.includes('READY TO START'), true);
});

test('M1: the connector shape ({issues:{nodes:[..]}}) is searched by key', () => {
  const d = path.join(BASE, `t${++n}`); fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'c.json'), JSON.stringify({ issues: { nodes: [issue('PRJ-1'), issue('PRJ-2')] } }));
  const r = run(d, ['ingest', 'jira', 'text', 'PRJ-2', 'PRJ-3', '--from-json', 'c.json', '--out', 'jt']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(fs.readFileSync(path.join(d, 'jt', 'PRJ-2.txt'), 'utf8'), /about PRJ-2/);
  assert.match(r.stdout, /not found in the export, nothing written: PRJ-3/);
});
