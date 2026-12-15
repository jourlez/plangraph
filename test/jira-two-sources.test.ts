// Two Jira sources in one plan: the same key under two aliases keeps two rows labelled by system, and `check --drift` does not mix them up.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
let BASE = '';
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', SOURCE_DATE_EPOCH: '1795305600', ...GIT });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 170000 });
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const issue = (summary: string, extra: string[] = []) => JSON.stringify({ issues: ['T-1', ...extra].map((key) => ({ key, fields: { summary, status: { name: 'To Do' } } })) });

before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-two-src-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

test('the same key from two Jira sources keeps two rows, one per system label, and drift does not mix them up', () => {
  const d = path.join(BASE, 'r'); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  put(d, '.plangraph/tickets.jsonl', JSON.stringify({ key: 'T-1', sp: 1 }) + '\n');
  adoptPlanDir(path.join(d, '.plangraph'));
  put(d, 'a.json', issue('Summary from site A', ['T-9'])); put(d, 'b.json', issue('Summary from site B'));
  for (const [f, alias] of [['a.json', 'site-a'], ['b.json', 'site-b']]) {
    const r = run(d, ['ingest', 'saved', '--sys', 'jira', f as string, '--tenant', alias as string, '--allow-duplicate']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  const b = run(d, ['maintain', 'build']);
  assert.equal(b.status, 0, b.stdout + b.stderr);
  const h = new DatabaseSync(path.join(d, '.plangraph/plangraph.sqlite'), { readOnly: true });
  try {
    const rows = h.prepare("SELECT sys, xid FROM obs WHERE xid = 'T-1' ORDER BY sys").all() as { sys: string; xid: string }[];
    assert.deepEqual(rows.map((r) => r.sys), ['jira:site-a', 'jira:site-b']);
  } finally { h.close(); }
  const c = run(d, ['check', '--drift']);
  const out = c.stdout + c.stderr;
  assert.doesNotMatch(out, /mix|ambiguous|collision|duplicate key/i, out);
  assert.ok(c.status === 0 || c.status === 1, `unexpected exit ${c.status}: ${out}`);
  // site A also fetched T-9 (not in the plan): drift must report it for site A only; site B's one issue stays linked with nothing fetched-only
  assert.match(out, /jira:site-a: 2 fetched, 1 linked to a plan ticket, 1 fetched only,/, out);
  assert.match(out, /jira:site-b: 1 fetched, 1 linked to a plan ticket, 0 fetched only,/, out);
});

// Drift output keeps every summary line: the coverage, TRACKER_ONLY and the two hints come before the findings, the "... more" tail is last.
const jl = (rows: readonly object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
let nRepo = 0;
/** A plan of `linked` tasks (T-1..), each owned by `ana` and linked to PRJ-n, plus `extra` fetched issues with no plan task; every cached issue has the assignee Alex Rivera and no sprint field. */
function driftRepo(linked: number, extra: number): string {
  const d = path.join(BASE, `d${nRepo++}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  const b = path.join(d, '.plangraph');
  const ids = Array.from({ length: linked }, (_, i) => i + 1);
  fs.writeFileSync(path.join(b, 'tickets.jsonl'), jl(ids.map((i) => ({ key: `T-${i}`, sp: 1 }))));
  fs.writeFileSync(path.join(b, 'xrefs.jsonl'), jl(ids.map((i) => ({ type: 'ticket', id: `T-${i}`, sys: 'jira', xid: `PRJ-${i}` }))));
  fs.writeFileSync(path.join(b, 'schedule.jsonl'), jl(ids.map((i) => ({ version: 'current', key: `T-${i}`, owner: 'ana', sprint: 1 }))));
  const cached = [...ids.map((i) => `PRJ-${i}`), ...Array.from({ length: extra }, (_, i) => `PRJ-${900 + i}`)];
  fs.mkdirSync(path.join(b, 'cache'));
  fs.writeFileSync(path.join(b, 'cache/jira.jsonl'), jl(cached.map((xid) => ({ xid, fields: { status: 'To Do', assignee: 'Alex Rivera' }, links: [], fp: '0123456789abcdef', seen: '2026-11-25', sys: 'jira:acme', type: 'ticket' }))));
  adoptPlanDir(b);
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  return d;
}

test('drift without -v: TRACKER_ONLY, the unmapped hint and the sprint hint are printed ahead of the findings', () => {
  const d = driftRepo(2, 1);
  const r = run(d, ['check', '--drift']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const lines = r.stdout.split('\n');
  const at = (re: RegExp): number => lines.findIndex((l) => re.test(l));
  const first = at(/^UNMAPPED_ASSIGNEE T-/);
  assert.ok(first > 0, r.stdout);
  assert.ok(at(/^jira:acme: 3 fetched, 2 linked to a plan ticket, 1 fetched only,/) >= 0 && at(/^jira:acme: 3 fetched/) < first, r.stdout);
  assert.ok(at(/^TRACKER_ONLY jira:acme: 1 tracker issues have no plan task/) >= 0 && at(/^TRACKER_ONLY /) < first, r.stdout);
  assert.ok(at(/^2 assignees are unmapped: run plangraph status --identities --propose$/) >= 0 && at(/assignees are unmapped/) < first, r.stdout);
  assert.ok(at(/^sprint drift not checked: the fetched issues carry no sprint field; request the sprint field$/) >= 0 && at(/^sprint drift not checked/) < first, r.stdout);
});

test('drift past the 40-line bound: the summary lines survive and the "... more" tail is the last line', () => {
  const d = driftRepo(45, 3);
  const r = run(d, ['check', '--drift']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const lines = r.stdout.split('\n').filter((l) => l !== '');
  assert.match(lines[lines.length - 1] as string, /^\.\.\. \d+ more/, r.stdout);
  assert.ok(lines.some((l) => l.startsWith('TRACKER_ONLY ')), r.stdout);
  assert.ok(lines.some((l) => /^45 assignees are unmapped: run plangraph status --identities --propose$/.test(l)), r.stdout);
  assert.ok(lines.some((l) => l.startsWith('sprint drift not checked: ')), r.stdout);
});
