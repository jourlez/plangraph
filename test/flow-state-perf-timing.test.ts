// Timing file: deriveAll over 5,000 tasks and 20,000 events stays within 10x its measured median. It runs in the serial timing group
// (scripts/ci-tests.ts), so no other file competes for the CPU; it ran only under CI_SLOW=1 while it sat in test/flow-state-merge.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveAll, type Deps } from '../lib/flow/state.ts';

test('perf: 5,000 tasks with 20,000 events', () => {
  const MEDIAN_MS = 6; // measured median of deriveAll over this fixture (5.8 to 6.2 ms over three runs, Node 24, macOS)
  const keys: string[] = [], evs: ReturnType<typeof mk>[] = [];
  function mk(task: string, to: string, i: number, evidence: string[] = []) { return { at: `2026-03-${String(1 + (i % 28)).padStart(2, '0')}T10:00:00Z`, seq: i, actor: `a${i % 7}`, task, to, by: `u${i % 7}`, evidence }; }
  let i = 0;
  for (let t = 0; t < 5000; t++) { const k = `t${t}`; keys.push(k); evs.push(mk(k, 'claimed', i++), mk(k, 'in_progress', i++), mk(k, 'in_review', i++), mk(k, 'done', i++, ['pr:o/r#1'])); }
  const deps: Deps = { openDeps: (k) => { const n = Number(k.slice(1)); return n > 0 ? [`t${n - 1}`] : []; }, gated: () => false };
  const run = () => { const t0 = performance.now(); const m = deriveAll(keys, evs, deps, { merged: () => true }); const ms = performance.now() - t0; assert.equal(m.size, 5000); return ms; };
  run();
  const times = [run(), run(), run(), run(), run()].sort((x, y) => x - y), median = times[2]!;
  console.log(`flow-state perf median ${median.toFixed(1)} ms`);
  assert.ok(median < 10 * MEDIAN_MS, `median ${median} ms, limit ${10 * MEDIAN_MS} ms`);
});
