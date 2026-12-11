// The modules, progress and scope generators for the shapes the project documents do not hit: no modules, many paths, a withheld name, every kind of progress
// problem, a project with nothing open, every module refused, modules on the project pace and burn-up with two snapshots. Rendered through planDocs and asserted on the text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildModel } from '../lib/model.ts';
import { planDocs } from '../lib/docs/registry.ts';
import type { Extras } from '../lib/docs/types.ts';

const render = (id: string, extras: Extras): string => {
  const u = planDocs(buildModel({}), { docs: { include: ['names'] } } as never, extras).find((x) => x.gen === id);
  assert.ok(u, `${id} is generated`);
  return u.body;
};
const row = (key: string, module: string, sp: number | null, done: boolean) => ({ key, module, sp, done, leaf: true });
const modules = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `mod:m${i}`, name: `Module ${i}`, paths: ['a/x', 'a/y', 'a/z', 'a/w', 'a/v'], owners: i === 0 ? [] : ['ana'] }));

test('modules document: no module, then modules with many paths, a withheld host name and every confidence', () => {
  assert.match(render('modules', {}), /^No product modules yet: run `plangraph ingest modules`\.$/m);
  const body = render('modules', {
    productModules: [...modules(2), { id: 'mod:host', name: 'https://evil.example/x', paths: ['p'], owners: [] }] as never,
    moduleLinks: [{ key: 'a', module: 'mod:m0', conf: 'high' }, { key: 'b', module: 'mod:m0', conf: 'medium' }, { key: 'c', module: 'mod:m1', conf: 'low' }, { key: 'd', module: '', conf: 'unknown' }] as never,
  });
  assert.match(body, /^3 product modules\. Coverage: mapped at medium confidence or better 2\/4 tickets \(50%\), 1 low confidence, 1 unknown\.$/m);
  assert.match(body, /a\/x, a\/y, a\/z, \.\.\. 2 more/);
  assert.doesNotMatch(body, /evil\.example/, 'a name that holds a host is withheld');
});

test('progress document: every problem and every shape of the forecast', () => {
  const note = (problem: string | null): string => render('progress', { progress: { rows: [], problem, forecast: { remaining: new Map(), throughput: new Map(), projectPace: [], lastDone: null } } } as never);
  assert.match(render('progress', {}), /No product modules yet: run `plangraph ingest modules`\./);
  assert.match(note('old-links'), /missing or older than modules\.jsonl: run `plangraph ingest modules`/);
  assert.match(note('no-modules'), /No product modules yet/);
  const rows = [row('a', 'mod:m0', 4, true), row('b', 'mod:m0', 4, false), row('c', 'mod:m1', null, false), row('d', '', 2, false)];
  const doc = (forecast: object): string => render('progress', { progress: { rows, problem: null, forecast } } as never);
  assert.match(doc({ remaining: new Map(), throughput: new Map(), projectPace: [], lastDone: null, seed: 1 }), /Project ETA: nothing is open in any module\./);
  assert.match(doc({ remaining: new Map([['mod:m0', 4]]), throughput: new Map(), projectPace: [], lastDone: null, seed: 1 }), /Project ETA: unknown, no finished sprint to resample\./);
  const pace = doc({ remaining: new Map([['mod:m0', 4], ['mod:m1', 3]]), throughput: new Map(), projectPace: [3, 4, 3, 4, 3, 4], lastDone: null, seed: 1 });
  assert.match(pace, /every module runs at the project pace/);
  assert.match(pace, /\d+ sprints from now/, 'no last finished sprint: the ETA is relative');
  const dated = doc({ remaining: new Map([['mod:m0', 4], ['mod:m1', 3]]), throughput: new Map([['mod:m0', [2, 2, 2, 2, 2, 2]]]), projectPace: [3, 4, 3, 4, 3, 4], lastDone: 7, seed: 1 });
  assert.match(dated, /slowest module mod:m\d/);
  assert.match(dated, /P50 S\d+/);
  assert.match(dated, /\| unmapped \|/);
  assert.match(dated, /\| n\/a \|/, 'a module with no sized point has no percent of points');
});

test('progress document: the burn-up table needs two snapshots', () => {
  const snap = (at: string, total: number, done: number) => ({ at, open_pts: total - done, done_pts: done, total_pts: total, open_n: 1, done_n: 1, unsized_n: 0, src: 'jira' });
  const one = render('progress', { scope: [snap('2026-11-01', 10, 2)] } as never);
  assert.match(one, /burn-up needs 2 scope snapshots/);
  const two = render('progress', { scope: [snap('2026-11-01', 10, 2), snap('2026-11-08', 14, 5)] } as never);
  assert.match(two, /\| 2026-11-08 \| 14 \| 5 \|/);
});
