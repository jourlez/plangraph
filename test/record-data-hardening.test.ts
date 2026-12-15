// record audit and record size on hostile and concurrent input: a null or non-object blocker is skipped and counted, an edge that would close a dependency loop is never
// written, six parallel `record size` runs leave exactly one value, and an audit that only adds edges still says to rebuild.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

// A-1 and A-2 are placed (so `check` sees their loop), A-2 needs A-1; A-3 and A-4 have no size.
function world() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-rdh-'))); made.push(base);
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), env = { PATH: process.env.PATH as string, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  assert.equal(run('setup', 'init').status, 0);
  const B = path.join(repo, '.plangraph'), tk = (key: string, sp: number | null) => ({ key, summary: `s ${key}`, epic: 'E', ...(sp === null ? {} : { sp }), verdict: '' });
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl([tk('A-1', 2), tk('A-2', 2), tk('A-3', null), tk('A-4', null)]));
  fs.writeFileSync(path.join(B, 'edges.jsonl'), jl([{ consumer: 'A-2', producer: 'A-1', kind: 'plan_need' }]));
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl([{ version: 'current', key: 'A-1', owner: 'ana', sprint: 1 }, { version: 'current', key: 'A-2', owner: 'ana', sprint: 1 }]));
  adoptPlanDir(B);
  assert.equal(run('maintain', 'build').status, 0);
  return { run, repo, base, env };
}
let folders = 0;
const audit = (base: string, rows: object[]): string => { const d = path.join(base, `units-${folders++}`); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'u001.out.json'), JSON.stringify(rows)); return d; };

test('an audit file with null, string and number blockers exits 0, adds the one real edge and reports three skipped entries', () => {
  const { run, base } = world();
  const d = audit(base, [{ key: 'A-3', verdict: 'BLOCKED', blockers: [{ key: 'A-4', need: 'the shared helper' }, null, 'x', 7] }]);
  const dry = run('record', 'audit', d, '--edges', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would add 1 needs edge/);
  assert.match(dry.stdout, /skipped 3 malformed blockers/);
  const r = run('record', 'audit', d, '--edges', '--json');
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout).data;
  assert.equal(data.edges, 1); assert.equal(data.skippedBlockers, 3); assert.equal(data.skippedLoops, 0);
});

test('an audit edge that would close a dependency loop is skipped, counted, and check stays loop-free', () => {
  const { run, base } = world();
  const d = audit(base, [{ key: 'A-1', verdict: 'BLOCKED', blockers: [{ key: 'A-2', need: 'x' }] }]); // A-2 already needs A-1
  const r = run('record', 'audit', d, '--edges');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /added 0 needs edges/);
  assert.match(r.stdout, /skipped 1 edge that would close a loop/);
  assert.equal(run('maintain', 'build').status, 0);
  assert.match(run('check').stdout, /loop-free true/);
});

test('two audit rows that together close a loop add the first edge and skip the second', () => {
  const { run, base } = world();
  const d = audit(base, [{ key: 'A-3', verdict: 'BLOCKED', blockers: [{ key: 'A-4' }] }, { key: 'A-4', verdict: 'BLOCKED', blockers: [{ key: 'A-3' }] }]);
  const r = run('record', 'audit', d, '--edges');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /added 1 needs edge; skipped 1 edge that would close a loop/);
});

test('six parallel record size runs on a ticket without points leave one value; the other five say already N', async () => {
  const { base, repo, env } = world();
  const runs = [1, 2, 3, 4, 5, 6].map((i) => new Promise<{ i: number; code: number | null; out: string }>((resolve) => {
    const f = path.join(base, `sizes-${i}.json`); fs.writeFileSync(f, JSON.stringify({ 'A-3': i }));
    const c = spawn(process.execPath, [BRAIN, 'record', 'size', f], { cwd: repo, env }); let out = '';
    c.stdout.on('data', (x) => { out += x; }); c.on('close', (code) => resolve({ i, code, out: out.trim() }));
  }));
  const done = await Promise.all(runs);
  assert.ok(done.every((r) => r.code === 0), JSON.stringify(done));
  const winners = done.filter((r) => /^sized 1 ticket/.test(r.out)), others = done.filter((r) => /^sized 0 tickets; skipped 1: A-3 \(already \d\)/.test(r.out));
  assert.equal(winners.length, 1, JSON.stringify(done));
  assert.equal(others.length, 5, JSON.stringify(done));
  assert.equal(spawnSync(process.execPath, [BRAIN, 'maintain', 'build'], { cwd: repo, env }).status, 0);
  const t = spawnSync(process.execPath, [BRAIN, 'ticket', 'A-3'], { cwd: repo, env, encoding: 'utf8' }).stdout;
  assert.match(t, new RegExp(`\\| ${(winners[0] as { i: number }).i} SP \\|`));
});

test('an audit that only adds edges still says to run maintain build', () => {
  const { run, base } = world();
  assert.equal(run('record', 'audit', audit(base, [{ key: 'A-3', verdict: 'READY', blockers: [] }])).status, 0); // stores the verdict
  const r = run('record', 'audit', audit(base, [{ key: 'A-3', verdict: 'READY', blockers: [{ key: 'A-4' }] }]), '--edges'); // same verdict: no ticket row changes
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /verdicts loaded for 0 tickets/);
  assert.match(r.stdout, /added 1 needs edge/);
  assert.match(r.stdout, /run `plangraph maintain build`/);
});
