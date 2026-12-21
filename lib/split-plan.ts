// lib/split-plan.ts: split plan tasks inside the text of a superpowers plan document, so that one task is one tracker issue. Pure: text in, text out.
// The first part keeps the task id and its body (new title and points); each later part is a new section `Task <id>.p<n>` placed after the task's section.
// When every part names its step range, the steps move to the part that covers them and each part lists the files its own steps name.
import { parsePlan } from './integrations/superpowers.ts';

interface SplitPart { title: string; points: number | null; /** the steps of the task this part covers, from to (inclusive): the part then carries those steps and the files they name */ steps?: readonly [number, number] }
export interface SplitSpec { id: string; parts: readonly SplitPart[] }
export interface SplitResult { text: string; /** task id -> the ids of its parts, the task's own first */ ids: Map<string, string[]> }

const STEP = /^\s*(?:[-*]\s+(?:\[[ xX]\]\s+)?)?\*\*Step\s+(\d+)[a-z]?\b/i, PATHLIKE = /^[\w@.\-/[\]()]+\/[\w@.\-/[\]()]*\.[A-Za-z0-9]{1,8}$/;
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


/** Distribute the body of a task over its parts by step range. Returns the lines before the first step (the head, kept by the first part) and each part's own steps, in spec order. @throws Error when the ranges do not fit the steps the task has. */
function distribute(id: string, body: readonly string[], parts: readonly SplitPart[]): { head: string[]; parts: string[][] } {
  const marks: Array<{ at: number; n: number }> = [];
  let fence = false;
  body.forEach((l, i) => { if (FENCE.test(l)) { fence = !fence; return; } const m = fence ? null : STEP.exec(l); if (m !== null) marks.push({ at: i, n: Number(m[1]) }); });
  if (marks.length === 0) throw new Error(`task ${id} has no steps to distribute`);
  const ranged = parts.map((p, k) => ({ k, a: (p.steps as readonly [number, number])[0], b: (p.steps as readonly [number, number])[1] }));
  const top = Math.max(...marks.map((m) => m.n));
  ranged.forEach(({ k, a, b }) => {
    if (!(a <= b)) throw new Error(`task ${id}: part ${k + 1} has the step range ${a}-${b}`);
    for (const q of ranged.slice(k + 1)) if (a <= q.b && q.a <= b) throw new Error(`task ${id}: the step ranges ${a}-${b} and ${q.a}-${q.b} overlap`);
    // a range that starts above the last step the document has: the tracker counted steps of an earlier text; the part then carries no step. Inside the document's span a range with no step is an error.
    if (a <= top && !marks.some((m) => m.n >= a && m.n <= b)) throw new Error(`task ${id}: part ${k + 1} covers steps ${a}-${b}, which the task does not have`);
  });
  // a step in a range goes to that part; a step outside every range (step 0, a gap, steps after the last range) goes to the part whose range ends nearest before it, else to the first range
  const sorted = [...ranged].sort((x, y) => x.a - y.a);
  const owner = (n: number): number => {
    const hit = ranged.find((r) => n >= r.a && n <= r.b);
    if (hit !== undefined) return hit.k;
    const before = sorted.filter((r) => r.b < n).pop();
    return (before ?? (sorted[0] as { k: number })).k;
  };
  const out: string[][] = parts.map(() => []);
  const head = body.slice(1, (marks[0] as { at: number }).at);
  marks.forEach((m, i) => { const end = i + 1 < marks.length ? (marks[i + 1] as { at: number }).at : body.length; (out[owner(m.n)] as string[]).push(...body.slice(m.at, end)); });
  for (const o of out) while (o.length && (o[o.length - 1] as string).trim() === '') o.pop();
  return { head, parts: out };
}

/** The path-like names in backticks in some lines, in order, without repeats. */
function pathsIn(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const l of lines) for (const m of l.matchAll(/`([^`\s]+)`/g)) { const t = (m[1] as string).replace(/:\d+(?:-\d+)?$/, ''); if (PATHLIKE.test(t) && !t.startsWith('http') && !out.includes(t)) out.push(t); }
  return out;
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
    const dist = s.parts.every((p) => p.steps !== undefined) ? distribute(t.id, body, s.parts) : null;
    const filesBlock = (paths: readonly string[]): string[] => ['**Files:**', ...paths.map((q) => `- Create / Modify: \`${q}\``)];
    if (dist !== null) { // the steps move to the part that covers them; each part lists the files its own steps name (else the task's list)
      const fi0 = body.findIndex((l) => FILES.test(l)), orig: string[] = [];
      if (fi0 >= 0) { orig.push(body[fi0] as string); for (let i = fi0 + 1; i < body.length && (ITEM.test(body[i] as string) || (body[i] as string).trim() === '' && ITEM.test(body[i + 1] ?? '')); i++) orig.push(body[i] as string); }
      const head = [body[0] as string, ...dist.head];
      const hp = head.findIndex((l) => POINTS.test(l));
      if (first.points !== null) { if (hp >= 0) head[hp] = (head[hp] as string).replace(POINTS, (_m, pre: string) => `${pre}${first.points}`); else head.splice(1, 0, '', `**Points:** ${first.points}`); }
      const mine0 = pathsIn(dist.parts[0] as string[]), hf = head.findIndex((l) => FILES.test(l));
      if (hf < 0 && mine0.length) head.push('', ...filesBlock(mine0));
      else if (hf >= 0 && mine0.length) { let e = hf + 1; while (e < head.length && (ITEM.test(head[e] as string) || (head[e] as string).trim() === '' && ITEM.test(head[e + 1] ?? ''))) e++; head.splice(hf, e - hf, ...filesBlock(mine0)); }
      const made2: string[] = [t.id], extra2: string[] = [];
      s.parts.slice(1).forEach((p, k) => {
        const id = partId(t.id, k + 2), steps = dist.parts[k + 1] as string[], mine = pathsIn(steps);
        made2.push(id);
        extra2.push('', `${hashes} Task ${id}: ${p.title.trim()}`, '', ...(p.points !== null ? [`**Points:** ${p.points}`, ''] : []), `Split from Task ${t.id}: one plan task is one tracker issue.`, '', ...(mine.length ? filesBlock(mine) : orig.length && opts.files === 'inherit' ? orig : ['**Files:** none (the steps of this part name no file).']), '', ...steps);
      });
      ids.set(t.id, made2);
      lines.splice(start, end - start, ...head, '', ...(dist.parts[0] as string[]), ...extra2, '');
      continue;
    }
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
