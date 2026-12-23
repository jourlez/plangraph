// lib/integrations/superpowers.ts: ingest superpowers implementation plans and SDD ledgers into plangraph records.
// See docs/INTEGRATIONS.md ("Ingesting superpowers plans") and docs/research/integrations/superpowers.md sections 2, 5 and 7.
// parsePlan, parseLedger and ingestPlan are pure. findLedgers and readSpFile read through the fs object they are handed (read-only:
// superpowers' files are never written, and nothing found in a plan or ledger is ever executed). No printing, no process.exit.
import { replacedEdges } from '../split-edges.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { IngestError, readCapped } from '../jsonl.ts';
import { oneLine } from '../sanitize.ts';
import { checkRepoPath } from '../gitsafe.ts';
import type { Edge, ImplStatus, ScheduleRow, Ticket } from '../model.ts';
import type { PlanRef, RefsRow } from '../stale.ts';
import { touchesFor } from '../graph/touches.ts';
import { RELATIONS } from '../graph/files.ts';
import { DEFAULT_CRITERIA, ID_END } from '../ingest/requirements.ts';
import { regexSafe } from '../regexsafe.ts';
import { planNamed, planWords, plansWith, refIds, taskRefs, unquoted, type TaskRef } from './taskrefs.ts';

/** One task of a parsed plan. */
export interface SpTask {
  id: string; alias: string | null; title: string; level: number; line: number; files: string[]; consumes: string[]; produces: string[]; steps: number; ticked: number;
  refs: string[]; points: number | null;
  /** references in Consumes or Depends on that a word before or after may tie to another plan (ingestPlan resolves them) */ named?: TaskRef[];
  /** ids of `refs` and `named` that come from a `Depends on:` line only */ dependsOnly?: string[];
  /** with opts.mentions only: every task reference of the section outside code fences, with its line */ mentions?: Array<TaskRef & { line: number }>;
  /** `**Not needed:** Task N — reason`: the references `check --refs` is told to leave */ notNeeded?: TaskRef[];
  /** `**Files:** none (reason)`: the task declares it touches no file; the reason (or `none`) */ noFiles?: string;
  coverage: string[]; enabling: boolean; // criteria refs from `**Spec coverage:**` (sorted, unique; a spec-qualified ref is kept as `<spec-stem>:<ref>`); true for a `none directly (enabling: ...)` line
  noRefs?: true; // set only when a `**Spec coverage:**` line named no criteria (not even in a note) and was not an enabling line
  noteRefs?: string[]; // set only when refs appear on coverage lines only inside balanced `( ... )`: not coverage (sorted, unique, none of them in coverage)
  coverageSpecs?: Record<string, string[]>; // set only in a plan whose header names 2+ specs: a bare coverage ref -> the lowercase file stems of the specs that label every occurrence of it (rule R-b1, labelRefs)
  coverageWords?: Record<string, string[]>; // set only when a coverage ref follows a hyphenated word (`widget-ledger CA36`): ref -> the lowercase words before its mentions, '' for a mention without one (sorted); ingest trace uses a word that is a spec file stem
  assignee?: string; sprint?: number; lag?: number; due?: string; ticket?: string; repo?: string; requirements?: string[]; // set only when the plan names them
  extends?: string[]; // set only by an `**Extends:** sp:SLUG/N, ABC-12` line: the other plans' tasks and tracker keys this task builds on (valid tokens only)
}
/** A plan's header fields (a type alias, so the header-field loop can write it by name). */
export type PlanHeader = { title: string; goal: string; architecture: string; techStack: string; spec: string | null; banner: boolean };
/** The optional plan-level link fields (`**Sprint:**`, `**Ticket:**`, `**Repo:**`, `**Requirements:**`; plan-level ones attach to the epic ticket). */
export interface PlanLinks { sprint?: number; ticket?: string; repo?: string; requirements?: string[] }
/** parsePlan's answer. */
/** Coverage read from tables outside the tasks: a task id and the refs a row of a coverage table maps to it; unreadable are the 1-based lines of rows that name refs but no clear task. */
/** why: for each line of `unreadable` (key: the line number) a reason code, set only when a row is unreadable: SCOPE_LETTER (a single capital letter tags another spec), NO_TASK (no cell reads as task ids), TASK_PROSE (a cell speaks of tasks in prose, not as plain ids), NOT_ADJACENT (task cells exist but not in the task column the refs cell pairs with), NO_HEADER (the table's header row does not name both a task column and a criteria column), NO_CRIT_COLUMN (a cell outside the criteria columns names refs the row does not link) */
export interface TableCoverage { rows: Array<{ task: string; refs: string[]; stem?: string }>; unreadable: number[]; why?: Record<number, string> }
export interface ParsedPlan { slug: string; path: string; format: string; header: PlanHeader; links?: PlanLinks; globalConstraints: string[]; reviewFocus: string[]; tasks: SpTask[]; warnings: string[]; specPaths: string[]; tableCoverage: TableCoverage; /** with opts.plainProbe only: probe word -> task-body lines in its plain form */ plainLabels?: Record<string, number>; /** with opts.plainProbe only: probe word -> task-body lines in its bold form */ boldLabels?: Record<string, number> }
/** One task status derived from a ledger. */
export interface LedgerEntry { task: string; status: ImplStatus; commits?: string; notes: string[] }
/** A ruling, parked or deferred line; task is null for a plan-level line. */
export interface LedgerNote { task: string | null; text: string; line: number }
/** parseLedger's answer (also mergeLedgers'). */
export interface ParsedLedger {
  plan: string | null; entries: LedgerEntry[]; rulings: LedgerNote[]; parked: LedgerNote[]; deferred: LedgerNote[]; mentioned: string[]; unclassified: number;
  firstUnclassified: number; warnings: string[];
}
/** A task's state while a ledger is scanned. */
interface LedgerTaskState { task: string; status: ImplStatus | null; done: boolean; commits: string | null; notes: string[] }
/** A finding record as sp-ingest writes it. */
export interface SpFinding { key: string; kind: string; text: string; [extra: string]: unknown }
/** The plan records sp-ingest reads and rewrites. */
export interface SpRecords { tickets: readonly Ticket[]; edges: readonly Edge[]; findings: readonly SpFinding[]; refs: readonly RefsRow[]; schedule: readonly ScheduleRow[]; links: readonly GraphRow[]; xrefs: readonly GraphRow[]; repos?: readonly GraphRow[] }
/** A links.jsonl, xrefs.jsonl or repos.jsonl row (plain object). */
export type GraphRow = Record<string, unknown>;
/** ingestPlan options. plan is required: plan.slug throws without it, as it always did. */
export interface IngestOpts { plan: ParsedPlan; ledger?: ParsedLedger | null; existing?: Partial<SpRecords>; owner?: string; sprint?: number | null; reassign?: boolean; satisfies?: boolean }
/** A reported (never stored) problem of the plan's link fields. */
export interface SpProblem { code: 'UNPLACED_ASSIGNEE' | 'XREF_DUPLICATE'; key: string; detail: string }
/** ingestPlan's summary. */
export interface SpIngestReport {
  key: string; format: string; tasks: number; edges: number; findings: number; statuses: number; ledger: boolean; kept: number; unclassified: number; firstUnclassified: number;
  removed: number; moved: number; seeded: number; seededPoints: number; seededWithPoints: number; orphanSchedule: number; links: number; xrefs: number; problems: SpProblem[]; warnings: string[]; planWarnings: string[]; ledgerWarnings: string[];
}
/** ingestPlan's answer: the full desired content of each file, and a summary. */
export interface IngestResult { tickets: Ticket[]; edges: Edge[]; findings: SpFinding[]; refs: RefsRow[]; schedule: ScheduleRow[]; links: GraphRow[]; xrefs: GraphRow[]; report: SpIngestReport }
/** One ledger found on disk. */
export interface FoundLedger { path: string; layout: 'per-plan' | 'flat'; root: string }

export { IMPL_STATUSES } from '../schema.ts';
export const PLAN_KINDS = ['sp_constraint', 'sp_review_focus'];
export const LEDGER_KINDS = ['sp_ruling', 'sp_parked', 'sp_deferred'];
export const EDGE_KIND = 'sp_needs';
// idChars and slugChars cap the parts of a key `sp:<slug>/<id>` (so a key is at most 3 + 48 + 1 + 24 = 76 characters). A plan file name longer
// than slugChars is shortened (planSlug), never refused: the 2.0.2 key grammar and length hold for every key written.
export const LIMITS = { planBytes: 8 << 20, ledgerBytes: 2 << 20, tasks: 500, ledgerLines: 2000, summary: 200, finding: 500, note: 120, idChars: 24, slugChars: 48 };

const fail = (msgs: string | string[]) => new IngestError(Array.isArray(msgs) ? msgs : [msgs], 'SpIngestError');
const ID = '[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*';
const hasDigit = (id: string): boolean => /[0-9]/.test(id);
const jiraXref = (x: Record<string, unknown>): boolean => x.type === 'ticket' && String(x.sys).split(':')[0] === 'jira';
// A path of `needs` edges (consumer to producer) from one key to another, as the list of keys from `from` to `to`, or null.
function edgePath(edges: readonly Edge[], from: string, to: string): string[] | null {
  const next = new Map<string, string[]>(); for (const e of edges) (next.get(e.consumer) ?? next.set(e.consumer, []).get(e.consumer) as string[]).push(e.producer);
  const prev = new Map<string, string>([[from, '']]), queue = [from];
  for (let i = 0; i < queue.length; i++) {
    const k = queue[i] as string;
    if (k === to) { const out: string[] = []; for (let c: string = to; c !== ''; c = prev.get(c) as string) out.unshift(c); return out; }
    for (const n of next.get(k) ?? []) if (!prev.has(n)) { prev.set(n, k); queue.push(n); }
  }
  return null;
}
/** Pairs of tasks of two different plans that list the same file and have no `needs` edge between the two plans: a suggestion to add an
 * `**Extends:**` line, never written. One per pair of plans (the first shared file, in key order). */
export function suggestExtends(refs: ReadonlyArray<{ key: string; files?: Record<string, unknown> | null }>, edges: ReadonlyArray<{ consumer: string; producer: string; kind?: string | null }>): Array<{ file: string; a: string; b: string }> {
  const epicOf = (k: string): string => k.slice(0, k.indexOf('/')), byFile = new Map<string, string[]>();
  for (const r of refs) if (r.key.startsWith('sp:') && r.key.includes('/')) for (const f of Object.keys(r.files ?? {})) (byFile.get(f) ?? byFile.set(f, []).get(f) as string[]).push(r.key);
  const linked = new Set(edges.filter((e) => e.consumer.startsWith('sp:') && e.producer.startsWith('sp:')).flatMap((e) => [`${epicOf(e.consumer)}\u0000${epicOf(e.producer)}`, `${epicOf(e.producer)}\u0000${epicOf(e.consumer)}`]));
  const out: Array<{ file: string; a: string; b: string }> = [], seen = new Set<string>();
  for (const f of [...byFile.keys()].sort(lt)) {
    const ks = (byFile.get(f) as string[]).sort(lt);
    for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) {
      const a = ks[i] as string, b = ks[j] as string, pair = `${epicOf(a)}\u0000${epicOf(b)}`;
      if (epicOf(a) === epicOf(b) || linked.has(pair) || seen.has(pair)) continue;
      seen.add(pair); out.push({ file: f, a, b });
    }
  }
  return out;
}
const lt = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---------- linear-time line scanning ----------
// Every line of a plan or ledger can be megabytes long and is written by someone else, so the parses that used backtracking regexes
// with nested or adjacent quantifiers (H1, Task headings and titles, ledger task lines, identity lines, parked lines) are plain
// left-to-right scans here. The remaining regexes are anchored with no ambiguous adjacent quantifiers; lines are normalized first
// (lone CR, U+2028 and U+2029 become spaces) so `.` matches every character of a line and no `.*$` can fail and backtrack.
const WS1 = /^\s$/;
const isWs = (c: string | undefined): boolean => c === ' ' || c === '\t' || (c !== undefined && c !== '' && WS1.test(c));
const isAlnum = (c: string | undefined): boolean => c !== undefined && ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'));
const isWord = (c: string | undefined): boolean => isAlnum(c) || c === '_';
const isDash = (c: string | undefined): boolean => c === '-' || c === '—';
const normLine = (l: string): string => l.replace(/[\r\u2028\u2029]/g, ' ');
// ASCII case-insensitive comparison of s at i with a lowercase word (no toLowerCase: it can change string length and shift indexes).
const eqCI = (s: string, i: number, w: string): boolean => { if (i < 0 || i + w.length > s.length) return false; for (let k = 0; k < w.length; k++) { const c = s.charCodeAt(i + k), d = w.charCodeAt(k); if (c !== d && !(d >= 97 && d <= 122 && c === d - 32)) return false; } return true; };
const wordAt = (s: string, i: number, w: string): boolean => eqCI(s, i, w) && !isWord(s[i - 1]) && !isWord(s[i + w.length]);
// End of a task id starting at i (`[A-Za-z0-9]+([.-][A-Za-z0-9]+)*`, longest match: runs joined by single '.' or '-', never ending on one), or i when there is none.
function scanId(s: string, i: number): number {
  let j = i; while (isAlnum(s[j])) j++;
  if (j === i) return i;
  while ((s[j] === '.' || s[j] === '-') && isAlnum(s[j + 1])) { j++; while (isAlnum(s[j])) j++; }
  return j;
}
const skipWs = (s: string, i: number): number => { while (isWs(s[i])) i++; return i; };

// `# Title` -> the title (trailing # and spaces stripped, a trailing " Implementation Plan" dropped), or null when not an H1.
function h1Title(l: string): string | null {
  if (l[0] !== '#' || l.length < 3 || !isWs(l[1])) return null;
  let t = l.slice(1).trim(), e = t.length;
  while (e > 0 && (t[e - 1] === '#' || isWs(t[e - 1]))) e--;
  t = t.slice(0, e);
  const SUF = 'implementation plan';
  if (t.length > SUF.length && eqCI(t, t.length - SUF.length, SUF) && isWs(t[t.length - SUF.length - 1])) t = t.slice(0, -SUF.length).trimEnd();
  return t;
}
// `## Task <id>[: title]` (levels 2 to 4, spaces or tabs) -> { level, id, rest } or null.
function taskHeading(l: string): { level: number; id: string; rest: string } | null {
  let i = 0; while (l[i] === '#') i++;
  if (i < 2 || i > 4) return null;
  const level = i; while (l[i] === ' ' || l[i] === '\t') i++;
  if (i === level || !l.startsWith('Task', i)) return null;
  const b = (i += 4); while (l[i] === ' ' || l[i] === '\t') i++;
  if (i === b) return null;
  const e = scanId(l, i); if (e === i) return null;
  if (e < l.length && l[e] !== ':' && !isWs(l[e])) return null;
  return { level, id: l.slice(i, e), rest: l.slice(e) };
}
// The text after a task id: optional ':', optional `[label]` (1 to 20 characters), optional ':' after the label, then the title.
function taskTitle(rest: string): { alias: string | null; title: string } {
  let t = rest.trim(), alias: string | null = null;
  if (t[0] === ':') t = t.slice(1).trimStart();
  if (t[0] === '[') {
    const close = t.indexOf(']', 1);
    if (close > 1 && close <= 21) { alias = t.slice(1, close); t = t.slice(close + 1).trimStart(); if (t[0] === ':') t = t.slice(1).trimStart(); }
  }
  return { alias, title: t };
}

// ---------- plan ----------
const RX = {
  banner: /^>\s*\*\*For agentic workers:\*\*.*\bsuperpowers:(subagent-driven-development|executing-plans)\b/,
  field: /^\*\*(Goal|Architecture|Tech Stack|Spec):\*\*\s*(.*)$/i,
  section: /^#{2}\s+(Global Constraints|Review Focus)\s*$/i,
  heading: /^(#{1,6})\s/,
  hrule: /^---\s*$/,
  bullet: /^(\s*)[-*]\s+(.+)$/, // group 1 is the indent: a nested bullet joins its open parent item (see the section branch of parsePlan)
  filesHdr: /^\*\*Files(?:\s*\([^)]*\))?:\*\*\s*(.*)$/i, // `**Files:**` or `**Files (only those that exist when this task runs):**`
  fileItem: /^\s*[-*]\s+((?:Create|Modify|Test|Delete|Rename|Move)(?:\s*\([^)`]*\))?(?:\s*\/\s*(?:Create|Modify|Test|Delete|Rename|Move)(?:\s*\([^)`]*\))?)*):\s*`([^`]+)`/i, // `Create:`, `Create (only if ...):` or a pair such as `Create / Modify:`
  fileGroup: /^\s*[-*]\s+(?:Create|Modify|Test|Delete|Rename|Move)\b[^:`]*:\s*$/i, // `- Create:` alone on its line: the paths follow as nested bullets
  fileNested: /^\s+[-*]\s+(?:(?:Create|Modify|Test|Delete|Rename|Move)(?:\s*\([^)`]*\))?(?:\s*\/\s*(?:Create|Modify|Test|Delete|Rename|Move)(?:\s*\([^)`]*\))?)*:\s*)?`([^`]+)`/i,
  ifaceHdr: /^\*\*Interfaces:\*\*\s*(.*)$/i,
  extends: /^\s*(?:[-*]\s+)?\*\*Extends:\*\*\s*(.*)$/i,
  ifaceItem: /^\s*[-*]\s+(?:\*\*)?(Consumes|Produces)(?:\*\*)?:(?:\*\*)?\s*(.*)$/i,
  step: /^\s*[-*]\s+\[([ xX])\]\s+(?:\*\*)?Step\s+\d+/,
  points: /^\s*(?:[-*]\s+)?\*{0,2}Points:\*{0,2}\s*(\d+(?:\.\d+)?)\s*(?:\([^)]{0,80}\)\s*)?$/i, // a number, or a number then one short note (one `\s*` before the optional group, none after it: two in a row backtrack quadratically): `8`, `8 (estimate)`
  pointsAny: /^\s*(?:[-*]\s+)?\*{0,2}Points:\*{0,2}\s*(\S.*)$/i, // any other `Points:` line with a value: a warning, never a silent no-size
  meta: /^\s*(?:[-*]\s+)?\*\*(Assignee|Sprint|Ticket|Repo|Requirements|Lag|Due):\*\*\s*(.*)$/i,
  coverage: /^\s*(?:[-*]\s+)?\*\*Spec coverage(?:[ \t]*\([^)]{0,40}\))?:\*\*\s*(.*)$/i, // an optional `(...)` suffix: `**Spec coverage (this part):**`
  label: /^\*\*[A-Za-z][\w ]{0,30}:\*\*/,
  depends: /^\s*(?:[-*]\s+)?(?:\*\*)?(?:(?:Depends on(?:[ \t]*\([^)]{0,80}\))?|Runs after)(?:\*\*)?\s*:(?:\*\*)?|Runs after(?=\s))\s*(.*)$/i,
  notNeeded: /^\s*(?:[-*]\s+)?(?:\*\*)?Not needed(?:\*\*)?\s*:(?:\*\*)?\s*(.*)$/i,
  splitFrom: /^Split from Task \S+: one plan task is one tracker issue\./, // written by `record split`: not a reference of the author's
  taskShaped: /^#{2,4}\s+\S+\s+[A-Za-z]?\d/,
};
// Criteria refs of one `**Spec coverage:**` line. A token scan: at each token start (after a non-alphanumeric) the criteria id pattern is tried
// sticky; a ref may be followed by `-` or an en dash and a second ref (or bare digits) to make a range with the same prefix. Human story ids
// (H1) match no criteria pattern and are ignored. At most COVERAGE_MAX refs; a range that would go past it sets capped. Pure and linear.
// A spec qualifier: `<stem>:<ref>` (stem = letters, digits, `.`, `_`, `-` and `/`, starting with a letter or digit, right before the colon) is
// kept on the ref as `<qualifier>:<ref>` (and on every ref of a range it starts), as written: a spec path (`docs/specs/a.md:CA3`) or a file name
// with `.md` stays whole, and a URL keeps its scheme (`http://x:CA3`). ingest trace reduces it to a file stem and resolves it only in that spec.
// A ref whose token starts inside a balanced `( ... )` is a note (`CA27 removed`), returned in notes unless the line also names it outside a
// note. An unmatched `(` opens nothing, so the rest of the line is read as before; a stray `)` is ignored.
const COVERAGE_MAX = 200, COVERAGE_LINE = 4000;
// A qualifier word may hold any letter (`menú`, `facturación`), not only ASCII ones.
const isWordChar = (c: string | undefined): boolean => isAlnum(c) || (c !== undefined && c > '\u007f' && /[\p{L}\p{M}\p{N}]/u.test(c));
const isQual = (c: string | undefined): boolean => isWordChar(c) || c === '.' || c === '_' || c === '-';
const isQualPath = (c: string | undefined): boolean => isQual(c) || c === '/';
// inside[i] = 1 when position i is inside a balanced pair of parentheses (difference array over the matched pairs; linear), or null without '('.
function parenMask(s: string): Uint8Array | null {
  if (!s.includes('(')) return null;
  const open: number[] = [], diff = new Int32Array(s.length + 1);
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') open.push(i);
    else if (s[i] === ')' && open.length) { const o = open.pop() as number; diff[o] = (diff[o] as number) + 1; diff[i + 1] = (diff[i + 1] as number) - 1; } // length tested; both indexes < s.length + 1
  }
  const inside = new Uint8Array(s.length);
  for (let i = 0, d = 0; i < s.length; i++) { d += diff[i] as number; inside[i] = d > 0 ? 1 : 0; } // i < s.length + 1
  return inside;
}
// qual[b] = the index of the colon that ends a qualifier starting at b, else -1. Each walk back stops at the previous colon; a run that starts
// with `//` right after a colon is a URL and takes the scheme before that colon too (`http://x`), a walk that stops at the colon before it.
// Every character is visited at most twice: linear.
function qualifierStarts(s: string): Int32Array | null {
  if (!s.includes(':')) return null;
  const qual = new Int32Array(s.length).fill(-1);
  for (let c = s.indexOf(':'); c >= 0; c = s.indexOf(':', c + 1)) {
    let b = c; while (b > 0 && isQualPath(s[b - 1])) b--;
    if (b > 0 && s[b - 1] === ':' && s[b] === '/' && s[b + 1] === '/') { let a = b - 1; while (a > 0 && isQual(s[a - 1])) a--; if (a < b - 1) b = a; }
    while (b < c && !isWordChar(s[b])) b++;
    if (b < c) qual[b] = c;
  }
  return qual;
}
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
// A Consumes text that names a task by its bare id (`Consumes: GAD-14`, no `Task`): every id-shaped token (scanId: alphanumeric runs joined by
// single `.` or `-`, longest match, not part of a path or a longer name) that is exactly the id of a task of the plan and has a letter and a digit. A bare number (`2 helpers`) or a
// word is never a task reference, so ordinary text adds no edge and no warning. Linear: one left-to-right scan.
function bareTaskIds(text: string, ids: ReadonlyMap<string, unknown>): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length;) {
    if (!isAlnum(text[i])) { i++; continue; }
    const e = scanId(text, i), tok = text.slice(i, e), b = text[i - 1], a = text[e]; // a sentence may end right after the id (`GAD-3.`)
    if (ids.has(tok) && hasDigit(tok) && /[A-Za-z]/.test(tok) && b !== '_' && b !== '/' && b !== '.' && b !== '-' && a !== '_' && a !== '/') out.push(tok); // not part of a path or a longer name
    i = e;
  }
  return out;
}
// width: the digit count of a zero-padded number (`CA01` gives 2), else 0, so a range from `CA01` keeps the padding (`CA02`, `CA03`).
function splitRef(r: string): { pre: string; n: number; width: number } | null {
  let e = r.length; while (e > 0 && isDigit(r[e - 1])) e--;
  const digits = r.length - e;
  return digits === 0 || digits > 9 ? null : { pre: r.slice(0, e), n: Number(r.slice(e)), width: digits > 1 && r[e] === '0' ? digits : 0 };
}
const idRes = new Map<string, [RegExp, RegExp]>(); // compiled once per pattern (a coverage line may be read segment by segment); the sticky one's lastIndex is set before each exec
const buildIdRe = (body: string): [RegExp, RegExp] => {
  let r = idRes.get(body);
  if (!r) { r = [new RegExp(`(?:${body})${ID_END}`, 'y'), new RegExp(`^(?:${body})$`)]; if (idRes.size < 16) idRes.set(body, r); }
  return r;
};
/** Whether coverage lines use a configured criteria id pattern (config `requirements.id_pattern`): 1 to 200 characters that compile. Otherwise
 * expandCoverage falls back to the default pattern, and ingest trace says so once (BAD_PATTERN). */
export function idPatternUsable(p: string): boolean {
  if (!p || p.length > 200 || !regexSafe(p)) return false; // a pattern that can backtrack for a long time on an untrusted line (lib/regexsafe.ts)
  try { buildIdRe(p); return true; } catch { return false; }
}
// The word right before a ref, after whitespace, when it may be a spec file stem (`widget-ledger CA36`): letters, digits and `-`, at least 8
// characters with a hyphen, starting and ending with a letter or digit, not part of a path or qualifier; lowercased, else ''. Each walk covers the
// whitespace and the word before one ref token only: linear.
const AFTER_STOP = new Set(['this', 'that', 'these', 'those', 'each', 'every', 'esta', 'este', 'estos', 'estas', 'cada', 'plan', 'spec', 'task', 'tarea', 'with', 'with', 'para', 'from']);
const AFTER_WORD = /^\s+(?:de|del|of|from|en|in)\s+([\p{L}][\p{L}\p{N}-]{2,60})/iu;
function stemWordBefore(s: string, i: number): string {
  let e = i; while (e > 0 && isWs(s[e - 1])) e--;
  if (e === i) return '';
  let b = e; while (b > 0 && (isWordChar(s[b - 1]) || s[b - 1] === '-')) b--;
  const w = s.slice(b, e), p = s[b - 1];
  if (p === '.' || p === '_' || p === '/' || p === ':') return '';
  return w.length >= 8 && w.includes('-') && isWordChar(w[0]) && isWordChar(w[w.length - 1]) ? w.toLowerCase() : '';
}
export function expandCoverage(line: string, idPattern?: string): { refs: string[]; enabling: boolean; capped: boolean; notes?: string[]; words?: Record<string, string[]> } {
  const s = String(line ?? '').slice(0, COVERAGE_LINE);
  if (/^\s*none\s+directly\b/i.test(s)) return { refs: [], enabling: true, capped: false };
  const [re, full] = buildIdRe(idPattern !== undefined && idPatternUsable(idPattern) ? idPattern : DEFAULT_CRITERIA.idPattern);
  // A ref starts at a token boundary only: never right after a letter, a digit, `-`, `_` or `.` (so `GAD-413-AC-3` is not read as `AC-3`), except
  // right after the one character that follows a ref already read (`CA3-CA1`, `CA3.CA4`: both refs, as before 2.1.1; `last` is that ref's end)
  // or a separator with no letter or digit before it (`(CA5).CA3`);
  // the second end of a range follows its dash (dash set).
  let last = -1;
  const joined = (p: string | undefined, i: number): boolean => i > 0 && (isAlnum(p) || ((p === '-' || p === '_' || p === '.') && i - 1 !== last && isAlnum(s[i - 2])));
  const at = (i: number, dash = false): string | null => { const p = s[i - 1]; if (i > 0 && (isAlnum(p) || (!dash && joined(p, i)))) return null; re.lastIndex = i; const m = re.exec(s); return m && m[0] ? m[0] : null; };
  // An id-shaped token (letters, digits, `-`, `_` and `.`, ending in a letter or digit) that holds a ref after one of its inner `-`, `_` or `.` but
  // is not one itself: its end, else -1. The token is then one ref as written (it resolves to nothing: UNRESOLVED), never a ref cut out of it.
  // Each inner position is one sticky match of the bounded id pattern: linear in the token.
  const tokenEnd = (i: number): number => {
    let e = i; while (isAlnum(s[e]) || s[e] === '-' || s[e] === '_' || s[e] === '.') e++;
    while (e > i && !isAlnum(s[e - 1])) e--;
    for (let k = i + 1; k < e; k++) if ((s[k - 1] === '-' || s[k - 1] === '_' || s[k - 1] === '.') && isAlnum(s[k])) { re.lastIndex = k; const m = re.exec(s); if (m && m[0] && k + m[0].length <= e) return e; }
    return -1;
  };
  const out = new Set<string>(), notes = new Set<string>(), words = new Map<string, Set<string>>(); let capped = false, worded = false;
  const inside = parenMask(s), qual = qualifierStarts(s);
  // A qualifier's ref may follow its colon after spaces (`facturacion: CA2`). A qualifier glued to the colon of another one joins it
  // (`a:b:CA1` is qualified by `a:b`, which names no spec): a chain is never cut down to its last word. ends[c] = the colon of the chain
  // starting at colon c whose ref reads, else -1; each colon is resolved once (right to left): linear.
  const ends = qual ? new Int32Array(s.length).fill(-1) : null;
  if (qual && ends) for (let c = s.lastIndexOf(':'); c >= 0; c = c > 0 ? s.lastIndexOf(':', c - 1) : -1) {
    const nx = c + 1 < s.length ? qual[c + 1] as number : -1; // c + 1 < s.length
    ends[c] = at(skipWs(s, c + 1)) ? c : nx >= 0 ? ends[nx] as number : -1; // nx < s.length
  }
  for (let i = 0; i < s.length;) {
    const into = inside && inside[i] ? notes : out, c = qual && ends && (qual[i] as number) >= 0 ? ends[qual[i] as number] as number : -1; // i < s.length
    const r = c >= 0 ? skipWs(s, c + 1) : -1;
    let q = '', a = c >= 0 ? at(r) : null;
    if (a) { q = s.slice(i, c + 1); i = r; } else a = at(i);
    if (!a) {
      const e = isAlnum(s[i]) && !joined(s[i - 1], i) ? tokenEnd(i) : -1; // a token start only
      if (e > 0) { if (into.size >= COVERAGE_MAX) capped = true; else into.add(s.slice(i, e)); i = e; last = e; continue; }
      i++; continue;
    }
    const w0 = q === '' && into === out ? stemWordBefore(s, i) : ''; // a qualified ref names its spec already; a note is not coverage
    // `CA109 de <stem>` (also del, of, from, en, in): the word after the ref names its spec like a word before it; trace keeps it only when it is a spec stem
    const wordAfter = (p: number): string => { if (q !== '' || into !== out) return ''; const m = AFTER_WORD.exec(s.slice(p, p + 90)), x = m?.[1]; return x && x.length >= 4 && !AFTER_STOP.has(x.toLowerCase()) && isWordChar(x[x.length - 1]) ? x.toLowerCase() : ''; };
    let w = w0;
    const add = (r: string): void => {
      if (into.size >= COVERAGE_MAX) { capped = true; return; }
      into.add(q + r);
      if (w) worded = true;
      if (into === out && q === '') { const ws = words.get(r); if (ws) ws.add(w); else words.set(r, new Set([w])); }
    };
    const k = a.indexOf('-', 1); // `CA7-CA9` also fits the optional-prefix form of an id pattern: when both sides are ids on their own, it is a range
    if (k > 0 && full.test(a.slice(0, k)) && full.test(a.slice(k + 1))) a = a.slice(0, k);
    i += a.length;
    let j = skipWs(s, i); const d = s[j];
    // a range runs over `-` or `–`; the words `to`, `a`, `through`, `hasta` only drop the project prefix of the second end (`WID-CA17 to CA20`)
    const rw = /^(?:to|a|through|hasta)(?=\s)/i.exec(s.slice(j, j + 8));
    if (d === '-' || d === '–' || rw) {
      const spaced = rw ? true : d === '–'; // the prefix may drop only after an en dash or one of the words: a plain hyphen keeps the second end as its own ref
      j = skipWs(s, j + (rw ? rw[0].length : 1));
      const b = at(j, true), sa = splitRef(a);
      let nb: number | null = null, end = j;
      if (b) {
        const sb = splitRef(b);
        const dropped = spaced && sa && sb && sb.n > sa.n && sa.pre.length > sb.pre.length && sa.pre.endsWith(sb.pre) && sa.pre[sa.pre.length - sb.pre.length - 1] === '-'; // `WID-CA17–CA20`
        if (sa && sb && ((!rw && sa.pre === sb.pre) || dropped)) { nb = sb.n; end = j + b.length; }
      } else if (sa && !rw) { let k = j; while (isDigit(s[k])) k++; if (k > j && k - j <= 9 && !isAlnum(s[k])) { nb = Number(s.slice(j, k)); end = k; } }
      if (sa && nb !== null && nb >= sa.n) {
        if (!w0) w = wordAfter(end);
        for (let n = sa.n; n <= nb; n++) { if (into.size >= COVERAGE_MAX) { capped = true; break; } add(`${sa.pre}${String(n).padStart(sa.width, '0')}`); }
        i = end; last = end; continue;
      }
    }
    if (!w0) w = wordAfter(i);
    add(a); last = i;
    // a shorthand glued to the ref (`FR-2.2/2.3`, `CA1/2/3`, `CA10,11,12`): the whole attached text, up to the first space or other character, is
    // one ref as written (UNRESOLVED), and the first ref still counts
    if ((s[i] === '/' || s[i] === ',') && isDigit(s[i + 1])) {
      let k = i + 1; while (isAlnum(s[k]) || ((s[k] === '.' || s[k] === '/' || s[k] === ',') && isDigit(s[k + 1]))) k++;
      if (into.size >= COVERAGE_MAX) capped = true; else into.add(q + a + s.slice(i, k));
      i = k; last = k;
    }
  }
  const noted = [...notes].filter((r) => !out.has(r)).sort(lt);
  const said: Record<string, string[]> = {};
  if (worded) for (const [r, ws] of [...words].sort((x, y) => lt(x[0], y[0]))) if ([...ws].some(Boolean)) said[r] = [...ws].sort(lt);
  return { refs: [...out].sort(lt), enabling: false, capped, ...(noted.length ? { notes: noted } : {}), ...(Object.keys(said).length ? { words: said } : {}) };
}
/** Extra coverage labels (config `requirements.coverage_labels`): 1 to 40 letters, digits, spaces or `-`, starting and ending with a letter or
 * digit; at most COVERAGE_LABELS_MAX distinct (case-insensitive) labels. Pure: labels are the valid ones in order, bad the 1-based positions of
 * the rejected entries (`#3`; a non-list gives `(not a list)`), so the config text itself is never printed. */
export const COVERAGE_LABELS_MAX = 8;
/** The labels `ingest trace` reads when config `requirements.coverage_labels` is absent, in their bold form only (`**Covers:** CA1`, inside a
 *  task body); the plain forms (`Covers: CA1`, `Covers CA1, CA2. <prose>`) are read only for labels the owner configured. An explicit list,
 *  even `[]`, replaces them. */
export const DEFAULT_COVERAGE_LABELS: readonly string[] = Object.freeze(['Covers', 'Serves', 'Spec']);
const LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9 -]{0,38}[A-Za-z0-9])?$/;
export function coverageLabels(raw: unknown): { labels: string[]; bad: string[] } {
  if (raw === undefined || raw === null) return { labels: [], bad: [] };
  if (!Array.isArray(raw)) return { labels: [], bad: ['(not a list)'] };
  const labels: string[] = [], bad: string[] = [], seen = new Set<string>();
  for (const [i, x] of (raw as unknown[]).entries()) {
    if (typeof x !== 'string' || !LABEL_RE.test(x)) { bad.push(`#${i + 1}`); continue; }
    const k = x.toLowerCase();
    if (seen.has(k)) continue;
    if (labels.length >= COVERAGE_LABELS_MAX) { bad.push(`#${i + 1}`); continue; }
    seen.add(k); labels.push(x);
  }
  return { labels, bad };
}
// The coverage-line regex: `**Spec coverage:**` and every valid configured label (case-insensitive, optional `(...)` suffix of at most 40 characters).
// A configured label also matches its plain form, `Covers: CA1`, at the start of the line (after an optional list marker), with the colon right
// after the label or its suffix; `Spec coverage` itself keeps only the bold form.
function coverageLineRe(extra: readonly string[] | undefined, boldOnly: readonly string[] = []): RegExp {
  const { labels } = coverageLabels(extra), bold = coverageLabels(boldOnly).labels;
  if (!labels.length && !bold.length) return RX.coverage;
  const alt = ['Spec coverage', ...labels, ...bold].join('|'); // labels are letters, digits, spaces and '-' only: literal outside a character class
  const sfx = '(?:[ \\t]*\\([^)]{0,40}\\))?';
  const plain = labels.length ? `|(?:${labels.join('|')})${sfx}:` : ''; // the plain form only for configured labels
  return new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*(?:${alt})${sfx}:\\*\\*${plain})\\s*(.*)$`, 'i');
}
// A configured label without a colon (2.1.1): `Spec H26, CA44, CA45. <prose>` at the start of a task-body line (after an optional list marker),
// the label (never `Spec coverage`, no `(...)` suffix), whitespace, then a ref-shaped first token: a criteria id, a story token such as `H26` or a
// section number such as `6.12` (`[A-Z]{1,2}` and digits with optional `.digits` parts, or digits with at least one `.digits` part; never a bare integer). The coverage text runs to the first `:`, or to a `.` followed by
// whitespace and an uppercase letter or by the end of the line, so the prose after it is not read. Linear: one forward scan.
function bareLabelRe(extra: readonly string[] | undefined): RegExp | null {
  const labels = coverageLabels(extra).labels.filter((x) => x.toLowerCase() !== 'spec coverage').sort((a, b) => b.length - a.length); // the longest label first
  return labels.length ? new RegExp(`^\\s*(?:[-*]\\s+)?(?:${labels.join('|')})(?=[ \\t])`, 'i') : null;
}
const UPPER = /^\p{Lu}$/u;
/** A plain label line (2.4.0, for `setup takeover`): the label word at the start of a task-body line (after optional indent and a `-` or `*`
 *  list marker), case-insensitive, then a `:` or whitespace, then a ref-shaped token (refShapedHead). The bold form is not plain. Linear. */
/** Indented code: four or more columns of leading spaces (a tab counts four) not followed by a list marker. */
function indentedCode(l: string): boolean {
  let w = 0, i = 0;
  for (; i < l.length && (l[i] === ' ' || l[i] === '\t'); i++) w += l[i] === '\t' ? 4 : 1;
  return w >= 4 && !(l[i] === '-' || l[i] === '*' || isDigit(l[i]));
}
/** For the takeover's count (2.4.0), stricter than the reader: the line is not indented code, its first token is a criteria id (not a story token
 *  or a section number) that `known` holds (a stored criterion's ref), and without a colon the ref list ends by structure. `Serves 2.5 million
 *  requests`, `Serves H1 and H2 headings` and `Serves IE11 users` are not counted. */
function plainLabelLine(l: string, re: RegExp, known: ReadonlySet<string>, idPattern?: string): boolean {
  if (indentedCode(l)) return false;
  const m = re.exec(l);
  if (!m) return false;
  let j = m[0].length;
  const colon = l[j] === ':';
  if (colon) j++;
  j = skipWs(l, j);
  const s = l.slice(j, j + COVERAGE_LINE), first = firstCriterion(s, idPattern);
  return first !== undefined && known.has(first) && (colon || refListEnds(s, idPattern)); // the colon-less form counts only where the reader would read it
}
/** The first criteria id of a leading ref list (story tokens such as `H26` and section numbers such as `6.12` may come before it: `H26, CA44`),
 *  or undefined when the list holds none. The tokens are those of refListEnds; one forward scan over at most 20 tokens. */
function firstCriterion(s: string, idPattern?: string): string | undefined {
  const [id] = buildIdRe(idPattern !== undefined && idPatternUsable(idPattern) ? idPattern : DEFAULT_CRITERIA.idPattern);
  let k = 0;
  for (let n = 0; n < 20; n++) {
    if (!refShapedHead(s.slice(k, k + 200), idPattern)) return undefined;
    id.lastIndex = k;
    const m = id.exec(s)?.[0];
    if (m !== undefined) return m;
    while (k < s.length && (isAlnum(s[k]) || s[k] === '_' || ((s[k] === '.' || s[k] === '-' || s[k] === '\u2013' || s[k] === '/') && isAlnum(s[k - 1]) && isAlnum(s[k + 1])))) k++;
    k = skipWs(s, k);
    if (s[k] !== ',') return undefined;
    k = skipWs(s, k + 1);
  }
  return undefined;
}
/** Whether a text starts with a ref-shaped token: a criteria id of the pattern, a story token (`H26`) or a section number with a dot (`6.12`);
 *  a bare integer (`3 edge cases`) is prose. The one predicate of the colon-less label line and of the takeover's plain-label count. Linear. */
function refShapedHead(s: string, idPattern?: string): boolean {
  const [id] = buildIdRe(idPattern !== undefined && idPatternUsable(idPattern) ? idPattern : DEFAULT_CRITERIA.idPattern);
  id.lastIndex = 0;
  if (id.exec(s)?.[0]) return true;
  let k = 0; while (k < 2 && s[k] !== undefined && (s[k] as string) >= 'A' && (s[k] as string) <= 'Z') k++;
  const d = k; while (isDigit(s[k])) k++;
  if (k === d) return false;
  const dots = k; while (s[k] === '.' && isDigit(s[k + 1])) { k++; while (isDigit(s[k])) k++; }
  return !(isAlnum(s[k]) || (d === 0 && k === dots)); // a bare integer (`Covers 3 edge cases`) is prose: a section number has a dot
}
/** 2.4.0: whether the leading ref list of a colon-less label line ends by structure. The list is ref-shaped tokens (refShapedHead) joined by
 *  `,` (a token is letters, digits and `_`, with `.`, `-`, `–` or `/` inside it only between two letters or digits: `6.12`, `CA5-7`, `FR-1.2`);
 *  after its last token, past spaces, must come `.`, `:`, `;`, an en or em dash, ` - ` (a hyphen between spaces), `(`, a comma that ends the
 *  line, or the end of the line. A plain word there (`Spec CA1 wording
 *  is ambiguous`, `Spec CA1, CA2 are covered by task 3`) makes the line prose, so a configured label never turns it into coverage. One forward scan. */
const LIST_END = new Set(['.', ':', ';', '\u2013', '\u2014', '(']);
function refListEnds(s: string, idPattern?: string): boolean {
  let k = 0;
  for (;;) {
    if (!refShapedHead(s.slice(k, k + 200), idPattern)) return false;
    while (k < s.length && (isAlnum(s[k]) || s[k] === '_' || ((s[k] === '.' || s[k] === '-' || s[k] === '\u2013' || s[k] === '/') && isAlnum(s[k - 1]) && isAlnum(s[k + 1])))) k++;
    const end = k;
    k = skipWs(s, k);
    if (s[k] === '-' && k > end && (s[k + 1] === ' ' || s[k + 1] === '\t' || k + 1 === s.length)) return true; // ` - ` (or ` -` at the line end): an ASCII hyphen after a space ends the list like a dash
    if (s[k] !== ',') return k === s.length || LIST_END.has(s[k] as string);
    k = skipWs(s, k + 1);
    if (k === s.length) return true; // a trailing comma at the end of the line
  }
}
function bareCoverageText(l: string, re: RegExp | null, idPattern?: string): string | null {
  const m = re?.exec(l);
  if (!m) return null;
  const j = skipWs(l, m[0].length), s = l.slice(j, j + COVERAGE_LINE);
  if (!refShapedHead(s, idPattern) || !refListEnds(s, idPattern)) return null;
  for (let k = 0; k < s.length; k++) {
    if (s[k] === ':') return s.slice(0, k);
    if (s[k] === '.') { const n = skipWs(s, k + 1); if (n === s.length || (n > k + 1 && UPPER.test(s[n] as string))) return s.slice(0, k); } // n < s.length
  }
  return s;
}
// Rule R-b1 (a plan whose `**Spec:**` header names two or more specs). A spec word: a word of at least 4 letters that, ignoring case and accents
// (NFD, combining marks stripped), equals a whole `-`-separated word of the file stem of exactly one named spec. A coverage line is split on
// `;` outside balanced parentheses; a segment whose first word (no `(` before it) is a spec word labels its refs and those of the following
// segments with that spec's stem, until the next segment that starts with a spec word. A word naming 2+ specs labels nothing and stops the carry.
// A parenthesised spec label (2.1.1, shape C: `CA60, CA61 (alpha); CA62 (beta)`, `CA82 (alpha), CA61, CA75 (beta)`): a top-level `( ... )` group
// whose first word is a spec word naming exactly one spec, and whose other spec words name that spec only, labels the refs of its segment before
// it, back to the previous group with a spec word or the segment start. A group with a spec word that is not such a label (`(integral)` naming
// two, `(moved from alpha)`, `(alpha y beta)`) labels nothing but still ends the span of the next label; a group without a spec word (`(part one)`)
// is transparent. A segment with a spec word in parentheses stops the carry, as before: refs after its last label get none, and the label does
// not carry forward. A leading word of the same segment that names another spec cancels the label (no guess). A ref gets an entry only
// when every occurrence of it in the task (every coverage line, whole-line refs included) is labelled: the union of those stems. Linear per line.
const foldWord = (w: string): string => w.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
const fileStem = (p: string): string => { const b = p.slice(p.lastIndexOf('/') + 1); return (/\.md$/i.test(b) ? b.slice(0, -3) : b).toLowerCase(); };
function specWords(specPaths: string[]): Map<string, Set<string>> {
  const words = new Map<string, Set<string>>();
  for (const stem of new Set(specPaths.map(fileStem))) for (const w of stem.split('-')) { const k = foldWord(w), s = words.get(k); if (s) s.add(stem); else words.set(k, new Set([stem])); }
  return words;
}
// the stems a word names (empty when it is not a spec word)
const wordSpecs = (w: string, words: Map<string, Set<string>>): Set<string> | undefined => { const k = foldWord(w); return /^\p{L}{4,}$/u.test(k) ? words.get(k) : undefined; };
function labelRefs(lines: Array<{ text: string; refs: string[]; capped: boolean }>, words: Map<string, Set<string>>, keep: string[], idPattern?: string): Record<string, string[]> | null {
  const occ = new Map<string, Set<string> | null>(); // ref -> its labels, null once an unlabelled occurrence is seen
  const note = (ref: string, label: string | null): void => {
    if (ref.includes(':')) return; // a qualified ref names its spec already
    const cur = occ.get(ref);
    if (cur === null) return;
    if (label === null) occ.set(ref, null); else if (cur) cur.add(label); else occ.set(ref, new Set([label]));
  };
  for (const { text, refs, capped } of lines) {
    const s = text.slice(0, COVERAGE_LINE), inside = parenMask(s), seen = new Set<string>();
    let carry: string | null = null;
    for (let b = 0; b <= s.length && !capped;) {
      let e = b; while (e < s.length && !(s[e] === ';' && !(inside && inside[e]))) e++; // e < s.length is tested first
      const seg = s.slice(b, e);
      let lead: string | null = null, first = true;
      const groups: Array<{ start: number; end: number; first: string; hits: Array<Set<string>> }> = []; // top-level ( ... ) runs of the segment
      for (const m of seg.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
        const at = b + (m.index as number);
        if (inside && inside[at]) { // at < s.length
          let g = groups[groups.length - 1];
          if (!g || g.end <= at) { let st = at; while (st > b && inside[st - 1]) st--; let en = at; while (en < e && inside[en]) en++; g = { start: st, end: en, first: m[0], hits: [] }; groups.push(g); } // indexes stay inside the segment
          const hit = wordSpecs(m[0], words);
          if (hit) g.hits.push(hit);
        } else if (first && !seg.slice(0, m.index).includes('(')) lead = m[0];
        first = false;
      }
      const spans = groups.filter((g) => g.hits.length); // groups without a spec word are transparent
      if (!spans.length) {
        if (lead !== null) { const hit = wordSpecs(lead, words); if (hit) carry = hit.size === 1 ? [...hit][0] as string : null; } // size tested
        for (const r of expandCoverage(seg, idPattern).refs) { seen.add(r); note(r, carry); }
      } else {
        carry = null; // a spec word in parentheses stops the carry; a parenthesised label does not carry forward
        const own = lead === null ? undefined : wordSpecs(lead, words);
        let from = b;
        for (const g of spans) {
          const f = wordSpecs(g.first, words), stem = f && f.size === 1 ? [...f][0] as string : null; // size tested
          const ok = stem !== null && g.hits.every((h) => h.size === 1 && h.has(stem)) && (own === undefined || (own.size === 1 && own.has(stem)));
          for (const r of expandCoverage(s.slice(from, g.start), idPattern).refs) { seen.add(r); note(r, ok ? stem : null); }
          from = g.end;
        }
        for (const r of expandCoverage(s.slice(from, e), idPattern).refs) { seen.add(r); note(r, null); }
      }
      b = e + 1;
    }
    for (const r of refs) if (!seen.has(r)) note(r, null); // a ref the segments did not see (or a capped line): unlabelled
  }
  const out: Record<string, string[]> = {}, cov = new Set(keep);
  for (const [r, l] of [...occ].sort((x, y) => lt(x[0], y[0]))) if (l && cov.has(r)) out[r] = [...l].sort(lt);
  return Object.keys(out).length ? out : null;
}
// ref -> the words before its mentions over a task's coverage lines ('' for a mention without one), only for refs with at least one word; null when none.
function coverageWordsOf(rows: Array<{ refs: string[]; words?: Record<string, string[]> }>): Record<string, string[]> | null {
  const by = new Map<string, Set<string>>();
  for (const row of rows) for (const r of row.refs) { const ws = row.words && Object.hasOwn(row.words, r) ? row.words[r] as string[] : [''], cur = by.get(r); if (cur) for (const w of ws) cur.add(w); else by.set(r, new Set(ws)); } // hasOwn tested
  const out: Record<string, string[]> = {};
  for (const [r, ws] of [...by].sort((x, y) => lt(x[0], y[0]))) if ([...ws].some(Boolean)) out[r] = [...ws].sort(lt);
  return Object.keys(out).length ? out : null;
}
const CODE_EXT = /\.(md|mjs|cjs|js|jsx|ts|tsx|json|jsonl|py|sh|txt|ya?ml|toml|csv|css|html|sql|go|rs|rb|java|lock|cfg|ini)$/i;
const fenceOpen = (l: string): (RegExpExecArray & { 1: string }) | null => /^ {0,3}(`{3,}|~{3,})/.exec(l) as (RegExpExecArray & { 1: string }) | null; // group 1 is not optional

// Every line of `lines` with the CommonMark fence state and HTML comments removed: skip[i] is true for fence lines and everything
// between, and for lines that are entirely inside `<!-- ... -->` (possibly multi-line); text[i] is the line with inline comment parts
// cut out. A comment opener inside a fence or an inline code span opens nothing, and a fence inside a comment is not a fence. Linear (indexOf scans).
function blockMap(lines: string[]): { skip: boolean[]; text: string[]; unclosed: number; unclosedComment: number; swallowed: Array<[number, number]> } {
  const skip: boolean[] = new Array(lines.length).fill(false), text = lines.slice(), swallowed: Array<[number, number]> = []; let open: { ch: string; len: number; line: number } | null = null, comment = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string; // i < lines.length
    if (open) {
      skip[i] = true;
      const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(l);
      if (m && (m[1] as string)[0] === open.ch && (m[1] as string).length >= open.len) open = null; // group 1 is not optional
      continue;
    }
    if (!comment) {
      const m = fenceOpen(l);
      if (m && !(m[1][0] === '`' && l.slice(l.indexOf(m[1]) + m[1].length).includes('`'))) { open = { ch: m[1][0] as string, len: m[1].length, line: i + 1 }; skip[i] = true; continue; } // a fence run has at least 3 characters
      if (!l.includes('<!--')) continue;
    }
    if (comment && /^ {0,3}#{2,4}\s+Task\b/.test(l) && !swallowed.some((x) => x[0] === comment)) swallowed.push([comment, i + 1]);
    let out = '', pos = 0, runs: Array<[number, number]> | null = null, r = 0, ptr: Map<number, number> | null = null;
    while (pos < l.length) {
      if (comment) { const e = l.indexOf('-->', pos); if (e < 0) break; comment = 0; pos = e + 3; continue; }
      if (runs === null) { // backtick runs of the line, once: [start, length]; ptr[len] = index into the runs of that length
        runs = []; ptr = new Map();
        for (let k = l.indexOf('`'); k >= 0; ) { let e = k; while (l[e] === '`') e++; runs.push([k, e - k]); k = l.indexOf('`', e); }
      }
      while (r < runs.length && (runs[r] as [number, number])[0] < pos) r++; // r < runs.length is tested first
      const b = l.indexOf('<!--', pos);
      if (b < 0 && r >= runs.length) { out += l.slice(pos); break; }
      if (r < runs.length && (b < 0 || (runs[r] as [number, number])[0] < b)) { // a code span (CommonMark: closed by a run of equal length) or literal backticks; r < runs.length is tested first
        const [st, n] = runs[r] as [number, number]; let j = (ptr as Map<number, number>).get(n) ?? r + 1; // r < runs.length; ptr is set with runs
        while (j < runs.length && !((runs[j] as [number, number])[1] === n && (runs[j] as [number, number])[0] > st)) j++; // j < runs.length is tested first
        (ptr as Map<number, number>).set(n, j); // set with runs
        const end = j < runs.length ? (runs[j] as [number, number])[0] + n : st + n; // j < runs.length is tested
        out += l.slice(pos, end); pos = end; continue;
      }
      out += l.slice(pos, b); comment = i + 1; pos = b + 4;
    }
    if (out.trim()) text[i] = out; else skip[i] = true;
  }
  return { skip, text, unclosed: open ? open.line : 0, unclosedComment: comment, swallowed };
}

// Repo-relative path from a plan token: line range stripped, then checkRepoPath. Returns null (and a warning) when refused.
function cleanPath(raw: unknown, where: string, warnings: string[]): string | null {
  const p = String(raw).trim().replace(/:(\d+)(?:-(\d+))?$/, '');
  if (/[*?[\]]/.test(p.replace(/\[{1,2}(?:\.{3})?[A-Za-z0-9_-]+\]{1,2}/g, ''))) { warnings.push(`${where}: glob not recorded as a file`); return null; } // a Next.js dynamic segment (`[id]`, `[...slug]`, `[[...slug]]`) is a real path, not a glob
  try { return checkRepoPath(p); } catch { warnings.push(`${where}: refused path ${oneLine(p, 60)}`); return null; }
}
const inlineFiles = (text: unknown): string[] => [...String(text).matchAll(/`([^`\s(]+)`/g)].map((m) => m[1] as string).filter((t) => t.includes('/') || CODE_EXT.test(t)); // group 1 always matches
// Identifiers a task declares in its Produces text: a backticked token that starts with an identifier followed by ( or : or the closing backtick.
const producedSymbols = (texts: string[]): Set<string> => new Set(texts.flatMap((t) => [...t.matchAll(/`([A-Za-z_$][\w$.]*)\s*(?:\(|:|`)/g)].map((m) => m[1] as string))); // group 1 always matches
// Identifiers a task names in its Consumes text: an exact backticked identifier.
const consumedSymbols = (texts: string[]): Set<string> => new Set(texts.flatMap((t) => [...t.matchAll(/`([A-Za-z_$][\w$.]*)`/g)].map((m) => m[1] as string))); // group 1 always matches

// One optional link field (`**Assignee:**`, ...) of the plan header or a task, checked against its grammar; a bad value is a warning, never stored.
const REQ_ID = /^R-[0-9a-f]{6}(?:[0-9a-f]{2}){0,29}$/;
const JIRA_KEY = /^[A-Z][A-Z0-9_]{0,23}-\d{1,9}$/;
const REPO_ID = /^(?:repo:)?[a-z0-9][a-z0-9._-]{0,59}$/;
const PERSON_ID = /^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,79}$/u; // letters of any script (Josué, Zoë), digits, space, . _ -
function setMeta(into: Partial<SpTask> & Partial<PlanLinks>, label: string, raw: string, where: string, warnings: string[]): void {
  const k = label.toLowerCase(), v = raw.trim().replace(/^`(.*)`$/, '$1').trim();
  const bad = () => warnings.push(`${where}: ${label} value not recorded (not a valid ${label.toLowerCase()}: ${oneLine(v, 40)})`);
  if (!v) return;
  if (k === 'assignee') { if (where === 'plan') warnings.push('plan: Assignee on the plan header is ignored (give it on a task)'); else if (PERSON_ID.test(v)) into.assignee = v; else bad(); }
  else if (k === 'sprint') { if (/^\d{1,4}$/.test(v)) into.sprint = +v; else bad(); }
  else if (k === 'due') { const d = new Date(`${v}T00:00:00Z`); if (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v)) (into as Partial<SpTask>).due = v; else bad(); }
  else if (k === 'lag') { if (/^[1-9]\d?$/.test(v)) (into as Partial<SpTask>).lag = +v; else bad(); }
  else if (k === 'ticket') { if (JIRA_KEY.test(v)) into.ticket = v; else bad(); }
  else if (k === 'repo') { if (REPO_ID.test(v)) into.repo = v.startsWith('repo:') ? v : `repo:${v}`; else bad(); }
  else { const ids = v.split(/[\s,]+/).filter(Boolean), good = ids.filter((x) => REQ_ID.test(x)); if (good.length !== ids.length) bad(); into.requirements = [...new Set([...(into.requirements ?? []), ...good])]; }
}

// `**Extends:**` tokens: a task of another plan (`sp:SLUG/ID`) or a tracker key; each token is checked, a bad one is a warning and never stored.
const SP_REF = new RegExp(`^sp:[A-Za-z0-9][A-Za-z0-9._-]{0,47}/${ID}$`);
function setExtends(into: SpTask, raw: string, where: string, warnings: string[]): void {
  const toks = raw.split(/[\s,]+/).map((x) => x.trim().replace(/^`(.*)`$/, '$1')).filter(Boolean), good = toks.filter((x) => x.length <= 80 && (SP_REF.test(x) || JIRA_KEY.test(x)));
  if (good.length !== toks.length) warnings.push(`${where}: Extends value not recorded (a token is not sp:SLUG/ID or a tracker key)`);
  if (good.length) into.extends = [...new Set([...(into.extends ?? []), ...good])];
}

/** The key slug of a plan file name without `.md` (already checked against the key grammar). At most LIMITS.slugChars characters it is the name
 * itself; longer, it is the first 38 characters (a trailing `-` or `.` trimmed), a `-` and the first 8 hex digits of the sha256 of the whole name:
 * at most 48 characters, the same on every run and machine, and two long names that share their first 38 characters still differ. */
function planSlug(full: string): string {
  if (full.length <= LIMITS.slugChars) return full;
  return `${full.slice(0, 38).replace(/[-.]+$/, '')}-${createHash('sha256').update(full).digest('hex').slice(0, 8)}`;
}

// parsePlan(text, name): name is the plan path (repo-relative; its basename gives the slug). Pure. Throws SpIngestError on an unclosed
// fence, duplicate task ids, zero Task headings, too many tasks, or a file name that cannot be a key (a long one is shortened: planSlug). Plan text is sanitized here.
/** opts.idPattern: the criteria id pattern for `**Spec coverage:**` lines (config `requirements.id_pattern`); a bad one falls back to the default.
 * opts.coverageLabels: extra task-line labels read like `**Spec coverage:**`, bold or plain at the line start (config `requirements.coverage_labels`); invalid ones are ignored.
 * opts.boldLabels: labels read in their bold form only (`**Covers:** CA1`): `ingest trace` passes DEFAULT_COVERAGE_LABELS here when the config has no list.
 * opts.plainProbe: label words (letters only) to count in their plain form (`Spec CA1, CA2.`, `Covers: CA1`) on task-body lines that no coverage
 *   form read, when the first ref is one of opts.probeRefs (stored criteria refs); the counts come back in `plainLabels` (word -> lines), and the
 *   task-body lines in the bold form (`**Spec:** ...`) per word in `boldLabels`. `setup takeover` uses them to decide `requirements.coverage_labels`.
 * opts.mentions: also give each task its `mentions`, every task reference of its section (`check --refs`).
 * Only inside a task body: the plan header's `**Spec:**` line stays the spec path even when `Spec` is a coverage label. */
export function parsePlan(text: unknown, name: unknown, opts: { idPattern?: string; coverageLabels?: string[]; boldLabels?: readonly string[]; plainProbe?: readonly string[]; probeRefs?: ReadonlySet<string>; mentions?: boolean } = {}): ParsedPlan {
  const src = String(text ?? '').replace(/^﻿/, '');
  const base = path.posix.basename(String(name || '').replace(/\\/g, '/'));
  const full = base.replace(/\.md$/i, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(full) || full.includes('..')) throw fail(`plan file name cannot be used as a key: ${oneLine(base, 60)}`);
  const slug = planSlug(full);
  const { skip, text: lines, unclosed, unclosedComment, swallowed } = blockMap(src.split(/\r?\n/).map(normLine));
  if (unclosed) throw fail(`${oneLine(base, 80)}: unclosed fence at line ${unclosed}`);
  if (unclosedComment) throw fail(`${oneLine(base, 80)}: unclosed HTML comment at line ${unclosedComment}`);

  const warnings: string[] = [], header: PlanHeader = { title: '', goal: '', architecture: '', techStack: '', spec: null, banner: false };
  const links: PlanLinks = {};
  const globalConstraints: string[] = [], reviewFocus: string[] = [], tasks: SpTask[] = [];
  for (const [start, at] of swallowed.slice(0, 20)) warnings.push(`HTML comment starting at line ${start} swallows a task heading (line ${at}): tasks inside comments are not ingested`);
  let section: string[] | null = null, task: SpTask | null = null, mode: string | null = null, item: number | [string[], number] | null = null, headerSeen = false;
  const shaped: number[] = [], covRe = coverageLineRe(opts.coverageLabels, opts.boldLabels), bareRe = bareLabelRe(opts.coverageLabels);
  const probes = (opts.plainProbe ?? []).filter((w) => /^[A-Za-z]{1,20}$/.test(w)).map((w) => [w, new RegExp(`^\\s*(?:[-*]\\s+)?${w}(?=[ \\t:])`, 'i'), new RegExp(`^\\s*(?:[-*]\\s+)?\\*\\*${w}(?:[ \\t]*\\([^)]{0,40}\\))?:\\*\\*`, 'i')] as const), plainLabels: Record<string, number> = {}, boldSeen: Record<string, number> = {}, probeRefs = opts.probeRefs ?? new Set<string>();
  const covLines = new Map<SpTask, Array<{ text: string; refs: string[]; capped: boolean; words?: Record<string, string[]> }>>(); // the non-enabling coverage lines of each task, for rule R-b1 and coverageWords
  let inFileGroup = false; // inside a `- Create:` group of a Files section
  const depends = new Map<SpTask, string[]>(), prose = new Map<SpTask, Array<[number, string]>>(); // the `Depends on` texts and the section lines of each task
  let dependsBare = false; // the open `Depends on:` line had no value: unindented bullets under it belong to it
  const listOf = <T>(m: Map<SpTask, T[]>, t: SpTask): T[] => m.get(t) ?? (m.set(t, []).get(t) as T[]);
  const closeTask = () => { if (task) tasks.push(task); task = null; mode = null; item = null; };
  for (let i = 0; i < lines.length; i++) {
    if (skip[i]) continue;
    const l = lines[i] as string; // i < lines.length
    // the title: the first H1 before the first task, wherever it sits (a banner, a blockquote or front matter may come first)
    if (!headerSeen && !task && !tasks.length) { const h1 = h1Title(l); if (h1 !== null) { headerSeen = true; header.title = oneLine(h1, LIMITS.summary); continue; } }
    const t = taskHeading(l);
    // a task-shaped heading whose id has no digit (`### Task A:`, the id then a colon) is not a task: warned; prose (`## Task overview`) is not
    if (t && !hasDigit(t.id) && /^[ \t]*:/.test(t.rest)) warnings.push(`heading "Task ${oneLine(t.id, LIMITS.idChars)}" is not a task id (an id needs a digit); the task is not ingested`);
    if (t && hasDigit(t.id)) {
      const { level, id } = t;
      if (task && level > task.level && id.startsWith(task.id) && id !== task.id) continue; // `#### Task 7a` stays inside `### Task 7`
      if (id.length > LIMITS.idChars) throw fail(`${oneLine(base, 80)}: task ${tasks.length + (task ? 2 : 1)} (line ${i + 1}): id longer than ${LIMITS.idChars} characters`);
      closeTask(); section = null;
      const tm = taskTitle(t.rest);
      task = { id, alias: tm.alias ? oneLine(tm.alias, 20) : null, title: oneLine(tm.title, LIMITS.summary), level, line: i + 1, files: [], consumes: [], produces: [], steps: 0, ticked: 0, refs: [], points: null, coverage: [], enabling: false };
      listOf(prose, task).push([i + 1, tm.title]);
      continue;
    }
    const h = RX.heading.exec(l);
    if (h) {
      if (RX.taskShaped.test(l)) shaped.push(i + 1);
      if (task && (h[1] as string).length <= task.level) closeTask(); // group 1 of RX.heading is not optional
      const s = RX.section.exec(l); section = s ? (/^global/i.test(s[1] as string) ? globalConstraints : reviewFocus) : null; item = null; // group 1 of RX.section is not optional
      if (task) listOf(prose, task).push([i + 1, l]);
      continue;
    }
    if (RX.hrule.test(l)) { section = null; item = null; if (!task) continue; }
    if (section) {
      const b = RX.bullet.exec(l);
      // an indented bullet right after an item or its continuation (no blank line between: a blank line closes the item) joins that item; one with no open item stays its own
      if (b && (b[1] as string) !== '' && item !== null) section[item as number] += ' ' + (b[2] as string); // in a section, item is an index
      else if (b) { section.push(b[2] as string); item = section.length - 1; } // groups 1 and 2 of RX.bullet are not optional
      else if (item !== null && /^\s+\S/.test(l)) section[item as number] += ' ' + l.trim(); // in a section, item is an index
      else if (!l.trim()) item = null;
      continue;
    }
    if (!task) {
      if (RX.banner.test(l)) header.banner = true;
      const pm = RX.meta.exec(l);
      if (pm) { setMeta(links, pm[1] as string, pm[2] as string, 'plan', warnings); continue; }
      const f = RX.field.exec(l);
      if (f) { const k = ({ goal: 'goal', architecture: 'architecture', 'tech stack': 'techStack', spec: 'spec' } as Record<string, string>)[(f[1] as string).toLowerCase()] as string; (header as Record<string, unknown>)[k] = k === 'spec' ? (f[2] as string).trim() || null : oneLine(f[2] as string, LIMITS.finding); } // RX.field matches only these four names; both of its groups are not optional
      continue;
    }
    // inside a task
    const where = `task ${task.id}`;
    const nn = RX.notNeeded.exec(l);
    if (nn) { // the reason after the dash is free text: a task it names is neither silenced nor a mention
      mode = null; const refs = taskRefs((nn[1] as string).split(/\s[—–-]\s|—|\(/)[0] as string).refs;
      if (refs.length) task.notNeeded = [...(task.notNeeded ?? []), ...refs];
      continue;
    }
    if (!RX.splitFrom.test(l)) listOf(prose, task).push([i + 1, l]);
    const dp = RX.depends.exec(l);
    if (dp) { mode = 'depends'; const arr = listOf(depends, task); arr.push(dp[1] as string); item = arr.length - 1; dependsBare = !(dp[1] as string).trim(); continue; }
    const st = RX.step.exec(l);
    if (st) { task.steps++; if (st[1] !== ' ') task.ticked++; mode = null; continue; }
    const ex2 = RX.extends.exec(l);
    if (ex2) { mode = null; setExtends(task, ex2[1] as string, where, warnings); continue; }
    const tm2 = RX.meta.exec(l);
    if (tm2) { mode = null; setMeta(task, tm2[1] as string, tm2[2] as string, where, warnings); continue; }
    const pts = RX.points.exec(l); if (pts) { task.points = Number(pts[1]); continue; }
    const ptsBad = RX.pointsAny.exec(l); if (ptsBad) { warnings.push(`${where}: Points value not recorded (not a number: ${oneLine(ptsBad[1] as string, 40)})`); continue; }
    const fh = RX.filesHdr.exec(l);
    if (fh) { mode = 'files'; inFileGroup = false; const none = /^none\b[\s(:—–-]*(.*?)\)?\.?\s*$/i.exec(fh[1] as string); if (none !== null) task.noFiles = oneLine(none[1] as string, 200) || 'none'; for (const p of inlineFiles(fh[1])) { const c = cleanPath(p, where, warnings); if (c) task.files.push(c); } continue; }
    const ih = RX.ifaceHdr.exec(l);
    if (ih) {
      mode = 'iface'; item = null;
      for (const m of (ih[1] as string).matchAll(/\b(Consumes|Produces)\b:?\s*(.*?)(?=\bConsumes\b|\bProduces\b|$)/gi)) (/^c/i.test(m[1] as string) ? task.consumes : task.produces).push((m[2] as string).trim()); // both groups are not optional, as is group 1 of RX.ifaceHdr
      continue;
    }
    const cv = covRe.exec(l)?.[1] ?? bareCoverageText(l, bareRe, opts.idPattern); // group 1 of the coverage regex is not optional
    for (const [w, re, bold] of probes) {
      if (cv === null && plainLabelLine(l, re, probeRefs, opts.idPattern)) plainLabels[w] = (plainLabels[w] ?? 0) + 1;
      else if (bold.test(l)) boldSeen[w] = (boldSeen[w] ?? 0) + 1;
    }
    if (cv !== null) {
      mode = null; const r = expandCoverage(cv, opts.idPattern);
      if (r.enabling) task.enabling = true;
      else if (!r.refs.length && !r.notes) task.noRefs = true;
      if (!r.enabling) { const cl = covLines.get(task), row = { text: cv, refs: r.refs, capped: r.capped, ...(r.words ? { words: r.words } : {}) }; if (cl) cl.push(row); else covLines.set(task, [row]); }
      task.coverage = [...new Set([...task.coverage, ...r.refs])].sort(lt);
      if (r.notes) task.noteRefs = [...new Set([...(task.noteRefs ?? []), ...r.notes])];
      if (r.capped) warnings.push(`${where}: spec coverage capped at ${COVERAGE_MAX} refs`);
      continue;
    }
    if (RX.label.test(l)) { mode = null; continue; }
    if (mode === 'files') {
      const fi = RX.fileItem.exec(l);
      if (fi) { const c = cleanPath(fi[2], where, warnings); if (c) task.files.push(c); continue; }
      if (RX.fileGroup.test(l)) { inFileGroup = true; continue; }
      const fn = inFileGroup ? RX.fileNested.exec(l) : null;
      if (fn) { const c = cleanPath(fn[1] as string, where, warnings); if (c) task.files.push(c); continue; }
      if (RX.bullet.test(l)) { for (const q of inlineFiles(l)) { const c = cleanPath(q, where, warnings); if (c) task.files.push(c); } continue; } // a bullet that names its paths in backticks after any label (`- Concejo: `a/b.ts`, `c/d.ts``)
      if (l.trim() && !/^\s/.test(l) && !RX.bullet.test(l)) mode = null;
      continue;
    }
    if (mode === 'depends') {
      const arr = listOf(depends, task);
      if (RX.ifaceItem.test(l)) mode = 'iface';
      else if (dependsBare && RX.bullet.test(l)) { arr.push((RX.bullet.exec(l) as RegExpExecArray)[2] as string); item = arr.length - 1; continue; }
      else if (/^\s+\S/.test(l)) { arr[item as number] += ' ' + l.trim(); continue; }
      else { if (l.trim() || (arr[item as number] as string).trim()) mode = null; continue; }
    }
    if (mode === 'iface') {
      const ii = RX.ifaceItem.exec(l);
      if (ii) { const arr = /^c/i.test(ii[1] as string) ? task.consumes : task.produces; arr.push(ii[2] as string); item = [arr, arr.length - 1]; continue; } // both groups of RX.ifaceItem are not optional
      if (item && /^\s+\S/.test(l) && !RX.bullet.test(l)) { (item as [string[], number])[0][(item as [string[], number])[1]] += ' ' + l.trim(); continue; } // in iface mode, item is [list, index]
      if (l.trim()) mode = null;
    }
  }
  closeTask();

  if (!tasks.length) throw fail(`${oneLine(base, 80)}: no Task headings${shaped.length ? ` (task-shaped headings at lines ${shaped.slice(0, 5).join(', ')})` : ''}`);
  if (tasks.length > LIMITS.tasks) throw fail(`${oneLine(base, 80)}: too many tasks (${tasks.length} > ${LIMITS.tasks})`);
  const seen = new Map<string, number>(), dups: string[] = [];
  for (const t of tasks) { if (seen.has(t.id)) dups.push(`${oneLine(base, 80)}: duplicate task id ${t.id} (lines ${seen.get(t.id)} and ${t.line})`); else seen.set(t.id, t.line); }
  if (dups.length) throw fail(dups);
  for (const t of tasks) {
    t.files = [...new Set(t.files)];
    const read = (texts: readonly string[]): { plain: string[]; named: TaskRef[] } => {
      const plain: string[] = [], named: TaskRef[] = [];
      for (const text of texts) {
        const r = taskRefs(text);
        for (const x of r.refs) if (x.qual === undefined) for (const id of refIds(x, seen, LIMITS.tasks)) plain.push(id); else named.push(x);
        for (const id of bareTaskIds(r.rest, seen)) plain.push(id);
      }
      return { plain, named };
    };
    const c = read(t.consumes), d = read(depends.get(t) ?? []);
    t.refs = [...new Set([...c.plain, ...d.plain])];
    if (c.named.length || d.named.length) t.named = [...c.named, ...d.named];
    const mine = new Set([...c.plain, ...c.named.flatMap((x) => refIds(x, seen, LIMITS.tasks))]);
    const only = [...new Set([...d.plain, ...d.named.flatMap((x) => refIds(x, seen, LIMITS.tasks))])].filter((id) => !mine.has(id));
    if (only.length) t.dependsOnly = only;
    const mentions = (opts.mentions ? prose.get(t) ?? [] : []).flatMap(([line, text]) => {
      const r = taskRefs(unquoted(text));
      return [...r.refs, ...bareTaskIds(r.rest, seen).map((id): TaskRef => ({ id }))].filter((x) => x.qual !== undefined || x.id !== t.id || x.to !== undefined).map((x) => ({ ...x, line }));
    });
    if (mentions.length) t.mentions = mentions;
    t.consumes = t.consumes.map((c) => oneLine(c, LIMITS.finding)); t.produces = t.produces.map((c) => oneLine(c, LIMITS.finding));
    if (t.noteRefs) { const cov = new Set(t.coverage), n = t.noteRefs.filter((r) => !cov.has(r)).sort(lt); if (n.length) t.noteRefs = n; else delete t.noteRefs; } // a ref covered on another line is not a note
  }
  for (const t of tasks) { const w = coverageWordsOf(covLines.get(t) ?? []); if (w) t.coverageWords = w; }
  const specPaths: string[] = []; // a Windows separator (`docs\specs\x.md`) reads as `/`; checkRepoPath still refuses `..`, absolute paths and URLs
  for (const raw of (header.spec ?? '').split(/[\s,;`()]+/)) { const tok = raw.replace(/\\/g, '/'); if (/^docs\/\S*\.md$/.test(tok)) { try { const c = checkRepoPath(tok); if (!specPaths.includes(c)) specPaths.push(c); } catch { /* refused path: not recorded */ } } }
  if (specPaths.length >= 2) {
    const words = specWords(specPaths);
    for (const t of tasks) { const cl = covLines.get(t); const m = cl ? labelRefs(cl, words, t.coverage, opts.idPattern) : null; if (m) t.coverageSpecs = m; }
  }
  let spec: string | null = null;
  if (header.spec) spec = cleanPath(header.spec.replace(/^`|`$/g, ''), 'spec', warnings);
  header.spec = spec;
  return {
    slug, path: String(name), format: header.spec || reviewFocus.length ? '7' : '6.1', header, ...(Object.keys(links).length ? { links } : {}),
    globalConstraints: globalConstraints.map((c) => oneLine(c, LIMITS.finding)), reviewFocus: reviewFocus.map((c) => oneLine(c, LIMITS.finding)),
    tasks, warnings, specPaths, tableCoverage: parseCoverageTables(lines, skip, tasks.map((t) => t.id), opts.idPattern, specWords(specPaths)),
    ...(probes.length ? { plainLabels, boldLabels: boldSeen } : {}),
  };
}

// ---------- coverage tables (outside the tasks) ----------
const TABLE_HEADING = /coverage|cobertura|traceab|trazab|reconcil|mapping|→|->|criteria|criterios|\btasks\b|\btareas\b/i;
/** A single capital letter before a ref (`S CA59`, `R N31`) tags it with another spec's letter: such a row is reported, never linked. */
const SCOPE_LETTER = /(?:^|[\s;,(])[A-Z]\s+(?:N\d|H\d|CA\d|AC-?\d|rules?\b)/;
const TABLE_ROWS_MAX = 5000, TABLE_CELLS_MAX = 40;
const splitRow = (l: string): string[] => { const t = l.trim().replace(/^\|/, '').replace(/\|$/, ''); return t.split('|').slice(0, TABLE_CELLS_MAX).map((c) => c.trim()); };
/** A table separator row (`| --- | :-: |`): only `|`, `:`, `-`, spaces and tabs, with at least one `-`. Linear (one class, no nested repeat). */
const isSeparator = (l: string): boolean => { const t = l.trim(); return t.includes('-') && /^[|:\- \t]+$/.test(t); };
/** A header cell as a column name: `*`, `_` and backticks removed, lowercased, spaces folded, a trailing `(...)` note dropped (`CA (2026-10-30)` is `ca`), `(s)` kept. */
function headerName(cell: string): string {
  let s = cell.replace(/[`*_]/g, '').trim().toLowerCase();
  if (s.endsWith('(s)') || s.endsWith('(es)')) s = s.slice(0, s.lastIndexOf('(')).trim(); // a plural mark: `Requirement(s)` is `requirement`
  else if (s.endsWith(')')) { const o = s.lastIndexOf('('); if (o > 0) s = s.slice(0, o).trim(); }
  return s.replace(/\s+/g, ' ');
}
/** Header names of a task column and of a criteria column. A coverage table needs both; only a cell under a task column is read as task ids. */
/** A heading whose text starts with a coverage word: below a task heading it still ends the task body. */
const COVERAGE_START = /^(?:spec\s+coverage|coverage|cobertura|traceab|trazab)/i;
const TASK_HEADERS: ReadonlySet<string> = new Set(['task', 'tasks', 'task(s)', 'tarea', 'tareas', 'tarea(s)', 't#', 'plan task', 'plan tasks', 'plan task(s)', '→ task', '→ tasks', '-> task', '-> tasks']);
const CRIT_HEADERS: ReadonlySet<string> = new Set(['criterion', 'criteria', 'criterio', 'criterios', 'acceptance criteria', 'acceptance criterion', 'criterios de aceptación', 'requirement', 'requirements', 'requisito', 'requisitos', 'spec', 'spec item', 'spec items', 'spec id', 'spec ids', 'id', 'ids', 'ca', 'ac', 'story', 'stories', 'historia', 'historias', 'need', 'needs', 'necesidad', 'necesidades', 'serves', 'covers', 'spec coverage']);
type Role = 'task' | 'crit' | null;
/** The column roles of a header row, and for each criteria column the task column it pairs with: the nearest task column to its right before
 *  the next criteria column, else the nearest one to its left after the previous criteria column. Null unless the header has both roles. */
function headerRoles(cells: readonly string[]): { roles: Role[]; pair: Map<number, number> } | null {
  const roles: Role[] = cells.map((c) => { const n = headerName(c); return TASK_HEADERS.has(n) ? 'task' : CRIT_HEADERS.has(n) ? 'crit' : null; });
  if (!roles.includes('task') || !roles.includes('crit')) return null;
  const pair = new Map<number, number>();
  roles.forEach((r, k) => {
    if (r !== 'crit') return;
    for (let j = k + 1; j < roles.length && roles[j] !== 'crit'; j++) if (roles[j] === 'task') { pair.set(k, j); return; }
    for (let j = k - 1; j >= 0 && roles[j] !== 'crit'; j--) if (roles[j] === 'task') { pair.set(k, j); return; }
  });
  return { roles, pair };
}
/** The task ids a table cell names, or null: the cell (parentheses removed) is only known task ids, `Task`/`Tasks`, ranges `3-5`, and separators; or, as the first cell of a row, a known id followed by a title (`20 Revert a load`). */
function tableTasks(cell: string, known: ReadonlySet<string>, first: boolean): string[] | null {
  let c = cell.replace(/\([^()]*\)/g, ' ').replace(/[`*_]/g, '').trim();
  if (!c) return null;
  c = c.replace(/^tasks?\s+/i, '').replace(/(?<=\s|^)tasks?(?=\s)/gi, ' '); // `Task 7 and Task 8`: the word may repeat
  const toks = c.split(/[\s,;/·]+|\band\b|\by\b/i).filter(Boolean), out: string[] = [];
  let ok = toks.length > 0;
  for (const t of toks) {
    if (known.has(t)) { out.push(t); continue; }
    const tn = /^T(\d{1,4})$/.exec(t)?.[1]; // `T8`
    if (tn !== undefined && known.has(tn)) { out.push(tn); continue; }
    const r = /^(\d{1,4})[–-](\d{1,4})$/.exec(t);
    const lo = r ? Number(r[1]) : 0, hi = r ? Number(r[2]) : 0, inRange: string[] = [];
    if (r && hi >= lo && hi - lo < 200) for (let n = lo; n <= hi; n++) if (known.has(String(n))) inRange.push(String(n));
    if (inRange.length) out.push(...inRange); else { ok = false; break; }
  }
  if (ok && out.length) return [...new Set(out)];
  if (first) { const m = /^(\S+)\s+\S/.exec(c); if (m && known.has(m[1] as string)) return [m[1] as string]; }
  // `27 test «x»; 28 test «y»`: segments that start with a known task id and then prose; other segments are ignored (under-linking is safe)
  const seg = c.split(';').map((x) => /^\s*(?:tasks?\s+)?(\S+?)[\s:.](?=\S)/i.exec(`${x} `)?.[1]).filter((x): x is string => x !== undefined && known.has(x));
  return seg.length ? [...new Set(seg)] : null;
}
/** Tables under a coverage-like heading: a refs cell next to the task cell after it (`| CA5 | 1, 3 | CA36 | 6 |`, `| H9 · CA36 | 8 | text |`), or a first cell `<task> <title>` next to a refs cell. A row that names refs and no clear task is reported, never guessed. */
/** The stem of the plan's own specs that one word names: exactly a word of one stem (`gizmo`), or, with 4 letters or more, the start of exactly one stem name (`insp` for `inspect-engine`). Null otherwise. */
function claimOf(word: string, words: ReadonlyMap<string, ReadonlySet<string>>): string | null {
  const w = foldWord(word), hit = words.get(w);
  if (hit) return hit.size === 1 ? ([...hit][0] as string) : null;
  if (w.length < 4) return null;
  const stems = new Set<string>();
  for (const v of words.values()) for (const st of v) if (foldWord(st).startsWith(w)) stems.add(st);
  return stems.size === 1 ? ([...stems][0] as string) : null;
}
/** The stem a refs segment names: its leading word claims one stem and no other word of the segment claims another. */
function leadStem(seg: string, words: ReadonlyMap<string, ReadonlySet<string>>): string | null {
  const m = /^[\s`*_(]*(\p{L}{3,})(?=[\s,:])/u.exec(seg);
  if (!m) return null;
  const lead = claimOf(m[1] as string, words);
  if (!lead) return null;
  for (const o of seg.matchAll(/\p{L}{3,}/gu)) { const c = claimOf(o[0], words); if (c && c !== lead) return null; }
  return lead;
}
/** A refs cell whose `;` segments start with a spec word or its unique abbreviation (`gad N28, CA81; wid rule 33, CA109`): the refs of each segment with the stem it names (a later segment without a word keeps the stem before it). Null when no segment names a spec. */
function cellGroups(cell: string, words: ReadonlyMap<string, ReadonlySet<string>> | undefined, idPattern?: string): Array<{ refs: string[]; stem?: string }> | null {
  if (!words || !cell.includes(';')) return words && leadStem(cell, words) ? [{ refs: expandCoverage(cell, idPattern).refs, stem: leadStem(cell, words) as string }] : null;
  const out: Array<{ refs: string[]; stem?: string }> = [];
  let carry: string | null = null, any = false;
  for (const seg of cell.split(';')) {
    const st = leadStem(seg, words);
    if (st) { carry = st; any = true; }
    const refs = expandCoverage(seg, idPattern).refs;
    if (refs.length) out.push({ refs, ...(carry ? { stem: carry } : {}) });
  }
  return any ? out : null;
}
/** Tables under a coverage-like heading, outside every task body (a table under `### Task 2` belongs to that task, never to plan-level
 *  coverage). Only a table whose header row names a task column (`Task`, `Tasks`, `Tarea`, `T#`, `Plan task`) and a criteria column
 *  (`Criterion`, `Requirement`, `Spec item`, `CA`, `AC`, `Id`, `Story`, ...) is read: each criteria cell pairs with its task column
 *  (headerRoles), and only a cell under a task column is read as task ids, so a number under `Priority`, `Phase` or `Points` is never a task.
 *  A row that names refs and no clear task is reported with a reason (`why`), never guessed; a row of a table without both roles is `NO_HEADER`. */
export function parseCoverageTables(lines: readonly string[], skip: readonly boolean[], taskIds: readonly string[], idPattern?: string, words?: ReadonlyMap<string, ReadonlySet<string>>): TableCoverage {
  const known = new Set(taskIds), rows: TableCoverage['rows'] = [], unreadable: number[] = [], why: Record<number, string> = {};
  let inCoverage = false, seen = 0, taskLevel = 0, inTable = false, gap = false, head: ReturnType<typeof headerRoles> = null;
  const bad = (i: number, code: string): void => { unreadable.push(i + 1); why[i + 1] = code; };
  for (let i = 0; i < lines.length; i++) {
    if (skip[i]) { inTable = false; continue; }
    const l = lines[i] as string;
    let lv = 0; while (lv < 7 && l[lv] === '#') lv++;
    if (lv >= 1 && lv <= 6 && (l[lv] === ' ' || l[lv] === '\t')) { // a heading: a task heading opens a task body, a heading at its level or above closes it
      inTable = false;
      const t = taskHeading(l);
      if (t && hasDigit(t.id)) { if (!taskLevel || t.level <= taskLevel) taskLevel = t.level; inCoverage = false; continue; }
      // a heading at the task's level or above ends the task body, and so does a coverage heading below it (`### Coverage matrix` after the last `## Task N`)
      if (taskLevel && (lv <= taskLevel || COVERAGE_START.test(l.slice(lv).trim()))) taskLevel = 0;
      inCoverage = !taskLevel && TABLE_HEADING.test(l.slice(lv));
      continue;
    }
    // one blank line right after the separator row does not end the table
    if (inTable && gap && !l.trim() && !skip[i + 1] && (lines[i + 1] ?? '').trimStart().startsWith('|')) { gap = false; continue; }
    if (taskLevel || !inCoverage || !l.trimStart().startsWith('|')) { inTable = false; continue; }
    if (!inTable) { // the first row of a table is its header when a separator row follows (one blank line between them is allowed); a table without one has no header
      inTable = true; gap = false;
      let n = i + 1; if (lines[n] !== undefined && !skip[n] && !(lines[n] as string).trim()) n++;
      const sep = lines[n] !== undefined && !skip[n] && isSeparator(lines[n] as string);
      head = sep ? headerRoles(splitRow(l)) : null;
      if (sep) { i = n; gap = true; continue; }
    }
    gap = false;
    if (isSeparator(l)) continue;
    if (++seen > TABLE_ROWS_MAX) break;
    const cells = splitRow(l);
    if (!head) { if (cells.some((c) => expandCoverage(c, idPattern).refs.length)) bad(i, 'NO_HEADER'); continue; }
    const { roles, pair } = head;
    if (cells.some((c) => SCOPE_LETTER.test(c))) { if (cells.some((c) => expandCoverage(c, idPattern).refs.length)) bad(i, 'SCOPE_LETTER'); continue; }
    const tasks = cells.map((c, k) => (roles[k] === 'task' ? tableTasks(c, known, k === 0 || (k === 1 && !cells[0])) : null));
    const refs = cells.map((c, k) => (roles[k] === 'crit' ? expandCoverage(c, idPattern).refs : []));
    // a cell that is exactly one word of exactly one spec file stem (`gizmo`) says which spec the row's refs belong to
    const stems = new Set<string>();
    if (words) cells.forEach((c, k) => { if (!tasks[k] && !(refs[k] as string[]).length) { const st = words.get(foldWord(c.replace(/[`*_]/g, '').trim())); if (st?.size === 1) stems.add([...st][0] as string); } });
    const stem = stems.size === 1 ? [...stems][0] : undefined;
    const push = (task: string, k: number): void => { // the rows of one refs cell: one per spec-labelled segment, else one with the row's stem
      const g = cellGroups(cells[k] as string, words, idPattern);
      if (g) for (const x of g) rows.push({ task, refs: x.refs, ...(x.stem ? { stem: x.stem } : stem ? { stem } : {}) });
      else rows.push({ task, refs: refs[k] as string[], ...(stem ? { stem } : {}) });
    };
    let missed = false;
    refs.forEach((r, k) => {
      if (!r.length) return;
      const p = pair.get(k), ts = p === undefined ? null : tasks[p];
      if (ts) for (const t of ts) push(t, k); else missed = true;
    });
    if (missed) { bad(i, tasks.some(Boolean) ? 'NOT_ADJACENT' : cells.some((c, k) => roles[k] === 'task' && /\btasks?\b|\bT\d+\b/i.test(c)) ? 'TASK_PROSE' : 'NO_TASK'); continue; }
    // refs in a cell outside the criteria columns (and not read as task ids) that the row did not link: reported, never linked by a guess
    const linked = new Set(refs.flatMap((r, k) => (r.length && pair.get(k) !== undefined ? r : [])));
    if (cells.some((c, k) => roles[k] !== 'crit' && !tasks[k] && expandCoverage(c, idPattern).refs.some((r) => !linked.has(r)))) bad(i, 'NO_CRIT_COLUMN');
  }
  return { rows, unreadable, ...(unreadable.length ? { why } : {}) };
}

// ---------- ledger ----------
const COMMITS = /\bcommits\s+([0-9a-f]{7,40}|HEAD)\.\.([0-9a-f]{7,40}|HEAD)\b/;
const firstLine = (text: unknown): string => normLine(String(text ?? '').replace(/^﻿/, '').split(/\r?\n/).find((l) => l.trim()) ?? '');
// Per-plan identity (6.2.0 to 7.0.2): `# SDD ledger — plan: <path>` (spaces optional around the dash run).
function identity7(l: string): string | null {
  let i = skipWs(l, 1);
  if (!l.startsWith('SDD ledger', i)) return null;
  i = skipWs(l, i + 10);
  const d = i; while (isDash(l[i])) i++;
  if (i === d) return null;
  i = skipWs(l, i);
  if (!l.startsWith('plan:', i)) return null;
  return l.slice(i + 5).trim() || null;
}
// Free-form identity: the word `ledger`, later the word `plan`, then (after any non-alphanumerics) a token without spaces, `;` or `)`
// that ends in `.md` (case-insensitive) before a non-word character. As the former regex: the last `ledger` that has such a `plan`
// after it, then the first such `plan`. Linear: each candidate's skipped stretch is disjoint, and each token run is scanned once.
const isStop = (c: string | undefined): boolean => c === ';' || c === ')' || isWs(c);
function identityAny(l: string): string | null {
  const L: number[] = [], P: number[] = [];
  for (let i = 0; i < l.length; i++) { if (wordAt(l, i, 'ledger')) L.push(i); else if (wordAt(l, i, 'plan')) P.push(i); }
  if (!L.length || !P.length) return null;
  const good: Array<[number, string]> = []; let runEnd = -1, bestE = -1;
  for (const p of P) {
    if (p < (L[0] as number) + 6) continue; // L is not empty (returned above)
    let a = p + 4; while (a < l.length && !isAlnum(l[a])) a++;
    if (a >= l.length) continue;
    if (a >= runEnd) { // a new token run starts at or before a: scan it once for its last `.md` end
      runEnd = a; bestE = -1;
      while (runEnd < l.length && !isStop(l[runEnd])) { runEnd++; if (runEnd >= 3 && eqCI(l, runEnd - 3, '.md') && !isWord(l[runEnd])) bestE = runEnd; }
    }
    let lo = a; while (lo > p + 4 && !isStop(l[lo - 1])) lo--; // earliest start the skipped stretch allows
    const start = Math.min(a, bestE - 4);
    if (bestE >= 0 && start >= lo) good.push([p, l.slice(start, bestE)]);
  }
  if (!good.length) return null;
  const lastGood = (good[good.length - 1] as [number, string])[0]; // good is not empty
  let li = -1; for (const x of L) if (x + 6 <= lastGood) li = x;
  return (good.find(([p]) => p >= li + 6) as [number, string])[1]; // lastGood's own entry passes
}
// The plan path named by a ledger's identity line, or null. Only the first non-blank line counts, and only if it starts with '#'.
export function ledgerIdentity(text: unknown): string | null {
  const first = firstLine(text);
  if (!first.startsWith('#')) return null;
  const m = identity7(first) ?? identityAny(first);
  return m ? m.replace(/^`|`$/g, '') : null;
}
// Does the ledger's first non-blank line name this plan (its repo-relative path or its file name)? The identity of a flat ledger
// without a machine identity line (this repository's own ledger names its plan this way).
export function firstLineNamesPlan(text: unknown, planPath: string | null | undefined, planSlug: string | null | undefined): boolean {
  const first = firstLine(text);
  if (!first) return false;
  if (planPath && namesToken(first, normPlan(planPath))) return true;
  return !!planSlug && namesToken(first, planSlug + '.md');
}
// Does `line` contain `tok` as a whole token? Linear scan over the indexOf hits. After the token: not alphanumeric, '.', '-' or '_'
// (plan.md.bak and plan.md-old are other files). Before it: start, whitespace, quote, backtick or '('; a repo-relative path may not
// follow '/' (that is a longer path), and a bare file name may not either (that names another directory).
function namesToken(line: string, tok: string): boolean {
  for (let at = line.indexOf(tok); at >= 0; at = line.indexOf(tok, at + 1)) {
    const b = at === 0 ? '' : line[at - 1], a = line[at + tok.length] ?? '';
    if (b && !(/\s/.test(b) || b === '"' || b === "'" || b === '`' || b === '(')) continue;
    if (a && /[A-Za-z0-9._-]/.test(a)) continue;
    return true;
  }
  return false;
}
// `Task <id>[ (alias)][:] body` -> { id, body } or null (the alias is 1 to 20 characters without ')').
function taskLine(l: string): { id: string; body: string } | null {
  if (!l.startsWith('Task')) return null;
  const i = skipWs(l, 4); if (i === 4) return null;
  const e = scanId(l, i); if (e === i) return null;
  let j = skipWs(l, e);
  if (l[j] === '(') { const close = l.indexOf(')', j + 1); if (close > j + 1 && close - j - 1 <= 20) j = close + 1; else j = e; }
  j = skipWs(l, j); if (l[j] === ':') j++;
  return { id: l.slice(i, e), body: l.slice(skipWs(l, j)) };
}
// `parked — <text> — Ruling: <ruling>` (dash runs of - or —, case-insensitive words) -> [text, ruling] or null. As the former lazy regex:
// the first `Ruling:` preceded by spaces, a dash run and spaces that leaves at least one character of text.
function parkedLine(b: string): [string, string] | null {
  if (!eqCI(b, 0, 'parked')) return null;
  let i = 6; const w0 = i; i = skipWs(b, i); if (i === w0) return null;
  const d0 = i; while (isDash(b[i])) i++; if (i === d0) return null;
  const w1 = i; i = skipWs(b, i); if (i === w1) return null;
  const s0 = i;
  for (let from = s0 + 1; from < b.length; ) {
    let r = -1; for (let k = from; k + 7 <= b.length; k++) if (eqCI(b, k, 'ruling:')) { r = k; break; }
    if (r < 0) return null;
    from = r + 1;
    let j = r; while (j > s0 && isWs(b[j - 1])) j--;
    if (j === r) continue;
    const de = j; while (j > s0 && isDash(b[j - 1])) j--;
    if (j === de) continue;
    const we = j; while (j > s0 && isWs(b[j - 1])) j--;
    const k = Math.max(j, s0 + 1);
    if (k > we - 1 || r + 7 >= b.length) continue;
    const rest = b.slice(r + 7);
    return [b.slice(s0, k), rest.trimStart() || rest.slice(-1)];
  }
  return null;
}

// parseLedger(text, name) -> { plan, entries: [{task, status, commits?, notes}], rulings, parked, deferred: [{task|null, text, line}],
// mentioned: [ids], unclassified: number, firstUnclassified: line|0, warnings }. Status is derived ONLY from ledger lines:
// a complete line is sticky (done); otherwise the last task line wins (blocked or in_progress). Pure; text is sanitized here.
export function parseLedger(text: unknown, name: unknown = 'ledger'): ParsedLedger {
  const lines = String(text ?? '').replace(/^﻿/, '').split(/\r?\n/).map(normLine);
  const nonBlank = lines.filter((l) => l.trim()).length;
  if (nonBlank > LIMITS.ledgerLines) throw fail(`${oneLine(path.basename(String(name)), 80)}: too many ledger lines (${nonBlank} > ${LIMITS.ledgerLines})`);
  const plan = ledgerIdentity(text);
  const tasks = new Map<string, LedgerTaskState>(), rulings: LedgerNote[] = [], parked: LedgerNote[] = [], deferred: LedgerNote[] = [], warnings: string[] = [], mentioned = new Set<string>();
  let unclassified = 0, firstUnclassified = 0, last: LedgerTaskState | null = null;
  const entry = (id: string): LedgerTaskState => { if (!tasks.has(id)) tasks.set(id, { task: id, status: null, done: false, commits: null, notes: [] }); return tasks.get(id) as LedgerTaskState; }; // set on the same line
  const note = (s: string): string => oneLine(s, LIMITS.finding);
  const unknown = (i: number) => { unclassified++; if (!firstUnclassified) firstUnclassified = i + 1; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string; // i < lines.length
    if (!l.trim()) continue;
    if (l.startsWith('#')) continue; // identity or a header comment: known, ignored
    if (/^\s/.test(l)) { // continuation of the previous task line
      if (!last) { unknown(i); continue; }
      if (/^\s+Minor\b/i.test(l)) deferred.push({ task: last.task, text: note(l.trim()), line: i + 1 });
      else last.notes.push(oneLine(l.trim(), LIMITS.note));
      continue;
    }
    const tl = taskLine(l);
    if (tl && hasDigit(tl.id)) {
      const { id, body } = tl; mentioned.add(id); last = entry(id);
      const c = COMMITS.exec(body);
      if (c) { last.commits = `${c[1]}..${c[2]}`; if (c[2] === 'HEAD' || c[1] === 'HEAD') warnings.push(`line ${i + 1}: task ${id} range ends at HEAD (recorded as given, not resolved)`); }
      let m: RegExpExecArray | [string, string] | null;
      if (/^complete\b/i.test(body)) { last.done = true; last.status = 'done'; }
      else if ((m = /^minor\s*\(deferred\):\s*(.+)$/i.exec(body))) deferred.push({ task: id, text: note(m[1] as string), line: i + 1 }); // group 1 is not optional
      else if ((m = parkedLine(body))) { parked.push({ task: id, text: note(`${m[0]} — Ruling: ${m[1]}`), line: i + 1 }); if (!last.done) last.status = 'in_progress'; }
      else if ((m = /^Ruling:\s*(.+)$/i.exec(body))) rulings.push({ task: id, text: note(m[1] as string), line: i + 1 }); // group 1 is not optional
      else if (/^blocked\b/i.test(body)) { if (!last.done) last.status = 'blocked'; }
      else if (!last.done) last.status = 'in_progress';
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = /^Ruling:\s*(.+)$/i.exec(l))) { rulings.push({ task: null, text: note(m[1] as string), line: i + 1 }); last = null; continue; } // group 1 is not optional
    if ((m = /^Final:\s*minor\s*\(deferred\):\s*(.+)$/i.exec(l))) { deferred.push({ task: null, text: note(m[1] as string), line: i + 1 }); last = null; continue; } // group 1 is not optional
    if ((m = /^Final:\s*Ruling:\s*(.+)$/i.exec(l))) { rulings.push({ task: null, text: note(m[1] as string), line: i + 1 }); last = null; continue; } // 6.2.0+ final review; group 1 is not optional
    if (/^(Final\b|Final review:|Preflight:)/i.test(l)) { last = null; continue; } // known, carries no status
    unknown(i); last = null;
  }
  const entries = [...tasks.values()].filter((e) => e.status).map((e) => ({ task: e.task, status: e.status as ImplStatus, ...(e.commits ? { commits: e.commits } : {}), notes: e.notes })); // filtered to entries with a status
  return { plan, entries, rulings, parked, deferred, mentioned: [...mentioned], unclassified, firstUnclassified, warnings }; // entries were filtered to a status
}

// Several ledgers for one plan (worktrees): done is sticky across them, otherwise the later ledger's status wins.
export function mergeLedgers(list: readonly ParsedLedger[]): ParsedLedger | null {
  if (!list.length) return null;
  if (list.length === 1) return list[0] as ParsedLedger; // the list has exactly one ledger
  const by = new Map<string, LedgerEntry>();
  for (const l of list) for (const e of l.entries) { const p = by.get(e.task); by.set(e.task, p && p.status === 'done' ? p : { ...e, notes: [...(p?.notes || []), ...e.notes] }); }
  const cat = <K extends 'rulings' | 'parked' | 'deferred' | 'mentioned' | 'warnings'>(k: K): Array<ParsedLedger[K][number]> => list.flatMap((l): Array<ParsedLedger[K][number]> => l[k]);
  return { plan: list.find((l) => l.plan)?.plan ?? null, entries: [...by.values()], rulings: cat('rulings'), parked: cat('parked'), deferred: cat('deferred'), mentioned: [...new Set(cat('mentioned'))], unclassified: list.reduce((a, l) => a + l.unclassified, 0), firstUnclassified: list.find((l) => l.firstUnclassified)?.firstUnclassified ?? 0, warnings: cat('warnings') };
}

// ---------- records ----------
const normPlan = (p: unknown): string => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
// Does a ledger identity name this plan? Exact repo-relative match, or one path is a /-suffix of the other (absolute or subdir-relative).
export function ledgerNamesPlan(identity: unknown, planPath: unknown): boolean {
  const a = normPlan(identity), b = normPlan(planPath);
  return a === b || a.endsWith('/' + b) || b.endsWith('/' + a);
}

// ingestPlan({ plan, ledger, existing, owner, sprint }) -> { tickets, edges, findings, refs, schedule, report }: the FULL desired content
// of each file (records not owned by this plan are passed through unchanged). Pure. Throws SpIngestError (and so nothing may be written)
// on a foreign ledger, a ledger line naming an unknown task, or task renumbering relative to the stored ingest.
// existing = { tickets, edges, findings, refs, schedule } as plain record arrays. owner/sprint seed schedule rows only when owner is given.
export function ingestPlan({ plan, ledger = null, existing = {}, owner, sprint, reassign = false, satisfies = (RELATIONS as readonly string[]).includes('satisfies') }: IngestOpts = {} as IngestOpts): IngestResult { // every caller passes plan
  const ex: SpRecords = { tickets: [], edges: [], findings: [], refs: [], schedule: [], links: [], xrefs: [], ...existing };
  const epic = `sp:${plan.slug}`, keyOf = (id: string): string => `${epic}/${id}`;
  const owned = (k: unknown): boolean => k === epic || String(k).startsWith(epic + '/');
  // a task dropped with `record drop` has a tombstone (a refs row in state dropped) and no ticket: the document may still hold its section, and re-reading the document must not bring it back
  const tombstoned = new Set(ex.refs.filter((r) => (r as { state?: unknown }).state === 'dropped').map((r) => String(r.key)));
  const inDocument = new Set(plan.tasks.map((t) => t.id)); // the ledger may still name a dropped task
  if (tombstoned.size) plan = { ...plan, tasks: plan.tasks.filter((t) => !tombstoned.has(keyOf(t.id))) };
  const ids = new Set(plan.tasks.map((t) => t.id)), order = new Map(plan.tasks.map((t, i) => [t.id, i]));
  const errors: string[] = [];
  if (ledger) {
    if (ledger.plan && !ledgerNamesPlan(ledger.plan, plan.path)) errors.push(`foreign ledger: it names plan ${oneLine(ledger.plan, 80)}, not ${oneLine(plan.path, 80)}`);
    for (const id of ledger.mentioned) if (!inDocument.has(id)) errors.push(`ledger names unknown task ${oneLine(id, LIMITS.idChars)}`);
  }
  // renumbering: an old key now carries a different title while another new key carries the old title
  const oldTitle = new Map(ex.tickets.filter((t) => String(t.key).startsWith(epic + '/')).map((t) => [String(t.key).slice(epic.length + 1), t.summary ?? '']));
  const newByTitle = new Map<string, string>(); for (const t of plan.tasks) if (!newByTitle.has(t.title)) newByTitle.set(t.title, t.id);
  for (const t of plan.tasks) {
    const was = oldTitle.get(t.id);
    if (was === undefined || was === t.title) continue;
    const moved = newByTitle.get(was);
    if (moved && moved !== t.id) errors.push(`renumbered: ${keyOf(moved)} was ${keyOf(t.id)} (re-ingest refused; edges, schedule and refs would move)`);
  }
  if (errors.length) throw fail(errors);

  const warnings = [...plan.warnings]; // plan-derived; ledger warnings are kept apart (they are printed in their own fence)
  const status = new Map((ledger?.entries || []).map((e) => [e.task, e.status]));
  const prevTickets = new Map(ex.tickets.map((t) => [t.key, t]));

  // tickets
  const mkTicket = (key: string, summary: string, ep: string, points: number | null | undefined): Ticket => {
    const prev: Partial<Ticket> = prevTickets.get(key) || {};
    const r: Ticket = { jira_status: '', verdict: '', ...prev, key, summary, epic: ep, sp: points ?? prev.sp ?? null, verdict_source: prev.verdict_source || 'sp-ingest' };
    return r;
  };
  // the epic only groups its tasks: it carries no story points, and a null sp would make the solver refuse the whole plan
  const tickets = [mkTicket(epic, plan.header.title || plan.slug, '', 0)];
  for (const t of plan.tasks) {
    const r = mkTicket(keyOf(t.id), t.title, epic, t.points);
    if (t.due) r.due = t.due; else delete r.due;
    if (t.lag) r.lag = t.lag; else delete r.lag; // kept on the ticket so a link added later (tracker, by hand) carries it too
    if (ledger) r.impl_status = status.get(t.id) || 'todo'; // a ledger without a line for the task: not started
    // no ledger: impl_status stays whatever the last ingest recorded (a workspace deleted after the final review must not reset progress)
    tickets.push(r);
  }

  // edges: task references in Consumes and `Depends on:` lines (same plan or another), and exact backticked names produced by exactly one earlier task
  const producers = new Map<string, string[]>();
  for (const t of plan.tasks) for (const s of producedSymbols(t.produces)) { if (!producers.has(s)) producers.set(s, []); (producers.get(s) as string[]).push(t.id); } // set on the same line
  const pairs = new Map<string, { c: string; p: string; names: Set<string>; refs: Set<string> }>();
  const addEdge = (c: string, p: string, why: { kind: 'names' | 'refs'; v: string }) => { const k = `${c}\u0000${p}`; if (!pairs.has(k)) pairs.set(k, { c, p, names: new Set(), refs: new Set() }); (pairs.get(k) as { names: Set<string>; refs: Set<string> })[why.kind].add(why.v); }; // set on the same line
  const later: Array<{ c: string; p: string; why: string }> = []; // a reference to a later task links unless it closes a cycle: decided once the other links are known
  const slugs = new Map<string, string>(); // lowercase plan slug -> slug, of the stored plans and this one
  for (const k of [...ex.tickets.map((t) => String(t.key)), epic]) if (k.startsWith('sp:')) { const slug = k.slice(3).split('/')[0] as string; slugs.set(slug.toLowerCase(), slug); }
  const stored = new Set(ex.tickets.map((t) => String(t.key))), other: Array<{ c: string; key: string; why: string }> = [];
  const words = new Map<string, Set<string>>([[plan.slug, planWords(plan.slug, plan.header.title)]]); // a word of another plan's name before `Task N` means that plan
  for (const t of ex.tickets) { const m = /^sp:([^/]+)$/.exec(String(t.key)); if (m && m[1] !== plan.slug) words.set(m[1] as string, planWords(m[1] as string, String(t.summary ?? ''))); }
  for (const t of plan.tasks) {
    const i = order.get(t.id) as number; // every task id is in order
    const from = (id: string): string => (t.dependsOnly?.includes(id) ? 'Depends on' : 'Consumes');
    const local = [...t.refs];
    for (const x of t.named ?? []) {
      const slug = planNamed(x.qual as string, slugs, planSlug);
      const like = slug === null ? plansWith(x.qual as string, words, plan.slug) : [];
      if (slug === plan.slug || (slug === null && !x.strong && !like.length)) { local.push(...refIds(x, ids, LIMITS.tasks)); continue; }
      for (const id of refIds(x, ids, LIMITS.tasks)) {
        const key = slug === null ? null : `sp:${slug}/${id}`;
        if (key !== null && stored.has(key)) other.push({ c: t.id, key, why: key });
        else warnings.push(`task ${t.id}: ${from(id)} names another plan's task (${oneLine(x.sp ? `sp:${x.qual}/${id}` : `${x.qual} Task ${id}`, 80)}) that cannot be resolved (no edge; write it as ${like.length ? like.slice(0, 3).map((o) => `sp:${o}/${id}`).join(' or ') : 'sp:SLUG/N once that plan is ingested'})`);
      }
    }
    for (const r of new Set(local)) {
      if (r === t.id) continue;
      if (!ids.has(r)) { warnings.push(`task ${t.id}: ${from(r)} names Task ${oneLine(r, LIMITS.idChars)}, which is not in this plan (no edge)`); continue; }
      if ((order.get(r) as number) > i) later.push({ c: t.id, p: r, why: from(r) }); // ids.has(r) was tested
      else addEdge(t.id, r, { kind: 'refs', v: `Task ${r}` });
    }
    for (const s of consumedSymbols(t.consumes)) {
      const from = (producers.get(s) || []).filter((p) => p !== t.id && (order.get(p) as number) < i); // producers are task ids
      if (from.length === 1) addEdge(t.id, from[0] as string, { kind: 'names', v: s }); // length checked on this line
      else if (from.length > 1) warnings.push(`task ${t.id}: ${oneLine(s, 40)} is produced by ${from.length} earlier tasks (no edge)`);
    }
  }
  // the solver schedules by points and blockers: a title that names a wait (`72-hour soak`, `60-day stabilisation`) with no `**Lag:**` would be squeezed into the sprints of its neighbours
  for (const t of plan.tasks) if (!t.lag && /\b\d{1,4}[- ]?(?:hour|day|week|month)s?\b/i.test(t.title)) warnings.push(`task ${t.id}: its title names a duration and it has no **Lag:** (whole sprints after what it consumes); the schedule does not wait for it`);
  const lagOf = new Map(plan.tasks.flatMap((t) => (t.lag ? [[t.id, t.lag] as const] : [])));
  const newEdges = [...pairs.values()].map((e): Edge => ({ consumer: keyOf(e.c), producer: keyOf(e.p), ...(lagOf.has(e.c) ? { lag: lagOf.get(e.c) as number } : {}), kind: EDGE_KIND, note: oneLine((e.names.size ? [...e.names] : [...e.refs]).sort(lt).join(', '), LIMITS.note) }));
  const keys = new Set(tickets.map((t) => t.key));
  // Extends: a task builds on a task of another plan or on a tracker key. A key resolves through a stored node, else the xref table (a
  // tracked_by xref names the plan task that tracks it); otherwise it is UNRESOLVED, a warning with no edge.
  const known = new Set([...ex.tickets.map((t) => String(t.key)), ...keys]);
  const viaXref = new Map<string, string>(); for (const x of ex.xrefs) if (jiraXref(x)) viaXref.set(String(x.xid), String(x.id));
  for (const t of plan.tasks) if (t.ticket) viaXref.set(t.ticket, keyOf(t.id));
  const crossEdges: Edge[] = [];
  for (const t of plan.tasks) for (const ref of t.extends ?? []) {
    const to = known.has(ref) ? ref : viaXref.get(ref);
    if (to === undefined || !known.has(to)) { warnings.push(`task ${t.id}: UNRESOLVED Extends ${oneLine(ref, 80)} (no such task or ticket; no edge)`); continue; }
    if (to === keyOf(t.id)) continue;
    if (!crossEdges.some((e) => e.consumer === keyOf(t.id) && e.producer === to)) crossEdges.push({ consumer: keyOf(t.id), producer: to, kind: EDGE_KIND, note: 'Extends', ...(t.lag ? { lag: t.lag } : {}) });
  }
  const replaced = replacedEdges(ex.edges), live = (e: Edge): boolean => !replaced.has(`${e.consumer}>${e.producer}`); // a split task's edge was replaced by edges between its parts (record split): the document still names the whole task
  const written = [...newEdges.filter(live), ...crossEdges.filter((c) => live(c) && !newEdges.some((n) => n.consumer === c.consumer && n.producer === c.producer))];
  const restated = new Set(written.map((e) => `${e.consumer}>${e.producer}`)); // a pair the plan states replaces the link of another kind: one pair, one row
  // the task's own Lag holds for every link into it, whoever recorded it; a lag the document no longer states goes with it
  const inPlan = new Set(plan.tasks.map((t) => keyOf(t.id)));
  const relag = (e: Edge): Edge => {
    if (!inPlan.has(e.consumer)) return e;
    const lag = lagOf.get(e.consumer.slice(epic.length + 1)), was = (prevTickets.get(e.consumer) as { lag?: unknown } | undefined)?.lag;
    if (lag) return { ...e, lag };
    if (was === undefined || e.lag !== was) return e;
    const { lag: _gone, ...rest } = e;
    return rest as Edge;
  };
  const kept = ex.edges.filter((e) => !(owned(e.consumer) && e.kind === EDGE_KIND && !tombstoned.has(e.consumer)) && !restated.has(`${e.consumer}>${e.producer}`));
  let edges: Edge[] = [...kept.map(relag), ...written];
  for (const c of crossEdges) {
    const path = edgePath(edges, c.producer, c.consumer);
    if (path) errors.push(`dependency cycle across plans: ${[c.consumer, ...path].map((k) => oneLine(k, 80)).join(' -> ')} (Extends of ${oneLine(c.consumer, 80)} closes it; re-ingest refused)`);
  }
  if (errors.length) throw fail(errors);
  let added = 0;
  for (const x of [...later.map((l) => ({ c: l.c, to: keyOf(l.p), note: `Task ${l.p}`, why: `${l.why} Task ${l.p}` })), ...other.map((o) => ({ c: o.c, to: o.key, note: o.why, why: o.why }))]) {
    const consumer = keyOf(x.c), e: Edge = { consumer, producer: x.to, ...(lagOf.has(x.c) ? { lag: lagOf.get(x.c) as number } : {}), kind: EDGE_KIND, note: oneLine(x.note, LIMITS.note) };
    if (!live(e) || written.some((w) => w.consumer === consumer && w.producer === x.to)) continue;
    if (edgePath(edges, x.to, consumer)) { warnings.push(`task ${x.c}: ${oneLine(x.why, 80)} would make a cycle between ${oneLine(consumer, 80)} and ${oneLine(x.to, 80)} (no edge)`); continue; }
    edges = [...edges.filter((o) => o.consumer !== consumer || o.producer !== x.to), e]; // one pair, one row
    written.push(e); added++;
  }

  // findings: plan kinds are recomputed; ledger kinds are kept (they survive the ledger's deletion) and new ones added
  const f = (key: string, kind: string, text: string): SpFinding => ({ key, kind, text });
  const planFindings = [...plan.globalConstraints.map((c) => f(epic, 'sp_constraint', c)), ...plan.reviewFocus.map((c) => f(epic, 'sp_review_focus', c))];
  const ledgerFindings = ledger ? [
    ...ledger.rulings.map((r) => f(r.task ? keyOf(r.task) : epic, 'sp_ruling', r.text)),
    ...ledger.parked.map((r) => f(r.task ? keyOf(r.task) : epic, 'sp_parked', r.text)),
    ...ledger.deferred.map((r) => f(r.task ? keyOf(r.task) : epic, 'sp_deferred', r.text)),
  ] : [];
  const seenF = new Set<string>(), findings: SpFinding[] = [];
  for (const x of [
    ...ex.findings.filter((x) => !(owned(x.key) && PLAN_KINDS.includes(x.kind)) && !(owned(x.key) && LEDGER_KINDS.includes(x.kind) && !keys.has(x.key))),
    ...planFindings, ...ledgerFindings,
  ]) {
    const id = owned(x.key) ? `${x.key}\u0000${x.kind}\u0000${x.text}` : null; // dedupe only this plan's records (counted as stored)
    if (id && seenF.has(id)) continue;
    if (id) seenF.add(id);
    findings.push(x);
  }

  // refs: files from Files lines (existing fingerprint values kept), one plans entry per task (existing entry object kept)
  const prevRefs = new Map(ex.refs.map((r) => [r.key, r]));
  const mkRef = (key: string, files: string[], planEntry: PlanRef | null, noFiles?: string): RefsRow => {
    const prev: Partial<RefsRow> = prevRefs.get(key) || {};
    const fm: Record<string, unknown> = {}; for (const p of files) fm[p] = prev.files && Object.hasOwn(prev.files, p) ? prev.files[p] : '';
    const others = (prev.plans || []).filter((x) => !(x && normPlan(x.plan) === normPlan(plan.path)));
    const mine = planEntry ? [(prev.plans || []).find((x) => x && normPlan(x.plan) === normPlan(plan.path) && String(x.task) === planEntry.task) || planEntry] : [];
    const row: RefsRow = { ...prev, key, plans: [...others, ...mine], files: fm };
    if (noFiles !== undefined && files.length === 0) row.nofiles = noFiles; else delete row.nofiles; // the plan text is the one source of the marker
    return row;
  };
  const newRefs = [mkRef(epic, plan.header.spec ? [plan.header.spec] : [], null), ...plan.tasks.map((t) => mkRef(keyOf(t.id), t.files, { plan: plan.path, task: t.id }, t.noFiles))];
  const refs = [...ex.refs.filter((r) => !owned(r.key) || tombstoned.has(String(r.key))), ...newRefs]; // a tombstone outlives every re-read

  // schedule: existing rows are never changed, except a task's own Assignee under --reassign. New rows: --owner with a sprint (as before), and a
  // task `Assignee` when a sprint is known (task Sprint, plan Sprint, --sprint); an Assignee without a sprint is UNPLACED_ASSIGNEE and no row.
  const schedule: ScheduleRow[] = [...ex.schedule];
  const scheduled = new Set(ex.schedule.filter((r) => (r.version ?? 'current') === 'current').map((r) => r.key));
  const problems: SpProblem[] = [];
  let seeded = 0, seededPoints = 0, seededWithPoints = 0, moved = 0;
  for (const t of plan.tasks) {
    const key = keyOf(t.id), sp = t.sprint ?? plan.links?.sprint ?? sprint ?? null;
    if (t.assignee) {
      const at = schedule.findIndex((r) => (r.version ?? 'current') === 'current' && r.key === key);
      if (at >= 0) {
        const row = schedule[at] as ScheduleRow;
        if (String(row.owner ?? '').toLowerCase() !== t.assignee.toLowerCase()) {
          if (!reassign) errors.push(`${key}: the plan names ${oneLine(t.assignee, 80)} but the schedule has ${oneLine(String(row.owner ?? ''), 80)} (re-ingest refused; pass --reassign to move it)`);
          else schedule[at] = { ...row, owner: t.assignee };
        }
        // --reassign: the plan text also wins on the sprint, when the task or the plan header names one (a --sprint default never moves a placed task)
        const named = t.sprint ?? plan.links?.sprint;
        if (reassign && named != null && Number((schedule[at] as ScheduleRow).sprint) !== named) { schedule[at] = { ...(schedule[at] as ScheduleRow), sprint: named }; moved++; }
      } else if (sp == null) problems.push({ code: 'UNPLACED_ASSIGNEE', key, detail: `${oneLine(t.assignee, 80)} has no sprint (give the task or the plan a **Sprint:**, or pass --sprint)` });
      else { schedule.push({ version: 'current', key, owner: t.assignee, sprint: sp }); seeded++; if (t.points != null) { seededPoints += t.points; seededWithPoints++; } }
    } else if (owner && sprint != null && !scheduled.has(key)) {
      schedule.push({ version: 'current', key, owner, sprint: t.sprint ?? plan.links?.sprint ?? sprint }); seeded++;
      if (t.points != null) { seededPoints += t.points; seededWithPoints++; }
    }
  }
  if (errors.length) throw fail(errors);

  // links and xrefs: tracked_by xref per Ticket (one to one), touches per Repo (conf 1, why plan), satisfies per Requirement, touches per Files line
  // (as `repo link --auto`: conf 0.7, why files). Plan-level fields attach to the epic. No node is created for a Jira key or a requirement.
  const planLink = (r: GraphRow): boolean => r.rel !== undefined && owned(r.from) && (r.attrs as { why?: unknown } | undefined)?.why === 'plan';
  const links: GraphRow[] = ex.links.filter((l) => !(planLink(l) && (l.rel === 'touches' || l.rel === 'satisfies')));
  const xrefs: GraphRow[] = [...ex.xrefs];
  const hasLink = (from: string, rel: string, to: string): boolean => links.some((l) => l.from === from && l.rel === rel && l.to === to);
  const addLink = (from: string, rel: string, to: string, to_type: string, attrs: Record<string, unknown>): void => { if (!hasLink(from, rel, to)) links.push({ from, from_type: 'ticket', rel, to, to_type, attrs }); };
  const jiraX = (x: GraphRow): boolean => x.type === 'ticket' && String(x.sys).split(':')[0] === 'jira';
  const subjects: Array<{ key: string; ticket: string | null; repo: string | null; requirements: readonly string[] }> = [
    { key: epic, ticket: plan.links?.ticket ?? null, repo: plan.links?.repo ?? null, requirements: plan.links?.requirements ?? [] },
    ...plan.tasks.map((t) => ({ key: keyOf(t.id), ticket: t.ticket ?? null, repo: t.repo ?? null, requirements: t.requirements ?? [] })),
  ];
  for (const x of subjects) {
    if (x.ticket) {
      const mine = xrefs.find((r) => jiraX(r) && r.id === x.key), other = xrefs.find((r) => jiraX(r) && r.xid === x.ticket && r.id !== x.key);
      // a tracked_by xref is kept when the plan line changes or goes (no data loss): the message says how to change it
      if (other) problems.push({ code: 'XREF_DUPLICATE', key: x.key, detail: `${x.ticket} is already tracked by ${oneLine(String(other.id), 120)} (one Jira ticket is one work item; no xref written: remove the tracked_by xref of ${oneLine(String(other.id), 120)} in the plan store to change it)` });
      else if (mine && mine.xid !== x.ticket) problems.push({ code: 'XREF_DUPLICATE', key: x.key, detail: `already tracks ${oneLine(String(mine.xid), 60)}, not ${x.ticket} (one work item is one Jira ticket; no xref written: remove the tracked_by xref of ${oneLine(x.key, 120)} in the plan store to change it)` });
      else if (!mine) xrefs.push({ type: 'ticket', id: x.key, sys: 'jira', xid: x.ticket });
    }
    if (x.repo) addLink(x.key, 'touches', x.repo, 'repo', { conf: 1, why: 'plan' });
    if (x.requirements.length && !satisfies) warnings.push(`${x.key}: Requirements not linked (this format has no satisfies relation yet)`);
    else for (const r of x.requirements) addLink(x.key, 'satisfies', r, 'requirement', { why: 'plan' });
  }
  const repoIds = (ex.repos ?? []).map((r) => ({ id: String(r.id), paths: Array.isArray(r.paths) ? (r.paths as Array<{ glob: string; sub: string }>) : [] })).filter((r) => r.paths.length);
  if (repoIds.length) for (const t of plan.tasks) {
    if (!t.files.length) continue;
    const hit = new Set<string>();
    for (const h of touchesFor({ repos: repoIds, paths: t.files }).touches) if (h.possible !== true && h.sub !== undefined) hit.add(h.repo);
    for (const to of [...hit].sort(lt)) addLink(keyOf(t.id), 'touches', to, 'repo', { conf: 0.7, why: 'files' });
  }
  const orphanSchedule = [...scheduled].filter((k) => owned(k) && !keys.has(k)).length;

  const prevOwned = ex.tickets.filter((t) => owned(t.key)).map((t) => t.key);
  const out: IngestResult = {
    tickets: [...ex.tickets.filter((t) => !owned(t.key)), ...tickets],
    edges, findings, refs, schedule, links, xrefs,
    report: {
      key: epic, format: plan.format, tasks: plan.tasks.length, edges: newEdges.length + added,
      findings: findings.filter((x) => owned(x.key) && (PLAN_KINDS.includes(x.kind) || LEDGER_KINDS.includes(x.kind))).length,
      statuses: ledger ? plan.tasks.filter((t) => status.has(t.id)).length : 0, ledger: !!ledger,
      kept: ledger ? 0 : tickets.filter((t) => t.key !== epic && t.impl_status !== undefined).length, // previous impl_status left in place
      unclassified: ledger?.unclassified || 0, firstUnclassified: ledger?.firstUnclassified || 0,
      removed: prevOwned.filter((k) => !keys.has(k)).length, moved, seeded, seededPoints, seededWithPoints, orphanSchedule,
      links: links.filter((l) => owned(l.from)).length, xrefs: xrefs.filter((x) => owned(x.id)).length, problems,
      warnings: [...warnings, ...(ledger?.warnings || [])], planWarnings: warnings, ledgerWarnings: ledger?.warnings || [],
    },
  };
  return out;
}

/** The key slug `parsePlan` gives a plan file of that path. @throws SpIngestError when the file name cannot be a key. */
export function planSlugOf(planPath: string): string {
  const full = path.posix.basename(String(planPath).replace(/\\/g, '/')).replace(/\.md$/i, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(full) || full.includes('..')) throw fail(`plan file name cannot be used as a key: ${oneLine(full, 60)}`);
  return planSlug(full);
}
const titleKey = (s: unknown): string => String(s ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
/** The stored plan epic whose tasks the new plan probably renames (the rule of Task 13): at least 3 tasks, the new epic not stored, 80 percent of the task titles found among the old epic's, and the old plan file gone. */
export function findRenamedPlan(plan: { slug: string; tasks: ReadonlyArray<{ title: string }> }, tickets: ReadonlyArray<Record<string, unknown>>, oldPlanGone: (epic: string) => boolean): { epic: string; matched: number; total: number } | null {
  const total = plan.tasks.length, mine = `sp:${plan.slug}`;
  if (total < 3 || tickets.some((t) => t.key === mine)) return null;
  const byEpic = new Map<string, Set<string>>();
  for (const t of tickets) { const k = String(t.key), i = k.indexOf('/'); if (!k.startsWith('sp:') || i < 0) continue; const e = k.slice(0, i); const s = byEpic.get(e) ?? new Set<string>(); s.add(titleKey(t.summary)); byEpic.set(e, s); }
  let best: { epic: string; matched: number; total: number } | null = null;
  for (const [epic, titles] of [...byEpic].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (epic === mine || !oldPlanGone(epic)) continue;
    const matched = plan.tasks.filter((t) => titles.has(titleKey(t.title))).length;
    if (matched * 5 >= total * 4 && (!best || matched > best.matched)) best = { epic, matched, total };
  }
  return best;
}

// ---------- ledger layouts by release ----------
// Verified against the release sources of the superpowers repository (scripts/sdd-workspace, executing-plans/scripts/task-done and the
// SDD skill text at each tag, read with `git show <tag>:<path>`): exact versions only; anything else is reported as not verified.
export const SP_LAYOUTS = Object.freeze([
  { versions: ['6.1.1'], layout: 'flat', where: '.superpowers/sdd/progress.md' },
  { versions: ['6.2.0', '6.3.0'], layout: 'per-plan', where: '.superpowers/sdd/PLAN/progress.md, deleted after the final review' },
  { versions: ['6.4.1', '6.4.2', '7.0.0', '7.0.1', '7.0.2'], layout: 'per-plan', where: '.superpowers/sdd/PLAN*/progress.md beside a plan-path marker, deleted after the final review' },
]);
const READS = 'plangraph reads the 6.1.1 to 7.0.2 layouts';
/** One printed line, sanitized. */
export function ledgerLayoutOf(version: unknown): { verified: boolean; layout: string | null; line: string } {
  const v = typeof version === 'string' ? oneLine(version, 64) : '';
  const hit = SP_LAYOUTS.find((x) => x.versions.includes(v));
  if (hit) return { verified: true, layout: hit.layout, line: `superpowers ${v} keeps it at ${hit.where} (verified; ${READS})` };
  return { verified: false, layout: null, line: `superpowers ${v ? `${v} layout` : 'version unknown, layout'} not verified (${READS}; ingest plan looks for each of them)` };
}

// ---------- files (read-only) ----------
// Reads a superpowers file: must resolve inside `root` (realpath), must be a regular file, read through readCapped with the fs object handed.
export function readSpFile(file: string, { max, fsImpl = fs }: { max?: number; fsImpl?: typeof fs } = {}): string {
  try { return readCapped(file, max as number, { fsImpl }); } // unchecked: undefined when a caller omits max, and the read is then not capped (pre-existing); every caller passes it
  catch (e) {
    if ((e as { code?: unknown }).code === 'TOO_LARGE') throw fail(`${oneLine(path.basename(file), 80)}: file too large (limit ${max} bytes)`); // unchecked: a thrown null would throw here (pre-existing)
    if ((e as { code?: unknown }).code === 'NOT_A_FILE') throw fail(`${oneLine(path.basename(file), 80)}: not a regular file`); // unchecked: a thrown null would throw here (pre-existing)
    if ((e as { code?: unknown }).code === 'ENOENT') throw fail(`${oneLine(path.basename(file), 80)}: no such file`); // unchecked: a thrown null would throw here (pre-existing)
    throw e;
  }
}
const isFile = (fsImpl: typeof fs, p: string): boolean => { try { return fsImpl.lstatSync(p).isFile(); } catch { return false; } };
const isDir = (fsImpl: typeof fs, p: string): boolean => { try { return fsImpl.lstatSync(p).isDirectory(); } catch { return false; } };

// findLedgers(root, { planSlug, planPath, worktrees, fsImpl, warnings }) -> [{ path, layout: 'per-plan'|'flat', root }], per-plan first,
// then by root order. Looks in `root` and in each worktree root given (the caller lists them with `git worktree list --porcelain`;
// this module never runs git). 6.4.1 to 7.0.2: .superpowers/sdd/<plan-basename>*/progress.md next to a `plan-path` marker naming the plan;
// 6.2.0 and 6.3.0: .superpowers/sdd/<plan-basename>/progress.md without a marker, used only when its identity line names the plan.
// 6.1.1 layout: .superpowers/sdd/progress.md, skipped when its identity line names another plan. A flat ledger WITHOUT an identity line
// is used only when its first line names the plan (path or file name); otherwise it is skipped and a warning is pushed onto `warnings`
// (the user can still pass it with --ledger FILE). Symlinked entries are never followed.
export function findLedgers(root: string, { planSlug, planPath, worktrees = [], fsImpl = fs, warnings = [] }: { planSlug?: string; planPath?: string; worktrees?: string[]; fsImpl?: typeof fs; warnings?: string[] } = {}): FoundLedger[] {
  const out: FoundLedger[] = [];
  for (const wroot of [...new Set([root, ...worktrees].filter(Boolean))]) {
    const sdd = path.join(wroot, '.superpowers', 'sdd');
    if (!isDir(fsImpl, sdd)) continue;
    let names: string[] = []; try { names = fsImpl.readdirSync(sdd).map(String).sort(); } catch { names = []; }
    for (const n of names) {
      if (!(n === planSlug || n.startsWith(planSlug + '-'))) continue;
      const dir = path.join(sdd, n), marker = path.join(dir, 'plan-path'), prog = path.join(dir, 'progress.md');
      if (!isDir(fsImpl, dir) || !isFile(fsImpl, prog)) continue;
      if (!isFile(fsImpl, marker)) {
        // 6.2.0 and 6.3.0: `.superpowers/sdd/<plan-basename>/` with no marker; the ledger's identity line is the only owner record
        if (n !== planSlug) continue;
        let text: string; try { text = readCapped(prog, LIMITS.ledgerBytes, { fsImpl }); } catch { continue; }
        const id = ledgerIdentity(text);
        if (!id) { warnings.push(`found ${path.relative(root, prog).split(path.sep).join('/')} without a plan identity: pass --ledger FILE to use it`); continue; }
        if (planPath ? !ledgerNamesPlan(id, planPath) : path.posix.basename(normPlan(id)) !== planSlug + '.md') continue;
        out.push({ path: prog, layout: 'per-plan', root: wroot });
        continue;
      }
      let named: string; try { named = readCapped(marker, 4096, { fsImpl }).trim(); } catch { continue; }
      if (planPath ? !ledgerNamesPlan(named, planPath) : path.posix.basename(normPlan(named)) !== planSlug + '.md') continue;
      out.push({ path: prog, layout: 'per-plan', root: wroot });
    }
    const flat = path.join(sdd, 'progress.md');
    if (isFile(fsImpl, flat)) {
      let text: string; try { text = readCapped(flat, LIMITS.ledgerBytes, { fsImpl }); } catch { continue; }
      const id = ledgerIdentity(text);
      if (id && !(planPath ? ledgerNamesPlan(id, planPath) : path.posix.basename(normPlan(id)) === planSlug + '.md')) continue;
      if (!id && !firstLineNamesPlan(text, planPath, planSlug)) {
        warnings.push(`found ${path.relative(root, flat).split(path.sep).join('/')} without a plan identity: pass --ledger FILE to use it`);
        continue;
      }
      out.push({ path: flat, layout: 'flat', root: wroot });
    }
  }
  return [...out.filter((x) => x.layout === 'per-plan'), ...out.filter((x) => x.layout === 'flat')]; // root first, then worktrees in the order given
}

/** The key slug of a plan file name (the name without `.md`; a long one is shortened). */
export const keySlug = (name: string): string => planSlug(name);
