// flow next / status --ready: the omitted line names only flags that exist and are enough, --by does not mark the listed person's tasks as the caller's.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { commands as flow } from '../src/commands/flow.ts';
import { genPlan } from './fixtures/gen.ts';
import { flowFixture, run, cleanup } from './helpers/flow-ctx.ts';

after(cleanup);
function many(n: number) {
  const plan = genPlan({ n, people: 2, density: 0, seed: 3 });
  plan.schedule.forEach((s, i) => { s.owner = i % 2 ? 'Ben' : 'Ana'; s.sprint = 1; });
  return flowFixture({ plan });
}

test('the default limit says raise --limit and shows the cap that -v lifts when the list would be cut', async () => {
  const f = many(120);
  assert.equal(await run(f, flow, 'flow', ['next']), 0);
  assert.equal(f.out.length, 21);
  assert.match(f.out[20] as string, /^omitted 100, raise --limit \(up to 200\)$/);
});

test('--limit 100 still fits 40 lines: the output never claims more rows than it prints, and -v lifts the cap', async () => {
  const f = many(120);
  await run(f, flow, 'flow', ['next'], { limit: 100 });
  assert.equal(f.out.length, 40);
  assert.match(f.out[39] as string, /^omitted 81, raise --limit \(up to 200\); -v lifts the 40-line cap$/);
  f.out.length = 0;
  await run(f, flow, 'flow', ['next'], { limit: 100, verbose: true });
  assert.equal(f.out.length, 101);
  assert.match(f.out[100] as string, /^omitted 20, raise --limit \(up to 200\)$/);
});

test('at the largest limit only the cap is named', async () => {
  const f = many(250);
  await run(f, flow, 'flow', ['next'], { limit: 200, verbose: true });
  assert.equal(f.out.length, 201);
  assert.match(f.out[200] as string, /^omitted 50$/);
});

test('--by lists one person and marks nothing as yours; --for marks', async () => {
  const f = many(6);
  await run(f, flow, 'flow', ['next'], { by: 'Ana' });
  assert.ok(f.out.length > 0);
  assert.ok(f.out.every((l) => !/\(yours\)/.test(l)));
  f.out.length = 0;
  await run(f, flow, 'flow', ['next'], { for: 'Ana' });
  assert.ok(f.out.some((l) => /\(yours\)/.test(l)));
});
