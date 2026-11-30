// Decisions-made lists (ids from config `decisions.id_pattern`, default `K11`, `D3`, `DEC-3`, `ADR-7`: a table or a bullet list whose lines give id, title, status and the spec line the decision came
// from) to `decision` nodes. A line cites a spec (`widget-rules.md:40`, `widget-rules CA12`, `CA12`) and often re-quotes the criterion: the quoted
// text is never stored. The node keeps the id, the title, the status and the cite, and links `affects` (attrs.why 'decision') to the criteria the
// cite names (resolved like plan coverage, see refresolve.ts). No requirement is created here. A cite that names no criterion id but quotes a
// fragment of a criterion links only when exactly one criterion of the cited spec holds the fragment. Pure: no I/O, no store writes; the caller
// (ingest docs) gives the stored requirements and writes the nodes. Text is untrusted data: printed fenced and capped by the caller.
import { newId } from '../store2/layout.ts';
import type { Node } from '../store2/pg.ts';
import { MAX_DOC_BYTES, cleanSource } from './adr.ts';
import { DEFAULT_DECISION_FORMAT, type DecisionFormat } from './formats.ts';
import { ROW_MAX, criteriaOf, knownStems, refsInDetailed, resolveRefs, specOf, stemOf, type ReqLite } from './refresolve.ts';

/** `ref` is the decision id ('' for a generated entry that names none). `gen`: a generated entry (`- [text](specs/stem.md#anchor) **Title.** ...`): its spec stem, the link fragment, the cite as a repo path, the text of the entry (scanned, never stored) and the marker phrase. */
export interface ListRow { ref: string; title: string; statusText: string; cite: string /* generated entry: the href as written */; line: number; gen?: { fragment: string; text: string; decided: boolean; held: boolean; titleSeed: string; bodySeed: string } }
export interface DecisionProblem { code: 'TOO_LARGE' | 'UNREAD_ID' | 'DUP_REF' | 'UNKNOWN_REF' | 'AMBIGUOUS_REF' | 'NO_LINK' | 'ROW_TOO_LONG' | 'BAD_HREF'; ref?: string; line?: number; message: string }
/** `generated`: the list has generated entries and was read whole (nothing too long, not too large): the caller may drop nodes of this list that this parse no longer makes. */
export interface DecisionList { nodes: Node[]; problems: DecisionProblem[]; rows: number; generated: boolean }

const TITLE_MAX = 300, CITE_MAX = 200, GEN_MAX = 20000;
// A generated entry: a bullet that starts with a link to a document anchor (config `decisions.entry_pattern`), `- [A12](specs/stem.md#L985) **Title.** question ... **Decisión tomada K11 (2020):** ...`
const fragOf = (f: string): string => (/^L\d+$/.test(f) ? ` ${f}` : f ? ` #${f}` : '');
/** A pending or negated answer: the words `mapStatus` keeps as proposed, but only when they OPEN the answer (`pendiente de aprobación`), not anywhere in it (`solo cargos pendientes`). */
const HELD = /^(?:a[uú]n\s+|todav[ií]a\s+|still\s+)?(?:pendient|pending|parcial|partial|abiert|open\b|propuest|proposed|por decidir|tbd|(?:no|sin|not|un|not yet)\s*-?\s*(?:acept|aprob|approv|accept|resuelt|resolv|decid|cerrad|closed))/i;
/** The answer marker of an entry: the first answer marker (`Decisión tomada`, `Decision made`, `Decided`, or the configured words) that opens a segment (start, after `.?!:;)` or emphasis marks), never one inside a sentence (`la decisión tomada`, `sin decisión tomada`, `no hay decisión tomada`). */
function markerOf(raw: string, fmt: DecisionFormat): { m: RegExpExecArray; held: boolean } | null {
  for (const m of raw.matchAll(fmt.marker)) {
    const before = raw.slice(Math.max(0, (m.index as number) - 40), m.index).trimEnd(), c = before.slice(-1);
    if (before !== '' && !'*_.?!:;)»"”'.includes(c)) continue;
    const after = raw.slice((m.index as number) + m[0].length, (m.index as number) + m[0].length + 80).replace(/^[\s:.,;)*_-]+/, '');
    return { m: m as RegExpExecArray, held: HELD.test(after) };
  }
  return null;
}
const tidy = (s: string): string => s.replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
/** `s` without its trailing characters of class `c` (one character tested at a time): linear, where `/[c]+$/` is quadratic on a long run that does not reach the end. */
const dropEnd = (s: string, c: RegExp): string => { let e = s.length; while (e > 0 && c.test(s[e - 1] as string)) e--; return s.slice(0, e); };
const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function cells(line: string): string[] {
  const out: string[] = []; let cur = '';
  for (let i = 0; i < line.length; i++) { const c = line[i] as string; if (c === '\\' && line[i + 1] === '|') { cur += '|'; i++; } else if (c === '|') { out.push(cur); cur = ''; } else cur += c; }
  out.push(cur);
  if (out[0]?.trim() === '') out.shift();
  if (out.length && out[out.length - 1]?.trim() === '') out.pop();
  return out.map((c) => c.trim());
}

/** A token shaped like a decision id (one to three capitals, an optional `-`, digits): a table row or bullet that starts with one the id pattern
 *  refuses is UNREAD_ID, so a list numbered `K1` under the default pattern is said, not skipped silently. Criteria ids (`CA1`, `AC-1`) are not. */
const ID_SHAPE = /^[A-Z]{1,3}-?\d{1,6}$/, CRIT_SHAPE = /^(?:CA|AC)-?\d/;
const UNREAD_BULLET = /^(?:[-*+]|\d{1,3}[.)])[ \t]+\**([A-Z]{1,3}-?\d{1,6})(?![A-Za-z0-9])/;
/** The rows of a decisions-made list: table rows whose first cell is an id, and bullets that start with one; `unread` the rows that start
 *  with an id-shaped token the pattern refuses. Never throws. */
export function parseDecisionRows(text: string, fmt: DecisionFormat = DEFAULT_DECISION_FORMAT): { rows: ListRow[]; dups: string[]; long: number[]; unread: Array<{ line: number; token: string }> } {
  const rows: ListRow[] = [], dups: string[] = [], long: number[] = [], seen = new Set<string>(), unread: Array<{ line: number; token: string }> = [];
  let cols = { title: 1, status: 2, cite: 3 };
  const put = (r: ListRow): void => { if (seen.has(r.ref)) { dups.push(r.ref); return; } seen.add(r.ref); rows.push(r); };
  let fence = false;
  text.replace(/\r\n?/g, '\n').split('\n').forEach((raw, i) => {
    const l = raw.trim();
    if (l.startsWith('```') || l.startsWith('~~~')) { fence = !fence; return; }
    if (fence) return;
    if (l.length > GEN_MAX) { // checked for length first: a line over the cap is never run through the whole entry pattern, only its first 2000 characters
      const top = l.slice(0, 2000);
      if (fmt.entry.test(top) || /^[-*+]\s+\[[^\]]{0,200}\]\(/.test(top)) { long.push(i + 1); return; }
    }
    const head = l.length > GEN_MAX ? null : fmt.entry.exec(l);
    if (head) {
      const href = head[1] ?? '', hash = href.indexOf('#'), target = hash < 0 ? href : href.slice(0, hash), fragment = hash < 0 ? '' : href.slice(hash + 1);
      if (/\.md$/i.test(target)) {
        const raw = l.slice(head[0].length).trim(), body = raw.replace(/\*\*|__|`/g, ' ').replace(/\s+/g, ' ').trim();
        const k = markerOf(raw, fmt), bold = /^(?:[-*+]\s+)?\*\*(.+?)\*\*/.exec(raw), t = dropEnd(tidy(bold?.[1] ?? ''), /[.:\s]/), m = k?.m;
        const statusText = m ? `${m[1]}${m[2] ? ` ${m[2]}` : ''}${m[m.length - 1] ? ` (${(m[m.length - 1] as string).trim()})` : ''}` : '';
        const named = t && !new RegExp(fmt.marker.source, 'iu').test(t) ? t : '';
        rows.push({ ref: m?.[2] ?? '', title: named || `${stemOf(target)}${fragOf(fragment)}`, statusText, cite: target, line: i + 1, gen: { fragment, text: body, decided: m !== undefined, held: k?.held ?? false, titleSeed: (named || body.slice(0, 120)).toLowerCase().replace(/\s+/g, ' ').trim(), bodySeed: body.slice(0, 120).toLowerCase() } });
        return;
      }
    }
    if (l.length > ROW_MAX && (fmt.tableHead.test(l) || fmt.bulletHead.test(l))) { long.push(i + 1); return; } // a decision row too long to read: reported, never cut
    if (l.startsWith('|')) {
      const c = cells(l), first = tidy(c[0] ?? '');
      if (fmt.id.test(first)) { put({ ref: first, title: tidy(c[cols.title] ?? ''), statusText: tidy(c[cols.status] ?? ''), cite: tidy(c[cols.cite] ?? ''), line: i + 1 }); return; }
      if (ID_SHAPE.test(first) && !CRIT_SHAPE.test(first)) { unread.push({ line: i + 1, token: first }); return; } // an id the pattern refuses (`K1` under the default): said, never silent
      const idx = (re: RegExp): number => c.findIndex((x, k) => k > 0 && re.test(x.toLowerCase()));
      const t = idx(/t[ií]tulo|title|decisi[oó]n|decision/), s = idx(/estado|status/), f = idx(/fuente|source|origen|spec|l[ií]nea|line/);
      if (t > 0 || s > 0 || f > 0) cols = { title: t > 0 ? t : 1, status: s > 0 ? s : 2, cite: f > 0 ? f : 3 };
      return;
    }
    const b = fmt.bullet.exec(l);
    if (!b) { const u = UNREAD_BULLET.exec(l)?.[1]; if (u !== undefined && !CRIT_SHAPE.test(u)) unread.push({ line: i + 1, token: u }); return; }
    const rest = l.slice(b[0].length), st = /\b(?:estado|status)\s*:\s*([^;|—–]+)/i.exec(rest);
    // the cite label and all after it. As `label\s*:.*$` read it, only a label after the last U+2028/U+2029 reaches the end of the line, so the
    // search starts there: one linear pass (the regex retried every earlier label to the end of the line: quadratic)
    let brk = -1; for (let k = 0; k < rest.length; k++) { const x = rest.charCodeAt(k); if (x === 0x2028 || x === 0x2029) brk = k; }
    const cm = /(?:fuente|source|spec|origen)\s*:/i.exec(rest.slice(brk + 1)), cAt = cm ? brk + 1 + cm.index : -1;
    const cite = cm ? rest.slice(cAt + cm[0].length).trimStart() : '';
    const title = (cm ? rest.slice(0, cAt) : rest).replace(/\b(?:estado|status)\s*:\s*[^;|—–]+/i, '');
    const titleEnd = dropEnd(title, /[\s;|—–-]/);
    put({ ref: b[1] as string, title: tidy(titleEnd), statusText: tidy(st?.[1] ?? ''), cite: tidy(cite), line: i + 1 });
  });
  return { rows, dups, long, unread };
}

/** Whether a text is a decisions-made list by content: id rows (table or bullets) or generated entries (a link with a fragment, answered or not). A plain index of links to documents has neither. */
export function looksLikeDecisionsList(text: string, fmt: DecisionFormat = DEFAULT_DECISION_FORMAT): boolean {
  const { rows } = parseDecisionRows(text, fmt);
  return rows.length > 0;
}

/** A status word to a decision status; the original word stays in `status_text`. */
export function mapStatus(word: string): string {
  const s = word.toLowerCase();
  if (/rechaz|reject|descart/.test(s)) return 'rejected';
  if (/supersed|reemplaz|sustitu/.test(s)) return 'superseded';
  if (/deprec|obsolet/.test(s)) return 'deprecated';
  // pending, partial and negated words are checked before the accepting ones: `Pendiente de aprobación`, `no aceptada`, `parcialmente resuelta`
  if (/pendient|pending|parcial|partial|abiert|\bopen\b|propuest|proposed|por decidir|tbd|\b(?:no|sin|not|un|not yet)\s*-?\s*(?:acept|aprob|approv|accept|resuelt|resolv|decid|cerrad|closed)|\bsin\s+(?:aprob|decid|resol)/.test(s)) return 'proposed';
  if (/acept|accept|aprob|approv|decidid|decided|resuelt|resolved|cerrad|closed|vigente|applied|aplicad/.test(s)) return 'accepted';
  return 'proposed';
}

/** Whether a document has the shape of a decision record (Nygard section headings, or MADR front matter with a status): read as an ADR, never as a list. */
export function looksLikeAdr(text: string): boolean {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[0]?.trim() === '---') { const e = lines.findIndex((l, i) => i > 0 && l.trim() === '---'); if (e > 0 && lines.slice(1, e).some((l) => /^status\s*:/i.test(l))) return true; }
  return lines.some((l) => /^#{2,6}\s+(?:status|estado|context|contexto|decision|decisi[oó]n|consequences|consecuencias|decision outcome)\s*#*\s*$/i.test(l.trim()));
}

const norm = (s: string): string => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const quotes = (s: string): string[] => [...s.matchAll(/"([^"]{12,})"|“([^”]{12,})”|«([^»]{12,})»/g)].map((m) => norm((m[1] ?? m[2] ?? m[3]) as string)).filter((q) => q.length >= 12);
/** The stem a cite names: a `.md` path or a known stem word. */
export function citeStem(cite: string, stems: ReadonlySet<string>): string | undefined {
  for (const m of cite.matchAll(/[A-Za-z0-9._/-]+/g)) { const w = m[0], st = stemOf(w); if (stems.has(st) || (/\.md$/i.test(w) && st)) return st; }
  return undefined;
}

/** The repo path an href names, from the list's folder; null for anything that is not a plain relative path (a scheme, a colon, a leading slash, a `..` that leaves the repository, a backslash). */
export function resolveHref(dir: string, href: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.includes(':') || href.startsWith('/') || href.includes('\\') || href.includes('%')) return null;
  const out = dir.split('/').filter(Boolean);
  for (const seg of href.split('/')) { if (seg === '' || seg === '.') continue; if (seg === '..') { if (!out.length) return null; out.pop(); } else out.push(seg); }
  return out.join('/');
}
const wholeWord = (id: string): RegExp => new RegExp(`(?<![A-Za-z0-9_-])${id}(?![A-Za-z0-9_])`);
/** One node for a generated entry. `seed` and `stem` come from the caller (list path + spec stem + id, or + title when the entry has no id; never the line, which only goes into `spec_line`). `ref` is the decision id when the entry names one. Only the title, the status words and the cite are stored; the spec holds the decision. Status: accepted when the answer marker opens a segment, proposed when the words after it say pending or partial. Links `affects` (why 'decision'), only when the href is a relative path to a stored spec: to the criteria of that spec whose own text names the same id (whole word), and to the criterion ids the entry writes (the spec's stem qualifies a bare one). Never from line numbers. */
function genNode(row: ListRow, seed: string, stem: string, cite: string | null, known: boolean, here: string, source: string | undefined, reqs: readonly ReqLite[], crit: readonly ReqLite[], stems: ReadonlySet<string>, problems: DecisionProblem[]): Node {
  const g = row.gen as NonNullable<ListRow['gen']>, who = row.ref || `${stem}${fragOf(g.fragment)}`, to = new Set<string>();
  if (!known) problems.push({ code: 'BAD_HREF', ref: who, line: row.line, message: `${who} cites a href that is not a relative path to a stored spec: no link` });
  else {
    if (row.ref) { const re = wholeWord(row.ref); for (const c of crit) if (typeof c.source === 'string' && stemOf(c.source) === stem && typeof c.text === 'string' && re.test(c.text)) to.add(c.id); }
    const { refs, competing } = refsInDetailed(g.text, stems, stem);
    for (const c of competing) problems.push({ code: 'AMBIGUOUS_REF', ref: who, line: row.line, message: `${who} cites ${c} with two different specs around it: name one` });
    const r = resolveRefs(reqs, refs);
    for (const ids of r.ids.values()) for (const id of ids) to.add(id);
    for (const u of r.unresolved) problems.push({ code: 'UNKNOWN_REF', ref: who, line: row.line, message: `${who} cites ${u}, no such criterion is stored` });
    for (const a of r.ambiguous.keys()) problems.push({ code: 'AMBIGUOUS_REF', ref: who, line: row.line, message: `${who} cites ${a}, more than one spec holds it: name the spec` });
  }
  if (!to.size) problems.push({ code: 'NO_LINK', ref: who, line: row.line, message: `${who} names no criterion` });
  const n: Node = { id: newId('decision', `${here}/${seed}`), title: cap(row.title, TITLE_MAX), status: g.decided && !g.held ? 'accepted' : 'proposed', derivation: 'extracted' };
  if (cite !== null) n.spec_line = cap(g.fragment ? `${cite}#${g.fragment}` : cite, CITE_MAX);
  if (row.ref) n.ref = row.ref;
  if (row.statusText) n.status_text = cap(row.statusText, 80);
  if (source !== undefined) n.source = source;
  if (to.size) n.links = [...to].sort().map((id) => ({ rel: 'affects', to: id, to_type: 'requirement', attrs: { why: 'decision' } }));
  return n;
}

/** Read one decisions-made list. `reqs` are the stored requirements (criteria with a ref). `path` is the repo path of the list. */
export function parseDecisionsList(text: string, path: string, reqs: readonly ReqLite[] = [], fmt: DecisionFormat = DEFAULT_DECISION_FORMAT): DecisionList {
  if (Buffer.byteLength(text) > MAX_DOC_BYTES) return { nodes: [], rows: 0, generated: false, problems: [{ code: 'TOO_LARGE', message: `decisions list over ${MAX_DOC_BYTES / 1024} KiB: not read` }] };
  const { rows, dups, long, unread } = parseDecisionRows(text, fmt), problems: DecisionProblem[] = [...dups.map((r) => ({ code: 'DUP_REF' as const, ref: r, message: 'an id repeats in the list: the first row is kept' })), ...long.map((n) => ({ code: 'ROW_TOO_LONG' as const, line: n, message: `row over ${ROW_MAX} characters: not read` })),
    ...unread.map((u) => ({ code: 'UNREAD_ID' as const, ref: u.token, line: u.line, message: `${u.token} is not a decision id under decisions.id_pattern: the row is not read (set the pattern)` }))];
  const stems = knownStems(reqs), crit = criteriaOf(reqs), source = cleanSource(path), here = source ?? path;
  const nodes: Node[] = [];
  const specs = new Set(reqs.filter((r) => typeof r.source === 'string').map((r) => specOf(r.source as string))), dir = here.includes('/') ? here.slice(0, here.lastIndexOf('/')) : '';
  const gens = rows.filter((r) => r.gen).map((row) => { const path = resolveHref(dir, row.cite); return { row, path, known: path !== null && specs.has(path), stem: stemOf(path ?? row.cite) }; });
  const bases = new Map<string, number>(), seeds = new Set<string>();
  const baseOf = (x: { row: ListRow; stem: string }): string => (x.row.ref ? `${x.stem}/${x.row.ref}` : `${x.stem}/t:${(x.row.gen as NonNullable<ListRow['gen']>).titleSeed}`);
  for (const x of gens) bases.set(baseOf(x), (bases.get(baseOf(x)) ?? 0) + 1);
  for (const row of rows) {
    const x = gens.find((y) => y.row === row);
    if (x) { // the seed is the same whatever the order or the line: an id or a title repeated in one spec seeds with its title and the start of its text too
      const gen = row.gen as NonNullable<ListRow['gen']>, seed = (bases.get(baseOf(x)) ?? 0) > 1 ? `${baseOf(x)}/t:${gen.titleSeed}/b:${gen.bodySeed}` : baseOf(x);
      if (seeds.has(seed)) { problems.push({ code: 'DUP_REF', ref: row.ref || `${x.stem}${fragOf(gen.fragment)}`, line: row.line, message: 'the same decision (same id or title and the same text start in one spec) repeats in the list: the first is kept' }); continue; }
      seeds.add(seed);
      nodes.push(genNode(row, seed, x.stem, x.path !== null ? x.path : null, x.known, here, source, reqs, crit, stems, problems)); continue;
    }
    const stem = citeStem(row.cite, stems), { refs, competing } = refsInDetailed(`${row.cite} ${row.title}`, stems, stem);
    for (const c of competing) problems.push({ code: 'AMBIGUOUS_REF', ref: row.ref, message: `${row.ref} cites ${c} with two different specs around it: name one` });
    const r = resolveRefs(reqs, refs);
    const to = new Set<string>();
    for (const ids of r.ids.values()) for (const id of ids) to.add(id);
    for (const u of r.unresolved) problems.push({ code: 'UNKNOWN_REF', ref: row.ref, message: `${row.ref} cites ${u}, no such criterion is stored` });
    for (const a of r.ambiguous.keys()) problems.push({ code: 'AMBIGUOUS_REF', ref: row.ref, message: `${row.ref} cites ${a}, more than one spec holds it: name the spec` });
    if (!refs.length && !competing.length) { // no id: a re-quoted fragment links when exactly one criterion of the cited spec holds it
      const qs = quotes(`${row.cite} ${row.title}`), pool = crit.filter((c) => (stem === undefined || (typeof c.source === 'string' && stemOf(c.source) === stem)) && typeof c.text === 'string');
      const hit = new Set(qs.flatMap((q) => pool.filter((c) => norm(c.text as string).includes(q)).map((c) => c.id)));
      if (hit.size === 1) for (const id of hit) to.add(id);
    }
    if (!to.size && !r.unresolved.length && !r.ambiguous.size && !competing.length) problems.push({ code: 'NO_LINK', ref: row.ref, message: `${row.ref} names no criterion` });
    const n: Node = { id: newId('decision', `${here}/${row.ref}`), ref: row.ref, title: cap(row.title || row.ref, TITLE_MAX), status: mapStatus(row.statusText), derivation: 'extracted' };
    if (row.statusText) n.status_text = cap(row.statusText, 80);
    if (row.cite) n.spec_line = cap(row.cite, CITE_MAX);
    if (source !== undefined) n.source = source;
    if (to.size) n.links = [...to].sort().map((id) => ({ rel: 'affects', to: id, to_type: 'requirement', attrs: { why: 'decision' } }));
    nodes.push(n);
  }
  return { nodes, problems, rows: rows.length, generated: gens.length > 0 && !problems.some((p) => p.code === 'ROW_TOO_LONG') };
}

/** The stored node `old` updated with the fields of `next`. Its links with attrs.why `why` are replaced by those of `next`; every other link is kept. */
export function mergeLinks(old: Node | undefined, next: Node, why: string): Node {
  const keep = (Array.isArray(old?.links) ? old.links as Array<{ attrs?: { why?: unknown } }> : []).filter((l) => l?.attrs?.why !== why);
  const { links, ...rest } = next, all = [...keep, ...(Array.isArray(links) ? links as unknown[] : [])];
  const out: Node = { ...(old ?? {}), ...rest };
  delete out.links;
  if (all.length) out.links = all;
  return out;
}
