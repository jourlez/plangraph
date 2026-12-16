// lib/insight/coverage.ts: the coverage model and its deterministic markdown, with a golden text.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildCoverage, renderCoverageMarkdown } from '../lib/insight/coverage.ts';
import type { CountRow, SourceRunInput } from '../lib/insight/coverage.ts';
import { mergeOpenItems, openItemFrom } from '../lib/insight/openitems.ts';
import type { InsightOpenItem } from '../lib/insight/openitems.ts';

const GOLDEN = path.join(import.meta.dirname, 'fixtures/insight/coverage.md');
const run = (over: Partial<SourceRunInput> & { id: string; source: string; finished: string }): SourceRunInput => ({ started: over.finished, mode: 'full', counts: { fetched: 0, added: 0, changed: 0, gone: 0 }, errors: [], ...over });

const RUNS: SourceRunInput[] = [
  run({ id: 'run-3', source: 'jira:acme', finished: '2026-06-15T00:10:00Z', counts: { fetched: 61, added: 2, changed: 5, gone: 0 }, reconcile: { expected: 62, actual: 61, exclusions: [{ key: 'ACME-17', reason: 'moved to WEB-20' }], ok: true } }),
  run({ id: 'run-1', source: 'jira:acme', finished: '2026-06-14T00:10:00Z', mode: 'delta', reconcile: { expected: 62, actual: 61, exclusions: [{ key: 'ACME-17', reason: 'moved to WEB-20' }], ok: true } }),
  run({ id: 'run-2', source: 'azure-devops:acme', finished: '2026-06-15T00:20:00Z', reconcile: { expected: 4, actual: 3, exclusions: [{ key: 'acme-old-portal', reason: 'repository is disabled' }], ok: true } }),
  run({ id: 'run-4', source: 'azure:archive', finished: '2026-06-15T00:30:00Z', errors: ['AuthorizationFailed on subscriptions/archive'] }),
  run({ id: 'run-5', source: 'git:acme-api', finished: '2026-06-15T00:40:00Z', reconcile: { expected: 40, actual: 38, exclusions: [], ok: false }, errors: [] }),
];
const COUNTS: CountRow[] = [
  { kind: 'work_item', source: 'jira:acme', count: 41, as_of: '2026-06-15' },
  { kind: 'work_item', source: 'jira:web', count: 20, as_of: '2026-06-15' },
  { kind: 'repo', source: 'azure-devops:acme', count: 3, as_of: '2026-06-15' },
  { kind: 'person', source: 'identity', count: 7, as_of: '2026-06-15' },
  { kind: 'commit', source: 'git:acme-api', count: 38, as_of: '2026-06-15' },
];
const draft = (cls: InsightOpenItem['class'], subject: string, text: string, needs: string) => ({ class: cls, subject, text, needs });
const ITEMS: InsightOpenItem[] = mergeOpenItems([], [
  draft('access', 'azure:archive', 'Subscription "archive" cannot be read (AuthorizationFailed).', 'Reader role on subscription archive for the plangraph service principal'),
  draft('access', 'entra:help', 'Directory "help" was not read.', 'Application.Read.All on the help directory'),
  draft('unverified', 'identity-merge:git:atorres@acme-mail.example~tracker:acme-acct-0001', 'Ana Torres and Ana M. Torres were treated as one person because their names agree.', 'human confirmation'),
  draft('conflict', 'identity-conflict:a~b', 'a link was refused | an override keeps them apart', 'a human decision'),
  draft('gap', 'identity-unusable:git', '1 identity (2 commits) in git had no usable name.', 'a human decision to ignore them'),
  draft('limit', 'jira:ACME-30', 'ACME-30 shows 100 of 130 history entries.', "the tracker's own history endpoint"),
], '2026-06-15');

test('the model: counts sorted, one line per source from its latest run, exclusions, open items grouped and closed ones left out', () => {
  const closed = mergeOpenItems(ITEMS, [], '2026-06-16', { covers: (i) => i.subject === 'entra:help' }).filter((i) => i.subject === 'entra:help');
  const m = buildCoverage(RUNS, COUNTS, [...ITEMS.filter((i) => i.subject !== 'entra:help'), ...closed]);
  assert.equal(m.as_of, '2026-06-15T00:40:00Z');
  assert.deepEqual(m.counts.map((c) => `${c.kind}|${c.source}`), ['commit|git:acme-api', 'person|identity', 'repo|azure-devops:acme', 'work_item|jira:acme', 'work_item|jira:web']);
  assert.deepEqual(m.sources.map((s) => [s.source, s.run, s.status]), [['azure-devops:acme', 'run-2', 'ok'], ['azure:archive', 'run-4', 'failed'], ['git:acme-api', 'run-5', 'failed'], ['jira:acme', 'run-3', 'ok']]);
  assert.deepEqual(m.exclusions, [{ source: 'azure-devops:acme', key: 'acme-old-portal', count: 1, reason: 'repository is disabled' }, { source: 'jira:acme', key: 'ACME-17', count: 1, reason: 'moved to WEB-20' }]);
  assert.deepEqual(m.unreachable.map((i) => i.subject), ['azure:archive']);
  assert.deepEqual([m.unverified.length, m.conflicts.length, m.gaps.length, m.limits.length], [1, 1, 1, 1]);
});

test('a source with an error or a failed reconciliation is failed; a source with neither is ok; no reconcile is "not checked"', () => {
  const m = buildCoverage([run({ id: 'a', source: 'x', finished: '2026-06-01T00:00:00Z' }), run({ id: 'b', source: 'y', finished: '2026-06-01T00:00:00Z', errors: ['boom'] })], [], []);
  assert.deepEqual(m.sources.map((s) => [s.source, s.status]), [['x', 'not checked'], ['y', 'failed']]);
});

test('the markdown does not depend on the order of any input and contains no clock', () => {
  const a = renderCoverageMarkdown(buildCoverage(RUNS, COUNTS, ITEMS));
  const b = renderCoverageMarkdown(buildCoverage([...RUNS].reverse(), [...COUNTS].reverse(), [...ITEMS].reverse()));
  assert.equal(a, b);
  assert.equal(a.endsWith('\n') && !a.endsWith('\n\n'), true);
});

test('golden: the markdown equals test/fixtures/insight/coverage.md', () => {
  const text = renderCoverageMarkdown(buildCoverage(RUNS, COUNTS, ITEMS));
  if (process.env.UPDATE_GOLDEN === '1') fs.writeFileSync(GOLDEN, text);
  assert.equal(text, fs.readFileSync(GOLDEN, 'utf8').replace(/\r\n/g, '\n'));
});

test('every unreachable and unverified item is listed with its exact need', () => {
  const text = renderCoverageMarkdown(buildCoverage(RUNS, COUNTS, ITEMS));
  for (const i of ITEMS.filter((x) => x.class === 'access' || x.class === 'unverified')) { assert.ok(text.includes(i.needs), i.needs); assert.ok(text.includes(i.subject), i.subject); }
});

test('pipes and newlines in text cannot break a table', () => {
  const text = renderCoverageMarkdown(buildCoverage(RUNS, COUNTS, ITEMS));
  assert.ok(!text.includes('\\|'), 'list items are not table cells and keep their pipes');
  const weird = renderCoverageMarkdown(buildCoverage([], [{ kind: 'a|b', source: 's\nt', count: 1, as_of: '2026-06-15' }], []));
  assert.ok(weird.includes('| a\\|b | s t | 1 | 2026-06-15 |'));
});

test('an empty input renders every section with "None." and no as-of date', () => {
  const text = renderCoverageMarkdown(buildCoverage([], [], []));
  assert.match(text, /^# Coverage\n\nAs of: none \(no source has run\)\n/);
  assert.equal((text.match(/^None\.$/gm) ?? []).length, 8);
});

test('an item opened but not yet closed is shown with its opened date', () => {
  const it = openItemFrom(draft('access', 's', 't', 'n'), '2026-06-01');
  assert.match(renderCoverageMarkdown(buildCoverage([], [], [it])), /opened 2026-06-01/);
});
