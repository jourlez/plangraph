// 2.7.0 lane H: misleading messages (M4 M5 M7 M8 M9 M10 M12). Each test ran red against the old wording first.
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
before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-fixh-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

function project(): string {
  const d = path.join(BASE, `r${++n}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  put(d, '.plangraph/tickets.jsonl', jl([{ key: 'sp:p/1', sp: 1 }]));
  put(d, '.plangraph/schedule.jsonl', jl([{ key: 'sp:p/1', owner: 'ana', sprint: 1 }]));
  adoptPlanDir(path.join(d, '.plangraph'));
  const b = run(d, ['maintain', 'build']); assert.equal(b.status, 0, b.stdout + b.stderr);
  return d;
}
const all = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

test('M4: ingest jira text accepts the snapshot that ingest jira import writes', () => {
  const d = project();
  put(d, 'issue.json', JSON.stringify([{ key: 'PRJ-1', fields: { summary: 'Hello', status: { name: 'To Do' }, updated: '2026-11-01T10:00:00.000+0000' } }]));
  assert.equal(run(d, ['ingest', 'jira', 'import', 'issue.json', '--out', 'snap.jsonl']).status, 0);
  const r = run(d, ['ingest', 'jira', 'text', 'PRJ-1', '--from-json', 'snap.jsonl', '--out', 'jtext']);
  assert.equal(r.status, 0, all(r));
  const t = fs.readFileSync(path.join(d, 'jtext/PRJ-1.txt'), 'utf8');
  assert.match(t, /Hello/); assert.match(t, /To Do/);
  const miss = run(d, ['ingest', 'jira', 'text', 'PRJ-9', '--from-json', 'snap.jsonl', '--out', 'jtext2']);
  assert.equal(miss.status, 1, all(miss)); assert.match(all(miss), /not found in the export, nothing written: PRJ-9/); // the same answer as an export file: a key it does not hold writes nothing and exits 1
  put(d, 'junk.txt', 'not json at all');
  const bad = run(d, ['ingest', 'jira', 'text', 'PRJ-1', '--from-json', 'junk.txt', '--out', 'jtext3']);
  assert.equal(bad.status, 2); assert.match(all(bad), /ingest jira import --out/);
});

test('M5: explain maintain hook says it is silent unless the prompt asks about the plan', () => {
  const r = run(project(), ['explain', 'maintain', 'hook']);
  assert.match(r.stdout, /prompt facts only when the prompt asks about the plan.*silent, exit 0/);
});

test('M7: maintain schedule names the accepted shape in the first error, and says a schedules/ file is the stored form', () => {
  const d = project();
  put(d, 'sched.jsonl', jl([{ key: 'sp:p/1', owner: 'ana', sprint: 1 }, { key: 'sp:p/2', owner: 'ana', sprint: 1 }]));
  const r = run(d, ['maintain', 'schedule', 'sched.jsonl', 'prev']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not valid JSON.*a JSON array of \{item, owner, sprint\}/);
  assert.match(r.stderr, /schedules\/\*\.jsonl file is the stored form, not an input/);
});

test('M8: registering an existing open item names the item, not an internal function; --register summary says it writes', () => {
  const d = project();
  assert.equal(run(d, ['record', 'open-item', '--register', 'sp:p/1', 'NO_SIZE']).status, 0);
  const r = run(d, ['record', 'open-item', '--register', 'sp:p/1', 'NO_SIZE', '--write']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /open item sp:p\/1 NO_SIZE already exists/); assert.ok(!all(r).includes('registerItem'));
  assert.match(run(d, ['explain', 'record', 'open-item']).stdout, /--register KEY KIND writes open-items\.jsonl at once/);
});

test('M9: ingest git labels a first run by its window, not full', () => {
  const d = project();
  const r = run(d, ['ingest', 'git', '--since', '30']);
  assert.equal(r.status, 0, all(r));
  assert.match(r.stdout, /commits \(since 30 days\)/); assert.ok(!r.stdout.includes('(full)'));
});

test('M10: ingest trace --dry-run says nothing was written', () => {
  const d = project();
  const r = run(d, ['ingest', 'trace', '--dry-run']);
  assert.equal(r.status, 0, all(r));
  assert.match(r.stdout, /^dry run: nothing written$/m);
  assert.ok(!run(d, ['ingest', 'trace']).stdout.includes('dry run'));
});

test('M12: a global flag before the command says where it goes', () => {
  const d = project();
  for (const [argv, want] of [[['--json', 'status'], 'plangraph status --json'], [['--dir', '.plangraph', 'status'], 'plangraph status --dir .plangraph']] as const) {
    const r = run(d, [...argv]);
    assert.equal(r.status, 2, all(r)); assert.ok(r.stderr.includes(`global flags go after the command: ${want}`), r.stderr);
  }
  assert.match(run(d, ['bogus']).stderr, /unknown command bogus/);
});
