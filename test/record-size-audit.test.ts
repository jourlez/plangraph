// `record size FILE` gives story points to tickets that have none (an estimate the owner or an agent made), and `record audit DIR` loads the
// verdicts that `maintain units` agents wrote. Both are the only supported way to write those fields; neither touches a ticket it was not told about.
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

function world() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-rsa-'))); made.push(base);
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  assert.equal(run('setup', 'init').status, 0);
  const B = path.join(repo, '.plangraph');
  const tk = (key: string, sp: number | null) => ({ key, summary: `s ${key}`, epic: 'E', ...(sp === null ? {} : { sp }), verdict: '' });
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl([tk('A-1', null), tk('A-2', 3), tk('A-3', null)]));
  fs.writeFileSync(path.join(B, 'edges.jsonl'), '');
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), '');
  adoptPlanDir(B);
  assert.equal(run('maintain', 'build').status, 0);
  return { run, repo, base };
}
const sqlSp = (run: ReturnType<typeof world>['run'], key: string) => run('ticket', key).stdout;

test('record size writes points to unsized tickets only, reports what it skipped, and --dry-run writes nothing', () => {
  const { run, base } = world();
  const f = path.join(base, 'sizes.json'); fs.writeFileSync(f, JSON.stringify({ 'A-1': 5, 'A-2': 8, 'NOPE-9': 3, 'A-3': 0 }));
  const dry = run('record', 'size', f, '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would size 1 ticket/);
  assert.doesNotMatch(sqlSp(run, 'A-1'), /5 SP/);
  const r = run('record', 'size', f);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /sized 1 ticket.*skipped 3/s); // A-2 already has points, NOPE-9 is not a ticket, A-3's 0 is not a size
  assert.equal(run('maintain', 'build').status, 0);
  assert.match(sqlSp(run, 'A-1'), /5 SP/);
  assert.match(sqlSp(run, 'A-2'), /3 SP/); // untouched
});

test('record audit loads final verdicts from a units folder (the re-verify overlay wins) and leaves other tickets alone', () => {
  const { run, base } = world();
  const d = path.join(base, 'units'); fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'u001.out.json'), JSON.stringify([{ key: 'A-1', verdict: 'BLOCKED', blockers: [{ key: 'A-2' }] }, { key: 'A-2', verdict: 'READY', blockers: [] }]));
  fs.writeFileSync(path.join(d, 'u001.out-v.json'), JSON.stringify([{ key: 'A-1', verdict: 'READY', status: 'BLOCK_REFUTED', blockers: [] }]));
  const r = run('record', 'audit', d);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /verdicts loaded for 2 ticket/);
  assert.equal(run('maintain', 'build').status, 0);
  assert.match(run('status', '--verdicts').stdout + run('ticket', 'A-1').stdout, /READY/);
  const bad = run('record', 'audit', path.join(base, 'nodir'));
  assert.notEqual(bad.status, 0);
});

test('record audit --edges adds a needs edge for each blocker an audit named, once, and never one a ticket already has or one to itself', () => {
  const { run, base } = world();
  const d = path.join(base, 'units'); fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'u001.out.json'), JSON.stringify([
    { key: 'A-1', verdict: 'BLOCKED', blockers: [{ key: 'A-3', need: 'the shared helper' }, { key: 'A-1', need: 'itself' }, { key: 'GONE-1', need: 'not in the plan' }] },
  ]));
  const dry = run('record', 'audit', d, '--edges', '--dry-run');
  assert.match(dry.stdout, /would add 1 needs edge/);
  const r = run('record', 'audit', d, '--edges');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /added 1 needs edge/);
  assert.equal(run('maintain', 'build').status, 0);
  assert.match(run('graph', 'A-1').stdout, /A-3/);
  const again = run('record', 'audit', d, '--edges');
  assert.match(again.stdout, /added 0 needs edge/); // idempotent
});
