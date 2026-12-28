// lib/integrations/superpowers/scan.ts: linear-time line scanning, and the line regexes of a plan.

// ---------- linear-time line scanning ----------
// Every line of a plan or ledger can be megabytes long and is written by someone else, so the parses that used backtracking regexes
// with nested or adjacent quantifiers (H1, Task headings and titles, ledger task lines, identity lines, parked lines) are plain
// left-to-right scans here. The remaining regexes are anchored with no ambiguous adjacent quantifiers; lines are normalized first
// (lone CR, U+2028 and U+2029 become spaces) so `.` matches every character of a line and no `.*$` can fail and backtrack.
const WS1 = /^\s$/;
export const isWs = (c: string | undefined): boolean => c === ' ' || c === '\t' || (c !== undefined && c !== '' && WS1.test(c));
export const isAlnum = (c: string | undefined): boolean => c !== undefined && ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'));
export const isWord = (c: string | undefined): boolean => isAlnum(c) || c === '_';
export const isDash = (c: string | undefined): boolean => c === '-' || c === '—';
export const normLine = (l: string): string => l.replace(/[\r\u2028\u2029]/g, ' ');
// ASCII case-insensitive comparison of s at i with a lowercase word (no toLowerCase: it can change string length and shift indexes).
export const eqCI = (s: string, i: number, w: string): boolean => { if (i < 0 || i + w.length > s.length) return false; for (let k = 0; k < w.length; k++) { const c = s.charCodeAt(i + k), d = w.charCodeAt(k); if (c !== d && !(d >= 97 && d <= 122 && c === d - 32)) return false; } return true; };
export const wordAt = (s: string, i: number, w: string): boolean => eqCI(s, i, w) && !isWord(s[i - 1]) && !isWord(s[i + w.length]);
// End of a task id starting at i (`[A-Za-z0-9]+([.-][A-Za-z0-9]+)*`, longest match: runs joined by single '.' or '-', never ending on one), or i when there is none.
export function scanId(s: string, i: number): number {
  let j = i; while (isAlnum(s[j])) j++;
  if (j === i) return i;
  while ((s[j] === '.' || s[j] === '-') && isAlnum(s[j + 1])) { j++; while (isAlnum(s[j])) j++; }
  return j;
}
export const skipWs = (s: string, i: number): number => { while (isWs(s[i])) i++; return i; };

// `# Title` -> the title (trailing # and spaces stripped, a trailing " Implementation Plan" dropped), or null when not an H1.
export function h1Title(l: string): string | null {
  if (l[0] !== '#' || l.length < 3 || !isWs(l[1])) return null;
  let t = l.slice(1).trim(), e = t.length;
  while (e > 0 && (t[e - 1] === '#' || isWs(t[e - 1]))) e--;
  t = t.slice(0, e);
  const SUF = 'implementation plan';
  if (t.length > SUF.length && eqCI(t, t.length - SUF.length, SUF) && isWs(t[t.length - SUF.length - 1])) t = t.slice(0, -SUF.length).trimEnd();
  return t;
}
// `## Task <id>[: title]` (levels 2 to 4, spaces or tabs) -> { level, id, rest } or null.
export function taskHeading(l: string): { level: number; id: string; rest: string } | null {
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
export function taskTitle(rest: string): { alias: string | null; title: string } {
  let t = rest.trim(), alias: string | null = null;
  if (t[0] === ':') t = t.slice(1).trimStart();
  if (t[0] === '[') {
    const close = t.indexOf(']', 1);
    if (close > 1 && close <= 21) { alias = t.slice(1, close); t = t.slice(close + 1).trimStart(); if (t[0] === ':') t = t.slice(1).trimStart(); }
  }
  return { alias, title: t };
}

// ---------- plan ----------
export const RX = {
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
  state: /^\*\*(Removed|Cancelled|Canceled|Backlog|Parked):\*\*\s*(.*)$/i, // a task the plan text takes out of the plan, its reason after the label: read only in the task's metadata (parsePlan)
  stateShaped: /^\s*(?:(?:[-*+>]|\d+[.)])\s+)?\*\*(Removed|Cancelled|Canceled|Backlog|Parked):\*\*/i, // the same label anywhere else (indented, in a list, in a step): a warning, never a mark
  noState: /^(?:(?:none|nothing|no|n\/a|not applicable|tbd)(?: yet)?(?:\s*[-.,;:(–—].*)?|[-–—.]*)$/i, // `**Removed:** none`: nothing was removed (`No longer needed` is a reason); tested on the reason without the marks of unwrap
  workStart: /^\s*(?:[-*+]\s+)?(?:\[[ xX]\]\s|(?:\*\*)?Step\s+\d)/, // the first step or checkbox of a task: its metadata ends here
  label: /^\*\*[A-Za-z][\w ]{0,30}:\*\*/,
  taskShaped: /^#{2,4}\s+\S+\s+[A-Za-z]?\d/,
};
