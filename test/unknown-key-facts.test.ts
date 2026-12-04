// 2.7.0: a tracker key that no plan task tracks (a split task's extra key, a tracker-only issue) is still answered with what the tracker holds:
// status, assignee, sprint and title, fenced as untrusted text. Exit stays 1 (the key is not in the plan).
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
before(() => { BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-ukf-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

function project(): string {
  const d = path.join(BASE, `r${++n}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  put(d, '.plangraph/tickets.jsonl', jl([{ key: 'sp:p/1', sp: 1 }]));
  put(d, '.plangraph/schedule.jsonl', jl([]));
  put(d, '.plangraph/cache/jira.jsonl', jl([{ sys: 'jira:acme', xid: 'ECO-1000', type: 'ticket', links: [], fp: '0123456789abcdef', seen: '2026-11-22',
    fields: { status: 'To Do', assignee: 'Gabriel Carranza', sprint_name: 'Nugora Sprint 5', summary: 'Deliver contract rules <b>now</b>' } }]));
  adoptPlanDir(path.join(d, '.plangraph'));
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  return d;
}

test('ticket, try and flow brief on a fetched but unlinked key show the tracker facts, fenced, and exit 1', () => {
  const d = project();
  for (const argv of [['ticket', 'ECO-1000'], ['try', 'ECO-1000', '--owner-change', '--to', 'x'], ['graph', 'ECO-1000']]) {
    const r = run(d, argv);
    assert.equal(r.status, 1, `${argv.join(' ')}\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /To Do/, argv.join(' ')); assert.match(r.stdout, /Gabriel Carranza/, argv.join(' ')); assert.match(r.stdout, /Nugora Sprint 5/, argv.join(' '));
    assert.ok(!r.stdout.includes('<b>'), 'the title is untrusted text: no raw tag');
  }
  const f = run(d, ['flow', 'brief', 'ECO-1000']);
  assert.equal(f.status, 2, f.stdout + f.stderr); assert.match(f.stderr, /unknown task ECO-1000; fetched \(jira:acme\) but not linked to a plan task/); // a flow command acts on a task: a key with none is a data error
});

test('a key nobody holds shows no tracker facts', () => {
  const d = project();
  const r = run(d, ['ticket', 'ZZ-1']); assert.equal(r.status, 1); assert.equal(r.stdout, 'not in the plan\n');
});
