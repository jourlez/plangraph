// A cap below what a person already started or finished in a sprint is a wrong cap, not an overload: `check` names it (info, never a failure)
// so an owner who left a stale default (40 against 100+ delivered) sees the cause. Synthetic plan only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

function world(caps: Record<string, number>) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-capdel-'))); made.push(base);
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  assert.equal(run('setup', 'init').status, 0);
  const B = path.join(repo, '.plangraph'), cfg = JSON.parse(fs.readFileSync(path.join(B, 'config.json'), 'utf8'));
  fs.writeFileSync(path.join(B, 'config.json'), JSON.stringify({ ...cfg, caps }));
  const tk = (key: string, sp: number, jira_status?: string) => ({ key, summary: `s ${key}`, epic: 'E', sp, verdict: 'READY', ...(jira_status ? { jira_status } : {}) });
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl([tk('A-1', 8, 'Done'), tk('A-2', 2, 'Done'), tk('A-3', 3)]));
  fs.writeFileSync(path.join(B, 'edges.jsonl'), '');
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl([{ version: 'current', key: 'A-1', owner: 'Ana', sprint: 1 }, { version: 'current', key: 'A-2', owner: 'Ben', sprint: 1 }, { version: 'current', key: 'A-3', owner: 'Ben', sprint: 2 }]));
  adoptPlanDir(B);
  assert.equal(run('maintain', 'build').status, 0);
  return run;
}

test('a cap below finished work is named in check -v, with the points and the cap, and does not fail the check', () => {
  const run = world({ default: 5 });
  const plain = run('check');
  assert.equal(plain.status, 0, plain.stdout + plain.stderr); // nothing open is over cap: this is information, not a failure
  assert.match(plain.stdout, /info: 1 person-sprint has started or finished work above its cap \(the cap is too low\): plangraph check -v lists it/);
  const v = run('check', '-v').stdout.split('\n');
  assert.deepEqual(v.filter((l) => l.startsWith('CAP_BELOW_DELIVERED ')), ['CAP_BELOW_DELIVERED Ana S1: 8 points started or finished, cap 5']);
});

test('a cap that covers what was finished says nothing', () => {
  const run = world({ default: 40 });
  assert.doesNotMatch(run('check', '-v').stdout, /CAP_BELOW_DELIVERED|the cap is too low/);
});
