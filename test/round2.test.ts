// Field report round 2 (4.3.0 retest). Synthetic data only; real runs of bin/plangraph in temp workspaces.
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
const env = (d: string) => ({ ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', CLAUDE_PLUGIN_DATA: path.join(d, '.data') });
const run = (d: string, ...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: d, env: env(d), encoding: 'utf8' });
const git = (d: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: d, env: env(d) });
const put = (d: string, f: string, text: string) => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), text); };
const rows = (d: string, f: string) => readPlanFile(path.join(d, '.plangraph'), f).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const tmp = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-r2-'))); tmps.push(d); return d; };
function clone(dir: string, name: string): void { fs.mkdirSync(dir, { recursive: true }); git(dir, 'init', '-q'); git(dir, 'remote', 'add', 'origin', `https://example.test/acme/${name}.git`); put(dir, 'a.txt', name); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'first'); }

test('R1: two checkbox criteria of an issue become two requirements linked to its task, also when the task is already in the plan', () => {
  const d = tmp(); git(d, 'init', '-q'); assert.equal(run(d, 'setup', 'init').status, 0);
  put(d, '.plangraph/cache/jira.jsonl', `${JSON.stringify({ sys: 'jira:eco', xid: 'PRJ-2', type: 'ticket', fields: { title: 'Build api', status: 'To Do' }, links: [], fp: '0123456789abcdef', seen: '2026-12-01' })}\n`);
  writeHistoryRows(path.join(d, '.plangraph'), 'work_item_detail', [{ v: 1, kind: 'work_item_detail', id: 'jira:PRJ-2', src: { system: 'jira' }, description: '## Acceptance criteria\n\n- ☐ the api answers 200\n- ☐ a bad key answers 401\n', comments: [], changelog: [], attachments: [], worklogs: [], remote_links: [] } as never], { seen: '2026-12-01T00:00:00.000Z' });
  assert.equal(run(d, 'ingest', 'adopt', '--all-open', '--write').status, 0); // the task exists before the criteria are read
  const r = run(d, 'ingest', 'adopt', '--all-open', '--criteria', '--write');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const reqs = rows(d, 'requirements.jsonl');
  assert.equal(reqs.length, 2, r.stdout);
  assert.equal(new Set(reqs.map((x) => x.ref)).size, 2, 'each criterion has its own id');
  const links = rows(d, 'links.jsonl').filter((l) => l.rel === 'satisfies');
  assert.deepEqual(links.map((l) => l.from).sort(), ['sp:adopt-none/PRJ-2', 'sp:adopt-none/PRJ-2']);
  assert.doesNotMatch(r.stdout, /NO_CRITERIA/);
  assert.match(r.stdout, /criteria: 2 loaded from 1 issue/);
  assert.equal(run(d, 'ingest', 'adopt', '--all-open', '--criteria', '--write').status, 0);
  assert.equal(rows(d, 'requirements.jsonl').length, 2, 'a second run adds none');
});

test('R2: --exclude (given twice) keeps a folder out of the repository scan, also after an earlier run recorded it', () => {
  const d = tmp(); git(d, 'init', '-q'); put(d, '.gitignore', 'group/\nold/\nolder/\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'root');
  clone(path.join(d, 'group', 'api'), 'api'); clone(path.join(d, 'old', 'archive'), 'archive'); clone(path.join(d, 'older', 'gone'), 'gone');
  assert.equal(run(d, 'setup', 'takeover', '--no-fetch').status, 0);
  const ids = () => rows(d, 'repos.jsonl').map((x) => String(x.id)).sort();
  assert.ok(ids().includes('repo:archive'));
  const r = run(d, 'setup', 'takeover', '--no-fetch', '--redo', '--exclude', 'old', '--exclude', 'older');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!ids().includes('repo:archive') && !ids().includes('repo:gone'), ids().join() + '\n' + r.stdout.slice(0, 500) + r.stderr.slice(0,300) + fs.readFileSync(path.join(d,'.plangraph/config.json'),'utf8').slice(-300));
  assert.ok(ids().includes('repo:api'));
  const again = run(d, 'setup', 'takeover', '--no-fetch', '--redo'); // the exclusion is remembered
  assert.ok(!ids().includes('repo:archive'), again.stdout.slice(0, 600));
});

function workspace(): string {
  const d = tmp(); git(d, 'init', '-q'); put(d, '.gitignore', 'group/\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'root');
  for (const n of ['api', 'web']) {
    const c = path.join(d, 'group', n); clone(c, n);
    put(c, 'docs/CONVENTIONS.md', '# Conventions\n\n## Rules\n\n- Every handler must validate its input.\n- Secrets must never be logged.\n\n## Acceptance criteria\n\n- CA1: a request without a token is refused.\n');
    put(c, `src/${n}.ts`, 'export {};\n'); put(c, 'package.json', `{"name":"${n}"}\n`); git(c, 'add', '-A'); git(c, 'commit', '-qm', `PRJ-${n === 'api' ? 2 : 3} build the ${n}`);
  }
  return d;
}
const issue = (xid: string, status = 'To Do') => JSON.stringify({ sys: 'jira:eco', xid, type: 'ticket', fields: { title: `Issue ${xid}`, status, story_points: 1 }, links: [], fp: '0123456789abcdef', seen: '2026-12-01' });
function adopted(d: string): void {
  assert.equal(run(d, 'setup', 'init').status, 0);
  put(d, '.plangraph/cache/jira.jsonl', `${issue('PRJ-2')}\n${issue('PRJ-3', 'Done')}\n${issue('PRJ-4')}\n`);
  assert.equal(run(d, 'ingest', 'adopt', '--all-open', '--include-closed', '--write').status, 0);
}

test('R4: setup links tickets to every clone whose commits name them, and derives their modules', () => {
  const d = workspace(); adopted(d);
  const r = run(d, 'setup', 'takeover', '--no-fetch');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const touches = rows(d, 'links.jsonl').filter((l) => l.rel === 'touches' && l.to_type === 'repo').map((l) => `${l.from} ${l.to}`).sort();
  assert.deepEqual(touches, ['sp:adopt-none/PRJ-2 repo:api', 'sp:adopt-none/PRJ-3 repo:web'], r.stdout.slice(0, 900));
  const mods = fs.readFileSync(path.join(d, '.plangraph/modules.jsonl'), 'utf8');
  assert.match(mods, /group\/api\//, mods.slice(0, 400));
  assert.match(mods, /group\/web\//);
});

test('R5: audit finds the code of a task through commits that name its key, says what it could not check, and does not count rules', () => {
  const d = workspace(); adopted(d);
  assert.equal(run(d, 'setup', 'takeover', '--no-fetch').status, 0);
  assert.equal(run(d, 'maintain', 'build').status, 0);
  const r = run(d, 'check', 'audit', '--run');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /code found through commits naming the key: 2 of 3 task\(s\); 1 could not be checked/, r.stdout);
  assert.match(r.stdout, /1 open task\(s\) have a commit naming their key/);
  assert.doesNotMatch(r.stdout, /RULE-/);
});

test('R6: the baseline step succeeds with a rule document inside a nested clone', () => {
  const d = workspace(); adopted(d);
  const r = run(d, 'setup', 'takeover', '--no-fetch');
  assert.doesNotMatch(r.stdout, /baseline: failed/, r.stdout);
});

test('R3: a plan adopted from the tracker is not widened by saved plan documents unless --plans; they are listed with their task counts', () => {
  const d = workspace(); adopted(d);
  put(d, 'group/api/docs/superpowers/plans/2026-01-01-old.md', '# Old Plan\n\n**Goal:** g\n\n---\n\n### Task 1: one\n\n- [ ] **Step 1: x**\n\n### Task 2: two\n\n- [ ] **Step 1: x**\n');
  const count = () => rows(d, 'tickets.jsonl').length;
  const before = count();
  const r = run(d, 'setup', 'takeover', '--no-fetch');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(count(), before, r.stdout.slice(0, 900));
  assert.match(r.stdout, /2026-01-01-old\.md \(2 tasks\)/);
  assert.match(r.stdout, /plans: skipped \(1 saved plan\(s\) with 2 task\(s\) not read/);
  assert.equal(run(d, 'setup', 'takeover', '--no-fetch', '--redo', '--plans').status, 0);
  assert.ok(count() > before, 'with --plans they are read');
});
