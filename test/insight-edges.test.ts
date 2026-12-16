// Edge cases of lib/insight reconcile, coverage, open items and confidence: natural order on odd keys, ties in every sort, defaults and demotion without history.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCoverage, closeOpenItem, evaluate, mergeOpenItems, openItemFrom, reconcile, reconcileSets, renderCoverageMarkdown } from '../lib/insight/index.ts';
import type { Edge, InsightOpenItem, OpenItemDraft, SourceRunInput } from '../lib/insight/index.ts';

test('natural order handles empty keys, equal numbers of different widths and keys that are prefixes of others', () => {
  assert.deepEqual(reconcileSets([], ['K-10', 'K-9', '', 'K-09', 'K-1-2', 'K-1', 'K-a'], []).extra, ['', 'K-1', 'K-1-2', 'K-9', 'K-09', 'K-10', 'K-a']);
});

test('a count-only exclusion defaults to one item and an excluded key that is listed counts once', () => {
  const r = reconcile(4, 6, [{ reason: 'moved' }, { key: 'K-1', reason: 'deleted' }]);
  assert.deepEqual([r.ok, r.expected, r.actual, r.messages.length], [true, 4, 4, 0]);
  const more = reconcile(9, 6, []);
  assert.match(more.messages[0] ?? '', /3 more than expected/);
});

test('with two key lists, unnamed exclusions are carried along and explained keys come back with their exclusion', () => {
  const r = reconcile(['a'], ['a', 'b'], [{ key: 'b', reason: 'gone' }, { reason: 'two hidden', count: 2 }]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.excluded.map((e) => e.reason), ['gone', 'two hidden']);
  assert.equal(r.expected, 1);
});

const run = (over: Partial<SourceRunInput> & { id: string; source: string; finished: string }): SourceRunInput => ({ started: '2026-06-01T00:00:00Z', mode: 'full', ...over });
const item = (over: Partial<InsightOpenItem>): InsightOpenItem => ({ id: 'oi-gap-aaaaaaaaaaaa', class: 'gap', text: 't', needs: 'n', subject: 's', opened: '2026-06-01', owner: null, status: 'open', closed_reason: null, closed_at: null, ...over });

test('coverage: the latest run wins by finish time then id, errors fail a source, missing reconciliation is not checked, and exclusions sort fully', () => {
  const m = buildCoverage([
    run({ id: 'r1', source: 'jira', finished: '2026-06-02T00:00:00Z', reconcile: { expected: 5, actual: 5, ok: true, exclusions: [{ key: 'B-2', reason: 'z' }, { key: 'B-2', reason: 'a' }, { reason: 'count', count: 3 }, { reason: 'one' }, { key: 'A-1', reason: 'm' }] } }),
    run({ id: 'r0', source: 'jira', finished: '2026-06-01T00:00:00Z' }),
    run({ id: 'r3', source: 'git', finished: '2026-06-02T00:00:00Z', errors: ['x'] }),
    run({ id: 'r4', source: 'git', finished: '2026-06-02T00:00:00Z', reconcile: { expected: 1, actual: 2, ok: false, exclusions: [] } }),
    run({ id: 'r2', source: 'git', finished: '2026-06-02T00:00:00Z' }),
    run({ id: 'r5', source: 'ado', finished: '2026-06-03T00:00:00Z', mode: 'delta' }),
  ], [{ kind: 'b', source: 's', count: 1, as_of: '2' }, { kind: 'a', source: 's2', count: 1, as_of: '1' }, { kind: 'a', source: 's1', count: 1, as_of: '2' }, { kind: 'a', source: 's1', count: 1, as_of: '1' }], []);
  assert.deepEqual(m.sources.map((s) => [s.source, s.run, s.status, s.expected, s.actual, s.errors]), [['ado', 'r5', 'not checked', null, null, 0], ['git', 'r4', 'failed', 1, 2, 0], ['jira', 'r1', 'ok', 5, 5, 0]]);
  assert.deepEqual(m.exclusions.map((e) => [e.key, e.count, e.reason]), [['A-1', 1, 'm'], ['B-2', 1, 'a'], ['B-2', 1, 'z'], [null, 3, 'count'], [null, 1, 'one']].sort((a, b) => ((a[0] ?? '') < (b[0] ?? '') ? -1 : (a[0] ?? '') > (b[0] ?? '') ? 1 : String(a[2]) < String(b[2]) ? -1 : 1)));
  assert.deepEqual(m.counts.map((c) => `${c.kind}/${c.source}/${c.as_of}`), ['a/s1/1', 'a/s1/2', 'a/s2/1', 'b/s/2']);
  assert.equal(m.as_of, '2026-06-03T00:00:00Z');
  const failedByErrors = buildCoverage([run({ id: 'e', source: 'x', finished: '2026-06-01T00:00:00Z', errors: ['boom'] })], [], []);
  assert.equal(failedByErrors.sources[0]?.status, 'failed');
  assert.equal(failedByErrors.sources[0]?.errors, 1);
  assert.equal(buildCoverage([], [], []).as_of, null);
});

test('coverage: open items sort by subject then id, closed ones are left out, and the markdown escapes pipes and shows none for empty sections', () => {
  const items = [item({ id: 'oi-access-2', class: 'access', subject: 'b' }), item({ id: 'oi-access-1', class: 'access', subject: 'b' }), item({ id: 'oi-access-0', class: 'access', subject: 'a' }), item({ class: 'limit', status: 'closed', closed_reason: 'r', closed_at: 'x' }), item({ id: 'oi-gap-p', text: 'has | pipe.\nand newline', needs: 'a thing.' })];
  const m = buildCoverage([], [], items);
  assert.deepEqual(m.unreachable.map((i) => i.id), ['oi-access-0', 'oi-access-1', 'oi-access-2']);
  assert.equal(m.limits.length, 0);
  const md = renderCoverageMarkdown(m);
  assert.match(md, /As of: none \(no source has run\)/);
  assert.match(md, /has \| pipe\. and newline\. Needs: a thing\./);
  assert.match(md, /## Limits\n\nNone\.\n$/);
});

test('open items: equal class and subject keep their input order, closing needs a reason, and a reopened item keeps its owner', () => {
  const a = item({ id: 'oi-gap-1', subject: 's' }), b = item({ id: 'oi-gap-2', subject: 's' });
  assert.deepEqual(mergeOpenItems([a, b], [], '2026-06-02', { covers: () => false }).map((i) => i.id), ['oi-gap-1', 'oi-gap-2']);
  assert.throws(() => closeOpenItem(a, '  ', 'x'), /needs a reason/);
  const draft: OpenItemDraft = { class: 'gap', subject: 's', text: 'new', needs: 'n2' };
  const closed = closeOpenItem({ ...openItemFrom(draft, '2026-06-01'), owner: 'someone' }, 'done', '2026-06-02');
  const merged = mergeOpenItems([closed], [draft], '2026-06-05');
  assert.deepEqual([merged[0]?.status, merged[0]?.owner, merged[0]?.opened, merged[0]?.closed_reason], ['open', 'someone', '2026-06-05', null]);
});

test('an edge whose class cannot be justified and that has no history is demoted with no lost references', () => {
  const e: Edge = { type: 'deployed_as', from: 'a', to: 'b', evidence: [{ kind: 'commit_key', ref: 'x' }], confidence: 'deterministic', confidence_history: [] };
  const out = evaluate(e, '2026-06-01T00:00:00Z');
  assert.equal(out.confidence, 'inferred');
  assert.deepEqual(out.confidence_history[0]?.evidence_refs, []);
  assert.equal(out.confidence_history[0]?.reason, 'evidence lost');
});

test('natural order compares long digit runs exactly, with no rounding', () => {
  assert.deepEqual(reconcileSets([], ['K-9007199254740993-b', 'K-9007199254740992-c', 'K-9007199254740992-a'], []).extra, ['K-9007199254740992-a', 'K-9007199254740992-c', 'K-9007199254740993-b']);
});
