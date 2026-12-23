// The coverage report (docs/plangraph/coverage.md): what was loaded, from where, as of when, what was excluded and why, and everything that could not be reached or checked,
// each with the exact access or action needed. Pure: runs, counts and open items in, a plain model and deterministic markdown out; no clock, no I/O.
import { escapePipes } from '../sanitize.ts';
import type { Exclusion } from './reconcile.ts';
import type { InsightOpenItem, OpenItemClass } from './openitems.ts';

/** A `source_run` row (schema 1.18), the parts the report uses. */
export interface SourceRunInput {
  id: string; source: string; started: string; finished: string; mode: 'full' | 'delta';
  tool?: { name: string; version: string };
  counts?: { fetched: number; added: number; changed: number; gone: number };
  reconcile?: { expected: number; actual: number; exclusions: Exclusion[]; ok: boolean };
  errors?: string[];
}
/** Rows of one kind from one source on one date. */
export interface CountRow { kind: string; source: string; count: number; as_of: string }
export type SourceStatus = 'ok' | 'failed' | 'not checked';
export interface SourceLine { source: string; run: string; finished: string; mode: 'full' | 'delta'; status: SourceStatus; expected: number | null; actual: number | null; errors: number }
export interface ExclusionLine { source: string; key: string | null; count: number; reason: string }
export interface CoverageModel {
  as_of: string | null;
  counts: CountRow[]; sources: SourceLine[]; exclusions: ExclusionLine[];
  unreachable: InsightOpenItem[]; unverified: InsightOpenItem[]; conflicts: InsightOpenItem[]; gaps: InsightOpenItem[]; limits: InsightOpenItem[];
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const bySubject = (a: InsightOpenItem, b: InsightOpenItem): number => cmp(a.subject, b.subject) || cmp(a.id, b.id);

/**
 * The model. One source line per source, from its latest run (greatest `finished`, then greatest id). A source is `failed` when its latest run has errors or its
 * reconciliation is not ok, `ok` when it has a reconciliation that is ok and no errors, otherwise `not checked`. Exclusions come from the latest run of each source.
 * Only open items are listed; closed ones are history, not coverage.
 */
export function buildCoverage(runs: readonly SourceRunInput[], counts: readonly CountRow[], openItems: readonly InsightOpenItem[]): CoverageModel {
  const latest = new Map<string, SourceRunInput>();
  for (const r of runs) {
    const cur = latest.get(r.source);
    if (!cur || r.finished > cur.finished || (r.finished === cur.finished && r.id > cur.id)) latest.set(r.source, r);
  }
  const sources: SourceLine[] = [], exclusions: ExclusionLine[] = [];
  for (const r of [...latest.values()].sort((a, b) => cmp(a.source, b.source))) {
    const errors = r.errors?.length ?? 0;
    const status: SourceStatus = errors > 0 || (r.reconcile !== undefined && !r.reconcile.ok) ? 'failed' : r.reconcile ? 'ok' : 'not checked';
    sources.push({ source: r.source, run: r.id, finished: r.finished, mode: r.mode, status, expected: r.reconcile?.expected ?? null, actual: r.reconcile?.actual ?? null, errors });
    for (const e of r.reconcile?.exclusions ?? []) exclusions.push({ source: r.source, key: e.key ?? null, count: e.key !== undefined ? 1 : (e.count ?? 1), reason: e.reason });
  }
  exclusions.sort((a, b) => cmp(a.source, b.source) || cmp(a.key ?? '', b.key ?? '') || cmp(a.reason, b.reason));
  const open = openItems.filter((i) => i.status === 'open');
  const of = (c: OpenItemClass): InsightOpenItem[] => open.filter((i) => i.class === c).sort(bySubject);
  return {
    as_of: runs.map((r) => r.finished).sort(cmp).at(-1) ?? null,
    counts: [...counts].sort((a, b) => cmp(a.kind, b.kind) || cmp(a.source, b.source) || cmp(a.as_of, b.as_of)).map((c) => ({ ...c })),
    sources, exclusions, unreachable: of('access'), unverified: of('unverified'), conflicts: of('conflict'), gaps: of('gap'), limits: of('limit'),
  };
}

const cell = (s: string | number | null): string => (s === null ? '' : escapePipes(String(s).replace(/\r?\n/g, ' ')));
const row = (cells: (string | number | null)[]): string => `| ${cells.map(cell).join(' | ')} |`;
const table = (head: string[], rows: (string | number | null)[][]): string[] => (rows.length === 0 ? ['None.'] : [row(head), row(head.map(() => '---')), ...rows.map(row)]);
const sentence = (s: string): string => s.replace(/\s+/g, ' ').trim().replace(/[.]+$/, '');
const items = (list: InsightOpenItem[]): string[] => (list.length === 0 ? ['None.'] : list.map((i) => `- \`${i.subject}\` (opened ${i.opened}): ${sentence(i.text)}. Needs: ${sentence(i.needs)}.`));

/** The report as markdown: fixed section order, rows sorted, one trailing newline, no timestamp of its own. */
export function renderCoverageMarkdown(m: CoverageModel): string {
  const out: string[] = ['# Coverage', '', m.as_of === null ? 'As of: none (no source has run)' : `As of: ${m.as_of}`, ''];
  const section = (title: string, body: string[]): void => { out.push(`## ${title}`, '', ...body, ''); };
  section('Counts per kind and source', table(['Kind', 'Source', 'Rows', 'As of'], m.counts.map((c) => [c.kind, c.source, c.count, c.as_of])));
  section('Sources', table(['Source', 'Latest run', 'Finished', 'Mode', 'Status', 'Source reports', 'Loaded', 'Errors'], m.sources.map((s) => [s.source, s.run, s.finished, s.mode, s.status, s.expected, s.actual, s.errors])));
  section('Exclusions', table(['Source', 'Key', 'Items', 'Reason'], m.exclusions.map((e) => [e.source, e.key, e.count, e.reason])));
  section('Unreachable (access needed)', items(m.unreachable));
  section('Unverified (confirmation needed)', items(m.unverified));
  section('Conflicts', items(m.conflicts));
  section('Gaps', items(m.gaps));
  section('Limits', items(m.limits));
  out.pop();
  return `${out.join('\n')}\n`;
}
