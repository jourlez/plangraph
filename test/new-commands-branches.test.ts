// The branches of the commands added in 4.3.0 that their main tests leave out. Synthetic data; real runs of bin/plangraph in temp repos.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { completenessLines } from '../src/commands/completeness.ts';
import { workspaceRepos } from '../src/commands/workspace-repos.ts';
import { readPlanFile, writePlanFile } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-br-'))); tmps.push(d); return d; };
const env = (d: string) => ({ ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', CLAUDE_PLUGIN_DATA: path.join(d, '.data') });
const run = (d: string, ...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: d, env: env(d), encoding: 'utf8' });
const git = (d: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: d, env: env(d) });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const rows = (d: string, f: string) => readPlanFile(path.join(d, '.plangraph'), f).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const put = (d: string, f: string, text: string) => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), text); };
function repo(): string { const d = tmp(); git(d, 'init', '-q'); assert.equal(run(d, 'setup', 'init').status, 0); return d; }
const obs = (xid: string, fields: Record<string, unknown>, links: object[] = [], sys = 'jira:eco') => ({ sys, xid, type: 'ticket', fields, links, fp: '0123456789abcdef', seen: '2026-12-01' });

test('completenessLines: one line when every layer holds rows, two when one is empty', () => {
  assert.equal(completenessLines([{ name: 'a', count: 1, fill: 'x' }]).length, 1);
  assert.match(completenessLines([{ name: 'a', count: 0, fill: 'run x' }])[1] as string, /a: run x/);
});

test('workspaceRepos: an unreadable root is empty; a clone without a remote is kept; an absolute exclude works', () => {
  assert.deepEqual(workspaceRepos(path.join(tmp(), 'nope'), '/g').repos, []);
  const root = tmp();
  for (const n of ['a', 'b', 'node_modules', '.hidden']) { fs.mkdirSync(path.join(root, n)); git(path.join(root, n), 'init', '-q'); }
  assert.deepEqual(workspaceRepos(root, path.join(root, 'b')).repos.map((r) => path.basename(r)), ['a']);
  assert.deepEqual(workspaceRepos(root, '/g', [path.join(root, 'a')]).repos.map((r) => path.basename(r)), ['b']);
});

test('adopt: no observation, a bad epic, closed issues on request, --sys, long lists, names that collide, no epic, odd links', () => {
  const d = repo();
  assert.match(run(d, 'ingest', 'adopt', '--all-open').stdout, /no fetched tracker issue/);
  assert.notEqual(run(d, 'ingest', 'adopt', '--epic', 'nope').status, 0);
  const many = Array.from({ length: 30 }, (_, i) => obs(`PRJ-${i + 10}`, { title: '', summary: '', status: 'To Do' }));
  put(d, '.plangraph/cache/jira.jsonl', jl([
    obs('PRJ-1', { status: 'To Do', assignee: 'Sam Lee', story_points: 1, sprint_name: 'S 1' }, [{ rel: 'x-jira/blocks', sys: 'jira:eco', xid: 'PRJ-1' }, { rel: 'x-jira/relates', sys: 'jira:eco', xid: 'PRJ-2' }]),
    obs('PRJ-2', { status: 'Done', assignee: 'Sam  Lee', summary: 'two' }, [{ rel: 'x-jira/blocks', sys: 'jira:eco', xid: 'PRJ-1' }]),
    obs('PRJ-3', { status: 'To Do', assignee: '!!!', parent: 'PRJ-99' }),
    ...many,
    obs('OTH-1', { status: 'To Do' }, [], 'jira:other'),
  ]));
  const pre = run(d, 'ingest', 'adopt', '--all-open', '--include-closed', '--sys', 'jira:eco');
  assert.equal(pre.status, 0, pre.stderr);
  assert.match(pre.stdout, /all open, closed too/);
  assert.match(pre.stdout, /more not shown/);
  const w = run(d, 'ingest', 'adopt', '--all-open', '--include-closed', '--sys', 'jira:eco', '--write');
  assert.equal(w.status, 0, w.stdout + w.stderr);
  const people = rows(d, 'people.jsonl').map((p) => p.id);
  assert.ok(people.includes('sam-lee') && people.includes('sam-lee-2'), people.join());
  assert.ok(rows(d, 'tickets.jsonl').some((t) => t.key === 'sp:adopt-none/PRJ-1'));
  assert.equal(run(d, 'ingest', 'adopt', '--all-open', '--include-closed', '--sys', 'jira:eco', '--write').status, 0);
});

test('audit -v: finished open work, a Done task over an open blocker, uncovered criteria, no requirements', () => {
  const d = repo();
  put(d, 'src/a.ts', 'x\n');
  put(d, 'docs/p.md', '# P Plan\n\n**Goal:** g\n\n---\n\n### Task 1: one\n\n**Files:**\n- Create: `src/a.ts`\n\n**Interfaces:**\n- Produces: `f()`\n\n- [ ] **Step 1: x**\n\n### Task 2: two\n\n**Interfaces:**\n- Consumes: Task 1\n\n- [ ] **Step 1: x**\n');
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'PRJ-5 one');
  assert.equal(run(d, 'ingest', 'plan', 'docs/p.md').status, 0);
  assert.equal(run(d, 'record', 'link', 'plan', 'sp:p/1', '--track', 'PRJ-5').status, 0);
  assert.equal(run(d, 'maintain', 'build').status, 0);
  const none = run(d, 'check', 'audit', '--run', '-v');
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.match(none.stdout, /1 open task\(s\) have a commit naming their key/);
  assert.match(none.stdout, /no requirement is stored/);
  put(d, 'docs/r.md', '# R\n\n## Acceptance criteria\n\n- CA1: a\n');
  assert.equal(run(d, 'ingest', 'requirements', 'docs/r.md').status, 0);
  put(d, '.plangraph/cache/jira.jsonl', jl([obs('PRJ-5', { status: 'To Do' }), obs('PRJ-6', { status: 'Done' })]));
  assert.equal(run(d, 'record', 'link', 'plan', 'sp:p/2', '--track', 'PRJ-6').status, 0);
  assert.equal(run(d, 'maintain', 'build').status, 0);
  const r = run(d, 'check', 'audit', '--run');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /done, blocked by open/);
  assert.match(r.stdout, /criteria no task covers/);
});

test('infra: nothing to scan, a long list, an excluded folder, a ticket known only by its xref', () => {
  const bare = tmp();
  assert.equal(run(bare, 'setup', 'init').status, 0);
  assert.match(run(bare, 'ingest', 'infra').stdout, /no git repository/);
  const d = repo();
  put(d, 'many.tf', Array.from({ length: 45 }, (_, i) => `resource "x_y" "r${i}" {\n}\n`).join(''));
  put(d, 'app.yaml', 'kind: thing\n');
  fs.mkdirSync(path.join(d, 'sub')); git(path.join(d, 'sub'), 'init', '-q'); put(d, 'sub/b.tf', 'module "m" {\n}\n'); git(path.join(d, 'sub'), 'add', '-A');
  git(d, 'add', 'many.tf', 'app.yaml'); git(d, 'commit', '-qm', 'PRJ-8 many');
  writePlanFile(path.join(d, '.plangraph'), 'xrefs.jsonl', '{"type":"ticket","id":"sp:x/1","sys":"jira","xid":"PRJ-8"}\n');
  const dry = run(d, 'ingest', 'infra', '--dry-run');
  assert.match(dry.stdout, /more not shown/);
  assert.match(dry.stdout, /2 repositories/);
  assert.match(run(d, 'ingest', 'infra', '--dry-run', '--exclude', 'sub').stdout, /1 repository/);
  const w = run(d, 'ingest', 'infra');
  assert.equal(w.status, 0, w.stdout + w.stderr);
  assert.match(w.stdout, /45 of them from tickets/, w.stdout.slice(-400) + w.stderr);
});

test('audit: a workspace whose root is no repository, a clone with no commit, evidence in a test file, finished list and blockers capped', () => {
  const d = tmp();
  assert.equal(run(d, 'setup', 'init').status, 0);
  fs.mkdirSync(path.join(d, 'app')); git(path.join(d, 'app'), 'init', '-q');
  assert.equal(run(d, 'maintain', 'build').status, 0);
  assert.match(run(d, 'check', 'audit').stdout, /audit preview/);
  put(d, 'docs/r.md', '# R\n\n## Acceptance criteria\n\n- CA1: a\n- CA2: b\n');
  assert.equal(run(d, 'ingest', 'requirements', 'docs/r.md').status, 0);
  assert.equal(run(d, 'maintain', 'build').status, 0);
  const none = run(d, 'check', 'audit', '--run', '-v');
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.match(none.stdout, /2 of 2 criteria are named by no test file/);
  put(d, 'app/test/x.test.js', '// CA1 CA2\n'); git(path.join(d, 'app'), 'add', '-A');
  const all = run(d, 'check', 'audit', '--run');
  assert.match(all.stdout, /0 of 2 criteria are named by no test file/, all.stdout);
});

test('audit: no repository anywhere, a clone git cannot log, and -v over uncovered criteria and wrong blockers', () => {
  const bare = tmp();
  assert.equal(run(bare, 'setup', 'init').status, 0);
  put(bare, 'docs/p.md', '# P Plan\n\n### Task 1: one\n\n**Interfaces:**\n- Produces: `f()`\n\n### Task 2: two\n\n**Interfaces:**\n- Consumes: Task 1\n');
  assert.equal(run(bare, 'ingest', 'plan', 'docs/p.md').status, 0);
  assert.equal(run(bare, 'record', 'link', 'plan', 'sp:p/1', '--track', 'PRJ-5').status, 0);
  assert.equal(run(bare, 'record', 'link', 'plan', 'sp:p/2', '--track', 'PRJ-6').status, 0);
  put(bare, '.plangraph/cache/jira.jsonl', jl([obs('PRJ-5', { status: 'To Do' }), obs('PRJ-6', { status: 'Done' })]));
  put(bare, 'docs/r.md', '# R\n\n## Acceptance criteria\n\n- CA1: a\n');
  assert.equal(run(bare, 'ingest', 'requirements', 'docs/r.md').status, 0);
  assert.equal(run(bare, 'maintain', 'build').status, 0);
  const none = run(bare, 'check', 'audit', '--run', '-v');
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.match(none.stdout, /done, blocked by open/);
  fs.mkdirSync(path.join(bare, 'app')); git(path.join(bare, 'app'), 'init', '-q'); // no commit: its log cannot be read
  const cut = run(bare, 'check', 'audit', '--run');
  assert.equal(cut.status, 0, cut.stdout + cut.stderr);
  assert.match(cut.stdout, /every listed file present; git log failed/);
});

test('infra: a folder git cannot list, a name without a slug, hosts and images, a log that cannot be read, and more files than are read', () => {
  const d = tmp();
  assert.equal(run(d, 'setup', 'init').status, 0);
  fs.mkdirSync(path.join(d, 'broken/.git'), { recursive: true });
  const app = path.join(d, '___'); fs.mkdirSync(app); git(app, 'init', '-q');
  put(d, '___/k8s/app.yaml', 'apiVersion: v1\nkind: Ingress\nmetadata:\n  name: web\nspec:\n  rules:\n    - host: app.example.test\n');
  put(d, '___/docker-compose.yml', 'services:\n  db:\n    image: postgres:17\n');
  git(app, 'add', '-A');
  writePlanFile(path.join(d, '.plangraph'), 'xrefs.jsonl', '{"type":"ticket","id":"sp:x/1","sys":"jira","xid":"PRJ-8"}\n');
  const w = run(d, 'ingest', 'infra');
  assert.equal(w.status, 0, w.stdout + w.stderr);
  assert.match(w.stdout, /broken: its files cannot be listed/);
  assert.match(w.stdout, /app\.example\.test/);
  assert.match(w.stdout, /git log failed/);
  for (let i = 0; i < 5001; i++) put(d, `___/tf/f${i}.tf`, '');
  git(app, 'add', '-A');
  assert.match(run(d, 'ingest', 'infra', '--dry-run').stdout, /file\(s\) not read/);
});

test('adopt --criteria: a section without items, a requirement of another document, two trackers naming one person, odd blocker rows', async () => {
  const { writeHistoryRows } = await import('../lib/history/shards.ts');
  const d = repo(), p = path.join(d, '.plangraph'), seen = { seen: '2026-12-01T00:00:00.000Z' };
  put(d, 'docs/r.md', '# R\n\n## Acceptance criteria\n\n- CA1: a\n');
  assert.equal(run(d, 'ingest', 'requirements', 'docs/r.md').status, 0);
  put(d, '.plangraph/cache/jira.jsonl', jl([
    obs('PRJ-1', { title: '', summary: 'The epic', issue_type: 'Epic', status: 'To Do' }),
    obs('PRJ-2', { title: 'two', parent: 'PRJ-1', status: 'To Do', assignee: 'Sam Lee' }),
    obs('PRJ-3', { title: 'three', parent: 'PRJ-1', status: 'To Do', assignee: 'Sam Lee' }, [], 'jira:other'),
    obs('PRJ-4', { title: 'four', parent: 'PRJ-1', status: 'To Do' }),
  ]));
  const detail = (key: string, description?: string) => ({ v: 1, kind: 'work_item_detail', id: `jira:${key}`, src: { system: 'jira', tenant: 'eco' }, ...(description === undefined ? {} : { description }), comments: [], changelog: [], attachments: [], worklogs: [], remote_links: [] });
  writeHistoryRows(p, 'work_item_detail', [detail('PRJ-2', '## Acceptance criteria\n\n- the api answers\n'), detail('PRJ-3', '## Acceptance criteria\n\nprose only\n'), detail('PRJ-4')] as never, seen);
  const edge = (type: string, from: string, to: string) => ({ v: 1, kind: 'edge', id: `${type}|${from}|${to}`, src: { system: 'jira', tenant: 'eco' }, type, from, to, evidence: [{ kind: 'declared', ref: 'x' }], confidence: 'declared', confidence_history: [] });
  writeHistoryRows(p, 'edge', [edge('relates', 'jira:PRJ-2', 'jira:PRJ-3'), edge('blocks', 'jira:PRJ-2', 'jira:PRJ-2'), edge('blocks', 'jira:PRJ-2', 'jira:OUT-9')] as never, seen);
  const pre = run(d, 'ingest', 'adopt', '--all-open', '--criteria');
  assert.match(pre.stdout, /1 section\(s\) hold no bullet/, pre.stdout + pre.stderr);
  assert.match(pre.stdout, /0 blocker edge/);
  const w = run(d, 'ingest', 'adopt', '--all-open', '--criteria', '--write');
  assert.equal(w.status, 0, w.stdout + w.stderr);
  assert.match(w.stdout, /criteria: 1 loaded from 1 issue/);
  assert.deepEqual(rows(d, 'people.jsonl').map((x) => x.id), ['sam-lee']);
  assert.ok(rows(d, 'tickets.jsonl').some((t) => t.key === 'sp:adopt-prj-1' && t.summary === 'The epic'));
});
