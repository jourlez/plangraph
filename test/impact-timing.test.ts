// Timing file: the change-impact report (lib/impact.ts) stays linear in the number of changed criteria and tickets. A ratio between two sizes
// in one process, never an absolute limit (test/helpers/perf.ts); the assertion runs only under CI_SLOW=1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { changeImpact } from '../lib/impact.ts';
import { refsUpdate, reqTextDep } from '../lib/stale.ts';
import { scaling } from './helpers/perf.ts';

const SLOW = process.env.CI_SLOW === '1';
type Row = Record<string, unknown>;
function store(n: number) {
  const requirements: Row[] = [], links: Row[] = [], refs: Row[] = [];
  for (let i = 0; i < n; i++) {
    requirements.push({ id: `R-${i}`, ref: `AC-${i}`, text: `t${i}`, source: `docs/specs/s${i % 7}.md#x` });
    links.push({ from: `T-${i}`, rel: 'satisfies', to: `R-${i}`, to_type: 'requirement' });
    refs.push({ key: `T-${i}`, plans: [], files: {} });
  }
  const model = { tickets: new Map(refs.map((r) => [r.key as string, {}])), prods: new Map<string, string[]>() };
  const stamped = refsUpdate(model, refs as never, { readPlanText: () => null, listFiles: () => ({}), reqTexts: reqTextDep(requirements, links) }, {}, null).rows as Row[];
  for (const r of requirements) r.text = `${r.text} changed`;
  const next = (k: string): string[] => { const i = Number(k.slice(2)); return i + 1 < n ? [`T-${i + 1}`] : []; };
  return { refs: stamped, requirements, links, xrefs: [], epicOf: (k: string) => `E${Number(k.slice(2)) % 13}`, consumers: next };
}

test('changeImpact scales linearly: 4x the changed criteria take under the allowed ratio of the time', { skip: SLOW ? false : 'set CI_SLOW=1 to run the timing assertion' }, () => {
  const inputs = new Map<number, ReturnType<typeof store>>();
  const at = (n: number) => { let x = inputs.get(n); if (!x) { x = store(n); inputs.set(n, x); } return x; };
  const r = scaling((n) => changeImpact(at(n)), 3000, { maxRatio: 9 });
  assert.ok(r.ratio < r.maxRatio, `ratio ${r.ratio.toFixed(1)} (small ${r.small.toFixed(1)} ms, large ${r.large.toFixed(1)} ms), allowed ${r.maxRatio}`);
});

// the shapes of the 2.4.0 review: many changed tickets in one epic (impact.md render), and one impacted ticket consumed by many tickets (the
// downstream walk over the model's consumers): at most 6x the time for 4x the size, and under 2 s at the largest size
import { impact as impactDoc } from '../lib/docs/generators/impact.ts';
import { policyFromList } from '../lib/docs/policy.ts';
function oneEpic(n: number) {
  const s = store(n);
  const tickets = new Map(s.refs.map((r) => [r.key as string, { key: r.key as string, epic: 'E' }]));
  return { model: { tickets, cons: new Map<string, string[]>(), sched: new Map() } as never, c: { extras: { impactRows: { refs: s.refs, requirements: s.requirements, links: s.links, xrefs: [] } }, cfg: {}, policy: policyFromList([]) } as never };
}
test('impact.md for many changed tickets in one epic stays linear (5k, 20k, 80k)', { skip: SLOW ? false : 'set CI_SLOW=1 to run the timing assertion' }, () => {
  const at = new Map<number, ReturnType<typeof oneEpic>>(), get = (n: number) => { let x = at.get(n); if (!x) { x = oneEpic(n); at.set(n, x); } return x; };
  const r = scaling((n) => { const x = get(n); return impactDoc.render(x.model, policyFromList([]), x.c); }, 5000, { maxRatio: 6, reps: 1 });
  assert.ok(r.ratio < r.maxRatio, `ratio ${r.ratio.toFixed(1)} (small ${r.small.toFixed(1)} ms, large ${r.large.toFixed(1)} ms), allowed ${r.maxRatio}`);
  const big = get(80000), t0 = performance.now(); impactDoc.render(big.model, policyFromList([]), big.c);
  assert.ok(performance.now() - t0 < 2000, `80k changed tickets in one epic: ${(performance.now() - t0).toFixed(0)} ms`);
});
test('one impacted ticket consumed by many tickets: the downstream walk stays linear (20k, 80k)', { skip: SLOW ? false : 'set CI_SLOW=1 to run the timing assertion' }, () => {
  const s = store(1);
  const fan = (n: number) => { const cs = Array.from({ length: n }, (_, i) => `C-${i}`); return { refs: s.refs, requirements: s.requirements, links: s.links, xrefs: [], epicOf: () => undefined, consumers: (k: string) => (k === 'T-0' ? cs : []) }; };
  const inputs = new Map<number, ReturnType<typeof fan>>(), get = (n: number) => { let x = inputs.get(n); if (!x) { x = fan(n); inputs.set(n, x); } return x; };
  const r = scaling((n) => changeImpact(get(n)), 20000, { maxRatio: 6, reps: 1 });
  assert.ok(r.ratio < r.maxRatio, `ratio ${r.ratio.toFixed(1)} (small ${r.small.toFixed(1)} ms, large ${r.large.toFixed(1)} ms), allowed ${r.maxRatio}`);
  const t0 = performance.now(); changeImpact(get(80000));
  assert.ok(performance.now() - t0 < 2000);
});
