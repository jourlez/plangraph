// 2.7.0: `status --sprint N -v` lists the tickets each person holds in the sprint (plan key, tracker key when one tracks it, title), under the
// per-person load line; without -v the view stays the terse load lines.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
let BASE = '';
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', NODE_DISABLE_COMPILE_CACHE: '1' });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 120000 });
const jl = (rows: readonly object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-stl-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

function project(): string {
  const d = path.join(BASE, 'r'); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  put(d, '.plangraph/tickets.jsonl', jl([{ key: 'sp:p/1', sp: null, summary: 'Build the parser' }, { key: 'sp:p/2', sp: null, summary: 'Write the docs' }, { key: 'sp:p/3', sp: null, summary: 'Other sprint' }]));
  put(d, '.plangraph/schedule.jsonl', jl([{ version: 'current', key: 'sp:p/1', owner: 'ana', sprint: 5 }, { version: 'current', key: 'sp:p/2', owner: 'ana', sprint: 5 }, { version: 'current', key: 'sp:p/3', owner: 'ana', sprint: 6 }]));
  put(d, '.plangraph/xrefs.jsonl', jl([{ type: 'ticket', id: 'sp:p/1', sys: 'jira:acme', xid: 'PRJ-11', src: 'hand', seen: '2026-11-22' }]));
  adoptPlanDir(path.join(d, '.plangraph'));
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  return d;
}

test('status --sprint N -v lists each person\'s tickets with the tracker key; plain keeps the load lines only', () => {
  const d = project();
  const plain = run(d, ['status', '--sprint', '5']); assert.equal(plain.status, 0, plain.stderr);
  assert.ok(!plain.stdout.includes('sp:p/1'), plain.stdout);
  const v = run(d, ['status', '--sprint', '5', '-v']); assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /^ana: .*\(2 tickets\)$/m);
  assert.match(v.stdout, /^ {2}sp:p\/1 PRJ-11 /m); assert.match(v.stdout, /Build the parser/);
  assert.match(v.stdout, /^ {2}sp:p\/2 /m); assert.ok(!v.stdout.includes('sp:p/3'), 'a ticket of another sprint is not listed');
});
