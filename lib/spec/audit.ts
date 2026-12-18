// The audit of the judge's accepted decisions: a deterministic sample for a second reader, a strict reader of the labelled sheet, and the numbers that
// say how often "covered" was right (precision with a Wilson 95% interval). Pure: no I/O. The sheet never carries the first judge's verdict, so the
// second reader cannot be anchored by it. Text of a sheet is untrusted: errors name a row number or a column, never the text.
import { createHash } from 'node:crypto';
import type { AuditConfig } from './config.ts';

const LABELS = ['covered', 'partial', 'not_covered', 'not_testable'] as const;
type Label = (typeof LABELS)[number];
/** One stored label: the statement, what the labeller said, who and when, and the fingerprints of the texts it was given (a changed text makes it stale). */
export interface AuditLabel { req: string; label: Label; by: string; at: string; /** the statement's text fingerprint */ fp: string; /** the accepted targets, ids joined by a comma */ nodes: string; /** their text fingerprints in the same order, joined by a comma (empty for a target with none) */ nfp: string; /** the decision when the sheet was drawn (read back from the sheet's `frozen` token): a full or a partial cover; `unfrozen` for a sheet that `spec audit sample` did not draw (such a label is reported but never counts toward the publish rule) */ stored: 'covered' | 'partial' | 'unfrozen'; note?: string }
/** What the decisions say about a statement now. */
export interface AuditNow { fp: string; nodes: string; nfp: string; stored: 'covered' | 'partial' }

/** The token of a sheet row: it fixes, without saying it, what the decision read when the sample was drawn and which statement and node texts they were, so a decision corrected after the draw cannot change what the label vouches for. */
export const frozenToken = (id: string, stored: 'covered' | 'partial', now: Pick<AuditNow, 'fp' | 'nodes' | 'nfp'>): string => createHash('sha256').update(`plangraph-audit\u0000${id}\u0000${stored}\u0000${now.fp}\u0000${now.nodes}\u0000${now.nfp}`).digest('hex').slice(0, 12);
export class AuditError extends Error {}
const MAX_BYTES = 2 * 1024 * 1024, MAX_ROWS = 10000, NOTE_MAX = 500;
const COLUMNS = ['id', 'module', 'statement', 'nodes', 'quotes', 'label', 'missing', 'frozen'] as const;

/** The ids ordered by the hash of seed and id (the first N of this order are the sample): the same seed and the same ids give the same sample, and adding an id changes only what it displaces. */
export function sampleOrder(ids: readonly string[], seed: number): string[] {
  const key = (id: string): string => createHash('sha256').update(`${seed}\u0000${id}`).digest('hex');
  return [...new Set(ids)].map((id) => [key(id), id] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(([, id]) => id);
}

export interface SheetRow { id: string; module: string; statement: string; nodes: string[]; quotes: string[]; frozen: string }
const cell = (s: string, max: number): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
/** The sheet as TSV (a header, then one row per statement, the label columns empty) or as JSON (a list of objects with the same fields and empty `label` and `missing`). */
export function renderSheet(rows: readonly SheetRow[], format: 'tsv' | 'json'): string {
  const cells = rows.map((r) => ({ id: cell(r.id, 80), module: cell(r.module, 120), statement: cell(r.statement, 2000), nodes: r.nodes.map((n) => cell(n, 2000)).join(' || '), quotes: r.quotes.map((q) => cell(q, 500)).join(' || '), label: '', missing: '', frozen: cell(r.frozen, 20) }));
  if (format === 'json') return `${JSON.stringify(cells, null, 1)}\n`;
  return `${[COLUMNS.join('\t'), ...cells.map((c) => COLUMNS.map((k) => c[k]).join('\t'))].join('\n')}\n`;
}

export interface SheetLabel { id: string; label: Label; note: string; frozen: string; line: number }
/** The labelled rows of a sheet (TSV or JSON). Strict: a header without `id` and `label`, a label outside the four, a repeated id, an oversize sheet or a row with more cells than the header is refused with a fixed message. A row with an empty label is skipped (not yet labelled); a sheet with none labelled is refused. */
export function parseSheet(text: string): SheetLabel[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new AuditError('audit sheet: the sheet is over 2 MiB');
  const body = text.replace(/^\uFEFF/, ''), rows: { id: string; label: string; missing: string; frozen: string }[] = [];
  if (body.trimStart().startsWith('[')) {
    let j: unknown;
    try { j = JSON.parse(body); } catch { throw new AuditError('audit sheet: not valid JSON'); }
    if (!Array.isArray(j) || j.length > MAX_ROWS) throw new AuditError('audit sheet: expected a list of at most 10000 rows');
    for (const [i, r] of j.entries()) {
      if (r === null || typeof r !== 'object' || Array.isArray(r)) throw new AuditError(`audit sheet: row ${i + 1} is not an object`);
      const o = r as Record<string, unknown>, id = o.id, label = o.label ?? '', missing = o.missing ?? '', frozen = o.frozen ?? '';
      if (typeof id !== 'string' || typeof label !== 'string' || typeof missing !== 'string' || typeof frozen !== 'string') throw new AuditError(`audit sheet: row ${i + 1} has a field that is not a string`);
      rows.push({ id, label, missing, frozen });
    }
  } else {
    const lines = body.split(/\r?\n/).filter((l) => l.trim() !== '');
    if (lines.length - 1 > MAX_ROWS) throw new AuditError('audit sheet: the sheet holds over 10000 rows');
    const head = (lines[0] ?? '').split('\t').map((h) => h.trim()), idc = head.indexOf('id'), lc = head.indexOf('label'), mc = head.indexOf('missing'), fc = head.indexOf('frozen');
    if (idc < 0 || lc < 0) throw new AuditError('audit sheet: the header needs the columns id and label');
    if (new Set(head).size !== head.length) throw new AuditError('audit sheet: the header repeats a column');
    for (const [i, l] of lines.slice(1).entries()) {
      const c = l.split('\t');
      if (c.length > head.length) throw new AuditError(`audit sheet: row ${i + 1} has more cells than the header`);
      rows.push({ id: (c[idc] ?? '').trim(), label: (c[lc] ?? '').trim(), missing: mc < 0 ? '' : (c[mc] ?? '').trim(), frozen: fc < 0 ? '' : (c[fc] ?? '').trim() });
    }
  }
  const out: SheetLabel[] = [], seen = new Set<string>();
  for (const [i, r] of rows.entries()) {
    const id = r.id.trim(), label = r.label.trim().toLowerCase();
    if (id === '' || id.length > 80) throw new AuditError(`audit sheet: row ${i + 1} has no valid id`);
    if (seen.has(id)) throw new AuditError(`audit sheet: row ${i + 1} repeats an id`);
    seen.add(id);
    if (label === '') continue;
    if (!(LABELS as readonly string[]).includes(label)) throw new AuditError(`audit sheet: row ${i + 1} has a label that is not covered, partial, not_covered or not_testable`);
    out.push({ id, label: label as Label, note: cell(r.missing, NOTE_MAX), frozen: cell(r.frozen, 20), line: i + 1 });
  }
  if (out.length === 0) throw new AuditError('audit sheet: no row carries a label');
  return out;
}

/** The Wilson score interval of k successes in n trials (z = 1.96: 95%), as fractions; null when n is 0. */
export function wilson(k: number, n: number, z = 1.96): { lo: number; hi: number } | null {
  if (n <= 0) return null;
  const p = k / n, d = 1 + (z * z) / n, c = (p + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { lo: Math.max(0, c - h), hi: Math.min(1, c + h) };
}

export interface AuditReport {
  /** labels read, after keeping one per statement */ labels: number; stale: number; /** labels of a statement that has no accepted decision now */ orphaned: number;
  /** current labels of decisions that read as a full cover when they were labelled and are testable (the denominator of the precision), and those of them labelled covered */ testable: number; covered: number;
  precision: number | null; lo: number | null; hi: number | null;
  /** the same over every current label whatever the decision then read (the sample-level figure: what a sample of first-pass acceptances shows when the failing ones were downgraded afterwards) */ all: { testable: number; covered: number; precision: number | null; lo: number | null; hi: number | null };
  /** the decision when the sample was drawn (rows; `unfrozen`: a sheet not drawn by `sample`) against the label (columns) */ matrix: Record<'covered' | 'partial' | 'unfrozen', Record<Label, number>>; by: Record<string, number>;
}
const zero = (): Record<Label, number> => ({ covered: 0, partial: 0, not_covered: 0, not_testable: 0 });
/** The report over stored labels. One label per statement stands: the latest (`at`, then `by`), or only those of `by` when given. A label whose statement text or target texts changed is stale and counts in nothing else; a decision downgraded after the audit does not make it stale (the audit says how right the decision was when it was drawn). */
export function auditReport(labels: readonly AuditLabel[], now: ReadonlyMap<string, AuditNow>, by?: string): AuditReport {
  const pool = labels.filter((l) => by === undefined || l.by === by).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.by < b.by ? -1 : a.by > b.by ? 1 : 0)), latest = new Map<string, AuditLabel>();
  for (const l of pool) latest.set(l.req, l);
  const r: AuditReport = { labels: latest.size, stale: 0, orphaned: 0, testable: 0, covered: 0, precision: null, lo: null, hi: null, all: { testable: 0, covered: 0, precision: null, lo: null, hi: null }, matrix: { covered: zero(), partial: zero(), unfrozen: zero() }, by: {} };
  for (const l of [...latest.values()].sort((a, b) => (a.req < b.req ? -1 : 1))) {
    const cur = now.get(l.req);
    if (cur === undefined) { r.orphaned++; continue; }
    if (cur.fp !== l.fp || cur.nodes !== l.nodes || cur.nfp !== l.nfp) { r.stale++; continue; }
    r.matrix[l.stored][l.label]++;
    r.by[l.by] = (r.by[l.by] ?? 0) + 1;
  }
  const full = r.matrix.covered;
  r.testable = full.covered + full.partial + full.not_covered; r.covered = full.covered;
  const w = wilson(r.covered, r.testable);
  if (w !== null) { r.precision = r.covered / r.testable; r.lo = w.lo; r.hi = w.hi; }
  const rest = [r.matrix.partial, r.matrix.unfrozen], at = r.testable + rest.reduce((a, m) => a + m.covered + m.partial + m.not_covered, 0), ac = r.covered + rest.reduce((a, m) => a + m.covered, 0), aw = wilson(ac, at);
  r.all = { testable: at, covered: ac, precision: aw === null ? null : ac / at, lo: aw?.lo ?? null, hi: aw?.hi ?? null };
  return r;
}

export interface Gate { publish: boolean; /** one line: what is missing, or what the audit shows */ reason: string }
const pc = (x: number): string => `${Math.round(x * 1000) / 10}%`;
/** The publish rule: a headline percentage needs at least `minLabels` testable labels and a Wilson lower bound of covered precision of at least `threshold`. */
export function publishGate(r: AuditReport, cfg: AuditConfig): Gate {
  const who = Object.keys(r.by).sort().join(', ');
  if (r.labels === 0) return { publish: false, reason: 'no audit labels are recorded (plangraph spec audit sample, a second reader labels the sheet, then spec audit record)' };
  const loose = Object.values(r.matrix.unfrozen).reduce((a, n) => a + n, 0);
  if (r.testable < cfg.minLabels || r.lo === null || r.precision === null || r.hi === null) return { publish: false, reason: `only ${r.testable} testable audit label(s) of the ${cfg.minLabels} needed (spec.audit.min_labels)${loose > 0 ? `; ${loose} label(s) from sheets not drawn by spec audit sample do not count` : ''}` };
  const num = `covered precision ${pc(r.precision)} (${r.covered}/${r.testable}), 95% interval ${pc(r.lo)} to ${pc(r.hi)}, labelled by ${who}`;
  if (r.lo < cfg.threshold) return { publish: false, reason: `the lower bound of the interval is below the ${pc(cfg.threshold)} threshold (spec.audit.threshold): ${num}` };
  return { publish: true, reason: `audited: ${num}` };
}
