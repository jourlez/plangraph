// record link plan --track-map FILE --id-pattern RE [--epic-pattern RE] [--write]: bulk-link plan tickets to Jira keys from a map file in the repository.
// Dry run unless --write. Real runs of bin/plangraph in mkdtemp repos.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { readPlanFile, writePlanFile } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, encoding: 'utf8', env: { ...ENV, CLAUDE_PLUGIN_DATA: path.join(cwd, '.data') } });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const ID = '^T:([a-z0-9-]+)#(\\d+)(?:\\.p\\d+)?$', EPIC = '^E:([a-z0-9-]+)$';

function repo(map: object = { 'E:a': 'PRJ-1', 'T:a#1.p1': 'PRJ-2', 'T:a#1.p2': 'PRJ-3', 'T:a#2': 'PRJ-4', 'T:gone#9': 'PRJ-5' }) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-trackmap-'))); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  writePlanFile(path.join(d, '.plangraph'), 'tickets.jsonl', jl([{ key: 'sp:a', title: 'epic a', points: 0 }, { key: 'sp:a/1', title: 'one', points: 1 }, { key: 'sp:a/2', title: 'two', points: 1 }]));
  fs.mkdirSync(path.join(d, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(d, 'docs/keys.json'), JSON.stringify(map));
  return d;
}
const xrefs = (d: string) => { try { return readPlanFile(path.join(d, '.plangraph'), 'xrefs.jsonl'); } catch { return ''; } };
const link = (d: string, extra: string[] = []) => run(d, ['record', 'link', 'plan', '--track-map', 'docs/keys.json', '--id-pattern', ID, '--epic-pattern', EPIC, ...extra]);

test('a dry run reports what would be linked and writes nothing', () => {
  const d = repo();
  const r = link(d);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /track-map: 3 to link, 0 already linked, 1 extra part\(s\) of a split task, 1 not in the plan, 0 conflicts, 0 ignored, 0 not a Jira key/);
  assert.match(r.stdout, /dry run: nothing written; add --write/);
  assert.equal(xrefs(d), '');
});

test('--write links the first part and the epic, a second run links nothing new', () => {
  const d = repo();
  let r = link(d, ['--write']);
  assert.equal(r.status, 0, r.stderr);
  const rows = xrefs(d).trim().split('\n').map((l) => JSON.parse(l)).map((x) => `${x.id} ${x.xid}`).sort();
  assert.deepEqual(rows, ['sp:a PRJ-1', 'sp:a/1 PRJ-2', 'sp:a/2 PRJ-4']);
  assert.match(r.stdout, /linked 3/);
  const before = xrefs(d);
  r = link(d, ['--write']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /track-map: 0 to link, 3 already linked/);
  assert.equal(xrefs(d), before);
});

test('refusals exit 2 and write nothing', () => {
  const d = repo();
  const bad = (args: string[], msg: RegExp) => { const r = run(d, ['record', 'link', 'plan', ...args]); assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, msg); assert.equal(xrefs(d), ''); };
  bad(['--track-map', 'docs/keys.json'], /--id-pattern/);
  bad(['--track-map', 'docs/keys.json', '--id-pattern', '^(a+)+$'], /--id-pattern .*backtrack/);
  bad(['--track-map', 'docs/keys.json', '--id-pattern', '^T:(.+)$'], /two capture groups/);
  bad(['--track-map', 'docs/keys.json', '--id-pattern', ID, '--epic-pattern', '^E:x$'], /--epic-pattern .*one capture group/);
  bad(['--track-map', '../outside.json', '--id-pattern', ID], /outside|inside|repository/i);
  bad(['--track-map', 'docs/missing.json', '--id-pattern', ID], /cannot read|no such/i);
  bad(['sp:a/1', '--track-map', 'docs/keys.json', '--id-pattern', ID], /takes no ticket/);
  bad(['--track-map', 'docs/keys.json', '--id-pattern', ID, '--track', 'PRJ-9'], /cannot be combined/);
  fs.writeFileSync(path.join(d, 'docs/arr.json'), '[1]');
  bad(['--track-map', 'docs/arr.json', '--id-pattern', ID], /JSON object/);
  fs.writeFileSync(path.join(d, 'docs/vals.json'), JSON.stringify({ 'T:a#1': 5 }));
  bad(['--track-map', 'docs/vals.json', '--id-pattern', ID], /string/);
});

test('a conflict is reported and nothing is replaced; --write still links the rest', () => {
  const d = repo({ 'T:a#1': 'PRJ-2', 'T:a#2': 'PRJ-2' });
  const r = link(d, ['--write']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 conflicts/);
  assert.equal(xrefs(d).trim().split('\n').length, 1);
});
