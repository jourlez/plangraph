// lib/plan-slots.ts: the two lines of a plan task that say where it is placed (`**Assignee:** NAME`, `**Sprint:** N`), read and rewritten inside the text of a plan document. Pure.
// The schedule is the placement; these lines are its copy in the document. They are not part of what a task is, so the fingerprint of a task's section leaves them out (lib/stale.ts).
// The document is the user's: which lines are a task's slot is what the plan reader says (SpTask.slotLines), a rewrite adds, changes or removes those lines only (never a blank line, never a
// line ending), and a task whose lines cannot be rewritten without a loss is refused with the reason.
import { PERSON_ID, SPRINT_NO, parsePlan } from './integrations/superpowers.ts';
import type { ParsedPlan, SpTask } from './integrations/superpowers.ts';

export interface Slot { owner: string; sprint: number }
/** `changed`: the tasks whose text changed. `refused`: the tasks left as they are, and why. */
export interface SlotEdit { text: string; changed: number; refused: Array<{ id: string; why: string }> }
const SLOT = /^\s*(?:[-*]\s+)?\*\*(?:Assignee|Sprint):\*\*/i, BULLET = /^\s*(?:[-*]\s+)?/, LABEL = /^\s*(?:[-*]\s+)?\*\*[A-Za-z][\w ]{0,30}:\*\*/;

/** A slot line with another value: its indent, its bullet, its label and the blanks at its end stay. */
function restate(raw: string, value: string): string {
  const label = (SLOT.exec(raw) as RegExpExecArray)[0], rest = raw.slice(label.length), held = rest.trimEnd(); // raw is a line the plan reader took as a slot line
  return `${label}${rest.slice(0, rest.length - rest.trimStart().length) || ' '}${value}${held === '' ? '' : rest.slice(held.length)}`;
}

/** What the text of a task states: the sprint of the plan header counts for a task that names its owner, as `ingest plan` reads it. */
const statedBy = (plan: ParsedPlan, t: SpTask): { owner: string | null; sprint: number | null } => ({ owner: t.assignee ?? null, sprint: t.sprint ?? (t.assignee === undefined ? undefined : plan.links?.sprint) ?? null });

/** Why the slot lines of a task cannot be rewritten, or null. */
function refusal(t: SpTask, lines: readonly string[], slot: Slot | null): string | null {
  const at = t.slotLines;
  if (slot !== null && (!PERSON_ID.test(slot.owner) || slot.owner.trim() !== slot.owner)) return 'its owner is not a name the plan reader accepts';
  if (slot !== null && !SPRINT_NO.test(String(slot.sprint))) return 'its sprint is not a number the plan reader accepts';
  if (at.assignee.length > 1 || at.sprint.length > 1) return 'its Assignee or Sprint line is repeated';
  if (at.nested) return 'its Assignee or Sprint line is under a nested task heading';
  return [...at.assignee, ...at.sprint].some((i) => /<!--|-->/.test(lines[i] as string)) ? 'its Assignee or Sprint line holds a comment' : null; // the indexes are lines of this text
}

/** `text` with the Assignee and Sprint lines of the given tasks set (`slots`: task id -> its slot, or null for a task that is not placed: both lines are taken out).
 *  Every other line is kept byte for byte, its line ending included. @throws Error for a task the document does not hold, and when the new text would not read as asked. */
export function setSlots(text: string, name: string, slots: ReadonlyMap<string, Slot | null>): SlotEdit {
  const plan = parsePlan(text, name), parts = text.split(/(\r?\n)/), lines = parts.filter((_, i) => i % 2 === 0), eols = parts.filter((_, i) => i % 2 === 1); // the last line has no ending
  for (const id of slots.keys()) if (!plan.tasks.some((t) => t.id === id)) throw new Error(`task ${id} is not in ${name}`);
  const edits = new Map<number, string | null>(), above = new Map<number, string[]>(), below = new Map<number, string[]>(), refused: SlotEdit['refused'] = [], want = statedSlots(plan);
  let changed = 0;
  for (const t of plan.tasks) {
    const slot = slots.get(t.id), at = t.slotLines, a = at.assignee[0], s = at.sprint[0];
    if (slot === undefined) continue;
    const sameOwner = slot === null ? a === undefined : t.assignee === slot.owner, sameSprint = slot === null ? s === undefined : (t.sprint ?? plan.links?.sprint) === slot.sprint;
    if (sameOwner && sameSprint) continue;
    const why = refusal(t, lines, slot);
    if (why !== null) { refused.push({ id: t.id, why }); continue; }
    changed++; want.set(t.id, slot ?? { owner: null, sprint: null });
    if (slot === null) { for (const i of [...at.assignee, ...at.sprint]) edits.set(i, null); continue; }
    if (a !== undefined && !sameOwner) edits.set(a, restate(lines[a] as string, slot.owner));
    if (s !== undefined && !sameSprint) edits.set(s, restate(lines[s] as string, String(slot.sprint)));
    const owner = a === undefined ? [`**Assignee:** ${slot.owner}`] : [], sprint = s === undefined && !sameSprint ? [`**Sprint:** ${slot.sprint}`] : [];
    const beside = (i: number, add: string[]): string[] => add.map((l) => (BULLET.exec(lines[i] as string) as RegExpExecArray)[0] + l); // in the same list as the line it goes with; BULLET matches every line
    if (a !== undefined) below.set(a, beside(a, sprint));
    else if (s !== undefined) above.set(s, beside(s, owner));
    else { // neither line: with the other labels when the task starts with them, else right under the heading (no blank line is added: the text without the two lines is the text as it was)
      let body = t.line; while (body < lines.length && (lines[body] as string).trim() === '') body++; // t.line counts from 1: the index of the line under the heading
      if (LABEL.test(lines[body] ?? '')) above.set(body, beside(body, [...owner, ...sprint])); else below.set(t.line - 1, [...owner, ...sprint]);
    }
  }
  if (!changed) return { text, changed, refused };
  const out: Array<{ line: string; eol: string }> = [];
  lines.forEach((l, i) => {
    const eol = eols[i] ?? '', put = (line: string): void => { out.push({ line, eol }); }, now = edits.get(i);
    above.get(i)?.forEach(put); if (now !== null) put(now ?? l); below.get(i)?.forEach(put);
  });
  out.forEach((l, i) => { if (i === out.length - 1) l.eol = ''; else if (l.eol === '') l.eol = out[i - 1]?.eol ?? '\n'; }); // a line put after the last one: the ending moves, the file still ends as it did
  const next = out.map((l) => l.line + l.eol).join(''), got = slotsOf(next, name);
  for (const [id, w] of want) { const g = got.get(id); if (g?.owner !== w.owner || g.sprint !== w.sprint) throw new Error(`the slot lines of task ${id} cannot be rewritten safely in ${name}`); } // such as lines that would land inside a comment
  return { text: next, changed, refused };
}

/** The slot each task of a parsed plan states, by task id. */
export const statedSlots = (plan: ParsedPlan): Map<string, { owner: string | null; sprint: number | null }> => new Map(plan.tasks.map((t) => [t.id, statedBy(plan, t)]));

/** The slot each task's text states: its owner and its sprint, each null when the document has no such line (or a value the plan reader does not accept). */
export function slotsOf(text: string, name: string): Map<string, { owner: string | null; sprint: number | null }> {
  return statedSlots(parsePlan(text, name));
}

/** The indexes of every slot line of a document, or null when it does not parse. The last document is kept: a plan is fingerprinted one task after the other. */
let last: { text: string; at: Set<number> | null } | null = null;
function slotIndexes(text: string): Set<number> | null {
  if (last?.text !== text) { let at: Set<number> | null = null; try { at = new Set(parsePlan(text, 'plan.md').tasks.flatMap((t) => [...t.slotLines.assignee, ...t.slotLines.sprint])); } catch { /* an unclosed fence, a repeated task id, no task */ } last = { text, at }; }
  return last.at;
}

/** A section of a document (`start` to `end`, the whole of it by default) without the Assignee and Sprint lines of its tasks: what the section fingerprint is taken over.
 *  In a document that does not parse the section is read by itself; one that does not parse either is given back whole. */
export function withoutSlotLines(doc: string, start = 0, end: number = doc.length): string {
  const section = doc.slice(start, end);
  if (!/\*\*(?:Assignee|Sprint):\*\*/i.test(section)) return section;
  const whole = slotIndexes(doc), first = whole === null ? 0 : doc.slice(0, start).split('\n').length - 1, at = whole ?? slotIndexes(section);
  return at === null ? section : section.split('\n').filter((_, i) => !at.has(first + i)).join('\n');
}
