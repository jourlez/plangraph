// A tracker key resolves in try, record repair, graph and context: the plan key answers, one line says which ticket tracks the key.
// A known but unscheduled ticket is NOT_PLACED, not unknown; an unknown key says so and exits 1.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { writePlanFile } from './helpers/plan-dir.ts';
import { makeContext } from '../src/context.ts';
import { commands as contextCommands } from '../src/commands/context.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1', PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, encoding: 'utf8', env: { ...ENV, CLAUDE_PLUGIN_DATA: path.join(cwd, '.data') } });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

// sp:p/1 is placed (Ana, S1) and tracked by ECO-1; sp:p/2 is in the plan with no owner or sprint and tracked by ECO-2; ECO-9 is fetched-only (no xref)
function repo() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-keyres-'))); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  const b = path.join(d, '.plangraph');
  writePlanFile(b, 'tickets.jsonl', jl([{ key: 'sp:p/1', title: 'one', points: 1 }, { key: 'sp:p/2', title: 'two', points: 1 }]));
  writePlanFile(b, 'schedule.jsonl', jl([{ version: 'current', key: 'sp:p/1', owner: 'Ana', sprint: 1 }]));
  writePlanFile(b, 'xrefs.jsonl', jl([{ type: 'ticket', id: 'sp:p/1', sys: 'jira', xid: 'ECO-1' }, { type: 'ticket', id: 'sp:p/2', sys: 'jira', xid: 'ECO-2' }]));
  fs.writeFileSync(path.join(b, 'config.json'), JSON.stringify({ first_sprint: 1, end_sprint: 4, caps: { default: 4 } }));
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  return d;
}
const lines = (s: string) => s.trim().split('\n');

test('try with a tracker key gives the verdict of the plan key plus the tracked-by line', () => {
  const d = repo();
  const plan = run(d, ['try', 'sp:p/1', '--sprint', '2']), trk = run(d, ['try', 'ECO-1', '--sprint', '2']);
  assert.equal(trk.status, plan.status, trk.stderr);
  assert.equal(lines(trk.stdout)[0], 'ECO-1 is tracked by sp:p/1');
  assert.equal(lines(trk.stdout).slice(1).join('\n'), plan.stdout.trim());
  assert.ok(!/ECO-1\b.*not in plan/.test(trk.stdout));
  const j = JSON.parse(run(d, ['try', 'ECO-1', '--sprint', '2', '--json']).stdout);
  assert.equal(j.data.key, 'sp:p/1'); assert.equal(j.data.resolved_from, 'ECO-1');
});

test('try on a known but unscheduled ticket says NOT_PLACED and exits 1', () => {
  const d = repo();
  for (const k of ['sp:p/2', 'ECO-2']) {
    const r = run(d, ['try', k, '--sprint', '2']);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /NOT_PLACED: sp:p\/2 is in the plan but has no owner or sprint: run record schedule tracker or ingest plan --owner O --sprint N/);
    assert.ok(!/unknown ticket|not in plan/.test(r.stdout));
  }
  assert.match(run(d, ['try', 'ECO-2', '--sprint', '2']).stdout, /^ECO-2 is tracked by sp:p\/2/);
});

test('try on an unknown key says unknown ticket and exits 1', () => {
  const d = repo();
  const r = run(d, ['try', 'NOPE-1', '--sprint', '2']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /unknown ticket NOPE-1/);
  assert.ok(!/fetched but not linked/.test(r.stdout));
  const j = JSON.parse(run(d, ['try', 'NOPE-1', '--sprint', '2', '--json']).stdout);
  assert.equal(j.ok, false);
});

test('graph and the context digest accept a tracker key', () => {
  const d = repo();
  const g = run(d, ['graph', 'ECO-1']);
  assert.equal(g.status, 0, g.stdout + g.stderr);
  assert.equal(lines(g.stdout)[0], 'ECO-1 is tracked by sp:p/1');
  assert.deepEqual(lines(run(d, ['graph', 'sp:p/1']).stdout), lines(g.stdout).slice(1));
  // the context digest has no public command of its own (ticket composes it): call its handler as the composed answer and the hook do
  const digest = (key: string) => {
    const out: string[] = [], data: unknown[] = [];
    const ctx = makeContext({ cwd: d, env: { ...ENV, CLAUDE_PLUGIN_DATA: path.join(d, '.data') }, io: { out: (l) => out.push(l), err: () => {}, data: (x) => data.push(x) } });
    try { return { code: contextCommands.context?.run(ctx, { values: {}, positionals: [key] } as never), out: out.join('\n').split('\n'), data: data[0] as Record<string, unknown> }; } finally { ctx[Symbol.dispose](); }
  };
  const c = digest('ECO-1');
  assert.equal(c.code, 0);
  assert.equal(c.out[0], 'ECO-1 is tracked by sp:p/1');
  assert.match(c.out.join('\n'), /context sp:p\/1/);
  assert.equal(c.data.resolved_from, 'ECO-1');
  assert.equal(digest('sp:p/1').data.resolved_from, undefined);
  const cu = digest('NOPE-1');
  assert.equal(cu.code, 1); assert.match(cu.out[0] as string, /^unknown ticket NOPE-1/);
  assert.equal(JSON.parse(run(d, ['graph', 'ECO-1', '--json']).stdout).data.resolved_from, 'ECO-1');
  const u = run(d, ['graph', 'NOPE-1']);
  assert.equal(u.status, 1); assert.match(u.stdout, /unknown ticket NOPE-1/);
});

test('record repair with a tracker key stores nothing under the tracker key', () => {
  const d = repo();
  const r = run(d, ['record', 'repair', 'ECO-1', '--sprint', '2']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(lines(r.stdout)[0], 'ECO-1 is tracked by sp:p/1');
  assert.match(r.stdout, /^sp:p\/1 Ana S1 > Ana S2$/m);
  const db = new DatabaseSync(path.join(d, '.plangraph', 'plangraph.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) c FROM schedule WHERE key='ECO-1'").get()?.c, 0);
    assert.equal(db.prepare("SELECT sprint FROM schedule WHERE key='sp:p/1' AND version='current'").get()?.sprint, 2);
  } finally { db.close(); }
  const u = run(d, ['record', 'repair', 'ECO-2', '--sprint', '2']);
  assert.equal(u.status, 1); assert.match(u.stdout, /NOT_PLACED: sp:p\/2 is in the plan but has no owner or sprint/);
});
