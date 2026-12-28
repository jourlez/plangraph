// forecast and simulatePlan with groups (an epic per ticket): the finish of each group comes from the same runs as the plan's own finish.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildModel } from '../lib/model.ts';
import { forecast, simulatePlan } from '../lib/forecast.ts';
import type { HistoryRecord } from '../lib/forecast.ts';

const HISTORY: HistoryRecord[] = [40, 38, 42, 40, 39, 41].map((done, i) => ({ sprint: i - 5, planned: 40, done, added: 0, carried: 0 }));
const model = () => buildModel({
  tickets: [{ key: 'A-1', sp: 3, jira_status: 'Done' }, { key: 'A-2', sp: 5 }, { key: 'A-3', sp: 2 }, { key: 'B-1', sp: 1 }, { key: 'C-1', sp: 1 }, { key: 'D-1', sp: 2 }],
  config: { caps: { default: 100 } }, edges: [{ consumer: 'A-2', producer: 'A-1' }],
  schedule: [{ key: 'A-1', owner: 'ana', sprint: 1 }, { key: 'A-2', owner: 'ben', sprint: 2 }, { key: 'A-3', owner: 'ben', sprint: 2 }, { key: 'B-1', owner: 'ana', sprint: 3 }, { key: 'C-1', owner: 'ana', sprint: 2 }, { key: 'D-1', owner: 'ben', sprint: 4 }],
});

test('simulatePlan with groups: the end of each group per run, and the plan end is the one it gives without groups', () => {
  const groups = new Map([['A-1', 'a'], ['A-2', 'a'], ['A-3', 'a'], ['B-1', 'b'], ['D-1', 'd']]);
  const plain = simulatePlan(model(), HISTORY, { runs: 2000, seed: 3, start: 1 }), s = simulatePlan(model(), HISTORY, { runs: 2000, seed: 3, start: 1, groups });
  assert.deepEqual(s.ends, plain.ends); assert.equal(plain.groupEnds, undefined);
  const ge = s.groupEnds as Map<string, number[]>;
  assert.deepEqual([...ge.keys()].sort(), ['a', 'b', 'd'], 'a group is named only when it has open placed work; a closed ticket is not simulated');
  for (let r = 0; r < s.ends.length; r++) {
    assert.ok(((ge.get('a') as number[])[r] as number) >= 2 && ((ge.get('b') as number[])[r] as number) >= 3 && ((ge.get('d') as number[])[r] as number) >= 4);
    assert.ok(Math.max(...[...ge.values()].map((e) => e[r] as number)) <= (s.ends[r] as number)); // C-1 has no group, so the plan may end after every group
  }
});

test('simulatePlan with groups: a task that does not land within the horizon leaves its own group unfinished, not the earlier ones', () => {
  // three tasks that each fill a sprint of one person, and a horizon of two sprints: the third never lands
  const big = buildModel({ tickets: [{ key: 'X-1', sp: 10 }, { key: 'X-2', sp: 10 }, { key: 'X-3', sp: 10 }], config: { caps: { default: 10 } }, schedule: [{ key: 'X-1', owner: 'ana', sprint: 1 }, { key: 'X-2', owner: 'ana', sprint: 1 }, { key: 'X-3', owner: 'ana', sprint: 1 }] });
  const s = simulatePlan(big, HISTORY, { runs: 2000, seed: 1, start: 1, horizon: 2, groups: new Map([['X-1', 'first'], ['X-2', 'second'], ['X-3', 'third']]) }), e = s.groupEnds as Map<string, number[]>;
  assert.ok(s.ends.every((x) => x === Infinity));
  assert.ok((e.get('first') as number[]).every((x) => x === 1)); assert.ok((e.get('second') as number[]).every((x) => x === 2)); assert.ok((e.get('third') as number[]).every((x) => x === Infinity));
});

test('forecast with groups: the percentiles of each group next to the plan own, the text unchanged; a refusal carries none', () => {
  const groups = new Map([['A-2', 'a'], ['A-3', 'a'], ['B-1', 'b'], ['C-1', 'c'], ['D-1', 'd']]);
  const r = forecast({ history: HISTORY, model: model(), seed: 1, groups }), plain = forecast({ history: HISTORY, model: model(), seed: 1 });
  if (r.state === 'REFUSED') throw new Error(r.text);
  assert.equal(r.text, plain.text); assert.equal((plain as { groups?: unknown }).groups, undefined);
  const g = r.groups as Record<string, Record<string, number>>;
  assert.deepEqual(Object.keys(g).sort(), ['a', 'b', 'c', 'd']);
  for (const p of Object.values(g)) { assert.deepEqual(Object.keys(p), Object.keys(r.percentiles)); assert.ok((p.P50 as number) <= (p.P80 as number)); }
  assert.equal(Math.max(...Object.values(g).map((p) => p.P50 as number)), r.percentiles.P50, 'every open task is in a group, so the plan ends with its last group');
  assert.ok((g.a as Record<string, number>).P50 as number >= 2 && ((g.d as Record<string, number>).P50 as number) >= 4);
  const thin = forecast({ history: HISTORY.slice(0, 3), model: model(), seed: 1, groups });
  assert.equal(thin.state, 'REFUSED'); assert.equal((thin as { groups?: unknown }).groups, undefined);
});

test('simulatePlan with groups: a task past the horizon says nothing about a later group that does not wait for it, and moves no draw of the plan', () => {
  // six tasks of one person, more than a horizon of four sprints holds, then one task of another person and one that waits for the last of the six
  const make = (sp: number) => buildModel({
    tickets: [...Array.from({ length: 6 }, (_, i) => ({ key: `X-${i}`, sp })), { key: 'Y-1', sp: 1 }, { key: 'Z-1', sp: 1 }], config: { caps: { default: 100 } }, edges: [{ consumer: 'Z-1', producer: 'X-5' }],
    schedule: [...Array.from({ length: 6 }, (_, i) => ({ key: `X-${i}`, owner: 'ana', sprint: 1 })), { key: 'Y-1', owner: 'ben', sprint: 2 }, { key: 'Z-1', owner: 'cam', sprint: 2 }],
  });
  const groups = new Map([...Array.from({ length: 6 }, (_, i) => [`X-${i}`, 'slow'] as const), ['Y-1', 'quick'], ['Z-1', 'waits']]), opts = { runs: 2000, seed: 1, start: 1, horizon: 4 };
  const e = simulatePlan(make(100), HISTORY, { ...opts, groups }).groupEnds as Map<string, number[]>;
  assert.ok((e.get('slow') as number[]).every((x) => x === Infinity)); assert.ok((e.get('waits') as number[]).every((x) => x === Infinity)); assert.ok((e.get('quick') as number[]).every((x) => x === 2));
  // ticket noise lets only some runs through: the runs after one that left the horizon are the ones of the plan without groups
  const noisy = { ...opts, mode: 'ticket' }, a = simulatePlan(make(45), HISTORY, noisy).ends, s = simulatePlan(make(45), HISTORY, { ...noisy, groups });
  assert.ok(a.some((x) => x === Infinity) && a.some((x) => x !== Infinity), 'the case is a mixed one'); assert.deepEqual(s.ends, a);
  assert.ok(((s.groupEnds as Map<string, number[]>).get('quick') as number[]).every((x) => x === 2));
});
