// lib/integrations/superpowers/consumes.ts: the references a `Consumes:` text names. Pure.
// A reference the author states is a link or a warning, never dropped silently. The text is cut into parts at `,` and `;` (outside brackets, code spans and the list after `Task` or `Tasks`). In each
// part, a reference is read from the text outside brackets, and the text in brackets is its reason; a part with no reference outside its brackets is read inside them. A bracket or a code span that is
// never closed opens nothing. Three forms: a task of the same plan (`Task 4`, `Tasks 1, 2 and 4 to 6`, or its bare id when it has a letter and a digit), a task of another plan (`sp:SLUG/ID`, with the
// slug as written or shortened), and a key-shaped token (`ABC-12`); the loader decides which key-shaped tokens are tracker keys. A fourth kind, `unsure`, is text that may name a task or may be a count
// (`Task 2, 3 helpers`): the loader makes no link and says so. Words that say there is no dependency drop the references they govern: `independent of Task 4` the ones after it in its clause and in the
// parts after its comma that hold only references, `Task 4 is not needed` the one before it.
import { ID, hasDigit } from './common.ts';
import { bareTaskIds } from './coverage.ts';

export interface ConsumesRef { kind: 'task' | 'plan' | 'key' | 'unsure'; ref: string; why: string }
// a negation of what follows it, up to the end of its clause
const BEFORE = /\b(?:independent(?:ly)? of|not (?:needed|required|blocked) by|(?:(?:does|do) not|(?:does|do)n['’]t) (?:need|consume|depend on|wait for)|no dependency on|unrelated to|nothing(?: \w+)? (?:from|of|in)|none (?:from|of))\b|(?<=(?:^|[,;])\s*)(?:none|nothing)\b/gi;
const NOT = /\bnot (?:from |on )?(?:the )?$/i; // and one right before a reference (`not Task 4`)
// a negation of the reference right before it, or with `are` of the ones joined by `and` before it
const AFTER = /\b(?:(is|was|are|were)(?: not|n['’]t| no longer) (?:needed|required|used|consumed|a dependency|dependencies)|not (?:needed|required)(?= ?(?:$|[.,;\uE000])))\b(?! (?:until|before|by (?:Tasks? |sp:|[A-Z][A-Z0-9_]{0,23}-\d)))/gi;
// the words that end a clause
const CLAUSE = /\b(?:but|except|besides|beyond|however|while|whereas|though|although|until|because|since|(?:other|more) than|apart from|and (?:also |only )?(?:needs|consumes|uses|reads|requires|extends|depends on|builds on|waits for))\b|\.\s/gi;
const PLAN = new RegExp(`(?<![\\w./-])sp:([A-Za-z0-9][A-Za-z0-9._-]{0,200})/(${ID})(?![\\w/])`, 'g');
const LIST = /\bTask(s?) /g, RANGE_MAX = 50, MARK = '\uE000'; // MARK stands for one closed bracket in the text outside brackets
const LIST_ID = new RegExp(`(${ID})(?!\\w)`, 'y'), LIST_RANGE = new RegExp(`( ?[-–—] ?| (?:to|through) )(${ID})(?!\\w)`, 'y');
const LIST_SEP = new RegExp(` ?(?:${MARK} ?)?(?:[,/&+] ?(?:&|(?:and/or|and|or|nor|then|plus|as well as)\\b)? ?|(?:and/or|and|or|nor|then|plus|as well as)\\b ?)`, 'y');
// a word after a number makes it a count (`3 helpers`), unless it is one of these
const COUNTED = /^%|^ (?!(?:and|or|nor|then|plus|as|to|through|is|are|was|were|has|have|but|for|from|in|on|with|which|that|whose|when|because|since|until|if|by|at|while|before|after|so|first|both|only|too|via)\b)[A-Za-z]/;
const LONE = new RegExp(`(?<=(?:^|[,;]) ?)(?:(?:and|or) )?(\\d{1,4})(?= ?(?:$|[,;${MARK}]|\\.(?: |$)))`, 'g'); // a part that is only a number
const KEY = /(?<![\w./:-])[A-Z][A-Z0-9_]{0,23}-[A-Z0-9]{0,8}\d[A-Z0-9]{0,8}(?![\w/-])/g;
const STANDARD = /^(?:UTF|SHA|ISO|RFC|AES|IEEE|ECMA)-/; // key-shaped names that are never what a bracket gives the reason of
const DEPTH_MAX = 4; // brackets nested deeper are ordinary characters

type Unit = { at: number; end: number; no: boolean } & ({ kind: ConsumesRef['kind']; refs: string[] } | { note: string }); // no: a negation governs it
type Event = { at: number; unit?: Unit; cut?: true; clause?: true; before?: 'not' | 'words'; after?: 'one' | 'all' };

const JOINED = /^ ?(?:(?:and|or|nor|&) ?)?$/i;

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

/** `from` to `to` when both are the same text and a number (`4`, `6`; `GAD-1`, `GAD-3`): every id between them, or the two ends and `more` when there are too many to write out. */
function range(from: string, to: string): { all: string[]; more?: string } | null {
  const a = /^(.*?)(\d+)$/.exec(from), b = /^(.*?)(\d+)$/.exec(to);
  if (!a || !b || a[1] !== b[1]) return null;
  const x = Number(a[2]), y = Number(b[2]), lo = Math.min(x, y), n = Math.abs(x - y) + 1, width = (a[2] as string).startsWith('0') ? (a[2] as string).length : 0; // group 2 is not optional
  return n > RANGE_MAX + 1 ? { all: [from, to], more: `${from} to ${to}` } : { all: Array.from({ length: n }, (_, i) => `${a[1]}${String(lo + i).padStart(width, '0')}`) };
}
/** The list of ids and ranges at `start` (after `Task` or `Tasks`) and where it ends. A later item is a number, an id of the plan, or an id that starts like one before it. After the singular, a later
 * number or a dash may be prose: a number with a word after it is `unsure` when the plan has that task and no item when it has not, and a dash range is written out only between two tasks of the plan. */
function listAt(p: string, start: number, plural: boolean, ids: ReadonlyMap<string, unknown>): { refs: string[]; unsure: string[]; end: number } {
  const refs: string[] = [], unsure: string[] = [], heads = new Set<string>(); let at = start, end = start;
  for (;;) {
    LIST_ID.lastIndex = at;
    let id = LIST_ID.exec(p)?.[1];
    if (id === undefined || !hasDigit(id)) break;
    let stop = at + id.length, to: string | undefined, dash = false;
    const tight = ids.has(id) ? null : /^(\d{1,4})-(\d{1,4})$/.exec(id);
    if (tight) { id = tight[1] as string; to = tight[2] as string; dash = true; } // both groups are not optional
    else { LIST_RANGE.lastIndex = stop; const m = LIST_RANGE.exec(p); if (m && range(id, m[2] as string)) { to = m[2] as string; dash = /[-–—]/.test(m[1] as string); stop = LIST_RANGE.lastIndex; } }
    const head = id.replace(/\d.*$/, ''), counted = !plural && COUNTED.test(p.slice(stop, stop + 12));
    if (at !== start && head !== '' && !ids.has(id) && !heads.has(head)) break;
    if (at !== start && !plural && head !== '' && to === undefined && ids.has(id)) break; // read by its bare id, with a reason of its own
    if (at !== start && counted && to === undefined && !ids.has(id)) break;
    heads.add(head);
    if (to === undefined) (at !== start && counted ? unsure : refs).push(id);
    else {
      const r = range(id, to) as { all: string[]; more?: string }; // tested above; two plain numbers are always a range
      if (dash && counted) { (at === start ? refs : unsure).push(id); unsure.push(r.all.length === 2 ? to : `${id} to ${to}`); }
      else if (dash && !plural && !(ids.has(id) && ids.has(to))) refs.push(id, to);
      else { refs.push(...r.all); if (r.more) unsure.push(r.more); }
    }
    end = stop; LIST_SEP.lastIndex = end;
    if (!LIST_SEP.test(p)) break;
    at = LIST_SEP.lastIndex;
  }
  return { refs, unsure, end };
}

function read(raw: string, ids: ReadonlyMap<string, unknown>, depth: number, add: (kind: ConsumesRef['kind'], ref: string, why: string) => void): void {
  const { plain, notes, cuts } = outside(raw, depth), events: Event[] = [];
  const unit = (at: number, end: number, kind: ConsumesRef['kind'], refs: string[]): void => {
    if (NOT.test(plain.slice(Math.max(0, at - 16), at)) && !(kind === 'key' && STANDARD.test(refs[0] as string))) events.push({ at, before: 'not' }); // a unit holds one ref or more
    events.push({ at, unit: { at, end, no: false, kind, refs } });
  };
  const blank = (s: string): string => ' '.repeat(s.length); // what one form has read, the next does not read again
  let p = plain.replace(PLAN, (m, slug: string, id: string, at: number) => { unit(at, at + m.length, 'plan', [`sp:${slug}/${id}`]); return blank(m); });
  const inList: Array<[number, number]> = []; let rest = '', from = 0;
  for (const m of p.matchAll(LIST)) {
    const l = listAt(p, m.index + m[0].length, m[1] === 's', ids);
    if (!l.refs.length) continue;
    unit(m.index, l.end, 'task', l.refs); if (l.unsure.length) unit(l.end, l.end, 'unsure', l.unsure); inList.push([m.index, l.end]);
    rest += p.slice(from, m.index) + ' '.repeat(l.end - m.index); from = l.end;
  }
  p = rest + p.slice(from);
  for (const m of p.matchAll(LONE)) if (ids.has(m[1] as string)) unit(m.index + m[0].length - (m[1] as string).length, m.index + m[0].length, 'unsure', [m[1] as string]); // group 1 is not optional
  for (const b of bareTaskIds(p, ids)) unit(b.at, b.at + b.id.length, 'task', [b.id]);
  for (const m of p.matchAll(KEY)) if (!ids.has(m[0])) unit(m.index, m.index + m[0].length, 'key', [m[0]]);
  let n = 0; for (let i = plain.indexOf(MARK); i >= 0; i = plain.indexOf(MARK, i + 1)) events.push({ at: i, unit: { at: i, end: i + 1, no: false, note: notes[n++] as string } }); // one note per MARK
  let k = 0; for (const at of cuts) { while (k < inList.length && (inList[k] as [number, number])[1] <= at) k++; if (!(k < inList.length && (inList[k] as [number, number])[0] <= at)) events.push({ at, cut: true }); } // k tested on this line
  for (const m of plain.matchAll(CLAUSE)) events.push({ at: m.index, clause: true });
  for (const m of plain.matchAll(BEFORE)) events.push({ at: m.index, before: 'words' });
  for (const m of plain.matchAll(AFTER)) events.push({ at: m.index, after: /^(?:are|were)$/i.test(m[1] ?? '') ? 'all' : 'one' });
  events.sort((a, b) => a.at - b.at);

  // One part at a time. `no` is the negation the current clause is under; `carried` the one before the comma, which a part that holds only references is under too.
  let units: Unit[] = [], no: 'not' | 'words' | null = null, carried: 'not' | 'words' | null = null, start = 0;
  const onlyRefs = (to: number): boolean => { let at = start; for (const u of units) { if (!JOINED.test(plain.slice(at, u.at))) return false; at = u.end; } return /^ ?\.? ?$/.test(plain.slice(at, to)); };
  const end = (to: number): void => {
    const under = carried !== null && no === null && units.some((u) => 'refs' in u) && onlyRefs(to) ? carried : null;
    // `not Task 4, Task 2` and `independent of Task 4, Task 2 (its table)` may mean either: no link, and said
    const either = under !== null && (under === 'not' || units.some((u) => 'note' in u));
    const named = units.some((u) => 'refs' in u && u.kind !== 'unsure' && !(u.kind === 'key' && STANDARD.test(u.refs[0] as string)));
    const why = units.flatMap((u) => ('note' in u && u.note.trim() ? [u.note.trim()] : [])).join('; ');
    for (const u of units) {
      if (u.no || (under !== null && !either)) continue;
      if ('refs' in u) for (const r of u.refs) add(either ? 'unsure' : u.kind, r, named && !either && u.kind !== 'unsure' ? why : '');
      else if (!named) read(u.note, ids, depth + 1, add);
    }
    carried = plain[to] !== ',' ? null : (under ?? (units.some((u) => 'refs' in u && u.no) ? no : null));
    units = []; no = null; start = to + 1;
  };
  for (const e of events) {
    if (e.unit) units.push({ ...e.unit, no: no !== null });
    else if (e.cut) end(e.at);
    else if (e.clause) no = null;
    else if (e.before) no = e.before;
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
  end(plain.length);
}

/** Every reference of one Consumes text, once each, in reading order. `ids` holds the task ids of the plan (for the bare-id form). */
export function consumesRefs(text: string, ids: ReadonlyMap<string, unknown>): ConsumesRef[] {
  const out: ConsumesRef[] = [], seen = new Set<string>();
  read(text.replace(/\s+/g, ' '), ids, 0, (kind, ref, why) => { const k = `${kind}\u0000${ref}`; if (!seen.has(k)) { seen.add(k); out.push({ kind, ref, why }); } });
  return out;
}
