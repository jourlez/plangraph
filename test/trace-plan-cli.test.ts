// `trace ID --plan`: the command around lib/history/query-span.ts, through the test world (a real plan graph with tracker links).
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers/world.ts';

const W = () => makeWorld({
  tickets: [
    { key: 'sp:w', sp: 0, jira_status: 'To Do' },
    { key: 'sp:w/1', sp: 3, jira_status: 'To Do', epic: 'sp:w', owner: 'ana', tracker: { xid: 'PRJ-1', status: 'To Do' } },
    { key: 'sp:w/2', sp: 2, jira_status: 'To Do', epic: 'sp:w', owner: 'ana', tracker: { xid: 'PRJ-2', status: 'To Do' } },
  ],
});

test('trace --plan walks the plan links with their class and the weakest class on each path; the plain trace is unchanged', async () => {
  const w = await W();
  const r = await w.run(['trace', 'sp:w/2', '--plan', '--depth', '2']);
  assert.equal(r.code, 0, r.err.join('\n'));
  const out = r.out.join('\n');
  assert.match(out, /^sp:w\/2: \d+ nodes, \d+ edges across the plan and the history; weakest class on the path to each node: /m);
  assert.match(out, /tracked_by jira:PRJ-2 \[declared; plan: plan task linked to its tracker issue; path declared\]/);
  const j = JSON.parse((await w.run(['trace', 'sp:w/2', '--plan', '--json'])).out.join('\n'));
  assert.ok(Array.isArray(j.data.edges) && j.data.edges.every((e: { tier: string; confidence: string; basis: string }) => e.tier && e.confidence && e.basis));
  assert.equal((await w.run(['trace', 'sp:w/2'])).code, 1, 'without --plan a plan key is not a history id');
});

test('trace --plan: --owners adds the owner, --rel narrows, and the history-only options are refused', async () => {
  const w = await W();
  assert.ok(!(await w.run(['trace', 'sp:w/2', '--plan', '--depth', '1'])).out.join('\n').includes('assigned_to'));
  assert.match((await w.run(['trace', 'sp:w/2', '--plan', '--depth', '1', '--owners'])).out.join('\n'), /assigned_to /);
  const only = (await w.run(['trace', 'sp:w/2', '--plan', '--depth', '1', '--rel', 'tracked_by'])).out.join('\n');
  assert.match(only, /tracked_by jira:PRJ-2/); assert.ok(!/belongs_to|assigned_to/.test(only), only);
  assert.equal((await w.run(['trace', 'sp:w/2', '--plan', '--direction', 'in'])).code, 2);
  assert.equal((await w.run(['trace', 'sp:w/2', '--owners'])).code, 2);
  assert.equal((await w.run(['trace', 'sp:w/2', '--suggest'])).code, 2, '--suggest goes with --plan');
  assert.equal((await w.run(['trace', 'sp:w/2', '--plan', '--suggest', '--depth', '1'])).code, 0, 'no history work item: nothing to suggest, nothing breaks');
  assert.equal((await w.run(['trace', 'sp:w/2', '--plan', '--rel', 'nonsense'])).code, 2);
  assert.equal((await w.run(['trace', 'sp:nothing/9', '--plan'])).code, 1);
});

test('trace --files goes with --plan, and impact --plan answers for a plan task or its tracker key', async () => {
  const w = await W();
  assert.equal((await w.run(['trace', 'sp:w/2', '--files'])).code, 2);
  assert.equal((await w.run(['trace', 'sp:w/2', '--plan', '--files', '--depth', '1'])).code, 0);
  const r = await w.run(['impact', 'sp:w/2', '--plan']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.match(r.out.join('\n'), /^sp:w\/2: holds up 0 tasks: 0 open, 0 points; waits for 0 tasks: 0 open, 0 points$/m);
  const viaKey = (await w.run(['impact', 'PRJ-2', '--plan'])).out.join('\n');
  assert.match(viaKey, /resolved PRJ-2 -> sp:w\/2/);
  assert.equal((await w.run(['impact', 'sp:nothing/9', '--plan'])).code, 1);
  assert.equal((await w.run(['impact', '--plan'])).code, 2);
  assert.equal((await w.run(['impact', 'sp:w/2', '--plan', '--file', 'a.ts'])).code, 2);
  assert.equal((await w.run(['impact', 'sp:w/2', '--plan', '--side', 'sideways'])).code, 2);
  const j = JSON.parse((await w.run(['impact', 'sp:w/2', '--plan', '--json'])).out.join('\n'));
  assert.deepEqual(Object.keys(j.data.totals), ['downstream', 'upstream']);
});
