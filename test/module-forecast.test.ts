// Task 6 of the modules/progress plan: ETA per module (history-length labels) and the project ETA as the slowest module (lib/module-forecast.ts, `forecast --by module`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { forecastByModule, moduleThroughput } from '../lib/module-forecast.ts';
import { monteCarlo } from '../lib/backtest.ts';
import { jitterOf } from '../lib/throughput.ts';
import { writeCardProgress, readCardProgress } from '../lib/card-progress.ts';
import { makeContext } from '../src/context.ts';
import { moduleForecastFacts } from '../src/commands/progress-view.ts';
import { makeWorld } from './helpers/world.ts';
import type { Ctx } from '../src/context.ts';

const periods = (n: number): number[] => Array.from({ length: n }, (_, i) => 100 + (i % 3) * 10);

test('moduleThroughput: closed points per sprint, a quiet sprint inside the span counts as 0', () => {
  const t = moduleThroughput([{ sprint: 1, module: 'web', pts: 10 }, { sprint: 3, module: 'web', pts: 20 }, { sprint: 2, module: 'core', pts: 5 }]);
  assert.deepEqual(t.get('web'), [10, 0, 20]);
  assert.deepEqual(t.get('core'), [5]);
  assert.deepEqual(moduleThroughput([{ sprint: 1, module: 'web', pts: 10 }], 3).get('web'), [10, 0, 0]); // the project's last finished sprint extends the span
});

test('basis follows the module\'s own number of finished periods: 8 MODULE, 5 to 7 THIN, fewer PROJECT-PACE', () => {
  const r = forecastByModule({ remaining: new Map([['a', 50], ['b', 50], ['c', 50]]), throughput: new Map([['a', periods(9)], ['b', periods(6)], ['c', periods(3)]]), projectPace: periods(9), lastDone: 9, seed: 1 });
  assert.deepEqual(r.modules.map((m) => [m.module, m.basis, m.n]), [['a', 'MODULE', 9], ['b', 'THIN', 6], ['c', 'PROJECT-PACE', 3]]);
});

test('the project ETA is the slowest module, never the sum', () => {
  const r = forecastByModule({ remaining: new Map([['a', 40], ['b', 400]]), throughput: new Map([['a', periods(9)], ['b', periods(9)]]), projectPace: periods(9), lastDone: 9, seed: 1 });
  const a = r.modules.find((m) => m.module === 'a'), b = r.modules.find((m) => m.module === 'b');
  assert.ok(a?.p85 !== null && b?.p85 !== null && (a?.p85 as number) < (b?.p85 as number));
  assert.equal(r.project.p85, b?.p85);
  assert.equal(r.project.bottleneck, 'b');
  assert.notEqual(r.project.p85, (a?.p85 as number) + (b?.p85 as number));
  assert.equal(r.project.p50, Math.max(a?.p50 as number, b?.p50 as number));
});

test('a PROJECT-PACE module runs at the project pace times its share of the open points: its ETA is the project\'s', () => {
  const pace = [100, 100, 100, 100], r = forecastByModule({ remaining: new Map([['a', 30], ['b', 70]]), throughput: new Map(), projectPace: pace, lastDone: 4, seed: 1 });
  const alone = monteCarlo(pace, 100, { runs: 4000, seed: 1, horizon: 200, jitter: jitterOf(pace) });
  assert.ok(alone.ok);
  for (const m of r.modules) assert.ok(Math.abs((m.p50 as number) - (alone.ok ? alone.p50 : 0)) <= 1, `${m.module} ${m.p50}`);
});

test('deterministic: the same inputs and seed give the same answer', () => {
  const i = { remaining: new Map([['a', 90], ['b', 10]]), throughput: new Map([['a', periods(9)]]), projectPace: periods(4), lastDone: 4, seed: 7 };
  assert.deepEqual(forecastByModule(i), forecastByModule(i));
});

test('growth makes every module later or equal and at least one strictly later', () => {
  const i = { remaining: new Map([['a', 150], ['b', 150]]), throughput: new Map(), projectPace: [100, 100, 100, 100], lastDone: 4, seed: 1 };
  const plain = forecastByModule(i), grown = forecastByModule({ ...i, growth: [30, 30, 30] });
  for (const [k, m] of plain.modules.entries()) assert.ok((grown.modules[k]?.p50 as number) >= (m.p50 as number));
  assert.ok(plain.modules.some((m, k) => (grown.modules[k]?.p50 as number) > (m.p50 as number)));
});

test('no throughput and no project pace: no module gets a probability', () => {
  const r = forecastByModule({ remaining: new Map([['a', 10]]), throughput: new Map(), projectPace: [], lastDone: null, seed: 1 });
  assert.equal(r.modules[0]?.p50, null);
  assert.equal(r.modules[0]?.refused, true);
  assert.equal(r.project.p50, null);
});

const closed = (n: number, sprint: number, done: boolean) => ({ xid: `T-${n}`, status: done ? 'Done' : 'To Do', sprint_state: 'closed' as const, sprint_name: `Sprint ${sprint}`, sprint_id: String(100 + sprint), story_points: 3 });
const commits = [{ subject: 'add packages', files: ['apps/web/package.json', 'apps/web/a.ts', 'packages/core/package.json', 'packages/core/b.ts'] }];
// 8 closed sprints with 2 web tickets done each, plus open work in both modules
const doneWeb = Array.from({ length: 16 }, (_, i) => ({ key: `sp:p/${i}`, sp: 3, files: ['apps/web/a.ts'], tracker: closed(i, 1 + (i >> 1), true) }));
const open = [{ key: 'sp:p/20', sp: 40, files: ['apps/web/a.ts'] }, { key: 'sp:p/21', sp: 30, files: ['packages/core/b.ts'] }];
// core closed work in the first two sprints only: its own history is too short, and the project pace is higher there than the web module's
const coreDone = Array.from({ length: 4 }, (_, i) => ({ key: `sp:p/${30 + i}`, sp: 3, files: ['packages/core/b.ts'], tracker: closed(30 + i, 1 + (i >> 1), true) }));
const ctxOf = (w: { root: string }): Ctx => makeContext({ cwd: w.root, env: { ...process.env, SOURCE_DATE_EPOCH: '1795305600' }, io: { out() {}, err() {}, raw() {}, outBlock() {}, data() {} } as never });

test('CLI: forecast --by module prints the header, one line per module and the project line; bad flags exit 2', async () => {
  const w = await makeWorld({ commits, tickets: [...doneWeb, ...open] });
  await w.run(['ingest', 'modules']);
  const r = await w.run(['forecast', '--by', 'module']);
  assert.equal(r.code, 0, r.err.join(' '));
  const out = r.out.join('\n');
  assert.match(out, /^FORECAST BY MODULE \(project ETA = slowest module, not the sum\)$/m);
  assert.match(out, /^mod:apps-web \[MODULE n=8\] remaining 40 pts: P50 \d+ \| P85 \d+ \| P95 \d+ sprints from now \(S\d+ \| S\d+ \| S\d+\)/m);
  assert.match(out, /^mod:packages-core \[PROJECT-PACE n=0\] remaining 30 pts at project pace \(module history has 0 finished periods, 5 needed\)/m);
  assert.match(out, /^project: P50 \d+ \| P85 \d+ \| P95 \d+ sprints from now, slowest module mod:/m);
  assert.deepEqual((await w.run(['forecast', '--by', 'module', '--seed', '3'])).code, 0);
  const bad = await w.run(['forecast', '--by', 'project']);
  assert.equal(bad.code, 2);
  assert.match(bad.err.join(' '), /--by takes module/);
  assert.equal((await w.run(['forecast', '--by', 'module', '--risk'])).code, 2);
  assert.equal((await w.run(['forecast', '--by', 'module', '--velocity', '1,2'])).code, 2);
});

test('CLI: without modules.jsonl the module forecast says so and exits 1', async () => {
  const w = await makeWorld({ commits, tickets: doneWeb });
  const r = await w.run(['forecast', '--by', 'module']);
  assert.equal(r.code, 1);
  assert.match(r.out.join('\n'), /no modules: run plangraph ingest modules/);
});

test('card: the finish range is the project band of the module forecast when a module has its own history, else the plain project pace', async () => {
  const w = await makeWorld({ commits, tickets: [...doneWeb, ...coreDone, { key: 'sp:p/22', sp: 100, files: ['apps/web/a.ts'] }, ...open] });
  await w.run(['ingest', 'modules']);
  const ctx = ctxOf(w);
  await writeCardProgress(ctx);
  const facts = moduleForecastFacts(ctx), r = forecastByModule(facts.input);
  assert.ok(r.modules.some((m) => m.basis === 'MODULE' || m.basis === 'THIN'));
  const card = readCardProgress(ctx);
  assert.equal(card?.finish.p85, r.project.p85 === null ? null : (facts.input.lastDone as number) + r.project.p85);
  assert.equal(card?.finish.p50, r.project.p50 === null ? null : (facts.input.lastDone as number) + r.project.p50);
  const plain = monteCarlo(facts.input.projectPace, [...facts.input.remaining.values()].reduce((x, y) => x + y, 0), { runs: 4000, seed: 1, horizon: 200, jitter: jitterOf(facts.input.projectPace), growth: facts.input.growth ?? [] });
  assert.ok(plain.ok);
  assert.notEqual(card?.finish.p85, (facts.input.lastDone as number) + (plain.ok ? plain.p85 : 0), 'the band is the slowest module\'s, not the plain project forecast');
  // only project-pace modules: the plain forecast (the project pace resampled against all open points)
  const w2 = await makeWorld({ commits, tickets: [...doneWeb.slice(0, 8).map((t, i) => ({ ...t, files: [i % 2 ? 'apps/web/a.ts' : 'packages/core/b.ts'] })), ...open] });
  await w2.run(['ingest', 'modules']);
  const c2 = ctxOf(w2);
  await writeCardProgress(c2);
  const f2 = moduleForecastFacts(c2), r2 = forecastByModule(f2.input);
  assert.ok(r2.modules.every((m) => m.basis === 'PROJECT-PACE'));
  const open2 = [...f2.input.remaining.values()].reduce((a, b) => a + b, 0), alone = monteCarlo(f2.input.projectPace, open2, { runs: 4000, seed: 1, horizon: 200, jitter: jitterOf(f2.input.projectPace) });
  assert.ok(alone.ok);
  assert.equal(readCardProgress(c2)?.finish.p85, (f2.input.lastDone as number) + (alone.ok ? alone.p85 : 0));
});

test('CLI: when every module runs at the project pace no module is called the slowest', async () => {
  const w = await makeWorld({ commits, tickets: [...doneWeb.slice(0, 8), ...open] });
  await w.run(['ingest', 'modules']);
  const out = (await w.run(['forecast', '--by', 'module'])).out.join('\n');
  assert.match(out, /^project: P50 \d+ \| P85 \d+ \| P95 \d+ sprints from now \(S\d+ \| S\d+ \| S\d+\); every module runs at the project pace/m);
  assert.ok(!out.split('\n').some((l) => l.startsWith('project:') && l.includes('slowest module')));
});
