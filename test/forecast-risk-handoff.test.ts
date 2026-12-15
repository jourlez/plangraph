// forecast --risk (the Monte Carlo of the plan): it honours config.handoff_delay and draws correlated person and sprint noise, so the spread of the
// end sprint is real. Task 9 of the 2026-12-09 launch audit.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { genPlan } from './fixtures/gen.ts';
import { adoptPlanDir, writePlanDir } from './helpers/plan-dir.ts';
import { seedKey } from './helpers/git-key.ts';
import type { ActualRow } from '../lib/forecast.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), made: string[] = [];
const DATA = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-risk-data-'))); made.push(DATA); seedKey(DATA);
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const tk = (key: string, sp: number) => ({ key, summary: `s ${key}`, epic: 'E', sp, verdict: 'READY' });
const at = (key: string, owner: string, sprint: number) => ({ version: 'current', key, owner, sprint });

/** A built plan in a fresh git repository; `write` fills the graph directory before the build. */
function world(write: (B: string) => void) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-risk-'))); made.push(base);
  for (const d of ['home', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo');
  const env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: DATA, PLANGRAPH_CONFIG_DIR: DATA, LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 180000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  const B = path.join(repo, '.plangraph'); fs.mkdirSync(B);
  write(B);
  const b = run('maintain', 'build'); assert.equal(b.status, 0, b.stderr);
  return { run, B };
}
/** T-1 (Ana, S1) is needed by T-2 (Ben, S1): valid at handoff_delay 0, a violation at the default 1. */
const pair = (handoff?: number) => world((B) => {
  fs.writeFileSync(path.join(B, 'config.json'), JSON.stringify({ caps: { default: 50 }, ...(handoff === undefined ? {} : { handoff_delay: handoff }) }));
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl([tk('T-1', 3), tk('T-2', 3)]));
  fs.writeFileSync(path.join(B, 'edges.jsonl'), jl([{ consumer: 'T-2', producer: 'T-1', kind: 'plan_need', note: '' }]));
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl([at('T-1', 'Ana', 1), at('T-2', 'Ben', 1)]));
  adoptPlanDir(B);
});
const ends = (out: string) => { const m = /end sprint P50 (\d+) \| P80 (\d+) \| P90 (\d+) \| P95 (\d+) \| worst (\d+)/.exec(out); assert.ok(m, out); return { p50: Number(m[1]), p80: Number(m[2]), p90: Number(m[3]), p95: Number(m[4]), worst: Number(m[5]) }; };

test('forecast --risk: the baseline uses config.handoff_delay, not a fixed +1 (a same-sprint cross-owner link valid at handoff_delay 0 reproduces the plan)', () => {
  const r = pair(0).run('forecast', '--risk', '--runs', '50', '--sigma', '0');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^baseline with exact sizes: ends sprint 1 \(planned 1\) \[reproduces the plan\]$/m);
});

test('forecast --risk: at the default handoff the same plan is one sprint later than planned, and says the model is stricter', () => {
  const r = pair().run('forecast', '--risk', '--runs', '50', '--sigma', '0');
  assert.match(r.stdout, /^baseline with exact sizes: ends sprint 2 \(planned 1\) \[WARNING: baseline later than the plan; the model is stricter than the plan\]$/m);
});

test('forecast --risk: handoff_delay 2 puts the consumer two sprints behind its producer of another owner', () => {
  const r = pair(2).run('forecast', '--risk', '--runs', '50', '--sigma', '0');
  assert.match(r.stdout, /^baseline with exact sizes: ends sprint 3 \(planned 1\) \[WARNING/m);
});

test('forecast --risk: on a 200-ticket plan the P95 end sprint is later than the P50 (correlated person and sprint noise)', () => {
  const w = world((B) => { writePlanDir(B, genPlan({ n: 200, people: 3, density: 0.03, seed: 5, cap: 40 })); adoptPlanDir(B); });
  const r = w.run('forecast', '--risk', '--runs', '400', '--seed', '1');
  assert.equal(r.status, 0, r.stderr);
  const e = ends(r.stdout);
  assert.ok(e.p95 > e.p50, r.stdout);
  assert.match(r.stdout, /^400 runs, ticket noise with person and sprint factors, default sigma 0\.46 and median bias 1\.0 \(an assumption, not a measurement; 0 finished tickets, 15 are needed to fit one\):$/m);
  assert.equal(w.run('forecast', '--risk', '--runs', '400', '--seed', '1').stdout, r.stdout, 'the same seed gives the same text');
});

test('forecast --risk: --sigma sets the total spread and says so; 0 is the exact-size run', () => {
  const r = pair().run('forecast', '--risk', '--runs', '50', '--sigma', '0.2');
  assert.match(r.stdout, /^50 runs, ticket noise with person and sprint factors, total sigma 0\.2 set by --sigma, median bias 1\.0:$/m);
});

test('riskNoise: the prior below 15 actuals, the fitted model from 15, --sigma over both', async () => {
  const { RISK_SIGMA, riskNoise } = await import('../lib/forecast.ts');
  const rows = (n: number): ActualRow[] => Array.from({ length: n }, (_, i) => ({ key: `K-${i}`, sp: 3, actual: 4, owner: i % 2 ? 'Ana' : 'Ben', sprint: 1 + (i % 4) }));
  const none = riskNoise([]);
  assert.equal(none.source, 'default'); assert.equal(none.par.mu, 0);
  const par = none.par; assert.ok(Math.abs(Math.sqrt(par.sp ** 2 + par.ss ** 2 + par.se ** 2) - RISK_SIGMA) < 1e-12);
  assert.equal(riskNoise(rows(14)).source, 'default');
  const fit = riskNoise(rows(15)); assert.equal(fit.source, 'fitted'); assert.match(fit.label, /fitted from 15 finished tickets \(/);
  const s = riskNoise(rows(20), 0.3); assert.equal(s.source, 'sigma'); assert.ok(Math.abs(Math.sqrt(s.par.sp ** 2 + s.par.ss ** 2 + s.par.se ** 2) - 0.3) < 1e-12);
  assert.deepEqual(riskNoise([], 0).par, { mu: 0, sp: 0, ss: 0, se: 0 });
});

test('simulatePlan (plain forecast, five or more sprints) reads handoff_delay too', async () => {
  const { buildModel } = await import('../lib/model.ts'), { simulatePlan } = await import('../lib/forecast.ts');
  const records = Array.from({ length: 5 }, (_, i) => ({ sprint: i + 1, planned: 40, done: 40, added: 0, carried: 0 }));
  const model = (handoff?: number) => buildModel({
    tickets: [{ key: 'T-1', sp: 3 }, { key: 'T-2', sp: 3 }], edges: [{ consumer: 'T-2', producer: 'T-1', kind: 'plan_need', note: '' }],
    schedule: [{ key: 'T-1', owner: 'Ana', sprint: 6 }, { key: 'T-2', owner: 'Ben', sprint: 6 }], config: { caps: { default: 50 }, ...(handoff === undefined ? {} : { handoff_delay: handoff }) },
  });
  const worst = (m: ReturnType<typeof model>) => Math.max(...simulatePlan(m, records, { runs: 2000, seed: 1, L: 1 }).ends);
  assert.equal(worst(model(0)), 6);
  assert.equal(worst(model()), 7);
  assert.equal(worst(model(2)), 8);
});
