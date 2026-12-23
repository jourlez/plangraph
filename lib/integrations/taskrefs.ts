// The task references a line of a plan makes: `Task N`, `Tasks 2, 6 and 7`, `Tasks 3-5`, `sp:slug/N`, and `Task N` of another plan named
// before it (`widget.md Task 3`, `Billing Task 3`) or after it (`Task 3 of the billing plan`). Pure. Every line is written by someone else
// and may be huge: each regex is sticky or has no ambiguous adjacent quantifiers, and a look around a reference is bounded.

/** One reference. `to` closes a range. `qual` is the word that may name another plan; with `strong` it surely does, so the reference must
 * never be read as a task of the same plan. `sp` marks the `sp:slug/N` form. */
export interface TaskRef { id: string; to?: string; qual?: string; strong?: true; sp?: true }

const NEAR = 200;
const ID = /[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*/y;
const HEAD = /\btasks?(?=\s)/gi;
const SP_KEY = /\bsp:([A-Za-z0-9][A-Za-z0-9._-]{0,47})\/([A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)/g;
const SEPARATOR = /\s{0,4}(,\s{0,4}(?:and|&)(?![A-Za-z0-9])|,|&|and(?![A-Za-z0-9])|to(?![A-Za-z0-9])|through(?![A-Za-z0-9])|-|–|—)\s{0,4}(?:tasks?\s{1,4})?/iy;
const POSTFIX = /^\s{1,4}(?:of|in|from)\s{1,4}(?:the\s{1,4})?`?([\p{L}\p{N}_./-]{1,80})`?(\s{1,4}plan\b)?/iu;
/** Words that stand before `Task N` in ordinary sentences; a capital does not make them a plan's name. */
const ORDINARY: ReadonlySet<string> = new Set(('a add adds after against all also an and any are as assume assumes at be because before between block blocked blocks both build builds but by call calls check complete completes consume consumes continue continues copy depend depends do does done each earlier extend extends finish finishes fix follow following follows for from given has have here if import imports in including instead into is it its land lands later like match matches merge merges mirror mirrors need needed needs new next no not note now of on once only onto or output outputs over per plus previous prior produces read reads refactor replace require required requires result results reuse reuses reusing run runs same see since so split start test tests that the their then these this those to together too under unlike until update updates use used uses using verify via was were when where which while wire wires with within without ' +
  // Spanish
  'al antes como con de del después el en la las los para por que según tras usa y').split(' '));
/** `plan` words that name no plan: `this plan`, `the same plan`. */
const OWN_PLAN: ReadonlySet<string> = new Set(['a', 'an', 'the', 'this', 'that', 'same', 'current', 'our', 'your', 'its', 'whole', 'each', 'every', 'one', 'implementation']);

const bare = (w: string): string => w.replace(/^[*_("'[`]+/, '').replace(/[*_)"'\]`,:]+$/, '').replace(/['’]s$/i, '').replace(/[*_)"'\]`]+$/, '');
/** The word that ends right before `at` (only spaces between), with where it starts. */
function wordBefore(s: string, at: number): { raw: string; start: number } | null {
  let e = at; while (e > 0 && (s[e - 1] === ' ' || s[e - 1] === '\t')) e--;
  if (e === at) return null;
  let b = e; while (b > 0 && e - b < NEAR && s[b - 1] !== ' ' && s[b - 1] !== '\t') b--;
  return b === e ? null : { raw: s.slice(b, e), start: b };
}
function qualifierBefore(s: string, at: number): { qual: string; strong?: true; start: number } | null {
  const w = wordBefore(s, at);
  if (!w) return null;
  const word = bare(w.raw), isPath = /\.md$/i.test(word);
  // punctuation after a word ends the phrase (`Consumes: Task 1`, `done. Task 2`), except after a file name (`widget.md, Task 3`)
  if (!word || (!isPath && /[.,:;!?][*_)"'\]]*$/.test(w.raw))) return null; // also behind emphasis: `**Note:** Task 1`
  if (/^plan$/i.test(word)) {
    const p = wordBefore(s, w.start), name = p ? bare(p.raw) : '';
    return p && name && !/[.,:;!?]$/.test(p.raw) && !OWN_PLAN.has(name.toLowerCase()) && !ORDINARY.has(name.toLowerCase()) ? { qual: name, strong: true, start: p.start } : null;
  }
  const low = word.toLowerCase();
  if (ORDINARY.has(low) || !/^[\p{L}\p{N}][\p{L}\p{N}_./-]*$/u.test(word)) return null;
  const quoted = w.raw.includes('`'); // a backticked name is code unless it reads as a file or a plan slug
  const strong = isPath || /^\d{4}-\d{2}-\d{2}-/.test(word) || /[\p{L}\p{N}][-_][\p{L}\p{N}]/u.test(word) || (!quoted && /^\p{Lu}/u.test(word));
  return { qual: word, ...(strong ? { strong: true as const } : {}), start: w.start };
}

const idAt = (s: string, i: number): string | null => { ID.lastIndex = i; const m = ID.exec(s); return m && /[0-9]/.test(m[0]) ? m[0] : null; };

/** The line with its quoted code blanked: a code span that holds spaces (`run("Task 2 rows")`) is text of the code, not a reference of the
 * author's; a span that is one word (`widget.md`, `sp:widget/3`) stays, since it may name the plan or task. Linear. */
export function unquoted(line: string): string {
  return line.replace(/`[^`]*`/g, (span) => (/\s/.test(span.slice(1, -1).trim()) ? ' ' : span));
}

/** The references of one line, and the line with them blanked (so a later read of bare ids and code names does not see them again). */
export function taskRefs(line: string): { refs: TaskRef[]; rest: string } {
  const refs: TaskRef[] = [], cut: Array<[number, number]> = [];
  let s = line;
  s = s.replace(SP_KEY, (all: string, slug: string, id: string) => { if (!/[0-9]/.test(id)) return all; refs.push({ id, qual: slug, strong: true, sp: true }); return ' '.repeat(all.length); });
  HEAD.lastIndex = 0;
  for (let m = HEAD.exec(s); m; m = HEAD.exec(s)) {
    let i = m.index + m[0].length;
    while (s[i] === ' ' || s[i] === '\t') i++;
    const first = idAt(s, i);
    if (first === null) continue;
    const found: TaskRef[] = [{ id: first }], plural = m[0].length === 5;
    let end = i + first.length;
    while (plural) {
      SEPARATOR.lastIndex = end;
      const sep = SEPARATOR.exec(s);
      if (!sep) break;
      const at = end + sep[0].length, id = idAt(s, at);
      if (id === null) break;
      const last = found[found.length - 1] as TaskRef;
      if (/^(?:to|through|-|–|—)$/i.test(sep[1] as string) && last.to === undefined) last.to = id; else found.push({ id });
      end = at + id.length;
    }
    const before = qualifierBefore(s, m.index), post = POSTFIX.exec(s.slice(end, end + NEAR));
    let qual: { qual: string; strong?: true } | null = before, start = before?.strong ? before.start : m.index;
    if (post) {
      const name = bare(post[1] as string), named = /\.md$/i.test(name) || (post[2] !== undefined && !OWN_PLAN.has(name.toLowerCase()));
      if (named && !before?.strong) { qual = { qual: name, strong: true }; start = m.index; end += post[0].length; }
    }
    for (const f of found) refs.push({ ...f, ...(qual ? { qual: qual.qual, ...(qual.strong ? { strong: true as const } : {}) } : {}) });
    cut.push([start, end]);
    HEAD.lastIndex = end;
  }
  let rest = '', pos = 0;
  for (const [a, b] of cut) { rest += s.slice(pos, Math.max(pos, a)) + ' '; pos = Math.max(pos, b); }
  return { refs, rest: rest + s.slice(pos) };
}

/** The ids a reference covers: its own, or every number of its range (`3` to `5`, also written as one token `3-5` when no task has that id). */
export function refIds(r: TaskRef, ids: ReadonlySet<string> | ReadonlyMap<string, unknown>, max: number): string[] {
  const joined = r.to === undefined && !ids.has(r.id) ? /^(\d{1,6})-(\d{1,6})$/.exec(r.id) : null;
  const from = joined ? (joined[1] as string) : r.id, to = joined ? (joined[2] as string) : r.to;
  if (to === undefined) return [r.id];
  const a = Number(from), b = Number(to);
  if (!/^\d+$/.test(from) || !/^\d+$/.test(to) || b <= a || b - a >= max) return [from, to];
  const out = [from];
  for (let n = a + 1; n < b; n++) if (ids.has(String(n))) out.push(String(n));
  out.push(to);
  return out;
}

/** The plan a qualifier names: a plan slug, a plan file name or a path to the file (any case), among the slugs known; null when none. */
export function planNamed(qual: string, known: ReadonlyMap<string, string>, shorten: (name: string) => string): string | null {
  const name = qual.slice(qual.lastIndexOf('/') + 1).replace(/\.md$/i, '');
  return known.get(name.toLowerCase()) ?? known.get(shorten(name).toLowerCase()) ?? null;
}

const folded = (w: string): string => w.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
/** Words a plan's name holds that name no plan in particular. */
const GENERIC: ReadonlySet<string> = new Set(['plan', 'implementation', 'task', 'tasks', 'phase', 'part', 'step', 'sprint', 'spec', 'design', 'feature', 'fase', 'parte', 'tarea']);
/** The words that tell a plan apart: those of its slug and title, without dates, ordinary words and the words every plan uses. */
export function planWords(slug: string, title: string): Set<string> {
  return new Set(folded(`${slug} ${title}`).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !ORDINARY.has(w) && !GENERIC.has(w)));
}
/** The other plans (slug -> planWords) a qualifier's word belongs to, sorted; none when the plan `own` holds the word too. */
export function plansWith(qual: string, words: ReadonlyMap<string, ReadonlySet<string>>, own: string): string[] {
  const w = folded(qual);
  if (words.get(own)?.has(w)) return [];
  return [...words].filter(([slug, set]) => slug !== own && set.has(w)).map(([slug]) => slug).sort();
}
