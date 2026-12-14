// ingest jira import reads what ingest jira pull --out writes (a JSONL snapshot, even when the file is named .json), not only issue JSON.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { importIssues } from '../lib/jira/snapshot.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
let BASE = '';
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', SOURCE_DATE_EPOCH: '1795305600', ...GIT });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 170000 });
before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-jis-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

const issue = (key: string, status: string, updated: string, extra: Record<string, unknown> = {}) => ({ key, summary: `s ${key}`, status, assignee: '', updated, resolutiondate: '', issuelinks: [], ...extra });
const snap = (issues: unknown[]) => [JSON.stringify({ schema: 1, meta: { jql: 'project = ABC', fetched_at: '2026-11-05T00:00:00.000Z', mode: 'scoped', complete: true, pull: 'full' } }), ...issues.map((i) => JSON.stringify(i))].join('\n') + '\n';

test('a pull snapshot named x.json is an input of ingest jira import', () => {
  const d = fs.mkdtempSync(path.join(BASE, 'r-')); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  fs.writeFileSync(path.join(d, 'x.json'), snap([issue('ABC-1', 'Done', '2026-11-03T10:00:00.000+0000'), issue('ABC-2', 'To Do', '2026-11-03T10:00:00.000+0000')]));
  const r = run(d, ['ingest', 'jira', 'import', 'x.json', '--out', 'out.jsonl']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /imported 2 issue\(s\)/);
  const lines = fs.readFileSync(path.join(d, 'out.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.slice(1).map((i) => i.key), ['ABC-1', 'ABC-2']);
});

test('importing a snapshot keeps a newer copy, and the sprint and story points the incoming issue lacks', () => {
  const d = fs.mkdtempSync(path.join(BASE, 'r-')); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  fs.writeFileSync(path.join(d, 'a.jsonl'), snap([issue('ABC-1', 'Done', '2026-11-03T10:00:00.000+0000', { sprint: [{ id: 4, name: 'S4', state: 'closed' }], story_points: 3 }), issue('ABC-2', 'Done', '2026-11-04T10:00:00.000+0000')]));
  fs.writeFileSync(path.join(d, 'b.jsonl'), snap([issue('ABC-1', 'In Progress', '2026-11-03T12:00:00.000+0000'), issue('ABC-2', 'To Do', '2026-11-01T10:00:00.000+0000')]));
  assert.equal(run(d, ['ingest', 'jira', 'import', 'a.jsonl', '--out', 'out.jsonl']).status, 0);
  assert.equal(run(d, ['ingest', 'jira', 'import', 'b.jsonl', '--out', 'out.jsonl']).status, 0);
  const by = Object.fromEntries(fs.readFileSync(path.join(d, 'out.jsonl'), 'utf8').trim().split('\n').slice(1).map((l) => { const i = JSON.parse(l); return [i.key, i]; }));
  assert.equal(by['ABC-1'].status, 'In Progress'); assert.equal(by['ABC-1'].sprint[0].name, 'S4'); assert.equal(by['ABC-1'].story_points, 3);
  assert.equal(by['ABC-2'].status, 'Done', 'an older copy never replaces a newer one');
});

test('a file that is neither issue JSON nor a snapshot is still refused, naming both formats', () => {
  const d = fs.mkdtempSync(path.join(BASE, 'r-')); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  fs.writeFileSync(path.join(d, 'bad.json'), 'not json\n');
  const r = run(d, ['ingest', 'jira', 'import', 'bad.json', '--out', 'out.jsonl']);
  assert.equal(r.status, 2);
  assert.match(r.stdout + r.stderr, /snapshot/);
});

test('a connector page with hasNextPage true imports as partial', () => {
  const node = { key: 'T-1', fields: { summary: 's', status: { name: 'To Do' } } };
  const r = importIssues(null, { issues: { nodes: [node], pageInfo: { hasNextPage: true } } } as never);
  assert.equal(r.snapshot.meta.complete, false);
});
