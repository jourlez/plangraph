// The spec reader: a specification document (flat extracted text or structured markdown) and its profile become requirement nodes, spec modules and
// problem codes. Deterministic and pure: no I/O, no model, no language knowledge outside the lexicon it is given.
//
// A statement is a sentence (or a table row, or a list item under a lead-in) that carries a modal phrase of the lexicon (mandatory or optional), or a
// list item under a lead-in that asks for a list, or a table row that starts with an id. Everything else is counted and listed as skipped, never
// dropped silently. Ids are `newId('requirement', doc|module path|hash of the folded text)`: re-wrapping lines, adding page markers, reordering
// sections, changing bullets or moving the file keep every id; changed text is a new id (the caller links the old one to the new one).
import { newId } from '../store2/layout.ts';
import type { Node } from '../store2/pg.ts';
import type { Profile } from './config.ts';
import type { Lexicon } from './lexicon.ts';
import { PhraseSet, nameKey } from './lexicon.ts';
import { cap, cleanDoc, norm, oneSpace, sha, slug, splitSentences, words } from './text.ts';

type Strength = 'mandatory' | 'optional' | 'informational';
interface ModuleRow { id: string; doc: string; title: string; level: number; parent: string; stage: string; line: number; expected?: true }
interface Problem { code: string; line?: number; detail?: string }
export interface ExtractResult { nodes: Node[]; modules: ModuleRow[]; problems: Problem[]; counts: Record<string, number>; skipped: { line: number; text: string }[];
  /** attribute lists folded into their parent statement: the parent's line and text, and the items */
  folds: { line: number; text: string; fields: string[] }[] }

const FRAGMENT_FORMS: ReadonlySet<string> = new Set(['lead-in-list']);
const ATTR_WORDS = 6, MAX_FIELDS = 50, FIELD_CHARS = 60; // a node line holds at most 8 KiB
const LINE_CAP = 2000, TEXT_MAX = 2000, LONG = 600, MAX_STATEMENTS = 20000, MAX_LINES = 200000;
const MAX_SKIPPED = 5000;
const esc = (c: string): string => c.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
const ATX = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const SEPARATOR = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

interface Block { kind: 'para' | 'bullet' | 'table'; text: string; parts: { line: number; off: number }[]; mod: string; stage: string; note: boolean; idCell: string; from: number; to: number; first: boolean }
interface Lead { mod: string; strength: Strength; text: string; to: number; block: Block | null; line: number; fold: string[]; /** the line of the last folded item */ last: number }

const modId = (doc: string, titles: readonly string[]): string => {
  const id = `smod:${doc}.${titles.map(slug).join('.')}`;
  return id.length <= 100 ? id : `${id.slice(0, 80)}.${sha(titles.join('/'), 8)}`;
};

export interface ExtractOptions {
  /** nodes the criteria reader (lib/ingest/requirements.ts) made from the same text: kept as they are (ids, refs), annotated, and not repeated as statements */
  reader?: readonly Node[];
}

/** One document. `text` is the file text (any line ending), `lex` the lexicon of the profile's language (null: none exists, nothing is read). */
export function extractSpec(text: string, profile: Profile, lex: Lexicon | null, opts: ExtractOptions = {}): ExtractResult {
  const problems: Problem[] = [], skipped: { line: number; text: string }[] = [];
  const doc = profile.id, st = profile.statements, mo = profile.modules;
  const lines = cleanDoc(text).split('\n');
  if (lines.length > MAX_LINES) { problems.push({ code: 'TOO_LONG', detail: `${lines.length} lines: only the first ${MAX_LINES} are read` }); lines.length = MAX_LINES; }
  const bulletRe = new RegExp(`^(\\s*)(?:${[...st.bullets.map(esc), '\\d{1,3}[.)]', '[a-z][.)]'].join('|')})\\s+(\\S.*)$`);
  const declared = new Set(mo.declared.map(norm));
  const fragMax = st.fragmentWords ?? lex?.fragmentWords ?? 0;
  const startsSentence = (t: string): boolean => /^\p{Lu}/u.test(t) || (lex?.openers.includes(t[0] as string) ?? false);

  // ---- 1. lines to blocks, modules and stages ----
  const rows = new Map<string, ModuleRow>(), stack: { level: number; id: string; title: string }[] = [], blocks: Block[] = [];
  const lineMod: string[] = [], lineStage: string[] = [];
  let stage = '', cur: Block | null = null, tooMany = false, eff = 0, justEntered = false;
  const flush = (): void => { if (cur !== null) blocks.push(cur); cur = null; };
  const here = (): string => (stack[stack.length - 1]?.id ?? '');
  const enter = (title: string, level: number, line: number): void => {
    if (rows.size >= 500) { if (!tooMany) problems.push({ code: 'TOO_MANY_MODULES', line }); tooMany = true; return; }
    while (stack.length > 0 && (stack[stack.length - 1] as { level: number }).level >= level) stack.pop();
    const parent = here(), path = [...stack.map((s) => s.title), title], id = modId(doc, path);
    stack.push({ level, id, title });
    justEntered = true;
    if (!rows.has(id)) rows.set(id, { id, doc, title: cap(oneSpace(title), 200), level, parent, stage, line });
  };
  const fresh = (kind: Block['kind'], line: number, body: string, idCell = ''): Block => ({ kind, text: body, parts: [{ line, off: 0 }], mod: here(), stage, note: false, idCell, from: eff, to: eff, first: ((): boolean => { const f = justEntered; justEntered = false; return f; })() });
  const append = (b: Block, line: number, frag: string): void => {
    b.to = eff;
    const hyphen = /\p{L}-$/u.test(b.text) && /^\p{Ll}/u.test(frag);
    if (hyphen) b.text = b.text.slice(0, -1);
    b.parts.push({ line, off: b.text.length + (hyphen ? 0 : 1) });
    b.text += (hyphen ? '' : ' ') + frag;
  };
  const stripped = (t: string): boolean => t.length <= LINE_CAP && profile.strip.some((r) => r.test(t));
  const moduleLine = (t: string): { title: string; level: number } | null => {
    if (t.length > LINE_CAP) return null;
    if (mo.mode === 'list') return declared.has(norm(t.replace(/^[\d.)\s]+/, ''))) ? { title: t, level: 1 } : null;
    if (mo.mode !== 'line') return null;
    if (mo.line === null && mo.levels.length === 0) return null;
    const m = mo.line === null ? null : mo.line.exec(t);
    if (mo.line !== null && m === null) return null;
    if (mo.caps && (t !== t.toUpperCase() || t === t.toLowerCase())) return null;
    const lv = mo.levels.find((l) => l.re.test(t));
    if (mo.line === null && lv === undefined) return null;
    return { title: m?.[1] ?? t, level: lv?.level ?? 1 };
  };
  for (const [i, raw] of lines.entries()) {
    const no = i + 1, t = raw.trim();
    if (stripped(t)) { lineMod[no] = here(); lineStage[no] = stage; continue; }
    eff++;
    if (t === '') { flush(); continue; }
    lineMod[no] = here(); lineStage[no] = stage;
    if (mo.stage !== null && t.length <= LINE_CAP) { const m = mo.stage.exec(t); if (m !== null) { flush(); stage = (m[1] ?? t).trim(); lineStage[no] = stage; continue; } }
    const ml = moduleLine(t);
    if (ml !== null) { flush(); enter(ml.title, ml.level, no); lineMod[no] = here(); continue; }
    const h = ATX.exec(t);
    if (h !== null) {
      flush();
      const level = (h[1] as string).length;
      if (mo.mode === 'heading' && level >= mo.minLevel && level <= mo.maxLevel && (h[2] as string) !== '') { enter(h[2] as string, level, no); lineMod[no] = here(); }
      continue;
    }
    if (t.startsWith('|')) {
      flush();
      if (SEPARATOR.test(t)) continue;
      const cells = t.replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim()).filter((c) => c !== '');
      if (cells.length === 0) continue;
      const next = (lines.slice(i + 1, i + 3).find((l) => l.trim() !== '') ?? '').trim();
      if (SEPARATOR.test(next) && next.startsWith('|')) continue; // the header row of a table
      blocks.push(fresh('table', no, cells.join(' '), cells[0] as string));
      continue;
    }
    if (lex !== null && lex.gherkin.has(words(t))) { flush(); continue; } // scenarios are the criteria reader's
    const bare = t.replace(/^\d+(?:\.\d+)*[.)]?\s+/, '');
    if (bare.length >= 4 && bare.length <= 100 && bare === bare.toUpperCase() && bare !== bare.toLowerCase() && !/[.;:!?]$/.test(bare)) { flush(); continue; } // a heading printed in capitals, a boundary and no statement
    const quote = t.startsWith('>');
    const body = quote ? t.replace(/^>+\s*/, '') : t;
    const b = bulletRe.exec(body);
    if (b !== null && !quote) { flush(); cur = fresh('bullet', no, b[2] as string); continue; }
    const noteStart = quote || (lex?.note.has(words(body)) ?? false);
    // a short line that names a list (`Alcances`) after a finished sentence starts a paragraph of its own, even with no blank line before it
    const listTitle = cur !== null && /[.;:!?]$/.test(cur.text) && body.split(/\s+/).length <= 8 && !/[.;!?:]$/.test(body) && ((lex?.leadIn.has(words(body)) ?? false) || (st.leadIn !== null && body.length <= LINE_CAP && st.leadIn.test(body)));
    if (cur !== null && !quote && !noteStart && !listTitle && !(cur.kind === 'bullet' && /[.;:!?]$/.test(cur.text) && startsSentence(body))) { append(cur, no, body); continue; }
    flush();
    // a sentence (or a numbered item) cut by a page marker with blank lines around it: the line below starts in lower case and the block above has no end mark, so it goes on
    const prev = blocks[blocks.length - 1];
    if (prev !== undefined && (prev.kind === 'para' || prev.kind === 'bullet') && !prev.note && !noteStart && prev.mod === here() && eff - prev.to <= 6 && !/[.;:!?]$/.test(prev.text.trimEnd()) && /^\p{Ll}/u.test(body)) {
      cur = blocks.pop() as Block;
      append(cur, no, body);
      continue;
    }
    cur = fresh('para', no, body);
    cur.note = noteStart;
  }
  flush();

  // ---- 2. blocks to statements ----
  const mandatory = st.mandatory === null ? lex?.mandatory ?? null : new PhraseSet(st.mandatory);
  const optional = st.optional === null ? lex?.optional ?? null : new PhraseSet(st.optional);
  /** The strength of a sentence by its modal phrases, or null when it has none. */
  const strengthOf = (sentence: string, blockNote: boolean): Strength | null => {
    if (lex === null) return null;
    const ws = words(sentence), short = sentence.length <= LINE_CAP ? sentence : sentence.slice(0, LINE_CAP);
    const mand = mandatory?.has(ws) ?? false, opt = optional?.has(ws) ?? false, ownOpt = st.optionalRe.some((r) => r.test(short));
    if (!mand && !opt && !ownOpt) return null;
    if (blockNote || (st.ignoreActor !== null && st.ignoreActor.test(short))) return 'informational';
    if (ownOpt) return 'optional';
    return mand ? 'mandatory' : 'optional';
  };
  const qualify = (sentence: string): Strength | null => {
    if (lex === null) return null;
    const ws = words(sentence), short = sentence.length <= LINE_CAP ? sentence : sentence.slice(0, LINE_CAP);
    const s = strengthOf(sentence, false);
    if (s !== null) return s === 'informational' ? null : s;
    return lex.leadIn.has(ws) || lex.attrLead.has(ws) || (st.leadIn !== null && st.leadIn.test(short)) ? 'mandatory' : null;
  };
  /** An item is a sentence, not a name, when a word of it is a verb: an infinitive (a verb of the lexicon, or a long word with an infinitive suffix), or a hint word the lexicon lists. */
  const hasVerb = (t: string): boolean => {
    if (lex === null) return false;
    return words(t).some((w) => lex.verbs.has(w) || lex.verbHints.has(w) || (w.length >= 6 && !lex.stop.has(w) && lex.infSuffix.some((x) => w.endsWith(x)))) || strengthOf(t, false) !== null;
  };
  const infinitive = (t: string): boolean => {
    const w = words(t)[0];
    return lex !== null && w !== undefined && (lex.verbs.has(w) || (w.length >= 5 && !lex.stop.has(w) && lex.infSuffix.some((x) => w.endsWith(x))));
  };
  const lineOf = (b: Block, off: number): number => { let l = (b.parts[0] as { line: number }).line; for (const p of b.parts) if (p.off <= off) l = p.line; return l; };

  const out: Node[] = [], seen = new Map<string, number>(), counts: Record<string, number> = {};
  const readerNorms = (opts.reader ?? []).map((n) => norm(typeof n.text === 'string' ? n.text : '')).filter((x) => x !== '');
  // the reader holds this statement when its text is the same, contains it, or is most of it (mine may carry an id cell in front)
  const covered = (n: string): boolean => readerNorms.some((r) => r === n || (n.length >= 20 && r.includes(n)) || (r.length >= 20 && n.includes(r) && r.length * 10 >= n.length * 7));
  let capped = false;
  /** a list item with no verb and few words is a heading or a name, not a requirement: it stays a node, marked, and coverage leaves it out of its percentages unless the project counts it */
  const fragmentOf = (body: string, form: string): boolean => fragMax > 0 && FRAGMENT_FORMS.has(form) && words(body).length <= fragMax && !hasVerb(body);
  const emit = (b: Block, line: number, body: string, strength: Strength, form0: string, x: { lead?: string; fields?: string[]; end?: number } = {}): void => {
    const n = norm(body), lead = x.lead, fields = x.fields, form = fragmentOf(body, form0) ? 'fragment' : form0;
    if (n === '' || covered(n)) return;
    if (out.length >= MAX_STATEMENTS) { if (!capped) problems.push({ code: 'TOO_MANY_STATEMENTS', line }); capped = true; return; }
    const key = `${b.mod}\u0000${n}`, k = (seen.get(key) ?? 0) + 1;
    seen.set(key, k);
    if (k > 1) problems.push({ code: 'DUPLICATE', line });
    const modPath = b.mod === '' ? '' : b.mod, id = newId('requirement', `${doc}|${modPath}|${sha(n, 12)}${k > 1 ? `|${k}` : ''}`, () => false, 12);
    const t = cap(oneSpace(body), TEXT_MAX);
    out.push({ id, kind: 'free', text: t, status: 'proposed', source: `spec:${doc}`, doc, module: b.mod, ...(b.stage !== '' ? { stage: b.stage } : {}), line, ...(x.end !== undefined && x.end > line ? { end: x.end } : {}), strength, form, fp: sha(n, 16), ...(lead !== undefined ? { lead: cap(oneSpace(lead), 200) } : {}), ...(fields !== undefined ? { fields } : {}) });
    emitted.set(b.mod, (emitted.get(b.mod) ?? 0) + 1);
    counts[form] = (counts[form] ?? 0) + 1; counts[strength] = (counts[strength] ?? 0) + 1;
    if (body.length > LONG) problems.push({ code: 'LONG_STATEMENT', line });
    if (lex !== null && strength === 'mandatory' && lex.mandatory.hits(words(body)) - lex.prohibition.hits(words(body)) >= 2) problems.push({ code: 'MULTI_MODAL', line });
  };
  const skip = (line: number, body: string): void => { if (skipped.length < MAX_SKIPPED && words(body).length >= 4 && !covered(norm(body))) skipped.push({ line, text: cap(oneSpace(body), 160) }); };
  const loose: Block[] = []; // list items that no lead-in claimed: read afterwards when their module has no statement at all
  const emitted = new Map<string, number>();
  const normal = (b: Block): void => {
    if (b.kind === 'bullet') loose.push(b);
    const sents = st.splitOn === 'block' ? [{ text: b.text, start: 0 }] : splitSentences(b.text, lex?.abbr ?? new Set(), lex?.openers);
    for (const s of sents) {
      const line = lineOf(b, s.start), end = lineOf(b, s.start + s.text.length - 1), strength = strengthOf(s.text, b.note);
      if (strength !== null) emit(b, line, s.text, strength, b.kind === 'table' ? 'table' : 'modal', { end });
      else if (b.kind === 'table' && lex !== null && b.parts.length > 0 && profile.statements.id.test(b.idCell) && s.text.length > b.idCell.length + 3) emit(b, line, s.text, 'mandatory', 'declarative', { end });
      else skip(line, s.text);
    }
  };
  let lead: Lead | null = null;
  const folds: ExtractResult['folds'] = [];
  /** the end of a list: when items were folded, the lead line becomes the statement, carrying them as its fields (its text holds them too, so an edit of an item changes the id and the fingerprint) */
  const closeLead = (): void => {
    if (lead !== null && lead.fold.length > 0 && lead.block !== null) {
      const items = lead.fold.slice(0, MAX_FIELDS).map((x) => cap(oneSpace(x), FIELD_CHARS)), head = lead.text.replace(/[:\s]+$/, '');
      emit(lead.block, lead.line, `${head}: ${items.join('; ')}`, lead.strength, 'attributes', { fields: items, end: lead.last });
      folds.push({ line: lead.line, text: cap(oneSpace(head), 160), fields: items });
    }
    lead = null;
  };
  const listModules = new Set<string>(); // modules where a list was read as requirements: a titled list later in the same module is one too
  for (const [bi, b] of blocks.entries()) {
    // a list that opens a module, right after its heading, is the module's list of requirements
    if (b.kind === 'bullet' && b.first && b.mod !== '' && (lead === null || lead.mod !== b.mod)) { closeLead(); lead = { mod: b.mod, strength: 'mandatory', text: rows.get(b.mod)?.title ?? '', to: b.from, block: null, line: 0, fold: [], last: 0 }; listModules.add(b.mod); }
    if (b.kind === 'bullet' && lead !== null && lead.mod === b.mod && b.from - lead.to <= 3) {
      lead.to = b.to;
      const own = strengthOf(b.text, b.note), line = (b.parts[0] as { line: number }).line, end = (b.parts[b.parts.length - 1] as { line: number }).line;
      if (own !== null) emit(b, line, b.text, own, 'modal', { lead: lead.text, end });
      else if (lead.block !== null && b.text.split(/\s+/).length <= ATTR_WORDS && !hasVerb(b.text)) { lead.fold.push(b.text.replace(/[.;,\s]+$/, '')); lead.last = end; } // an attribute of the lead statement
      else emit(b, line, b.text, lead.strength, infinitive(b.text) ? 'infinitive' : 'lead-in-list', { lead: lead.text, end });
      continue;
    }
    closeLead();
    const nextB = blocks[bi + 1];
    const titled = b.kind === 'para' && !b.note && !/[.;!?:]$/.test(b.text.trimEnd()) && b.text.split(/\s+/).length <= 8; // a short line with no end mark: a title of a list
    if (b.kind === 'para' && !b.note && (b.text.trimEnd().endsWith(':') || titled) && nextB?.kind === 'bullet' && nextB.mod === b.mod) {
      const sents = splitSentences(b.text, lex?.abbr ?? new Set(), lex?.openers), last = sents[sents.length - 1];
      const q = last === undefined ? null : (qualify(last.text) ?? qualify(b.text) ?? (titled && listModules.has(b.mod) ? 'mandatory' : null));
      if (q !== null) listModules.add(b.mod);
      for (const s of sents.slice(0, -1)) { const line = lineOf(b, s.start), strength = strengthOf(s.text, false); if (strength !== null) emit(b, line, s.text, strength, 'modal', { end: lineOf(b, s.start + s.text.length - 1) }); else skip(line, s.text); }
      if (last !== undefined && q !== null) {
        // a lead line that is itself normative, or asks for the data a thing carries, owns the verbless items under it as attributes; a title (`Alcances`) does not: its items are the requirements
        const attr = lex !== null && (strengthOf(last.text, false) !== null || lex.attrLead.has(words(last.text)));
        lead = { mod: b.mod, strength: q, text: last.text, to: b.to, block: attr ? { ...b, parts: [{ line: lineOf(b, last.start), off: 0 }] } : null, line: lineOf(b, last.start), fold: [], last: 0 };
        continue;
      }
      if (last !== undefined) normal({ ...b, text: last.text, parts: [{ line: lineOf(b, last.start), off: 0 }, ...b.parts.filter((p) => p.off > last.start).map((p) => ({ line: p.line, off: p.off - last.start }))] });
      continue;
    }
    normal(b);
  }
  closeLead();
  // a module whose own text holds no modal sentence and no claimed list, but holds list items, is a list of what the module does: its items are the requirements
  const bare = new Set([...rows.keys()].filter((m) => (emitted.get(m) ?? 0) === 0));
  for (const b of loose) if (bare.has(b.mod)) emit(b, (b.parts[0] as { line: number }).line, b.text, 'mandatory', infinitive(b.text) ? 'infinitive' : 'lead-in-list', { lead: rows.get(b.mod)?.title ?? '', end: (b.parts[b.parts.length - 1] as { line: number }).line });

  // ---- 3. the criteria reader's nodes, annotated; modules that were declared ----
  const normLines = (opts.reader?.length ?? 0) > 0 ? lines.map((l) => norm(l)) : [];
  const keep: Node[] = [];
  for (const n of opts.reader ?? []) {
    const body = typeof n.text === 'string' ? n.text : '', nn = norm(body), prefix = nn.split(' ').slice(0, 4).join(' ');
    // the line that holds the whole text and is the closest to it in length (a scenario name sits in a short line, not in a long table row that repeats it);
    // a text that wraps over lines has no such line: the first line that starts with, or holds, its first words
    let at = -1;
    if (nn !== '') for (const [i, l] of normLines.entries()) if (l.includes(nn) && (at < 0 || l.length < (normLines[at] as string).length)) at = i;
    if (at < 0 && prefix !== '') at = [normLines.findIndex((l) => l.startsWith(prefix)), normLines.findIndex((l) => l.includes(prefix))].find((x) => x >= 0) ?? -1;
    const line = at + 1;
    const strength = strengthOf(body, false) ?? 'mandatory';
    keep.push({ ...n, doc, module: line > 0 ? (lineMod[line] ?? '') : '', ...((line > 0 ? lineStage[line] : '') ? { stage: lineStage[line] as string } : {}), ...(line > 0 ? { line } : {}), strength: strength === 'informational' ? 'informational' : 'mandatory', form: 'criteria', fp: sha(nn, 16) });
    counts.criteria = (counts.criteria ?? 0) + 1;
  }
  const nodes = [...out, ...keep];
  const perModule = new Map<string, number>();
  for (const n of nodes) { const m = String(n.module ?? ''); perModule.set(m, (perModule.get(m) ?? 0) + 1); }
  const descendants = (id: string): number => [...rows.values()].filter((r) => r.id === id || r.id.startsWith(`${id}.`)).reduce((a, r) => a + (perModule.get(r.id) ?? 0), 0);
  // a declared name and a heading are the same module when one's content words (folded, stemmed, without articles and prepositions) hold the other's:
  // `SUBMÓDULO ARREGLO DE PAGO` and `SUBMÓDULO DE ARREGLOS DE PAGO`, `Billing` and `MODULE BILLING`
  const named = [...rows.values()].map((r) => [nameKey(r.title, lex), r] as const);
  const same = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => { const [small, big] = a.size <= b.size ? [a, b] : [b, a]; return small.size > 0 && [...small].every((w) => big.has(w)); };
  for (const title of mo.declared) {
    if (title === '') continue;
    const dk = nameKey(title, lex), row = dk.size === 0 ? undefined : named.find(([k]) => same(dk, k))?.[1];
    if (row === undefined) {
      if (rows.size >= 500) continue;
      const id = modId(doc, [title]);
      if (!rows.has(id)) rows.set(id, { id, doc, title: cap(oneSpace(title), 200), level: 1, parent: '', stage: '', line: 0, expected: true });
      problems.push({ code: 'DECLARED_EMPTY', detail: cap(oneSpace(title), 80) });
    } else {
      rows.set(row.id, { ...row, expected: true });
      if (descendants(row.id) === 0) problems.push({ code: 'DECLARED_EMPTY', line: row.line, detail: cap(oneSpace(row.title), 80) });
    }
  }
  if (rows.size === 0) problems.push({ code: 'NO_MODULES' });
  // what comes before the first module marker is the document's own general part: a module of its own, `(general)`, never an unplaced remainder
  const before = nodes.filter((n) => n.module === '');
  if (before.length > 0) {
    const id = `smod:${doc}:general`, firstAt = Math.min(...before.map((n) => Number(n.line) || Infinity));
    for (const n of before) n.module = id;
    rows.set(id, { id, doc, title: '(general)', level: 0, parent: '', stage: '', line: Number.isFinite(firstAt) ? firstAt : 0 });
  }
  if (lex === null || !lex.usable) problems.push({ code: 'NO_LEXICON' });
  else if (nodes.length === 0) problems.push({ code: 'NO_MODAL_FOUND' });
  return { nodes, modules: [...rows.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), problems, counts, skipped, folds };
}
