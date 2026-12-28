// lib/integrations/superpowers/consumes.ts: the references a `Consumes:` text names. Pure.
// The text is cut into parts at `,` and `;` (outside brackets and code spans). In each part, a reference is read from the text outside brackets; the text in brackets after it is its reason. A part
// that says there is no dependency (`independent of Task 4`) names nothing. Three forms: a task of the same plan (`Task 4`, `Tasks 4 to 6`, or its bare id when it has a letter and a digit),
// a task of another plan (`sp:SLUG/ID`, with the slug as written or shortened), and a key-shaped token (`ABC-12`); the loader decides which key-shaped tokens are tracker keys.
import { ID, hasDigit } from './common.ts';
import { bareTaskIds } from './coverage.ts';

export interface ConsumesRef { kind: 'task' | 'plan' | 'key'; ref: string; why: string }
const NEGATED = /\b(?:independent of|not (?:needed|required|blocked) by|(?:does|do) not (?:need|consume|depend on|wait for)|no dependency on|unrelated to)\b/i;
const RANGE = /\bTasks?\s+(\d{1,4})\s*(?:to|through|-|–|—)\s*(\d{1,4})\b/g, RANGE_MAX = 50;
const TASK = new RegExp(`\\bTasks?\\s+(${ID})\\b`, 'g');
const PLAN = new RegExp(`(?<![\\w./-])sp:([A-Za-z0-9][A-Za-z0-9._-]{0,200})/(${ID})(?![\\w/])`, 'g');
const KEY = /(?<![\w./:-])[A-Z][A-Z0-9_]{0,23}-[A-Z0-9]{0,8}\d[A-Z0-9]{0,8}(?![\w/-])/g;

/** The parts of a Consumes text: `plain` is the text outside brackets, `why` the text inside them. */
function parts(text: string): Array<{ plain: string; why: string }> {
  const out: Array<{ plain: string; why: string }> = []; let plain = '', why = '', depth = 0, code = false;
  const push = (): void => { if (plain.trim()) out.push({ plain, why: why.replace(/\s+/g, ' ').trim() }); plain = ''; why = ''; };
  for (const c of text) {
    if (c === '`') code = !code;
    if (!code && c === '(') { if (depth++ === 0) { if (why) why += '; '; continue; } }
    else if (!code && c === ')' && depth > 0) { if (--depth === 0) continue; }
    if (depth > 0) why += c;
    else if (!code && (c === ',' || c === ';')) push();
    else plain += c;
  }
  push();
  return out;
}

/** Every reference of one Consumes text, once each, in reading order. `ids` holds the task ids of the plan (for the bare-id form). */
export function consumesRefs(text: string, ids: ReadonlyMap<string, unknown>): ConsumesRef[] {
  const out: ConsumesRef[] = [], seen = new Set<string>();
  const add = (kind: ConsumesRef['kind'], ref: string, why: string): void => { const k = `${kind}\u0000${ref}`; if (!seen.has(k)) { seen.add(k); out.push({ kind, ref, why }); } };
  for (const part of parts(text)) {
    if (NEGATED.test(part.plain)) continue;
    let p = part.plain;
    for (const m of p.matchAll(PLAN)) add('plan', `sp:${m[1] as string}/${m[2] as string}`, part.why); // both groups are not optional
    p = p.replace(PLAN, ' ');
    for (const m of p.matchAll(RANGE)) { const a = Number(m[1]), b = Number(m[2]); if (b > a && b - a <= RANGE_MAX) for (let n = a; n <= b; n++) add('task', String(n), part.why); }
    p = p.replace(RANGE, (whole, a: string, b: string) => (Number(b) > Number(a) && Number(b) - Number(a) <= RANGE_MAX ? ' ' : whole));
    for (const m of p.matchAll(TASK)) if (hasDigit(m[1] as string)) add('task', m[1] as string, part.why); // group 1 is not optional
    for (const id of bareTaskIds(p, ids)) add('task', id, part.why);
    for (const m of p.matchAll(KEY)) if (!ids.has(m[0])) add('key', m[0], part.why);
  }
  return out;
}
