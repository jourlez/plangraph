// The history queries (lib/history/query.ts) on the generated acceptance dataset of test/helpers/history-gen.ts: 8,000 work items with 10 KB detail rows, 130,000 commits, 10,000 edges,
// 171 repos and 250 resources (about 156,000 rows). Always on: a tenth of that size, answers only. Under CI_SLOW=1: the full size, and find, trace and impact (and the views) each must answer in under one second.
// Like test/history-scale-timing.test.ts, the clock is read only here and only under CI_SLOW=1.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex, INDEX_FILE, openIndex } from '../src/db.ts';
import type { IndexHandle } from '../src/db.ts';
import { writeFormat, FORMAT_VERSION } from '../lib/store.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { coverage, find, impact, repoView, ticket, trace } from '../lib/history/query.ts';
import { changes, lastRuns } from '../lib/history/query-changes.ts';
import { ACCEPTANCE, chunks, repoId, scaled, SEEN } from './helpers/history-gen.ts';
import type { Shape } from './helpers/history-gen.ts';

const SLOW = process.env.CI_SLOW === '1';
const BOUND_MS = 1000;
const dirs: string[] = [], opened: IndexHandle[] = [];
after(() => { for (const h of opened) h.close(); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function build(shape: Shape): IndexHandle {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hq-scale-')); dirs.push(d);
  writeFormat(d, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  for (const [kind, rows] of chunks(shape)) writeHistoryRows(d, kind, rows, { seen: SEEN });
  buildIndex({ dir: d });
  const h = openIndex(path.join(d, INDEX_FILE), { dir: d });
  opened.push(h);
  return h;
}
/** Runs `fn` four times: the bound applies to the first call (statements not yet prepared) as well as the best of the rest. */
function timed<T>(fn: () => T): { ms: number; out: T } {
  let t = performance.now(), out = fn(), worst = performance.now() - t;
  for (let i = 0; i < 3; i++) { t = performance.now(); out = fn(); worst = Math.max(worst, performance.now() - t); }
  return { ms: worst, out };
}
const within = (label: string, ms: number): void => { if (SLOW) { console.log(`history query scale: ${label} ${Math.round(ms)} ms (bound ${BOUND_MS})`); assert.ok(ms < BOUND_MS, `${label} took ${Math.round(ms)} ms`); } };

function checks(h: IndexHandle, shape: Shape): void {
  const R = repoId(3), last = `ST-${Math.floor((shape.workItems - 1) / 3) + 1}`;
  // find: an exact key, a key prefix, a title, a body, and a text that exists nowhere (every table is scanned)
  let r = timed(() => find(h, 'SE-100'));
  assert.equal(r.out.hits[0]?.id, 'jira:SE-100');
  assert.equal(r.out.hits[0]?.rank, 'id');
  within('find exact key', r.ms);
  r = timed(() => find(h, 'ST-1', { kinds: ['work_item'], limit: 10 }));
  assert.equal(r.out.hits.length, 10);
  assert.ok(r.out.hits.every((x) => x.id.startsWith('jira:ST-1')));
  within('find key prefix', r.ms);
  r = timed(() => find(h, 'repo-3'));
  assert.equal(r.out.hits[0]?.id, repoId(3), 'the repo named repo-3 (and not repo-30 to repo-39) is first');
  within('find repo name', r.ms);
  r = timed(() => find(h, 'webhook', { limit: 20 }));
  assert.ok(r.out.hits.length > 0 && r.out.hits.every((x) => x.rank !== 'id'));
  within('find word', r.ms);
  r = timed(() => find(h, 'no-such-phrase-anywhere'));
  assert.deepEqual(r.out.hits, []);
  within('find absent text (every table scanned)', r.ms);
  assert.equal(find(h, last, { kinds: ['work_item'] }).hits[0]?.id, `jira:${last}`);
  // trace and impact around a repo and a ticket
  let t = timed(() => trace(h, R, { depth: 3 }));
  assert.equal(t.out.found, true);
  assert.ok(t.out.edges.length > 0 && t.out.nodes.length <= 500);
  assert.deepEqual(timed(() => trace(h, R, { depth: 3 })).out, t.out, 'deterministic');
  within('trace repo depth 3', t.ms);
  t = timed(() => trace(h, 'jira:ST-3', { depth: 4, maxNodes: 2000, maxFanout: 500 }));
  assert.ok(t.out.edges.length > 0 && t.out.nodes.length <= 2000);
  within('trace ticket depth 4, widest bounds', t.ms);
  const i = timed(() => impact(h, R, { depth: 4 }));
  assert.equal(i.out.found, true);
  assert.ok(i.out.nodes.length <= 500);
  assert.ok(i.out.nodes.some((n) => n.kind === 'commit_ref' && n.side === 'upstream'), 'the commits of the repo are upstream of it');
  assert.equal(i.out.truncated, true, `the repo has more than the ${100} commits one hop follows`);
  within('impact repo depth 4', i.ms);
  // the views
  const v = timed(() => repoView(h, R));
  assert.equal(v.out.commits.total, Math.floor(shape.commits / shape.repos));
  within('repoView', v.ms);
  const k = timed(() => ticket(h, 'ST-5'));
  assert.equal(k.out.found, true);
  assert.equal(((k.out.detail as Record<string, unknown>).comments as unknown[]).length, 6);
  within('ticket', k.ms);
  const c = timed(() => coverage(h));
  assert.equal(c.out.kinds.find((x) => x.kind === 'commit_ref')?.rows, Math.floor(shape.commits / shape.repos) * shape.repos);
  within('coverage', c.ms);
  // the two history answers: every commit of a repo in one period (the widest question), and the last run of four sources
  const perRepo = Math.floor(shape.commits / shape.repos);
  const ch = timed(() => changes(h, R, { from: '2000-01-01T00:00:00', to: '2100-01-01T00:00:00', limit: 100 }));
  assert.deepEqual([ch.out.found, ch.out.commits.total, ch.out.commits.items.length], [true, perRepo, Math.min(100, perRepo)]);
  within('changes of a repo, every commit in the period', ch.ms);
  const year = timed(() => changes(h, R, { from: '2021-01-01T00:00:00', to: '2022-01-01T00:00:00' }));
  assert.ok(year.out.commits.total < perRepo && year.out.commits.items.every((x) => x.date.startsWith('2021-')));
  within('changes of a repo, one year', year.ms);
  const fr = timed(() => lastRuns(h, ['jira', 'git', 'ado', 'azure']));
  assert.deepEqual(fr.out.map((x) => x.source), ['jira', 'git', 'ado', 'azure']);
  within('lastRuns of four sources', fr.ms);
}

test('a tenth of the acceptance dataset: every query answers within its bounds', () => { checks(build(scaled(10)), scaled(10)); });

test('the full acceptance dataset (about 156,000 rows): find, trace, impact and the views each answer in under one second', { skip: SLOW ? false : 'set CI_SLOW=1 to run the timing assertions' }, () => {
  checks(build(ACCEPTANCE), ACCEPTANCE);
});
