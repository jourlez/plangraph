// lib/split-plan.ts: split plan tasks inside the text of a superpowers plan document, so that one task is one tracker issue. Pure: text in, text out.
// The first part keeps the task id and its body (new title and points); each later part is a new section `Task <id>.p<n>` placed after the task's section.
import { parsePlan } from './integrations/superpowers.ts';

interface SplitPart { title: string; points: number | null }
export interface SplitSpec { id: string; parts: readonly SplitPart[] }
export interface SplitResult { text: string; /** task id -> the ids of its parts, the task's own first */ ids: Map<string, string[]> }

const HEADING = /^(#{1,6})[ \t]/, FENCE = /^[ \t]*(```|~~~)/, POINTS = /^(\s*(?:[-*]\s+)?\*{0,2}Points:\*{0,2}\s*)(\d+(?:\.\d+)?)\s*$/i, FILES = /^\s*(?:[-*]\s+)?\*{0,2}Files:\*{0,2}/i, ITEM = /^\s*[-*]\s+(?!\[[ xX]\])/;

/** The ids a split gives the parts of task `id`: the task keeps `id`; part n (from 2) is `<id>.p<n>`. */
export const partId = (id: string, n: number): string => (n === 1 ? id : `${id}.p${n}`);

/** The end line (exclusive, 0-based) of the section that starts at line `start`: the next heading of the same or a higher level, outside fences. */
function sectionEnd(lines: readonly string[], start: number, level: number): number {
  let fence = false;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i] as string;
    if (FENCE.test(l)) { fence = !fence; continue; }
    if (fence) continue;
    const h = HEADING.exec(l);
    if (h !== null && (h[1] as string).length <= level) return i;
  }
  return lines.length;
}

/** @throws Error for a task id the document does not hold, a task named twice, or fewer than two parts. */
export function splitPlanText(text: string, name: string, specs: readonly SplitSpec[], opts: { files: 'inherit' | 'none' }): SplitResult {
  const parsed = parsePlan(text, name), byId = new Map(parsed.tasks.map((t) => [t.id, t]));
  const eol = text.includes('\r\n') ? '\r\n' : '\n', lines = text.split(/\r?\n/);
  const seen = new Set<string>(), ids = new Map<string, string[]>();
  const work = specs.map((s) => {
    const t = byId.get(s.id);
    if (t === undefined) throw new Error(`task ${s.id} is not in ${name}`);
    if (seen.has(s.id)) throw new Error(`task ${s.id} is named twice`);
    seen.add(s.id);
    if (s.parts.length < 2) throw new Error(`task ${s.id} needs at least two parts`);
    for (const p of s.parts) if (p.title.trim() === '') throw new Error(`task ${s.id} has a part with no title`);
    return { s, t };
  }).sort((a, b) => b.t.line - a.t.line); // from the bottom up, so the line numbers above stay true
  for (const { s, t } of work) {
    const start = t.line - 1, level = t.level, end = sectionEnd(lines, start, level), body = lines.slice(start, end);
    const first = s.parts[0] as SplitPart, hashes = '#'.repeat(level);
    body[0] = `${hashes} Task ${t.id}: ${t.alias !== null ? `[${t.alias}] ` : ''}${first.title.trim()}`;
    const pi = body.findIndex((l) => POINTS.test(l));
    if (first.points !== null) { if (pi >= 0) body[pi] = (body[pi] as string).replace(POINTS, (_m, pre: string) => `${pre}${first.points}`); else body.splice(1, 0, '', `**Points:** ${first.points}`); }
    let inherit: string[] = [];
    if (opts.files === 'inherit') {
      const fi = body.findIndex((l) => FILES.test(l));
      if (fi >= 0) { inherit = [body[fi] as string]; for (let i = fi + 1; i < body.length && (ITEM.test(body[i] as string) || (body[i] as string).trim() === '' && ITEM.test(body[i + 1] ?? '')); i++) inherit.push(body[i] as string); }
    }
    const made: string[] = [t.id], extra: string[] = [];
    s.parts.slice(1).forEach((p, k) => {
      const id = partId(t.id, k + 2);
      made.push(id);
      extra.push('', `${hashes} Task ${id}: ${p.title.trim()}`, '', ...(p.points !== null ? [`**Points:** ${p.points}`, ''] : []), `Split from Task ${t.id}: one plan task is one tracker issue.`, ...(inherit.length ? ['', ...inherit] : []));
    });
    ids.set(t.id, made);
    let tail = body.length; while (tail > 1 && (body[tail - 1] as string).trim() === '') tail--;
    const blanks = body.slice(tail);
    lines.splice(start, end - start, ...body.slice(0, tail), ...extra, ...(blanks.length ? blanks : ['']));
  }
  return { text: lines.join(eol), ids };
}
