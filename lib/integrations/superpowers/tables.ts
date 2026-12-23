// lib/integrations/superpowers/tables.ts: coverage tables outside the tasks. Pure.
import type { TableCoverage } from './common.ts';
import { hasDigit } from './common.ts';
import { taskHeading } from './scan.ts';
import { expandCoverage } from './coverage.ts';
import { foldWord } from './spec-labels.ts';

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
