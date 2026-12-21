// One rule for "done" (lib/frozen.ts isClosed): a plan ticket (`sp:`) that Jira closed is done for readiness, blockers, the person view and the card.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { adoptPlanDir, trackStatuses } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

// sp:demo/0 todo; /1 closed by Jira only (impl_status todo) and needs /0; /2 needs /1; /3 needs /0. Owner ana holds all four.
function world() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-dbt-'))); made.push(base);
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  assert.equal(run('setup', 'init').status, 0);
  const B = path.join(repo, '.plangraph');
  const tk = (n: number, more: Record<string, unknown> = {}) => ({ key: `sp:demo/${n}`, summary: `task ${n}`, epic: 'sp:demo', sp: 2, verdict: 'READY', impl_status: 'todo', ...more });
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl([tk(0), tk(1), tk(2), tk(3)]));
  fs.writeFileSync(path.join(B, 'edges.jsonl'), jl([['1', '0'], ['2', '1'], ['3', '0']].map(([c, p]) => ({ consumer: `sp:demo/${c}`, producer: `sp:demo/${p}`, kind: 'plan_need' }))));
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl([0, 1, 2, 3].map((n) => ({ version: 'current', key: `sp:demo/${n}`, owner: 'ana', sprint: 1 + n }))));
  adoptPlanDir(B);
  trackStatuses(B, [{ key: 'sp:demo/1', jira_status: 'Done' }], { done: true }); // Jira closed it (impl_status stays todo): the tracker's word, since the plan stores no status
  assert.equal(run('maintain', 'build').status, 0);
  return run;
}

test('a plan ticket that Jira closed is not a blocker of its consumer', () => {
  const run = world();
  const t = run('ticket', 'sp:demo/2', '--json');
  assert.doesNotMatch(t.stdout, /waits for sp:demo\/1/);
  const r = run('status', '--ready', 'sp:demo/2');
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /READY TO START/);
  const d = run('status', '--ready', 'sp:demo/1');
  assert.equal(d.status, 1);
  assert.match(d.stdout, /DONE .*status Done/);
});

test('status --ready does not list a ticket Jira closed, and the person view counts it as done', () => {
  const run = world();
  const list = run('status', '--ready');
  assert.doesNotMatch(list.stdout, /sp:demo\/1 /);
  const p = run('status', '--ready', '--person', 'ana', '--json');
  assert.deepEqual(JSON.parse(p.stdout).data.counts, { ready: 2, done: 1, notReady: 1, waiting: 1, openItems: 0, verdict: 0 });
});

test('the card work line and status --blockers give the same "cannot start" count', () => {
  const run = world();
  const blockers = JSON.parse(run('status', '--blockers', '--json').stdout).data.count as number;
  const card = /work: (\d+) done, (\d+) can start now, (\d+) cannot start yet/.exec(run('maintain', 'card').stdout);
  assert.ok(card, 'the card has a work line');
  assert.equal(Number(card[3]), blockers);
  assert.equal(blockers, 1); // only sp:demo/3 still waits for /0; /1 is done and /2 is ready
  assert.equal(Number(card[1]), 1);
});
