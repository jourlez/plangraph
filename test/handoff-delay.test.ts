// config.handoff_delay: how many sprints a producer of ANOTHER owner must be ahead of its consumer. Default 1 (the strict rule since 2.0); 0 lets a
// dependency sit in the same sprint across owners, as a team that works in parallel inside a sprint does. The same owner is always allowed the same sprint.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { handoffDelay } from '../lib/handoff.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

function world(config: Record<string, unknown>) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-hd-'))); made.push(base);
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  assert.equal(run('setup', 'init').status, 0);
  const B = path.join(repo, '.plangraph'), cfg = JSON.parse(fs.readFileSync(path.join(B, 'config.json'), 'utf8'));
  fs.writeFileSync(path.join(B, 'config.json'), JSON.stringify({ ...cfg, caps: { default: 100 }, ...config }));
  const tk = (key: string) => ({ key, summary: `s ${key}`, epic: 'E', sp: 3, verdict: 'READY' });
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl([tk('A-1'), tk('A-2'), tk('A-3')]));
  // A-2 needs A-1 (other owner, same sprint); A-3 needs A-1 (same owner, same sprint)
  fs.writeFileSync(path.join(B, 'edges.jsonl'), jl([{ consumer: 'A-2', producer: 'A-1', kind: 'plan_need', note: '' }, { consumer: 'A-3', producer: 'A-1', kind: 'plan_need', note: '' }]));
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl([{ version: 'current', key: 'A-1', owner: 'Ana', sprint: 2 }, { version: 'current', key: 'A-2', owner: 'Ben', sprint: 2 }, { version: 'current', key: 'A-3', owner: 'Ana', sprint: 2 }]));
  adoptPlanDir(B);
  assert.equal(run('maintain', 'build').status, 0);
  return run;
}

test('handoffDelay reads config.handoff_delay: default 1, a whole number from 0 to 3, anything else is the default', () => {
  assert.equal(handoffDelay({}), 1);
  assert.equal(handoffDelay(undefined), 1);
  assert.equal(handoffDelay({ handoff_delay: 0 }), 0);
  assert.equal(handoffDelay({ handoff_delay: 2 }), 2);
  for (const bad of [-1, 4, 0.5, '0', null, NaN]) assert.equal(handoffDelay({ handoff_delay: bad }), 1, String(bad));
});

test('default: another owner in the same sprint is a strict-rule violation (check, verify)', () => {
  const run = world({});
  const c = run('check', '-v');
  assert.equal(c.status, 1);
  assert.match(c.stdout, /strict-rule violations 1/);
  assert.match(c.stdout, /STRICT_RULE A-2 \(Ben S2\) needs A-1 \(Ana S2\)/);
  assert.match(run('check', '--independent').stdout, /HANDOFF|A-2/);
  assert.match(run('try', 'A-3', '--to', 'Ben', '--sprint', '2').stdout, /PRODUCER_LATE/); // giving a same-sprint dependent to another owner is the same break
});

test('handoff_delay 0: the same sprint across owners is fine everywhere, and an earlier consumer is still refused', () => {
  const run = world({ handoff_delay: 0 });
  const c = run('check', '-v');
  assert.equal(c.status, 0, c.stdout);
  assert.match(c.stdout, /strict-rule violations 0/);
  assert.doesNotMatch(run('check', '--independent').stdout, /HANDOFF/);
  assert.doesNotMatch(run('try', 'A-3', '--to', 'Ben', '--sprint', '2').stdout, /PRODUCER_LATE/);
  assert.match(run('try', 'A-2', '--sprint', '1').stdout, /PRODUCER_LATE/, 'a consumer before its producer is wrong whoever owns it');
});
