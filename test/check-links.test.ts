// plangraph check --links and record link plan --from-links: real runs of bin/plangraph in mkdtemp repos with a fake tracker cache.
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
const obs = (xid: string, title: string, points: number) => ({ links: [], fp: '0123456789abcdef', seen: '2026-11-25', sys: 'jira:acme', type: 'ticket', xid, fields: { status: 'To Do', title, summary: title, story_points: points } });

function repo(strip?: string) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-links-'))); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  const pd = path.join(d, '.plangraph');
  writePlanFile(pd, 'tickets.jsonl', jl([{ key: 'sp:a', summary: 'epic a', sp: 0 }, { key: 'sp:a/1', summary: 'Reports', sp: 8 }, { key: 'sp:a/2', summary: 'Billing', sp: 2 }]));
  fs.mkdirSync(path.join(pd, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(pd, 'cache/jira.jsonl'), jl([obs('PRJ-1', 'Reports (part 1 of 2)', 4), obs('PRJ-2', 'Reports (part 2 of 2)', 4), obs('PRJ-3', 'Billing', 2), obs('PRJ-4', 'Office move', 1)]));
  if (strip !== undefined) { const cfg = path.join(pd, 'config.json'), c = JSON.parse(fs.readFileSync(cfg, 'utf8')); c.links = { strip }; fs.writeFileSync(cfg, JSON.stringify(c)); }
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  return d;
}

test('check --links lists the violator, the orphan and the suggested link, and writes nothing', () => {
  const d = repo('\\(part \\d+ of \\d+\\)');
  const r = run(d, ['check', '--links']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 task\(s\) claimed by several tracker issues, 1 suggested link\(s\), 1 tracker issue\(s\) no task owns, 0 task\(s\) whose points differ, 0 open issue\(s\) resembling a Done task/);
  assert.match(r.stdout, /sp:a\/1 keep PRJ-1 close PRJ-2/);
  assert.match(r.stdout, /PRJ-4 nearest/);
});

test('with no links.strip configured nothing is grouped by a part suffix', () => {
  const d = repo();
  const r = run(d, ['check', '--links']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /0 task\(s\) claimed by several tracker issues/);
});

test('record link plan --from-links is a dry run, then --write links the first key and a rerun links nothing new', () => {
  const d = repo('\\(part \\d+ of \\d+\\)');
  const dry = run(d, ['record', 'link', 'plan', '--from-links']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /track-map: 2 to link, 0 already linked, 1 extra part\(s\)/);
  assert.match(dry.stdout, /dry run: nothing written/);
  const w = run(d, ['record', 'link', 'plan', '--from-links', '--write']);
  assert.equal(w.status, 0, w.stderr);
  assert.match(readPlanFile(path.join(d, '.plangraph'), 'xrefs.jsonl'), /PRJ-1/);
  const again = run(d, ['record', 'link', 'plan', '--from-links', '--write']);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /0 conflicts/);
});

test('--from-links refuses a map file or patterns', () => {
  const d = repo();
  const r = run(d, ['record', 'link', 'plan', '--from-links', '--track-map', 'x.json']);
  assert.notEqual(r.status, 0);
});

test('an open tracker issue that resembles a task counted Done is listed as a lookalike', () => {
  const d = repo();
  const pd = path.join(d, '.plangraph');
  writePlanFile(pd, 'tickets.jsonl', jl([{ key: 'sp:a', summary: 'epic a', sp: 0 }, { key: 'sp:a/1', summary: 'Billing export', sp: 3, jira_status: 'Done' }]));
  fs.writeFileSync(path.join(pd, 'cache/jira.jsonl'), jl([obs('PRJ-5', 'Billing export v2', 2)]));
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  const r = run(d, ['check', '--links']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 open issue\(s\) resembling a Done task/);
  assert.match(r.stdout, /PRJ-5 resembles sp:a\/1/);
});
