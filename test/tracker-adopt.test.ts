// ingest adopt: plan tasks from fetched tracker issues. Synthetic data; real runs of bin/plangraph in a temp repo.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { readPlanFile } from './helpers/plan-dir.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', CLAUDE_PLUGIN_DATA: path.join(cwd, '.data') } });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const obs = (xid: string, fields: Record<string, unknown>, links: object[] = []) => ({ sys: 'jira:eco', xid, type: 'ticket', fields, links, fp: '0123456789abcdef', seen: '2026-12-01' });
const rows = (d: string, f: string) => readPlanFile(path.join(d, '.plangraph'), f).split('\n').filter(Boolean).map((l) => JSON.parse(l));

function world(): string {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-adopt-'))); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  const p = path.join(d, '.plangraph');
  fs.mkdirSync(path.join(p, 'cache'), { recursive: true });
  const base = { sprint_name: 'Acme Sprint 5', status: 'To Do' };
  fs.writeFileSync(path.join(p, 'cache/jira.jsonl'), jl([
    obs('PRJ-1', { title: 'Platform', issue_type: 'Epic', status: 'To Do' }),
    obs('PRJ-2', { ...base, title: 'Build api', parent: 'PRJ-1', assignee: 'Josué Rojas', story_points: 3 }, [{ rel: 'x-jira/blocks', sys: 'jira:eco', xid: 'PRJ-3' }]),
    obs('PRJ-3', { ...base, title: 'Build web', parent: 'PRJ-1', assignee: 'Alex Rivera', story_points: '5' }),
    obs('PRJ-4', { ...base, title: 'Done thing', parent: 'PRJ-1', status: 'Done', story_points: 1 }),
    obs('PRJ-5', { ...base, title: 'Other epic task', parent: 'PRJ-9', story_points: 2 }),
  ]));
  return d;
}

test('adopt previews by default and writes nothing', () => {
  const d = world();
  const r = run(d, ['ingest', 'adopt', '--epic', 'PRJ-1']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /2 issue\(s\) in scope/);
  assert.match(r.stdout, /2 to adopt/);
  assert.match(r.stdout, /1 blocker edge/);
  assert.match(r.stdout, /Josué Rojas as person josue-rojas/);
  assert.match(r.stdout, /dry run: nothing written/);
  assert.equal(rows(d, 'tickets.jsonl').filter((t) => String(t.key).startsWith('sp:adopt')).length, 0);
});

test('adopt --write makes tasks with points, blockers, people, owners and sprints, and a second run changes nothing', () => {
  const d = world();
  const r = run(d, ['ingest', 'adopt', '--epic', 'PRJ-1', '--write']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const t = rows(d, 'tickets.jsonl'), by = (k: string) => t.find((x) => x.key === k);
  assert.equal(by('sp:adopt-prj-1')?.summary, 'Platform');
  assert.equal(by('sp:adopt-prj-1/PRJ-2')?.sp, 3);
  assert.equal(by('sp:adopt-prj-1/PRJ-3')?.sp, 5);
  assert.equal(by('sp:adopt-prj-1/PRJ-4'), undefined, 'a closed issue is not adopted');
  assert.equal(by('sp:adopt-prj-9/PRJ-5'), undefined, 'another epic is out of scope');
  assert.deepEqual(rows(d, 'edges.jsonl').map((e) => [e.consumer, e.producer]), [['sp:adopt-prj-1/PRJ-3', 'sp:adopt-prj-1/PRJ-2']]);
  assert.deepEqual(rows(d, 'xrefs.jsonl').map((x) => [x.id, x.xid]).sort(), [['sp:adopt-prj-1/PRJ-2', 'PRJ-2'], ['sp:adopt-prj-1/PRJ-3', 'PRJ-3']]);
  assert.deepEqual(rows(d, 'schedule.jsonl').map((s) => [s.key, s.owner, s.sprint]).sort(), [['sp:adopt-prj-1/PRJ-2', 'josue-rojas', 5], ['sp:adopt-prj-1/PRJ-3', 'alex-rivera', 5]]);
  const before = JSON.stringify([rows(d, 'tickets.jsonl'), rows(d, 'edges.jsonl'), rows(d, 'xrefs.jsonl'), rows(d, 'schedule.jsonl')]);
  const again = run(d, ['ingest', 'adopt', '--epic', 'PRJ-1', '--write']);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /0 to adopt/);
  assert.equal(JSON.stringify([rows(d, 'tickets.jsonl'), rows(d, 'edges.jsonl'), rows(d, 'xrefs.jsonl'), rows(d, 'schedule.jsonl')]), before);
});

test('adopt needs a scope', () => {
  const d = world();
  const r = run(d, ['ingest', 'adopt']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--epic KEY/);
});

test('adopt reads blockers from the history tier too (`ingest source jira` stores them as edges)', () => {
  const d = world();
  const p = path.join(d, '.plangraph');
  writeHistoryRows(p, 'edge', [{ v: 1, kind: 'edge', id: 'blocks|jira:PRJ-3|jira:PRJ-2', src: { system: 'jira', tenant: 'eco' }, type: 'blocks', from: 'jira:PRJ-3', to: 'jira:PRJ-2', evidence: [{ kind: 'declared', ref: 'issuelink:1' }], confidence: 'declared', confidence_history: [] } as never], { seen: '2026-12-01T00:00:00.000Z' });
  const r = run(d, ['ingest', 'adopt', '--epic', 'PRJ-1', '--write']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(rows(d, 'edges.jsonl').some((e) => e.consumer === 'sp:adopt-prj-1/PRJ-2' && e.producer === 'sp:adopt-prj-1/PRJ-3'), 'PRJ-3 blocks PRJ-2');
});

test('adopt --criteria turns a description\'s acceptance criteria into requirements; a second run adds none', () => {
  const d = world(), p = path.join(d, '.plangraph');
  writeHistoryRows(p, 'work_item_detail', [{ v: 1, kind: 'work_item_detail', id: 'jira:PRJ-2', src: { system: 'jira', tenant: 'eco' }, description: 'Why.\n\n## Acceptance criteria\n\n- CA1: the api answers 200\n- CA2: a bad key answers 401\n\n## Notes\n\n- not a criterion\n', comments: [], changelog: [], attachments: [], worklogs: [], remote_links: [] } as never], { seen: '2026-12-01T00:00:00.000Z' });
  const preview = run(d, ['ingest', 'adopt', '--epic', 'PRJ-1', '--criteria']);
  assert.match(preview.stdout, /criteria: 1 of 2 issue\(s\) in scope have/);
  assert.equal(fs.existsSync(path.join(d, 'docs/plangraph/tracker/PRJ-2.md')), false, 'a preview writes nothing');
  const r = run(d, ['ingest', 'adopt', '--epic', 'PRJ-1', '--criteria', '--write']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const texts = () => rows(d, 'requirements.jsonl').map((x) => String(x.text)).sort();
  assert.equal(texts().length, 2, r.stdout);
  assert.ok(!texts().some((t) => t.includes('not a criterion')));
  assert.equal(run(d, ['ingest', 'adopt', '--epic', 'PRJ-1', '--criteria', '--write']).status, 0);
  assert.equal(texts().length, 2);
});
