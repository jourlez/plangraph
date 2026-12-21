// lib/retitle-plan.ts: give plan tasks new titles inside the text of a superpowers plan document (the heading line only; the body is never touched). Pure.
import { parsePlan } from './integrations/superpowers.ts';

/** `titles`: task id -> new title. @throws Error for an id the document does not hold or a title that is empty, holds a line break or is over 200 characters. */
export function retitlePlanText(text: string, name: string, titles: ReadonlyMap<string, string>): { text: string; changed: number } {
  const tasks = new Map(parsePlan(text, name).tasks.map((t) => [t.id, t]));
  const eol = text.includes('\r\n') ? '\r\n' : '\n', lines = text.split(/\r?\n/);
  let changed = 0;
  for (const [id, title] of titles) {
    const t = tasks.get(id);
    if (t === undefined) throw new Error(`task ${id} is not in ${name}`);
    const clean = title.trim();
    if (clean === '' || clean.length > 200 || /[\r\n]/.test(clean)) throw new Error(`task ${id}: the title must be one line of 1 to 200 characters`);
    const line = `${'#'.repeat(t.level)} Task ${t.id}: ${t.alias !== null ? `[${t.alias}] ` : ''}${clean}`;
    if (lines[t.line - 1] !== line) { lines[t.line - 1] = line; changed++; }
  }
  return { text: lines.join(eol), changed };
}
