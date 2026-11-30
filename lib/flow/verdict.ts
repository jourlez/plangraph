// Verdicts: what a reviewer reports about one criterion (met, partial, missing, unverified), with the file and test that back it.
// Pure: no I/O, no clock, no model call. plangraph only records what a reviewer says; it never judges the code.
// A verdict is an append-only `evidence` node (see src/commands/verdict-io.ts). The latest verdict per reviewer per criterion counts (by its
// sequence number `n`, not by a clock); the history stays on disk. Reviewer names are labels, not identities: they are compared in lower case.
// Folding rules, one definition for `record verdict`, `status --verdicts`, `flow status` and rtm.md:
//   - `met` counts only when two DIFFERENT reviewers say met; one reviewer's `met` is `unverified`.
//   - any partial or missing wins over met; when the reviewers (who took a stand) do not all say the same, the criterion is `disputed`.
//   - a counted `met` where no met verdict names a test is `met, no test`.
//   - nothing recorded is `not reviewed` (no label).
import crypto from 'node:crypto';

export const VERDICT_STATUSES = ['met', 'partial', 'missing', 'unverified'] as const;
export type VerdictStatus = (typeof VERDICT_STATUSES)[number];
export type VerdictState = VerdictStatus | 'disputed';
/** The label shown in rtm.md and flow status. */
export type VerdictLabel = VerdictState | 'met, no test';

export const REVIEWER_MAX = 40, NOTE_MAX = 400, PATH_MAX = 300, RANGE_MAX = 1_000_000;

/** One verdict as stored (the fields of the evidence node that folding reads). */
export interface VerdictRow { id: string; criterion: string; by: string; n: number; status: VerdictStatus; file?: string; test?: string; note?: string }

// Letters that look like a Latin one, in Cyrillic and Greek (lower case, after case folding). A label made only of such letters still
// collapses to the Latin spelling; a label that mixes scripts is refused.
const LOOKALIKE: Readonly<Record<string, string>> = {
  'а': 'a', 'в': 'b', 'е': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j', 'ѕ': 's',
  'α': 'a', 'β': 'b', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'η': 'n', 'μ': 'u',
};
/** The identity of a reviewer: NFKC and case folding, lookalike Cyrillic and Greek letters read as Latin, everything but letters and digits dropped.
 * `Ana`, `ana.`, `A n a`, `ANA_` and `Аna` (Cyrillic A) are one reviewer. */
export function reviewerKey(by: string): string {
  const folded = by.normalize('NFKC').toUpperCase().toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return [...folded].map((c) => LOOKALIKE[c] ?? c).join('');
}
const SCRIPTS = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u];
/** A reviewer label: NFKC, characters other than letters, digits, space and `._@:+'-` removed, whitespace collapsed, at most REVIEWER_MAX characters.
 * An error when nothing is left, when no letter or digit is left (the identity would be empty), or when the letters mix Latin with Cyrillic or Greek. */
export function cleanReviewer(raw: string): { ok: string } | { error: string } {
  const s = raw.normalize('NFKC').replace(/[^\p{L}\p{N} ._@:+'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, REVIEWER_MAX).trim();
  if (reviewerKey(s) === '') return { error: '--by must hold at least one letter or digit' };
  if (SCRIPTS.filter((re) => re.test(s)).length > 1) return { error: '--by mixes scripts (Latin with Cyrillic or Greek): write the name in one script' };
  return { ok: s };
}

/** `path`, `path:LINE` or `path:A-B` (a line range: whole numbers from 1 to 1,000,000, A <= B) into its parts. Refuses an empty path, an absolute one, a `..` segment, a backslash, a control character, a leading dash, a
 * `.git` segment, and a path longer than PATH_MAX; the line is a whole number from 1 to 10,000,000. Existence and symlinks are the caller's check. */
export function parseRepoRef(raw: string): { path: string; line?: number; lineEnd?: number } | { error: string } {
  let p = raw, line: number | undefined, lineEnd: number | undefined;
  const m = /^(.*):(\d{1,12})-(\d{1,12})$/.exec(raw);
  if (m) {
    p = m[1] as string; line = Number(m[2]); lineEnd = Number(m[3]);
    if (line < 1 || lineEnd > RANGE_MAX || line > lineEnd) return { error: `a line range is A-B, whole numbers from 1 to ${RANGE_MAX} with A not above B` };
  } else {
    const n = /^(.*):(\d+)$/.exec(raw);
    if (n) { p = n[1] as string; line = Number(n[2]); if (line < 1 || line > 10_000_000) return { error: 'the line must be a whole number from 1 to 10000000' }; }
    else if (/:\d*-\d*$/.test(raw)) return { error: `a line range is A-B, whole numbers from 1 to ${RANGE_MAX} with A not above B` };
  }
  if (p === '' || p.length > PATH_MAX) return { error: `the path must be 1 to ${PATH_MAX} characters` };
  if (/[\u0000-\u001f\u007f\\]/.test(p)) return { error: 'the path holds a control character or a backslash' };
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.startsWith('-') || p.startsWith('~')) return { error: 'the path must be a repository path (relative, not absolute)' };
  const parts = p.split('/');
  if (parts.some((s) => s === '..' || s === '.' || s === '' || s.toLowerCase() === '.git')) return { error: 'the path must not hold .., ., an empty segment or .git' };
  return line === undefined ? { path: p } : lineEnd === undefined ? { path: p, line } : { path: p, line, lineEnd };
}

/** Up to MAX_REFS `F[:L]` values. The whole value is ONE path when `isFile` says it names a file (`docs/plan, v2.md`); otherwise it is split on a separator
 * followed by a space (`; ` or `, `), and when there is none, on a bare `;` or `,` (a blank element is an error). Each part is checked by parseRepoRef at the call site. */
export const MAX_REFS = 5;
export function splitRefs(raw: string, isFile: (whole: string) => boolean = () => false): { parts: string[] } | { error: string } {
  if (!/[;,]/.test(raw) || isFile(raw)) return { parts: [raw] };
  const spaced = raw.split(/[;,]\s+/), parts = (spaced.length > 1 ? spaced : raw.split(/[;,]/)).map((x) => (spaced.length > 1 ? x : x.trim()));
  if (parts.some((x) => x === '')) return { error: 'an empty value in the list (values are separated by one comma or semicolon)' };
  if (parts.length > MAX_REFS) return { error: `at most ${MAX_REFS} values` };
  return { parts };
}

/** The spec stem of a requirement source (`docs/specs/Gadget-Rules.md#anchor` gives `gadget-rules`), the same reduction `ingest trace` uses. */
export function stemOfSource(source: string): string {
  const spec = source.split('#')[0] as string, b = spec.slice(spec.lastIndexOf('/') + 1);
  return (/\.md$/i.test(b) ? b.slice(0, -3) : b).toLowerCase();
}

export interface CriterionRef { id: string; ref?: string; source?: string }
export type Resolved = { id: string } | { error: 'none' | 'ambiguous'; candidates: string[] };
/** A criterion by node id, by `STEM:REF` (the stem reduced as `ingest trace` does; `STEM` may be written as a path or with `.md`), or by a bare REF that names one
 * criterion only. Zero matches is `none`; more than one is `ambiguous` with the candidates (`STEM:REF (id)`), never a guess. */
export function resolveCriterion(reqs: readonly CriterionRef[], input: string): Resolved {
  const exact = reqs.find((r) => r.id === input);
  if (exact) return { id: exact.id };
  const c = input.indexOf(':'), qual = c > 0 ? input.slice(0, c) : null, ref = c > 0 ? input.slice(c + 1) : input;
  let want: string | null = null;
  if (qual !== null) { if (qual.includes('//')) return { error: 'none', candidates: [] }; want = stemOfSource(qual); }
  const hits = reqs.filter((r) => r.ref === ref && (want === null || (typeof r.source === 'string' && stemOfSource(r.source) === want)));
  const show = (r: CriterionRef): string => `${typeof r.source === 'string' ? stemOfSource(r.source) : '?'}:${r.ref} (${r.id})`;
  if (hits.length === 1) return { id: (hits[0] as CriterionRef).id };
  return { error: hits.length ? 'ambiguous' : 'none', candidates: hits.map(show).sort().slice(0, 10) };
}

/** The id of a verdict node: a hash of its content and its place in the reviewer's history for that criterion, so the same content recorded again at
 * the same place is the same node, and a reviewer who changes their mind and then goes back writes a new node. */
export function verdictId(v: { criterion: string; by: string; n: number; status: string; file?: string; test?: string; note?: string }): string {
  const h = crypto.createHash('sha256').update([v.criterion, reviewerKey(v.by), v.n, v.status, v.file ?? '', v.test ?? '', v.note ?? ''].join('\u0000')).digest('hex');
  return `V-${h.slice(0, 16)}`;
}

/** The latest verdict of each reviewer (highest `n`; the id breaks a tie), in reviewer order. */
export function latestByReviewer(rows: readonly VerdictRow[]): VerdictRow[] {
  const best = new Map<string, VerdictRow>();
  for (const r of rows) {
    const k = reviewerKey(r.by), cur = best.get(k);
    if (!cur || r.n > cur.n || (r.n === cur.n && r.id > cur.id)) best.set(k, r);
  }
  return [...best.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, r]) => r);
}

export interface Folded { state: VerdictState; label: VerdictLabel; /** who said what, latest per reviewer */ stances: { by: string; status: VerdictStatus; test: boolean }[] }
/** The state of one criterion from every verdict recorded for it (empty list: not reviewed, the caller's case). */
export function foldCriterion(rows: readonly VerdictRow[]): Folded {
  const latest = latestByReviewer(rows);
  const stances = latest.map((r) => ({ by: r.by, status: r.status, test: r.test !== undefined && r.test !== '' }));
  const stands = new Set(latest.map((r) => r.status).filter((s) => s !== 'unverified'));
  const mets = latest.filter((r) => r.status === 'met');
  let state: VerdictState;
  if (stands.size > 1) state = 'disputed'; // met with partial or missing, or partial with missing
  else if (stands.has('partial')) state = 'partial';
  else if (stands.has('missing')) state = 'missing';
  else if (stands.has('met')) state = mets.length >= 2 ? 'met' : 'unverified'; // two different reviewers: latest keeps one row per reviewer
  else state = 'unverified';
  const label: VerdictLabel = state === 'met' && !mets.some((r) => r.test !== undefined && r.test !== '') ? 'met, no test' : state;
  return { state, label, stances };
}

/** criterion id -> its folded verdict, for every criterion that has a verdict row. */
export function foldAll(rows: readonly VerdictRow[]): Map<string, Folded> {
  const by = new Map<string, VerdictRow[]>();
  for (const r of rows) { const l = by.get(r.criterion); if (l) l.push(r); else by.set(r.criterion, [r]); }
  return new Map([...by.entries()].map(([id, l]) => [id, foldCriterion(l)] as const));
}

export interface SpecCounts { spec: string; criteria: number; met: number; partial: number; missing: number; unverified: number; disputed: number; notReviewed: number; metNoTest: number }
const SPEC_NONE = '(no spec)';
/** Verdict counts per spec stem (criteria without a source are one `(no spec)` row), sorted by stem. `met` includes `met, no test`, which is also counted in metNoTest. */
export function countBySpec(reqs: readonly CriterionRef[], folded: ReadonlyMap<string, Folded>): SpecCounts[] {
  const out = new Map<string, SpecCounts>();
  for (const r of reqs) {
    const spec = typeof r.source === 'string' && r.source !== '' ? stemOfSource(r.source) : SPEC_NONE;
    let c = out.get(spec);
    if (!c) { c = { spec, criteria: 0, met: 0, partial: 0, missing: 0, unverified: 0, disputed: 0, notReviewed: 0, metNoTest: 0 }; out.set(spec, c); }
    c.criteria++;
    const f = folded.get(r.id);
    if (!f) c.notReviewed++;
    else { c[f.state]++; if (f.label === 'met, no test') c.metNoTest++; }
  }
  return [...out.values()].sort((a, b) => (a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : 0));
}

/** The rows of a node list that are verdicts, in the shape folding reads; a node with a missing or bad field is left out (check reports damaged files). */
export function verdictRows(nodes: readonly { id: string; [k: string]: unknown }[]): VerdictRow[] { return scanVerdicts(nodes).rows; }
/** The same, with the nodes that are not usable verdicts (`dropped`: their ids, and `by` when the node names one, so a writer can tell whose they may be). */
export function scanVerdicts(nodes: readonly { id: string; [k: string]: unknown }[]): { rows: VerdictRow[]; dropped: { id: string; by?: string; criterion?: string }[] } {
  const out: VerdictRow[] = [], dropped: { id: string; by?: string; criterion?: string }[] = [];
  for (const n of nodes) {
    if (n.kind !== 'verdict' || typeof n.criterion !== 'string' || typeof n.by !== 'string' || !Number.isSafeInteger(n.n) || !(VERDICT_STATUSES as readonly unknown[]).includes(n.status)) {
      dropped.push({ id: n.id, ...(typeof n.by === 'string' ? { by: n.by } : {}), ...(typeof n.criterion === 'string' ? { criterion: n.criterion } : {}) });
      continue;
    }
    out.push({ id: n.id, criterion: n.criterion, by: n.by, n: n.n as number, status: n.status as VerdictStatus, ...(typeof n.file === 'string' ? { file: n.file } : {}), ...(typeof n.test === 'string' ? { test: n.test } : {}), ...(typeof n.note === 'string' ? { note: n.note } : {}) });
  }
  return { rows: out, dropped };
}
