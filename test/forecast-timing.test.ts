// Timing file (Task 10 of the node-model plan): `forecast` on a generated 1,500-ticket graph costs a small multiple of `status` on the same graph,
// both measured in this run. A ratio against a baseline command, never an absolute number of seconds (test/helpers/perf.ts factor()); the assertion
// runs only under CI_SLOW=1. Profile that led here: the Monte Carlo loop of simulatePlan (string keys, per-ticket closures, repeated cap lookups) was
// about 85 percent of the time, with the cap lookup of lib/model.ts the second cost; reading history, the tracker cache and the index was under 10 percent.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorld } from './helpers/world.ts';
import { openStore } from '../lib/planstore.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { factor } from './helpers/perf.ts';

const SLOW = process.env.CI_SLOW === '1', BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), N = 1500, MAX_RATIO = 14;
const roots: string[] = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

async function bigGraph(): Promise<string> {
  const tickets = Array.from({ length: N }, (_, i) => ({ key: `T-${i + 1}`, sp: 1 + (i % 5), owner: `P${i % 12}`, sprint: 7 + Math.floor(i / 60), jira_status: i < 300 ? 'Done' : 'To Do',
    tracker: { xid: `ABC-${i + 1}`, status: i < 300 ? 'Done' : 'To Do', sprint_state: (i < 300 ? 'closed' : 'future') as 'closed' | 'future', sprint_name: `S${1 + Math.floor(i / 60)}`, sprint_id: String(1 + Math.floor(i / 60)), story_points: 1 + (i % 5) } }));
  const w = await makeWorld({ tickets, config: { caps: { default: 100000 }, first_sprint: 1, end_sprint: 40 } });
  roots.push(w.root);
  const store = openStore({ dir: w.dir, root: w.root, now: () => new Date(1795305600 * 1000) });
  store.writeKind('edge', Array.from({ length: N - 4 }, (_, i) => ({ consumer: `T-${i + 5}`, producer: `T-${1 + (((i + 4) * 7) % (i + 4))}`, kind: 'plan_need', note: '' })) as never);
  fs.writeFileSync(path.join(w.dir, 'history.jsonl'), [1, 2, 3, 4, 5, 6].map((s) => JSON.stringify({ sprint: s, planned: 60, done: 50 + s * 3, added: 0, carried: 0 })).join('\n') + '\n');
  adoptPlanDir(w.dir);
  const b = await w.run(['maintain', 'build']); assert.equal(b.code, 0, b.err.join(' '));
  return w.root;
}

test('forecast on 1,500 tickets costs under the allowed ratio of status on the same graph', { skip: SLOW ? false : 'set CI_SLOW=1 to run the timing assertion' }, async () => {
  const root = await bigGraph(), data = fs.mkdtempSync(path.join(root, 'data-')), home = fs.mkdtempSync(path.join(root, 'home-'));
  const env = { PATH: process.env.PATH as string, HOME: home, CLAUDE_PLUGIN_DATA: data, LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', SOURCE_DATE_EPOCH: '1795305600' };
  const time = (...args: string[]): number => {
    let best = Infinity;
    for (let k = 0; k < 2; k++) { const t = performance.now(), r = spawnSync(process.execPath, [BRAIN, ...args], { cwd: root, env, encoding: 'utf8', timeout: 170000 }); best = Math.min(best, performance.now() - t); assert.ok(r.status === 0 || r.status === 1, `${args.join(' ')}: ${r.stderr}`); }
    return best;
  };
  time('status'); // warm the file cache
  const base = time('status'), f = time('forecast'), ratio = f / base, max = MAX_RATIO * factor();
  assert.ok(ratio < max, `forecast ${f.toFixed(0)} ms against status ${base.toFixed(0)} ms: ratio ${ratio.toFixed(1)}, allowed ${max}`);
});
