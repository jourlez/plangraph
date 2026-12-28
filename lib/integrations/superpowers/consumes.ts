// lib/integrations/superpowers/consumes.ts: the references a `Consumes:` text names. Pure.
// The text is cut into parts at `,` and `;` (outside brackets, code spans and the list after `Tasks`). In each part, a reference is read from the text outside brackets, and the text in brackets is its
// reason; a part with no reference outside its brackets is read inside them. A bracket or a code span that is never closed opens nothing. Three forms: a task of the same plan (`Task 4`,
// `Tasks 1, 2 and 4 to 6`, or its bare id when it has a letter and a digit), a task of another plan (`sp:SLUG/ID`, with the slug as written or shortened), and a key-shaped token (`ABC-12`); the loader
// decides which key-shaped tokens are tracker keys. Words that say there is no dependency drop the references they govern: `independent of Task 4` the ones after it, `Task 4 is not needed` the one
// before it, both within their clause.
import { ID, hasDigit } from './common.ts';
import { bareTaskIds } from './coverage.ts';

export interface ConsumesRef { kind: 'task' | 'plan' | 'key'; ref: string; why: string }
// a negation of what follows it, up to the end of its clause
const BEFORE = /\b(?:independent(?:ly)? of|not (?:needed|required|blocked) by|(?:(?:does|do) not|(?:does|do)n['’]t) (?:need|consume|depend on|wait for)|no dependency on|unrelated to|nothing(?: \w+)? (?:from|of|in)|none (?:from|of))\b|(?<=(?:^|[,;])\s*)(?:none|nothing)\b/gi;
const NOT = /\bnot (?:from |on )?(?:the )?$/i; // and one right before a reference (`not Task 4`)
// a negation of the reference right before it, or with `are` of the ones joined by `and` before it
const AFTER = /\b(?:(is|was|are|were)(?: not|n['’]t| no longer) (?:needed|required|used|consumed|a dependency|dependencies)|not (?:needed|required)(?= ?(?:$|[.,;\uE000])))\b(?! (?:until|before|by (?:Tasks? |sp:|[A-Z][A-Z0-9_]{0,23}-\d)))/gi;
// the words that end a clause
const CLAUSE = /\b(?:but|except|besides|beyond|however|while|whereas|though|although|(?:other|more) than|apart from|and (?:also |only )?(?:needs|consumes|uses|reads|requires|extends|depends on|builds on|waits for))\b|\.\s/gi;
const PLAN = new RegExp(`(?<![\\w./-])sp:([A-Za-z0-9][A-Za-z0-9._-]{0,200})/(${ID})(?![\\w/])`, 'g');
const LIST = /\bTasks\s+/g, RANGE_MAX = 50, MARK = '\uE000'; // MARK stands for one closed bracket in the text outside brackets
const LIST_RANGE = /(\d{1,4})\s*(?:to|through|-|–|—)\s*(\d{1,4})(?![\w/-]|\.\w)/y, LIST_ID = new RegExp(`(${ID})(?![\\w/])`, 'y');
const LIST_SEP = new RegExp(`\\s*(?:${MARK}\\s*)?(?:,\\s*(?:(?:and\\b|&)\\s*)?|(?:and\\b|&)\\s*)`, 'y');
const TASK_RANGE = /\bTask\s+(\d{1,4})\s+(?:to|through)\s+(\d{1,4})\b/g, TASK = new RegExp(`\\bTask\\s+(${ID})\\b`, 'g');
const KEY = /(?<![\w./:-])[A-Z][A-Z0-9_]{0,23}-[A-Z0-9]{0,8}\d[A-Z0-9]{0,8}(?![\w/-])/g;
const STANDARD = /^(?:UTF|SHA|ISO|RFC|AES|IEEE|ECMA)-/; // key-shaped names that are never what a bracket gives the reason of
const DEPTH_MAX = 4; // brackets nested deeper are ordinary characters

type Unit = { at: number; end: number; no: boolean } & ({ kind: ConsumesRef['kind']; refs: string[] } | { note: string }); // no: a negation governs it
type Event = { at: number; unit?: Unit; cut?: true; clause?: true; before?: true; after?: 'one' | 'all' };

const JOINED = /^ ?(?:(?:and|or|&) ?)?$/i;

/** The text with each closed bracket replaced by MARK, the text inside each, and the places of the `,` and `;` outside brackets and code spans. */
function outside(raw: string, depth: number): { plain: string; notes: string[]; cuts: number[] } {
  const text = raw.replaceAll(MARK, ' '), ticks = text.split('`').length - 1, code = new Uint8Array(text.length), close = new Map<number, number>(), open: number[] = [];
  for (let i = 0, n = 0; i < text.length; i++) {
    if (text[i] === '`') { n++; code[i] = 1; } else if (n % 2 === 1 && !(n === ticks)) code[i] = 1; // the last of an odd count opens nothing
    if (code[i] === 1 || depth >= DEPTH_MAX) continue;
    if (text[i] === '(') open.push(i); else if (text[i] === ')' && open.length) close.set(open.pop() as number, i); // length tested
  }
  let plain = ''; const notes: string[] = [], cuts: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const end = close.get(i);
    if (end !== undefined) { notes.push(text.slice(i + 1, end)); plain += MARK; i = end; continue; }
    if (code[i] === 0 && (text[i] === ',' || text[i] === ';')) cuts.push(plain.length);
    plain += text[i] as string; // i < text.length
  }
  return { plain, notes, cuts };
}

/** A range of task numbers, or its two ends when it does not count up or is too long to write out. */
function range(from: string, to: string): string[] {
  const a = Number(from), b = Number(to);
  return b > a && b - a <= RANGE_MAX ? Array.from({ length: b - a + 1 }, (_, i) => String(a + i)) : [from, to];
}
/** The list of ids and ranges at `start` (after `Tasks`), joined by `,`, `and` or `&`, and where it ends. A later item is a number, an id of the plan, or an id that starts like one before it. */
function listAt(p: string, start: number, ids: ReadonlyMap<string, unknown>): { refs: string[]; end: number } {
  const refs: string[] = [], heads = new Set<string>(); let at = start, end = start;
  for (;;) {
    LIST_RANGE.lastIndex = at; LIST_ID.lastIndex = at;
    const r = LIST_RANGE.exec(p), id = LIST_ID.exec(p)?.[1];
    if (r && !(id !== undefined && ids.has(id) && id.length >= r[0].length)) { refs.push(...range(r[1] as string, r[2] as string)); end = LIST_RANGE.lastIndex; } // both groups are not optional
    else if (id !== undefined && hasDigit(id)) {
      const head = id.replace(/\d.*$/, '');
      if (refs.length && head !== '' && !ids.has(id) && !heads.has(head)) break;
      heads.add(head); refs.push(id); end = at + id.length;
    } else break;
    LIST_SEP.lastIndex = end;
    if (!LIST_SEP.test(p)) break;
    at = LIST_SEP.lastIndex;
  }
  return { refs, end };
}

function read(raw: string, ids: ReadonlyMap<string, unknown>, depth: number, add: (kind: ConsumesRef['kind'], ref: string, why: string) => void): void {
  const { plain, notes, cuts } = outside(raw, depth), events: Event[] = [];
  const unit = (at: number, end: number, kind: ConsumesRef['kind'], refs: string[]): void => {
    if (NOT.test(plain.slice(Math.max(0, at - 16), at)) && !(kind === 'key' && STANDARD.test(refs[0] as string))) events.push({ at, before: true }); // a unit holds one ref or more
    events.push({ at, unit: { at, end, no: false, kind, refs } });
  };
  const blank = (s: string): string => ' '.repeat(s.length); // what one form has read, the next does not read again
  let p = plain.replace(PLAN, (m, slug: string, id: string, at: number) => { unit(at, at + m.length, 'plan', [`sp:${slug}/${id}`]); return blank(m); });
  const inList: Array<[number, number]> = []; let rest = '', from = 0;
  for (const m of p.matchAll(LIST)) {
    const l = listAt(p, m.index + m[0].length, ids);
    if (!l.refs.length) continue;
    unit(m.index, l.end, 'task', l.refs); inList.push([m.index, l.end]);
    rest += p.slice(from, m.index) + ' '.repeat(l.end - m.index); from = l.end;
  }
  p = rest + p.slice(from);
  p = p.replace(TASK_RANGE, (m, a: string, b: string, at: number) => { if (Number(b) <= Number(a)) return m; unit(at, at + m.length, 'task', range(a, b)); return blank(m); });
  p = p.replace(TASK, (m, id: string, at: number) => { if (!hasDigit(id)) return m; unit(at, at + m.length, 'task', [id]); return blank(m); });
  for (const b of bareTaskIds(p, ids)) unit(b.at, b.at + b.id.length, 'task', [b.id]);
  for (const m of p.matchAll(KEY)) if (!ids.has(m[0])) unit(m.index, m.index + m[0].length, 'key', [m[0]]);
  let n = 0; for (let i = plain.indexOf(MARK); i >= 0; i = plain.indexOf(MARK, i + 1)) events.push({ at: i, unit: { at: i, end: i + 1, no: false, note: notes[n++] as string } }); // one note per MARK
  let k = 0; for (const at of cuts) { while (k < inList.length && (inList[k] as [number, number])[1] <= at) k++; if (!(k < inList.length && (inList[k] as [number, number])[0] <= at)) events.push({ at, cut: true }); } // k tested on this line
  for (const m of plain.matchAll(CLAUSE)) events.push({ at: m.index, clause: true });
  for (const m of plain.matchAll(BEFORE)) events.push({ at: m.index, before: true });
  for (const m of plain.matchAll(AFTER)) events.push({ at: m.index, after: /^(?:are|were)$/i.test(m[1] ?? '') ? 'all' : 'one' });
  events.sort((a, b) => a.at - b.at);

  // one part at a time
  let units: Unit[] = [], no = false;
  const end = (): void => {
    const named = units.some((u) => 'refs' in u && !(u.kind === 'key' && STANDARD.test(u.refs[0] as string)));
    const why = units.flatMap((u) => ('note' in u && u.note.trim() ? [u.note.trim()] : [])).join('; ');
    for (const u of units) {
      if (u.no) continue;
      if ('refs' in u) for (const r of u.refs) add(u.kind, r, named ? why : '');
      else if (!named) read(u.note, ids, depth + 1, add);
    }
    units = []; no = false;
  };
  for (const e of events) {
    if (e.unit) units.push({ ...e.unit, no });
    else if (e.cut) end();
    else if (e.clause) no = false;
    else if (e.before) no = true;
    else {
      let to = e.at, first = true;
      for (let i = units.length - 1; i >= 0; i--) {
        const u = units[i] as Unit, gap = plain.slice(u.end, to); // i >= 0
        if (first ? gap.trim() !== '' : !JOINED.test(gap)) break;
        u.no = true;
        if ('refs' in u) { if (e.after === 'one') break; first = false; }
        to = u.at;
      }
    }
  }
  end();
}

/** Every reference of one Consumes text, once each, in reading order. `ids` holds the task ids of the plan (for the bare-id form). */
export function consumesRefs(text: string, ids: ReadonlyMap<string, unknown>): ConsumesRef[] {
  const out: ConsumesRef[] = [], seen = new Set<string>();
  read(text.replace(/\s+/g, ' '), ids, 0, (kind, ref, why) => { const k = `${kind}\u0000${ref}`; if (!seen.has(k)) { seen.add(k); out.push({ kind, ref, why }); } });
  return out;
}
