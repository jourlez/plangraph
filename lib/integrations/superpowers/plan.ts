// lib/integrations/superpowers/plan.ts: parsePlan and the plan's key slug. Pure.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { oneLine } from '../../sanitize.ts';
import { checkRepoPath } from '../../gitsafe.ts';
import type { ParsedPlan, PlanHeader, PlanLinks, PlanState, SpTask } from './common.ts';
import { ID, LIMITS, fail, hasDigit, lt } from './common.ts';
import { RX, h1Title, normLine, taskHeading, taskTitle } from './scan.ts';
import { COVERAGE_MAX, expandCoverage } from './coverage.ts';
import { consumesRefs } from './consumes.ts';
import { bareCoverageText, bareLabelRe, coverageLineRe, plainLabelLine } from './labels.ts';
import { coverageWordsOf, labelRefs, specWords } from './spec-labels.ts';
import { parseCoverageTables } from './tables.ts';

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
export const producedSymbols = (texts: string[]): Set<string> => new Set(texts.flatMap((t) => [...t.matchAll(/`([A-Za-z_$][\w$.]*)\s*(?:\(|:|`)/g)].map((m) => m[1] as string))); // group 1 always matches
// Identifiers a task names in its Consumes text: an exact backticked identifier.
export const consumedSymbols = (texts: string[]): Set<string> => new Set(texts.flatMap((t) => [...t.matchAll(/`([A-Za-z_$][\w$.]*)`/g)].map((m) => m[1] as string))); // group 1 always matches

// One optional link field (`**Assignee:**`, ...) of the plan header or a task, checked against its grammar; a bad value is a warning, never stored.
const REQ_ID = /^R-[0-9a-f]{6}(?:[0-9a-f]{2}){0,29}$/;
const JIRA_KEY = /^[A-Z][A-Z0-9_]{0,23}-\d{1,9}$/;
const REPO_ID = /^(?:repo:)?[a-z0-9][a-z0-9._-]{0,59}$/;
export const PERSON_ID = /^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,79}$/u; // letters of any script (Josué, Zoë), digits, space, . _ -
export const SPRINT_NO = /^\d{1,4}$/;
const STATE_KIND: Readonly<Record<string, PlanState['kind']>> = { removed: 'removed', cancelled: 'cancelled', canceled: 'cancelled', backlog: 'parked', parked: 'parked' };
/** A reason without the brackets, code marks, emphasis, quotes and stops around it: `(none)`, `_none_.`. Two scans, no backtracking. */
const unwrap = (s: string): string => { const out = (c: string | undefined): boolean => c !== undefined && '()[]`*_"\'. '.includes(c); let a = 0, b = s.length; while (a < b && out(s[a])) a++; while (b > a && out(s[b - 1])) b--; return s.slice(a, b); };
const MERGED = new RegExp(`^(same work as|merged into|duplicate of|replaced by|moved to)\\s+(?:\`?Task\\s+(${ID})|\`?([^\\s\`,;()]+))`, 'i');
/** The task a mark's reason hands the links to: a reason that starts with `Same work as KEY` (or one of the other four forms) names it as a task of this plan (`Task 1`, or its bare id when it has a letter),
 *  a task of another plan or a tracker key. Read once every task id is known. A form that names nothing usable is a warning: the links of the task stay on it. */
function mergeTarget(t: SpTask, state: PlanState, slug: string, ids: ReadonlyMap<string, unknown>, warnings: string[]): void {
  const m = MERGED.exec(state.reason);
  if (!m) return;
  const own = m[2], tok = (m[3] ?? '').replace(/[.:]+$/, '');
  const into = own !== undefined ? (ids.has(own) ? `sp:${slug}/${own}` : undefined) : ids.has(tok) && /[A-Za-z]/.test(tok) ? `sp:${slug}/${tok}` : SP_REF.test(tok) ? planTaskKey(tok) : JIRA_KEY.test(tok) ? tok : undefined;
  if (into !== undefined && into !== `sp:${slug}/${t.id}`) state.into = into;
  else if (own !== undefined || into !== undefined || !/^(?:replaced|moved)/i.test(m[1] as string)) warnings.push(`task ${t.id}: "${oneLine(m[0], 80)}" names no other task its links can move to (write Task N of this plan, sp:SLUG/ID or a tracker key); they stay on it`); // group 1 is not optional; `Moved to next quarter` is prose
}
function setMeta(into: Partial<SpTask> & Partial<PlanLinks>, label: string, raw: string, where: string, warnings: string[]): void {
  const k = label.toLowerCase(), v = raw.trim().replace(/^`(.*)`$/, '$1').trim();
  const bad = () => warnings.push(`${where}: ${label} value not recorded (not a valid ${label.toLowerCase()}: ${oneLine(v, 40)})`);
  if (!v) return;
  if (k === 'assignee') { if (where === 'plan') warnings.push('plan: Assignee on the plan header is ignored (give it on a task)'); else if (PERSON_ID.test(v)) into.assignee = v; else bad(); }
  else if (k === 'sprint') { if (SPRINT_NO.test(v)) into.sprint = +v; else bad(); }
  else if (k === 'due') { const d = new Date(`${v}T00:00:00Z`); if (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v)) (into as Partial<SpTask>).due = v; else bad(); }
  else if (k === 'lag') { if (/^[1-9]\d?$/.test(v)) (into as Partial<SpTask>).lag = +v; else bad(); }
  else if (k === 'ticket') { if (JIRA_KEY.test(v)) into.ticket = v; else bad(); }
  else if (k === 'repo') { if (REPO_ID.test(v)) into.repo = v.startsWith('repo:') ? v : `repo:${v}`; else bad(); }
  else { const ids = v.split(/[\s,]+/).filter(Boolean), good = ids.filter((x) => REQ_ID.test(x)); if (good.length !== ids.length) bad(); into.requirements = [...new Set([...(into.requirements ?? []), ...good])]; }
}

// `**Extends:**` tokens: a task of another plan (`sp:SLUG/ID`) or a tracker key; each token is checked, a bad one is a warning and never stored.
const SP_REF = new RegExp(`^sp:([A-Za-z0-9][A-Za-z0-9._-]{0,200})/(${ID})$`);
/** A task of another plan as its stored key: a slug written in full (the plan's file name) is shortened as the key is (planSlug). */
export const planTaskKey = (ref: string): string => { const m = SP_REF.exec(ref); return m ? `sp:${planSlug(m[1] as string)}/${m[2] as string}` : ref; }; // both groups are not optional
function setExtends(into: SpTask, raw: string, where: string, warnings: string[]): void {
  const toks = raw.split(/[\s,]+/).map((x) => x.trim().replace(/^`(.*)`$/, '$1')).filter(Boolean), good = toks.filter((x) => x.length <= 260 && (SP_REF.test(x) || JIRA_KEY.test(x))).map(planTaskKey);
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
 * Only inside a task body: the plan header's `**Spec:**` line stays the spec path even when `Spec` is a coverage label. */
export function parsePlan(text: unknown, name: unknown, opts: { idPattern?: string; coverageLabels?: string[]; boldLabels?: readonly string[]; plainProbe?: readonly string[]; probeRefs?: ReadonlySet<string> } = {}): ParsedPlan {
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
  let inMeta = false; // between a task's heading and its Files, Interfaces, first step, sub-heading or rule: the only place a mark is read
  let nested = 0; // the level of the nested task heading the line is under, or 0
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
      if (task && level > task.level && id.startsWith(task.id) && id !== task.id) { inMeta = false; nested = level; continue; } // `#### Task 7a` stays inside `### Task 7`
      if (id.length > LIMITS.idChars) throw fail(`${oneLine(base, 80)}: task ${tasks.length + (task ? 2 : 1)} (line ${i + 1}): id longer than ${LIMITS.idChars} characters`);
      closeTask(); section = null; inMeta = true; nested = 0;
      const tm = taskTitle(t.rest);
      task = { id, alias: tm.alias ? oneLine(tm.alias, 20) : null, title: oneLine(tm.title, LIMITS.summary), level, line: i + 1, files: [], consumes: [], produces: [], steps: 0, ticked: 0, refs: [], points: null, coverage: [], enabling: false, slotLines: { assignee: [], sprint: [] } };
      continue;
    }
    const h = RX.heading.exec(l);
    if (h) {
      inMeta = false; if ((h[1] as string).length <= nested) nested = 0;
      if (RX.taskShaped.test(l)) shaped.push(i + 1);
      if (task && (h[1] as string).length <= task.level) closeTask(); // group 1 of RX.heading is not optional
      const s = RX.section.exec(l); section = s ? (/^global/i.test(s[1] as string) ? globalConstraints : reviewFocus) : null; item = null; // group 1 of RX.section is not optional
      continue;
    }
    if (RX.hrule.test(l)) { section = null; item = null; inMeta = false; if (!task) continue; }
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
    if (RX.workStart.test(l) || RX.filesHdr.test(l) || RX.ifaceHdr.test(l)) inMeta = false;
    const st = RX.step.exec(l);
    if (st) { task.steps++; if (st[1] !== ' ') task.ticked++; mode = null; continue; }
    const ex2 = RX.extends.exec(l);
    if (ex2) { mode = null; setExtends(task, ex2[1] as string, where, warnings); continue; }
    const sm = inMeta ? RX.state.exec(l) : null;
    if (sm) { // both groups are not optional, and the label is one of the five STATE_KIND holds
      const label = sm[1] as string, reason = oneLine((sm[2] as string).trim(), 200); mode = null;
      if (RX.noState.test(unwrap(reason))) warnings.push(`${where}: the **${label}:** line (line ${i + 1}) is not a mark: it gives no reason (the task stays in the plan)`);
      else task.state = { kind: STATE_KIND[label.toLowerCase()] as PlanState['kind'], reason };
      continue;
    }
    const shape = RX.stateShaped.exec(l);
    if (shape) warnings.push(`${where}: the **${shape[1] as string}:** line (line ${i + 1}) is not a mark: a mark is a line of its own, not indented and not in a list, before the task's Files, Interfaces and first step`); // group 1 is not optional; the line is read as any other
    const tm2 = RX.meta.exec(l);
    if (tm2) {
      const said = warnings.length, label = (tm2[1] as string).toLowerCase(); mode = null; setMeta(task, tm2[1] as string, tm2[2] as string, where, warnings);
      if ((label === 'assignee' || label === 'sprint') && warnings.length === said) { task.slotLines[label].push(i); if (nested) task.slotLines.nested = true; } // a value that was not recorded is a warning: the line is not the task's slot
      continue;
    }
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
    if (t.state) mergeTarget(t, t.state, slug, seen, warnings);
    t.files = [...new Set(t.files)];
    t.deps = t.consumes.flatMap((c) => consumesRefs(c, seen)).map((d) => (d.kind === 'plan' && planTaskKey(d.ref).startsWith(`sp:${slug}/`) ? { ...d, kind: 'task', ref: d.ref.slice(d.ref.indexOf('/') + 1) } : d)); // `sp:THIS-PLAN/2` is Task 2
    t.refs = [...new Set(t.deps.filter((d) => d.kind === 'task').map((d) => d.ref))];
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

/** The key slug `parsePlan` gives a plan file of that path. @throws SpIngestError when the file name cannot be a key. */
export function planSlugOf(planPath: string): string {
  const full = path.posix.basename(String(planPath).replace(/\\/g, '/')).replace(/\.md$/i, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(full) || full.includes('..')) throw fail(`plan file name cannot be used as a key: ${oneLine(full, 60)}`);
  return planSlug(full);
}
