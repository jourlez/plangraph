// Timing file: the real command line over the 1500 ticket synthetic project of test/e2e-real-project.test.ts. The tester measured a real project of 1518
// tickets (status 1.5 s, check 4 s, maintain build 3 s); the bounds below are several times that, so a loaded machine passes and only a change of
// complexity class (a loop over tickets inside a loop over tickets) fails. These are tripwires for that regression, not benchmarks: the ratio
// checks of the other timing files stay the way to prove linearity. PLANGRAPH_PERF_FACTOR (helpers/perf.ts) multiplies every bound.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { factor } from './helpers/perf.ts';
import { generate, makeWorld, writePlan } from './helpers/real-project.ts';
import type { World } from './helpers/real-project.ts';

const N = 1500;
let W: World;
before(async () => { const m = generate(N); W = await makeWorld(m); writePlan(W, m); });
after(() => W?.cleanup());

/** runs the command once (a first run may build the index) and a second time, which is the one timed; fails when it is slower than `seconds` */
function within(seconds: number, argv: string[], code = 0): void {
  W.cli(argv);
  const t = performance.now(), r = W.cli(argv), took = (performance.now() - t) / 1000, limit = seconds * factor();
  assert.equal(r.code, code, `${argv.join(' ')}: exit ${r.code}\n${r.out}${r.err}`);
  assert.ok(took < limit, `${argv.join(' ')} took ${took.toFixed(1)} s on ${N} tickets, limit ${limit} s`);
}

test('ingest fetch of 1500 tickets (paged, with sprints and points) and the cache it fills', () => {
  const t = performance.now(), r = W.cli(['ingest', 'fetch', '--sys', 'jira']);
  assert.equal(r.code, 0, r.err);
  assert.ok((performance.now() - t) / 1000 < 30 * factor());
  assert.equal(W.cacheRows(), N);
});

test('maintain build', () => {
  const t = performance.now(), r = W.cli(['maintain', 'build']);
  assert.equal(r.code, 0, r.err);
  assert.ok((performance.now() - t) / 1000 < 20 * factor(), 'maintain build');
});

test('the views over 1500 tickets: status, status --velocity, check, check --drift, flow next, flow status, ticket', () => {
  within(10, ['status']);
  within(10, ['status', '--velocity']);
  within(20, ['check'], 1);
  within(20, ['check', '--drift'], 1);
  within(10, ['flow', 'next', '--limit', '200']);
  within(10, ['flow', 'status']);
  within(10, ['ticket', 'PRJ-1']);
});

test('record history and the forecast it feeds', () => {
  assert.equal(W.cli(['record', 'history', '--write']).code, 0);
  within(30, ['forecast']);
});
