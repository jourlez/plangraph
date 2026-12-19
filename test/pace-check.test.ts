// Task 9 of the node-model plan: `check --pace` compares the delivered median with the heaviest planned sprint, and the
// progress line and the throughput forecast say how many sprints they rest on and refuse to promise a finish when the plan asks too much.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';
import type { World } from './helpers/delivery-world.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { paceGapOf } from '../lib/throughput.ts';
import { progressLine } from '../lib/card-progress.ts';
import type { CardProgress } from '../lib/card-progress.ts';

after(() => cleanupWorlds());
const hist = (...done: number[]) => done.map((d, i) => ({ sprint: i + 1, planned: d, done: d, added: 0, carried: 0 }));
const heavy = (history: number[]) => withHistory(makeWorld({
  tickets: Array.from({ length: 8 }, (_, i) => ({ key: `T-${i + 1}`, sp: 100 })),
  schedule: Array.from({ length: 8 }, (_, i) => [`T-${i + 1}`, i % 2 ? 'ben' : 'ana', 5] as [string, string, number]),
  config: { caps: { default: 2000 }, first_sprint: 1, end_sprint: 8 },
}), history);
function withHistory(w: World, history: number[]): World {
  fs.writeFileSync(path.join(w.dir, 'history.jsonl'), hist(...history).map((r) => JSON.stringify(r)).join('\n') + '\n');
  adoptPlanDir(w.dir);
  return w;
}

test('paceGapOf: median delivered against the heaviest planned sprint', () => {
  assert.deepEqual(paceGapOf([300, 250, 350], new Map([[4, 800], [5, 100]])), { delivered_median: 300, planned_max: 800, ratio: 800 / 300, sprints: 3 });
  assert.equal(paceGapOf([], new Map([[4, 800]])), null);
  assert.equal(paceGapOf([300], new Map()), null);
  assert.equal(paceGapOf([0, 0], new Map([[4, 800]])), null);
});

test('check --pace: delivered 300 against a plan of 800 gives ratio 2.7 and the warning', () => {
  const r = heavy([300, 250, 350]).run('check', '--pace');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /planned up to 800 per sprint \(S5\) against delivered median 300 over 3 finished sprints: ratio 2\.7/);
  assert.match(r.stdout, /^warning: the plan asks 167% more/m);
});

test('check --pace: a plan within the delivered pace is clean, and no history says so', () => {
  const ok = heavy([900, 800, 1000]).run('check', '--pace');
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.doesNotMatch(ok.stdout, /warning/);
  const none = makeWorld({ tickets: [{ key: 'T-1' }], schedule: [['T-1', 'ana', 1]] }).run('check', '--pace');
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.match(none.stdout, /no finished sprint/);
});

test('check --pace is a report of its own', () => {
  const r = heavy([300, 250, 350]).run('check', '--pace', '--drift');
  assert.equal(r.status, 2, r.stdout + r.stderr);
});

test('forecast with 2 finished sprints says unreliable: prior only', () => {
  const r = heavy([300, 400]).run('forecast');
  assert.match(r.stdout, /^unreliable: prior only \(2 finished sprints;/m, r.stdout + r.stderr);
  const three = heavy([300, 400, 350]).run('forecast');
  assert.doesNotMatch(three.stdout, /unreliable: prior only/);
});

const base: CardProgress = { fp: 'a1', at: '2026-12-01', pctPts: 62.4, pctCount: 58, finish: { p50: 14, p85: 16 }, modules: 5, behind: 3 };
test('progress line: the sprints it rests on; fewer than 3 is unreliable; a ratio above 1.5 names no finish sprint', () => {
  assert.equal(progressLine({ ...base, pace: { sprints: 4, ratio: 1.2 } }, 'a1'), 'progress: 62% pts done, finish S14-S16 (from 4 sprints), 3 of 5 modules behind plan');
  assert.equal(progressLine(base, 'a1'), 'progress: 62% pts done, finish S14-S16, 3 of 5 modules behind plan');
  const few = progressLine({ ...base, finish: { p50: null, p85: null }, pace: { sprints: 2, ratio: 2 } }, 'a1') as string;
  assert.match(few, /unreliable: prior only \(from 2 sprints\)/);
  const over = progressLine({ ...base, pace: { sprints: 4, ratio: 2.7 } }, 'a1') as string;
  assert.doesNotMatch(over, /finish S\d/);
  assert.match(over, /plan asks 2\.7x the delivered pace/);
  assert.match(over, /^[ -~]+$/);
});
