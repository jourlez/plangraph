// span / `trace --plan`: one traversal over the plan links and the history edges. The history side is the real acme graph (real sources, real sink); the plan side is a small
// overlay of links and tickets, answered by the same two SQL shapes the plan side issues, so the seam (the tracker id the plan links to is the id of the history row) is the thing tested.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openIndex } from '../src/db.ts';
import type { IndexHandle } from '../src/db.ts';
import { planImpact, span } from '../lib/history/query-span.ts';
import { QueryError } from '../lib/history/query-core.ts';
import type { Db } from '../lib/history/query-core.ts';
import { acmeIndexFile, loadAcmeGraph } from './helpers/history-acme-graph.ts';
import type { AcmeGraph } from './helpers/history-acme-graph.ts';

interface PL { src: string; src_type: string; rel: string; dst: string; dst_type: string }
let graph: AcmeGraph, real: IndexHandle, work: string, commit: string;
before(async () => {
  graph = await loadAcmeGraph(); real = openIndex(acmeIndexFile(graph.dir), { dir: graph.dir });
  const e = real.get("SELECT \"from\" AS f, \"to\" AS t FROM h_edge WHERE type = 'references' AND \"to\" LIKE '%:%' ORDER BY id LIMIT 1") as { f: string; t: string };
  commit = e.f; work = e.t;
});
after(() => { real?.close(); graph?.cleanup(); });

/** The history from the real index; the plan side (g_links and ticket) from the given links and summaries. */
const overlay = (links: PL[], tickets: Record<string, string> = {}, refs: Record<string, string[]> = {}): Db => ({
  all: (sql: string, ...p: unknown[]) => {
    if (sql.includes('FROM g_links')) {
      const end = sql.includes('WHERE src = ?') ? 'src' : 'dst', rels = p.slice(1, -1) as string[], limit = p[p.length - 1] as number;
      return links.filter((l) => l[end] === p[0] && rels.includes(l.rel)).sort((a, b) => (a.rel + a.src + a.dst < b.rel + b.src + b.dst ? -1 : 1)).slice(0, limit);
    }
    if (sql.includes('FROM ref ORDER BY')) return Object.entries(refs).sort().map(([key, f]) => ({ key, files: JSON.stringify(Object.fromEntries(f.map((x) => [x, '']))) }));
    return real.all(sql, ...p);
  },
  get: (sql: string, ...p: unknown[]) => {
    if (sql.includes('COUNT(*)') && sql.includes('g_links')) return { n: links.filter((l) => l.rel === 'tracked_by' && l.dst === p[0]).length };
    if (sql.includes('FROM ref WHERE')) return refs[p[0] as string] === undefined ? undefined : { files: JSON.stringify(Object.fromEntries((refs[p[0] as string] as string[]).map((x) => [x, '']))) };
    if (sql.includes('FROM ticket')) return tickets[p[0] as string] === undefined ? undefined : { summary: tickets[p[0] as string], impl_status: null };
    return real.get(sql, ...p);
  },
}) as Db;
const track = (task: string, to = work): PL => ({ src: task, src_type: 'ticket', rel: 'tracked_by', dst: to, dst_type: 'x-jira.ref' });

test('the seam: a plan task reaches the commit of its tracker issue; the edge keeps its own class and the path keeps the weakest', () => {
  const r = span(overlay([track('sp:t/1')], { 'sp:t/1': 'Task one' }), 'sp:t/1', { depth: 2, types: ['references'] });
  assert.equal(r.found, true);
  const c = r.nodes.find((n) => n.id === commit);
  assert.ok(c, 'the commit is on the path');
  const edge = r.edges.find((e) => e.to === work && e.from === commit);
  assert.ok(edge && edge.tier === 'history' && edge.confidence === 'deterministic');
  assert.equal(r.edges.find((e) => e.type === 'tracked_by')?.confidence, 'declared');
  assert.equal(c?.path, 'declared', 'declared then deterministic: the path is only as strong as its weakest hop');
  assert.equal(r.nodes.find((n) => n.id === 'sp:t/1')?.tier, 'plan');
  assert.equal(r.nodes.find((n) => n.id === work)?.tier, 'history');
});

test('a tracker issue claimed by several plan tasks cannot tell them apart: the link is inferred and so is every path through it', () => {
  const links = [track('sp:t/1'), track('sp:t/2')];
  const r = span(overlay(links, { 'sp:t/1': 'one', 'sp:t/2': 'two' }), 'sp:t/1', { depth: 2, types: ['references'] });
  const e = r.edges.find((x) => x.type === 'tracked_by' && x.from === 'sp:t/1');
  assert.equal(e?.confidence, 'inferred');
  assert.match(e?.basis ?? '', /shared by 2 plan tasks/);
  assert.equal(r.nodes.find((n) => n.id === commit)?.path, 'inferred');
});

test('the hub relations (owner, sprint, epic) join unrelated work: left out unless asked for', () => {
  const owner: PL = { src: 'sp:t/1', src_type: 'ticket', rel: 'assigned_to', dst: 'person:ana', dst_type: 'person' };
  const links = [track('sp:t/1'), owner];
  assert.ok(!span(overlay(links), 'sp:t/1', { depth: 1, types: ['references'] }).nodes.some((n) => n.id === 'person:ana'));
  assert.ok(span(overlay(links), 'sp:t/1', { depth: 1, owners: true, types: ['references'] }).nodes.some((n) => n.id === 'person:ana'));
  assert.throws(() => span(overlay(links), 'sp:t/1', { rels: ['nonsense'] }), QueryError);
});

test('bounded and deterministic: the node cap clips and says so, and two runs print the same', () => {
  const links = [track('sp:t/1')];
  const a = span(overlay(links), 'sp:t/1', { depth: 3, maxNodes: 4 }), b = span(overlay(links), 'sp:t/1', { depth: 3, maxNodes: 4 });
  assert.ok(a.nodes.length <= 4 && a.truncated && a.nodesClipped);
  assert.deepEqual(a, b);
});

test('an id nothing knows is not found', () => {
  assert.equal(span(overlay([]), 'sp:nothing/9').found, false);
});

test('--suggest: a plan task with no tracker link gets its best title match as an inferred edge with its score; a linked task and a plain run get none', () => {
  const w = real.get('SELECT id, "key", summary FROM h_work_item WHERE summary IS NOT NULL AND summary != \'\' GROUP BY summary HAVING COUNT(*) = 1 ORDER BY id LIMIT 1') as { id: string; key: string; summary: string };
  const sug = { strip: null, minScore: 0.8 };
  const r = span(overlay([], { 'sp:t/9': w.summary }), 'sp:t/9', { depth: 1, suggest: sug });
  const e = r.edges.find((x) => x.type === 'suggested_tracker');
  assert.ok(e, 'a suggestion is added');
  assert.equal(e?.to, w.id); assert.equal(e?.confidence, 'inferred'); assert.match(e?.basis ?? '', /title similarity 1: a suggestion, not a link/);
  assert.equal(r.nodes.find((n) => n.id === w.id)?.path, 'inferred');
  assert.ok(!span(overlay([], { 'sp:t/9': w.summary }), 'sp:t/9', { depth: 1 }).edges.some((x) => x.type === 'suggested_tracker'), 'no suggestion unless asked for');
  assert.ok(!span(overlay([track('sp:t/9', work)], { 'sp:t/9': w.summary }), 'sp:t/9', { depth: 1, suggest: sug }).edges.some((x) => x.type === 'suggested_tracker'), 'a task that has its link needs no suggestion');
  assert.ok(!span(overlay([], { 'sp:t/9': 'zzz qqq unrelated words' }), 'sp:t/9', { depth: 1, suggest: sug }).edges.some((x) => x.type === 'suggested_tracker'), 'a title that matches nothing suggests nothing');
  assert.ok(!span(overlay([], { sp: w.summary }), 'sp', { depth: 1, suggest: sug }).edges.some((x) => x.type === 'suggested_tracker'), 'an epic (no task id) gets no suggestion');
});

test('--files: a file listed by several tasks is an inferred link, a file only one task lists is declared, and a commit reaches the file it changed', () => {
  const c = real.get("SELECT id, json_extract(json,'$.paths') AS p FROM h_commit_ref WHERE json_extract(json,'$.paths') IS NOT NULL ORDER BY id LIMIT 1") as { id: string; p: string };
  const shared = (JSON.parse(c.p) as string[])[0] as string;
  const refs = { 'sp:t/1': [shared, 'only/one.ts'], 'sp:t/2': [shared], 'sp:t/3': ['elsewhere.ts'] };
  const db = overlay([], { 'sp:t/1': 'one', 'sp:t/2': 'two', 'sp:t/3': 'three' }, refs);
  const r = span(db, 'sp:t/1', { depth: 3, files: true, rels: ['needs'], types: ['references'] });
  const lists = (f: string) => r.edges.find((e) => e.type === 'lists' && e.from === 'sp:t/1' && e.to === `file:${f}`);
  assert.equal(lists(shared)?.confidence, 'inferred'); assert.match(lists(shared)?.basis ?? '', /listed by 2 plan tasks/);
  assert.equal(lists('only/one.ts')?.confidence, 'declared'); assert.match(lists('only/one.ts')?.basis ?? '', /this one plan task/);
  assert.equal(r.nodes.find((n) => n.id === 'sp:t/2')?.path, 'inferred', 'the other task is reached through a shared file: only as strong as that link');
  const ch = r.edges.find((e) => e.type === 'changed' && e.to === `file:${shared}`);
  assert.ok(ch && ch.confidence === 'deterministic' && ch.tier === 'history', 'a commit that changed the file is a deterministic fact');
  assert.ok(!r.nodes.some((n) => n.id === 'sp:t/3'), 'an unrelated task is not reached');
  const off = span(db, 'sp:t/1', { depth: 2, rels: ['needs'], types: ['references'] });
  assert.ok(!off.edges.some((e) => e.type === 'lists' || e.type === 'changed'), 'no file node unless asked for');
  const fromCommit = span(db, c.id, { depth: 1, files: true, rels: ['needs'], types: ['references'] });
  assert.ok(fromCommit.edges.some((e) => e.type === 'changed' && e.from === c.id && e.to === `file:${shared}`), 'a commit lists the files it changed');
});

/** A tiny plan database: tasks with points, status and a schedule row, and needs links (consumer needs producer). */
const planDb = (tasks: Record<string, { sp: number; done?: boolean; owner?: string; sprint?: number }>, needs: Array<[string, string, string]>): Db => ({
  get: (sql: string, ...p: unknown[]) => {
    const t = tasks[p[0] as string];
    if (sql.includes('SELECT 1 AS x FROM ticket')) return t === undefined ? undefined : { x: 1 };
    if (sql.includes('FROM ticket t LEFT JOIN schedule')) return t === undefined ? undefined : { summary: `task ${p[0]}`, sp: t.sp, owner: t.owner ?? null, sprint: t.sprint ?? null };
    if (sql.includes('SELECT 1 AS x FROM g_links')) return needs.some(([c, pr]) => (sql.includes('dst = ?') ? pr : c) === p[0]) ? { x: 1 } : undefined;
    return undefined;
  },
  all: (sql: string, ...p: unknown[]) => needs.filter(([c, pr]) => (sql.includes('AND dst = ?') ? pr : c) === p[0]).map(([c, pr, kind]) => ({ other: sql.includes('AND dst = ?') ? c : pr, kind })).sort((a, b) => (a.other < b.other ? -1 : 1)),
}) as Db;

test('planImpact: what a task holds up and what it waits for, with points, owners and sprints; done tasks are listed but not counted as open', () => {
  const db = planDb({ A: { sp: 3, owner: 'ana', sprint: 2 }, B: { sp: 5, owner: 'ben', sprint: 3 }, C: { sp: 8, owner: 'ana', sprint: 5 }, D: { sp: 2, owner: 'ben', sprint: 1 }, P: { sp: 1, owner: 'ana', sprint: 1 } },
    [['B', 'A', 'sp_needs'], ['C', 'B', 'sp_needs'], ['D', 'A', 'tracker_blocks'], ['A', 'P', 'sp_needs']]);
  const r = planImpact(db, 'A', { closed: new Set(['D']) });
  assert.equal(r.found, true);
  assert.deepEqual(r.nodes.filter((n) => n.side === 'downstream').map((n) => [n.id, n.depth, n.via]), [['B', 1, 'sp_needs'], ['D', 1, 'tracker_blocks'], ['C', 2, 'sp_needs']]);
  assert.deepEqual(r.totals.downstream, { tasks: 3, open: 2, points: 13, sprints: [3, 5], owners: ['ana', 'ben'] });
  assert.deepEqual(r.totals.upstream, { tasks: 1, open: 1, points: 1, sprints: [1, 1], owners: ['ana'] });
  assert.deepEqual(planImpact(db, 'A', { side: 'down', depth: 1, closed: new Set(['D']) }).totals.downstream.tasks, 2);
  assert.equal(planImpact(db, 'A', { side: 'down', depth: 1, closed: new Set(['D']) }).truncated, true, 'C lies beyond the one hop');
  assert.equal(planImpact(db, 'nothing').found, false);
  assert.deepEqual(planImpact(db, 'A', { closed: new Set(['B', 'C', 'D']) }).totals.downstream.open, 0, 'the closed tasks come from the one status source');
});

test('the benchmark gate, counted not timed: the queries a span issues stay within a fixed number per node, so its cost grows with what it returns', () => {
  let calls = 0;
  const base = overlay([track('sp:t/1')], { 'sp:t/1': 'Task one' });
  const counted = { all: (sql: string, ...p: unknown[]) => { calls++; return base.all(sql, ...p); }, get: (sql: string, ...p: unknown[]) => { calls++; return base.get(sql, ...p); } } as Db;
  for (const depth of [1, 2, 3]) {
    calls = 0;
    const r = span(counted, 'sp:t/1', { depth, types: ['references'] });
    assert.ok(calls <= 12 * r.nodes.length + 12, `depth ${depth}: ${calls} queries for ${r.nodes.length} nodes`);
  }
});

test('the benchmark gate: the span code is loaded only by trace --plan, so no other command pays for it', () => {
  const src = fs.readFileSync(new URL('../src/commands/history-query.ts', import.meta.url), 'utf8');
  assert.ok(!/^import .*query-span/m.test(src), 'no top-level import of query-span');
  assert.ok(/await import\('\.\.\/\.\.\/lib\/history\/query-span\.ts'\)/.test(src), 'a lazy import inside the command');
  const others = ['src/cli.ts', 'src/registry.ts', 'src/commands/surface.ts', 'src/commands/graph.ts'].map((f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
  assert.ok(others.every((t) => !t.includes('query-span')), 'no other module names it');
});
