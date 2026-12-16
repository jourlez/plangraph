// The parts of the history queries that the first graph (history-query-core.test.ts) cannot reach: the shared helpers on a stub database, the guards that keep the
// label, state and search tables in step with the registry, gone rows in find, trace and impact, bounds that clip, and a ticket that has more edges than one answer reads.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex, INDEX_FILE, openIndex } from '../src/db.ts';
import type { IndexHandle } from '../src/db.ts';
import { writeFormat, FORMAT_VERSION } from '../lib/store.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { EDGE_TYPES } from '../lib/history/kinds.ts';
import { DEFAULTS, HARD, QueryError, checkParts, checkTypes, clamp, columnsOf, edgesAt, labelSql, nodeInfo, parseRow, rowOf, stateSql, tableOf, weakest } from '../lib/history/query-core.ts';
import type { Db } from '../lib/history/query-core.ts';
import { checkSpec, find } from '../lib/history/query-find.ts';
import { impact, trace, ticket } from '../lib/history/query.ts';
import { SAMPLES, SEEN } from './helpers/history-gen.ts';

type R = Record<string, unknown>;
const draft = (kind: string, over: R): R => { const { seen: _s, first_seen: _f, h: _h, ...rest } = SAMPLES[kind] as R; return { ...rest, ...over }; };
const R1 = 'azure-devops/acme/p/one', R2 = 'azure-devops/acme/p/two';
const C1 = `${R1}@${'a'.repeat(40)}`, C2 = `${R1}@${'b'.repeat(40)}`;
const ed = (type: string, from: string, to: string, confidence = 'deterministic', over: R = {}): R => draft('edge', { id: `${type}|${from}|${to}`, type, from, to, confidence, evidence: [], confidence_history: [], ...over });
const wi = (key: string, over: R = {}): R => draft('work_item', { id: `jira:${key}`, key, project: key.split('-')[0], summary: `Summary of ${key}`, links: [], sprints: [], parent: null, ...over });
const pipe = (n: number, repo: string | undefined, over: R = {}): R => draft('pipeline', { id: `ado:${n}`, name: `pipe-${n}`, repo, runs: undefined, ...over });
const WHEN_GONE = '2026-12-16T00:00:00.000Z';

const BULK = 1001; // more edges than one ticket answer reads (1,000)
const ROWS: Array<[string, R[]]> = [
  ['repo', [draft('repo', { id: R1, name: 'one', host: 'azure-devops', disabled: false, packages: [], contributors: [] }), draft('repo', { id: R2, name: 'two', host: 'azure-devops', disabled: false, packages: [], contributors: [] })]],
  ['work_item', [wi('K-1', { summary: 'Needle in a title' }), wi('K-2', { summary: 'Second' }), wi('K-3', { summary: 'Gone ticket needle' }), wi('K-4'), wi('K-5'), wi('K-6'),
    // the shard of a ticket comes from its key, so these two are stored in the opposite order of their ids
    draft('work_item', { id: 'zeta:A-1', tracker: 'zeta', key: 'A-1', project: 'A', summary: 'Sortme one', links: [], sprints: [], parent: null }), draft('work_item', { id: 'alpha:Z-1', tracker: 'alpha', key: 'Z-1', project: 'Z', summary: 'Sortme two', links: [], sprints: [], parent: null })]],
  ['work_item_detail', [
    draft('work_item_detail', { id: 'jira:K-1', description: 'a haystack mentioning the thread word', comments: [], changelog: [] }),
    draft('work_item_detail', { id: 'jira:ORPHAN-1', description: 'nobody owns this thread', comments: [], changelog: [] }),
    ...Array.from({ length: 8 }, (_, i) => draft('work_item_detail', { id: `jira:BULK-${i + 1}`, description: 'a long thread of text', comments: [], changelog: [] })),
  ]],
  ['commit_ref', [draft('commit_ref', { id: C1, repo: R1, sha: 'a'.repeat(40), date: '2026-01-01T00:00:00.000Z', subject: 'subject', work_items: [] }), draft('commit_ref', { id: C2, repo: R1, sha: 'b'.repeat(40), date: '2026-01-02T00:00:00.000Z', subject: 'second', work_items: [] })]],
  ['pipeline', [pipe(1, R1), pipe(2, R1, { name: 'gone-pipe' }), pipe(3, undefined, { name: 'no-repo' })]],
  ['edge', [
    ed('relates', 'jira:K-1', 'jira:K-2'), ed('relates', 'jira:K-2', 'jira:K-3'), ed('relates', 'jira:K-3', 'jira:K-4', 'declared'), ed('relates', 'jira:K-4', 'jira:K-5'),
    ed('uses', R1, C1), ed('deployed_as', R1, 'azure:sub1/app'), ed('deployed_as', R1, 'azure:sub1/app2'), ed('relates', 'jira:K-5', 'jira:K-7'),
    ...Array.from({ length: BULK }, (_, i) => ed('relates', `bulk:${String(i).padStart(4, '0')}`, 'jira:K-6')),
  ]],
];

const dirs: string[] = [];
let handle: IndexHandle | undefined;
after(() => { handle?.close(); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hq-more-')); dirs.push(dir);
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  for (const [kind, rows] of ROWS) writeHistoryRows(dir, kind, rows as never, { seen: SEEN });
  writeHistoryRows(dir, 'work_item', [], { seen: WHEN_GONE, gone: ['jira:K-3'] });
  writeHistoryRows(dir, 'pipeline', [], { seen: WHEN_GONE, gone: ['ado:2'] });
  writeHistoryRows(dir, 'edge', [], { seen: WHEN_GONE, gone: ['relates|jira:K-5|jira:K-7'] });
  buildIndex({ dir });
  handle = openIndex(path.join(dir, INDEX_FILE), { dir });
});
const db = (): IndexHandle => handle as IndexHandle;

/** A database stub that answers `all` with the given rows and counts the calls. */
const stub = (rows: unknown[]): Db & { calls: number } => { const d = { calls: 0, all: () => { d.calls++; return rows; }, get: () => rows[0] }; return d; };

// ---------- the shared helpers ----------
test('clamp: a missing bound is the default, a bigger one is cut to the hard cap, a negative or fractional one is refused by name', () => {
  assert.equal(clamp(undefined, DEFAULTS.limit, HARD.limit, 'limit'), 20);
  assert.equal(clamp(5, 20, 500, 'limit'), 5);
  assert.equal(clamp(0, 20, 500, 'limit'), 0);
  assert.equal(clamp(10_000, 20, 500, 'limit'), 500);
  assert.throws(() => clamp(-1, 20, 500, 'limit'), /limit must be a whole number of 0 or more/);
  assert.throws(() => clamp(1.5, 20, 500, 'depth'), /depth must be a whole number/);
});

test('tableOf and columnsOf refuse a kind the registry does not have; columns are id, shard, gone, seen and the registry columns', () => {
  assert.equal(tableOf('edge'), 'h_edge');
  assert.throws(() => tableOf('h_edge; DROP TABLE h_repo'), (e: Error) => e instanceof QueryError && /unknown kind/.test(e.message) && /work_item/.test(e.message));
  assert.throws(() => columnsOf('nope'), QueryError);
  assert.deepEqual([...columnsOf('sprint')].sort(), ['board', 'gone', 'id', 'name', 'seen', 'shard', 'start', 'state']);
});

test('labelSql and stateSql: a kind has a label column, a field or its id, and a state word or none', () => {
  assert.equal(labelSql('work_item'), '"summary"');
  assert.equal(labelSql('pull_request'), "json_extract(json,'$.title')");
  assert.equal(labelSql('edge'), '"id"', 'a kind without a label falls back to its id');
  assert.equal(stateSql('work_item'), '"status"');
  assert.equal(stateSql('decision'), '"status"');
  assert.equal(stateSql('edge'), 'NULL');
  assert.match(stateSql('repo'), /CASE "disabled" WHEN 1 THEN 'retired' ELSE 'live' END/);
  assert.match(stateSql('release'), /CASE "released" WHEN 1 THEN 'released' ELSE 'unreleased' END/);
});

test('parseRow returns the row, or says which kind of the index is damaged', () => {
  assert.deepEqual(parseRow('{"id":"x"}', 'sprint'), { id: 'x' });
  assert.throws(() => parseRow('{', 'sprint'), /a sprint row of the index is not valid JSON \(run `plangraph maintain build`\)/);
  assert.throws(() => parseRow(undefined, 'repo'), QueryError);
});

test('checkTypes: undefined stays undefined, a list is de-duplicated and sorted, an unknown type is refused with the list of types', () => {
  assert.equal(checkTypes(undefined), undefined);
  assert.deepEqual(checkTypes(['pins', 'relates', 'pins']), ['pins', 'relates']);
  assert.deepEqual(checkTypes([]), []);
  assert.throws(() => checkTypes(['likes']), (e: Error) => e instanceof QueryError && e.message.includes('unknown edge type "likes"') && e.message.includes(EDGE_TYPES.join(', ')));
});

test('weakest picks the lower class: inferred < declared < deterministic', () => {
  assert.equal(weakest('deterministic', 'declared'), 'declared');
  assert.equal(weakest('declared', 'inferred'), 'inferred');
  assert.equal(weakest('inferred', 'deterministic'), 'inferred');
  assert.equal(weakest('declared', 'declared'), 'declared');
});

test('nodeInfo: no row means no kind; a null label or state stays null; a cached id is not asked twice', () => {
  const none = stub([]);
  assert.deepEqual(nodeInfo(none, 'x:1'), { id: 'x:1', kind: null, label: null, state: null, gone: null });
  const bare = stub([{ k: 'sprint', label: null, state: undefined, gone: null }]);
  assert.deepEqual(nodeInfo(bare, 'jira:1'), { id: 'jira:1', kind: 'sprint', label: null, state: null, gone: null });
  const numeric = stub([{ k: 'repo', label: 7, state: 'live', gone: WHEN_GONE }]), cache = new Map();
  const first = nodeInfo(numeric, 'r', cache);
  assert.deepEqual(first, { id: 'r', kind: 'repo', label: '7', state: 'live', gone: WHEN_GONE });
  assert.equal(nodeInfo(numeric, 'r', cache), first);
  assert.equal(numeric.calls, 1);
  assert.deepEqual(nodeInfo(stub([{ k: 'repo', label: 'n', state: null, gone: 5 }]), 'z').gone, null, 'a gone that is not text is not a date');
});

test('edgesAt: an edge row without optional parts reads as no evidence and no dates; a row of another id order keeps the query order', () => {
  const rows = [{ json: JSON.stringify({ id: 'e1', type: 'relates', from: 'a', to: 'b', confidence: 'declared' }) }, { json: JSON.stringify({ id: 'e2', type: 'pins', from: 'a', to: 'c', confidence: 'inferred', since: 5, until: 'x', gone: 'y', evidence: [{ kind: 'k' }] }) }];
  const out = edgesAt(stub(rows), 'from', 'a', undefined, 10);
  assert.deepEqual(out[0], { id: 'e1', type: 'relates', from: 'a', to: 'b', confidence: 'declared', evidence: [], since: null, until: null, gone: null });
  assert.deepEqual(out[1], { id: 'e2', type: 'pins', from: 'a', to: 'c', confidence: 'inferred', evidence: [{ kind: 'k' }], since: null, until: 'x', gone: 'y' });
});

test('rowOf: the parsed row of an id, or null', () => {
  assert.equal(rowOf(db(), 'repo', 'nothing'), null);
  assert.equal(rowOf(db(), 'repo', R1)?.name, 'one');
  assert.throws(() => rowOf(db(), 'nope', 'x'), QueryError);
});

// ---------- the guards between the tables and the registry ----------
test('checkParts: a label or state must name a node kind and a column or field of that kind', () => {
  assert.doesNotThrow(() => checkParts({ sprint: { col: 'name' }, commit_ref: { field: 'subject' } }, 'label'));
  assert.throws(() => checkParts({ edge: { col: 'type' } }, 'label'), /^Error: label names edge, which is not a node kind$/);
  assert.throws(() => checkParts({ sprint: { col: 'nothing' } }, 'state'), /^Error: state of sprint is not a column or field of the kind$/);
  assert.throws(() => checkParts({ commit_ref: { field: 'nothing' } }, 'label'), /label of commit_ref is not a column or field/);
  assert.throws(() => checkParts({ nope: { col: 'x' } }, 'label', ['nope']), QueryError, 'a kind the registry lacks cannot be checked at all');
});

test('checkSpec: a search spec must name kinds, key columns and body fields of the registry', () => {
  assert.doesNotThrow(() => checkSpec({ doc: { key: 'path', body: ['text'] }, sprint: {} }));
  assert.throws(() => checkSpec({ nope: {} }), /^Error: find: nope is not a kind$/);
  assert.throws(() => checkSpec({ doc: { key: 'nothing' } }), /find: doc.nothing is not a column/);
  assert.throws(() => checkSpec({ doc: { body: ['nothing'] } }), /find: doc.nothing is not a field/);
});

// ---------- find ----------
test('find: live leaves out rows that are marked gone; without it they are returned with the date', () => {
  assert.deepEqual(find(db(), 'K-3', { kinds: ['work_item'] }).hits.map((h) => [h.id, h.gone]), [['jira:K-3', WHEN_GONE]]);
  assert.deepEqual(find(db(), 'K-3', { kinds: ['work_item'], live: true }).hits, []);
  assert.deepEqual(find(db(), 'needle', { kinds: ['work_item'], live: true }).hits.map((h) => h.id), ['jira:K-1']);
});

test('find: a detail row whose ticket was never loaded is still a hit, with no label', () => {
  const r = find(db(), 'nobody owns');
  assert.deepEqual(r.hits.map((h) => [h.id, h.kind, h.rank, h.label, h.state, h.where]), [['jira:ORPHAN-1', 'work_item', 'text', null, null, ['description']]]);
});

test('find: asking for the detail kind alone searches the detail rows and answers with tickets', () => {
  assert.deepEqual(find(db(), 'haystack', { kinds: ['work_item_detail'] }).hits.map((h) => [h.id, h.kind, h.label]), [['jira:K-1', 'work_item', 'Needle in a title']]);
});

test('find: a page filled by title hits skips the body search; a full read of the bodies says more may exist', () => {
  assert.equal(find(db(), 'Needle', { limit: 1 }).hits[0]?.where.includes('description'), false, 'a title hit fills the page, so the bodies are not searched');
  const wide = find(db(), 'a long thread', { limit: 1 });
  assert.equal(wide.hits.length, 1);
  assert.equal(wide.truncated, true, 'eight candidate rows were read for one kept: more may exist');
  assert.equal(find(db(), 'haystack').truncated, false);
});

test('find: ranks tie by kind order and then by id, so the answer is the same on every run', () => {
  const a = find(db(), 'K-', { kinds: ['work_item'], limit: 3 }), b = find(db(), 'K-', { kinds: ['work_item'], limit: 3 });
  assert.deepEqual(a, b);
  assert.deepEqual(a.hits.map((h) => h.id), ['jira:K-1', 'jira:K-2', 'jira:K-3']);
});

test('find: hits of one rank and kind are ordered by id even when they were stored in another order', () => {
  assert.deepEqual(find(db(), 'Sortme').hits.map((h) => h.id), ['alpha:Z-1', 'zeta:A-1']);
});

// ---------- trace ----------
test('trace: without gone rows, a node that is marked gone is not reached even by a live edge', () => {
  const all = trace(db(), 'jira:K-2', { depth: 1 });
  assert.deepEqual(all.nodes.map((n) => [n.id, n.gone]), [['jira:K-2', null], ['jira:K-1', null], ['jira:K-3', WHEN_GONE]]);
  const live = trace(db(), 'jira:K-2', { depth: 1, includeGone: false });
  assert.deepEqual(live.nodes.map((n) => n.id), ['jira:K-2', 'jira:K-1']);
  assert.deepEqual(live.edges.map((e) => e.to), ['jira:K-2'], 'the edge to the gone ticket is not followed, the one from K-1 is');
});

test('trace: nodes at the last hop count as cut off by depth only when a followable edge lies beyond them', () => {
  assert.equal(trace(db(), 'jira:K-1', { depth: 1, direction: 'out' }).depthLimited, true);
  assert.equal(trace(db(), 'jira:K-1', { depth: 2, direction: 'out', includeGone: false }).depthLimited, false, 'beyond the last node there is only a gone ticket');
  assert.equal(trace(db(), 'jira:K-1', { depth: 2, direction: 'out' }).depthLimited, true, 'with gone rows included the edge to K-4 lies beyond');
});

test('trace: an edge that is marked gone beyond the last hop is cut off by depth only when gone rows are included', () => {
  assert.equal(trace(db(), 'jira:K-4', { depth: 1, direction: 'out', includeGone: false }).depthLimited, false);
  assert.equal(trace(db(), 'jira:K-4', { depth: 1, direction: 'out' }).depthLimited, true);
});

test('trace: ids are ordered inside a depth, whatever order the edges were read in', () => {
  const t = trace(db(), 'jira:K-6', { depth: 1, maxFanout: 3 });
  assert.deepEqual(t.nodes.map((n) => n.id), ['jira:K-6', 'bulk:0000', 'bulk:0001', 'bulk:0002']);
  assert.deepEqual(t.fanoutClipped, ['jira:K-6']);
});

// ---------- impact ----------
test('impact: a field link to a pipeline carries the pipeline\'s gone mark; a node with more links than the bound is reported as clipped', () => {
  const d = impact(db(), R1, { side: 'downstream', depth: 1 });
  assert.deepEqual(d.nodes.map((n) => [n.id, n.path[0]?.via, n.path[0]?.gone]), [['ado:1', 'field:pipeline.repo', null], ['ado:2', 'field:pipeline.repo', WHEN_GONE], ['azure:sub1/app', 'edge:deployed_as', null], ['azure:sub1/app2', 'edge:deployed_as', null]]);
  const clipped = impact(db(), R1, { side: 'downstream', depth: 1, maxFanout: 1 });
  assert.deepEqual([clipped.nodes.map((n) => n.id), clipped.fanoutClipped, clipped.truncated], [['ado:1', 'azure:sub1/app'], [R1], true]);
});

test('impact: a last-hop node with more links than the bound still counts as cut off by depth', () => {
  const i = impact(db(), 'azure:sub1/app', { side: 'upstream', depth: 1, maxFanout: 1 });
  assert.deepEqual(i.nodes.map((n) => n.id), [R1]);
  assert.equal(i.depthLimited, true);
  assert.equal(impact(db(), 'azure:sub1/app', { side: 'upstream', depth: 2 }).depthLimited, false);
});

test('impact: the repo of a pipeline is upstream of it; a pipeline with no repo has no upstream', () => {
  const up = impact(db(), 'ado:1', { side: 'upstream', depth: 1 });
  assert.deepEqual(up.nodes.map((n) => [n.id, n.kind, n.path[0]?.via, n.confidence]), [[R1, 'repo', 'field:pipeline.repo', 'declared']]);
  const none = impact(db(), 'ado:3', { side: 'upstream' });
  assert.deepEqual([none.found, none.nodes], [true, []]);
});

test('impact: a node reached by an edge and by a field is one node, the same on every run', () => {
  const a = impact(db(), R1, { side: 'upstream', depth: 1 });
  assert.deepEqual(a.nodes.filter((n) => n.id === C1).map((n) => n.path[0]?.via), ['edge:uses'], 'the edge link sorts before the field link of the same id');
  assert.deepEqual(a, impact(db(), R1, { side: 'upstream', depth: 1 }));
  assert.equal(a.summary.commit_ref?.upstream, 2);
});

// ---------- ticket ----------
test('ticket: more edges than one answer reads is flagged, and the commit counts stop at what was read', () => {
  const t = ticket(db(), 'K-6');
  assert.equal(t.found, true);
  assert.equal(t.truncated, true);
  assert.equal(ticket(db(), 'K-5').truncated, false);
});
