// lib/plan-slots.ts: the two lines of a plan task that say where it is placed (`**Assignee:** NAME`, `**Sprint:** N`), read and rewritten inside the text of a plan document. Pure.
// The schedule is the placement; these lines are its copy in the document. They are not part of what a task is, so the fingerprint of a task's section leaves them out (lib/stale.ts).
import { parsePlan } from './integrations/superpowers.ts';

export interface Slot { owner: string; sprint: number }
const SLOT = /^(\s*(?:[-*]\s+)?)\*\*(Assignee|Sprint):\*\*\s*(.*)$/i, FENCE = /^ {0,3}(`{3,}|~{3,})/, LABEL = /^\s*(?:[-*]\s+)?\*\*[A-Za-z]/;

/** The indexes of the Assignee and Sprint lines of `lines` that are outside code fences. */
function slotLines(lines: readonly string[]): { assignee: number[]; sprint: number[] } {
  const out = { assignee: [] as number[], sprint: [] as number[] }; let fence: string | null = null;
  lines.forEach((l, i) => {
    const f = FENCE.exec(l);
    if (fence !== null) { if (f && (f[1] as string)[0] === fence[0] && (f[1] as string).length >= fence.length && l.trim() === f[1]) fence = null; return; } // group 1 is not optional
    if (f) { fence = f[1] as string; return; }
    const m = SLOT.exec(l);
    if (m) out[(m[2] as string).toLowerCase() as 'assignee' | 'sprint'].push(i); // group 2 is not optional
  });
  return out;
}

/** The lines of one task (its heading first) with its slot set, or with both lines taken out for `null`. */
function withSlot(section: readonly string[], slot: Slot | null): string[] {
  const at = slotLines(section), drop = new Set<number>(slot === null ? [...at.assignee, ...at.sprint] : [...at.assignee.slice(1), ...at.sprint.slice(1)]); // a repeated line goes
  const a = at.assignee[0], s = at.sprint[0], out: string[] = [];
  const line = (i: number, label: string, value: string): string => `${(SLOT.exec(section[i] as string) as RegExpExecArray)[1] as string}**${label}:** ${value}`; // i is the index of a line SLOT matched; group 1 always matches
  let body = 1; while (body < section.length && (section[body] as string).trim() === '') body++; // the first line of the body (index 0 is the heading)
  section.forEach((l, i) => {
    if (slot !== null && a === undefined && s === undefined && i === body) out.push(`**Assignee:** ${slot.owner}`, `**Sprint:** ${slot.sprint}`, ...(LABEL.test(l) ? [] : [''])); // beside the other labels, or a block of its own
    if (slot !== null && a === undefined && i === s) out.push(`**Assignee:** ${slot.owner}`);
    if (drop.has(i)) return;
    out.push(slot !== null && i === a ? line(i, 'Assignee', slot.owner) : slot !== null && i === s ? line(i, 'Sprint', String(slot.sprint)) : l);
    if (slot !== null && s === undefined && i === a) out.push(`**Sprint:** ${slot.sprint}`);
  });
  if (slot !== null && a === undefined && s === undefined && body >= section.length) out.push('', `**Assignee:** ${slot.owner}`, `**Sprint:** ${slot.sprint}`); // a task with a heading and nothing else
  return out;
}

/** `text` with the Assignee and Sprint lines of the given tasks set (`slots`: task id -> its slot, or null for a task that is not placed: both lines are taken out).
 *  Every other line is kept as it is, in the line endings the document uses. `changed` counts the tasks whose text changed. @throws Error for a task the document does not hold. */
export function setSlots(text: string, name: string, slots: ReadonlyMap<string, Slot | null>): { text: string; changed: number } {
  const tasks = [...parsePlan(text, name).tasks].sort((x, y) => x.line - y.line), eol = text.includes('\r\n') ? '\r\n' : '\n', lines = text.split(/\r?\n/);
  for (const id of slots.keys()) if (!tasks.some((t) => t.id === id)) throw new Error(`task ${id} is not in ${name}`);
  let changed = 0;
  for (let k = tasks.length - 1; k >= 0; k--) { // from the last task up: a section that grows or shrinks never moves one not yet handled
    const t = tasks[k] as (typeof tasks)[number], slot = slots.get(t.id); // k is an index of tasks
    if (slot === undefined) continue;
    const from = t.line - 1, to = k + 1 < tasks.length ? (tasks[k + 1] as (typeof tasks)[number]).line - 1 : lines.length, was = lines.slice(from, to), now = withSlot(was, slot);
    if (now.length !== was.length || now.some((l, i) => l !== was[i])) { lines.splice(from, to - from, ...now); changed++; }
  }
  return { text: lines.join(eol), changed };
}

/** The slot each task's text states: its owner and its sprint, each null when the document has no such line (or a value the plan reader does not accept). */
export function slotsOf(text: string, name: string): Map<string, { owner: string | null; sprint: number | null }> {
  return new Map(parsePlan(text, name).tasks.map((t) => [t.id, { owner: (t as { assignee?: string }).assignee ?? null, sprint: (t as { sprint?: number }).sprint ?? null }]));
}

/** A task's section without its Assignee and Sprint lines: what the section fingerprint is taken over. */
export function withoutSlotLines(section: string): string {
  const lines = section.split('\n'), at = slotLines(lines), drop = new Set([...at.assignee, ...at.sprint]);
  return drop.size ? lines.filter((_, i) => !drop.has(i)).join('\n') : section;
}
