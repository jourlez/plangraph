// Decision register reader: rows of Markdown tables whose first cell is an id (`TES-02`: 2 to 5 capital letters, a hyphen, digits; or `R-Q1`: up to 5 capital letters, a hyphen, one or two capital letters, digits) become open items.
// Pure: texts are handed in, nothing here touches the disk, the store, prints or exits; the command (src/commands/register-io.ts) does that.
// Status words (Spanish and English, accents ignored) map to `open` or `done`; the original word is kept as `status_text`. A word that is not
// known is UNKNOWN_STATUS: the item is kept open (never closed on a guess) and the problem is reported. Row text that names criteria through a
// spec stem (`gadget-rules:CA12`, `gadget-rules CA12`) or a project prefix (`PAT-CA1`) is resolved by the ref resolver of `ingest trace`
// (resolveTrace); a ref that does not resolve is reported (UNRESOLVED_REF, AMBIGUOUS_REF), never linked. A bare ref with no spec named is
// not looked for: without a spec it could mean any spec, and register ids have the same shape.
import { resolveTrace } from './trace.ts';
import type { TraceRequirement } from './trace.ts';
import { oneLine } from '../sanitize.ts';

export const ID_RE = /^(?:[A-Z]{2,5}-\d+|[A-Z]{1,5}-[A-Z]{1,2}\d+)$/; // `TES-02`, and an area letter with a kind letter: `R-Q1`, `CT-Q10`, `P-C3`
const NEAR_ID_RE = /^(?:[A-Za-z]{2,5}-\d+|[A-Za-z]{1,5}-[A-Za-z]{1,3}\d+)[A-Za-z0-9._]*$/; // looks like an id but is not one (`tes-02`, `TES-02b`): UNREADABLE_ROW, never silently dropped
export type RegStatus = 'open' | 'done';
const strip = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
const CLOSED = new Set(['RESOLVED', 'APPLIED', 'CLOSED', 'DONE', 'DECIDED', 'RESUELTO', 'RESUELTA', 'APLICADO', 'APLICADA', 'CERRADO', 'CERRADA', 'HECHO', 'DECIDIDO', 'DECIDIDA']);
const OPEN = new Set(['OPEN', 'PARTIAL', 'PENDING', 'IN-PROGRESS', 'ABIERTO', 'ABIERTA', 'PARCIAL', 'PENDIENTE', 'EN-CURSO', 'BLOCKED', 'BLOQUEADO', 'BLOQUEADA']);
const OPEN_PREFIX = /^(OPEN|ABIERTO|ABIERTA|PENDING|PENDIENTE)-[A-Z0-9-]+$/;
const MAX_WORDS = 40;
/** The words of a cell: accents and case ignored, edge punctuation (`.`, `!`, dashes, brackets, `/`, `*`, `_`, backticks) dropped, inner hyphens kept (`OPEN-LEGAL`). */
const wordsOf = (cell: string): string[] => strip(cell.slice(0, 400)).split(/[^A-Z0-9-]+/).map((t) => t.replace(/^-+|-+$/g, '')).filter(Boolean).slice(0, MAX_WORDS);
const openWord = (w: string): boolean => OPEN.has(w) || OPEN_PREFIX.test(w);
const openIn = (ws: readonly string[]): boolean => ws.some(openWord) || ws.some((w, i) => i > 0 && OPEN.has(`${ws[i - 1]}-${w}`)); // also `EN CURSO` and `IN PROGRESS`
/**
 * `open`, `done`, or null for a word that is not known. Any open word anywhere in the cell makes it open (`APLICADO (OPEN-LEGAL)`, `RESOLVED
 * (pending legal review)`): a status is never closed over an open word. Otherwise the first word decides.
 */
export function statusOf(cell: string): RegStatus | null {
  const ws = wordsOf(cell);
  if (!ws.length) return null;
  if (openIn(ws)) return 'open';
  return CLOSED.has(ws[0] as string) ? 'done' : null;
}
/** The whole cell is one status word (or `EN CURSO`, `IN PROGRESS`): the only cell form accepted when a table has no status header. */
const isStatusWord = (cell: string): boolean => { const ws = wordsOf(cell); return (ws.length === 1 || (ws.length === 2 && OPEN.has(ws.join('-')))) && statusOf(cell) !== null; };

export interface RegItem { ref: string; area: string; text: string; status: RegStatus; status_text: string; owner?: string; file: string; line: number; refs: string[] }
export interface RegProblem { code: 'UNREADABLE_ROW' | 'UNKNOWN_STATUS' | 'AMBIGUOUS_ID' | 'DUPLICATE_SOURCE' | 'UNRESOLVED_REF' | 'AMBIGUOUS_REF'; file: string; ref?: string; line?: number; detail?: string }

const MAX_CELL = 1000, MAX_TEXT = 500, MAX_LINE = 8000;
function cellsOf(line: string): string[] {
  const t = line.trim().replace(/^\|/, '').replace(/\|$/, ''), out: string[] = [];
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    const c = t[i] as string;
    if (c === '\\' && t[i + 1] === '|') { cur += '|'; i++; } else if (c === '|') { out.push(cur.trim()); cur = ''; } else cur += c;
  }
  out.push(cur.trim());
  return out;
}
const isSep = (cells: string[]): boolean => cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c) || c === '');
const plain = (c: string): string => c.slice(0, 4000).replace(/[*_`]/g, '').replace(/<[^>\n]{0,200}>/g, '').trim(); // bounded: a run of `<` is linear
const find = (head: string[], re: RegExp): number => head.findIndex((h) => re.test(strip(h)));
const STATUS_H = /STATUS|ESTADO/, OWNER_H = /OWNER|RESPONSABLE|DUENO|PROPIETARIO|ASIGNADO/, TEXT_H = /DECISION|QUESTION|PREGUNTA|DESCRIPTION|DESCRIPCION|TEMA|TOPIC|ITEM|ASUNTO|TEXT|PUNTO/;

const hasPipe = (l: string): boolean => l.includes('|') && l.length <= MAX_LINE * 2;
/**
 * Items of the tables of one document, and the problems. A table is a block of lines with `|`: one that starts with `|`, or one whose second line
 * is an alignment row (`---|---`), so a table without outer pipes counts. A row whose first cell is not an id (a header, a note row) says nothing;
 * a table that yields no row and no other problem is one UNREADABLE_ROW (at its first line). Tables inside code fences are not read.
 */
export function parseRegister(text: string, file: string): { items: RegItem[]; problems: RegProblem[] } {
  const items: RegItem[] = [], problems: RegProblem[] = [], lines = text.split('\n');
  let inFence = false;
  for (let n = 0; n < lines.length;) {
    const raw = lines[n] as string;
    if (/^\s*(```|~~~)/.test(raw)) { inFence = !inFence; n++; continue; }
    if (inFence || !hasPipe(raw)) { n++; continue; }
    let end = n;
    while (end < lines.length && hasPipe(lines[end] as string) && !/^\s*(```|~~~)/.test(lines[end] as string)) end++;
    const block = lines.slice(n, end), sepAt = block.findIndex((l, i) => i > 0 && isSep(cellsOf(l)));
    const tableLike = sepAt > 0 || /^\s*\|/.test(block[0] as string);
    if (tableLike) {
      const before = items.length + problems.length, head = sepAt > 0 ? cellsOf(block[sepAt - 1] as string) : null;
      for (let k = sepAt > 0 ? sepAt + 1 : 0; k < block.length; k++) {
        const ln = block[k] as string, cells = cellsOf(ln);
        if (isSep(cells)) continue;
        rowOf(cells, ln, n + k + 1, head && head.length > 1 ? head : null, file, items, problems);
      }
      if (items.length + problems.length === before) problems.push({ code: 'UNREADABLE_ROW', file, line: n + 1, detail: 'table without register rows' });
    }
    n = end;
  }
  return { items, problems };
}
function rowOf(cells: string[], raw: string, line: number, head: string[] | null, file: string, items: RegItem[], problems: RegProblem[]): void {
  if (raw.length > MAX_LINE) { problems.push({ code: 'UNREADABLE_ROW', file, line }); return; }
  const id = plain(cells[0] ?? '');
  if (!ID_RE.test(id)) {
    if (NEAR_ID_RE.test(id) && head) problems.push({ code: 'UNREADABLE_ROW', file, line, ref: id.slice(0, 40) });
    return;
  }
  if (cells.length < 2 || cells.slice(1).every((c) => !plain(c))) { problems.push({ code: 'UNREADABLE_ROW', file, line, ref: id }); return; }
  const hs = head ?? [], statusHeader = hs.length ? find(hs, STATUS_H) : -1;
  let sc = statusHeader;
  if (sc < 0 && !hs.some((h) => STATUS_H.test(strip(h)))) sc = cells.findIndex((c, i) => i > 0 && isStatusWord(c)); // no status header: only a cell that is a status word and nothing else
  const oc = hs.length ? find(hs, OWNER_H) : -1, tc = hs.length ? find(hs, TEXT_H) : -1;
  const statusText = sc > 0 ? plain(cells[sc] ?? '').slice(0, 120) : '', st = sc > 0 ? statusOf(cells[sc] ?? '') : null;
  if (st === null) problems.push({ code: 'UNKNOWN_STATUS', file, line, ref: id });
  const owner = oc > 0 ? plain(cells[oc] ?? '').slice(0, 80) : '';
  const others = cells.map((c, i) => [c, i] as const).filter(([c, i]) => i > 0 && i !== sc && i !== oc && plain(c));
  const body = tc > 0 && plain(cells[tc] ?? '') ? (cells[tc] as string) : (others.sort((a, b) => b[0].length - a[0].length)[0]?.[0] ?? '');
  const scan = cells.slice(1).map((c) => c.slice(0, MAX_CELL)).join(' ');
  items.push({ ref: id, area: id.slice(0, id.indexOf('-')), text: oneLine(plain(body), MAX_TEXT), status: st ?? 'open', status_text: statusText, ...(owner ? { owner } : {}), file, line, refs: refsOf(scan, id) });
}

// ---- refs named in a row ----
const REF_BODY = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/;
const PREFIXED = /^[A-Z][A-Z0-9]{1,5}-[A-Z]/;
const MAX_TOKEN = 200, MAX_TOKENS = 2000;
const LEAD = new Set([...'("\'`*_[<']), TRAIL = new Set([...')"\'`*_],;.>!?']);
/** Edge punctuation off, one pass each way (never a regular expression over a long run). A token longer than MAX_TOKEN is not a ref and gives ''. */
const trimTok = (t: string): string => {
  if (t.length > MAX_TOKEN) return '';
  let a = 0, b = t.length;
  while (a < b && LEAD.has(t[a] as string)) a++;
  while (b > a && TRAIL.has(t[b - 1] as string)) b--;
  return t.slice(a, b);
};
const stemOf = (s: string): string => { const b = s.slice(s.lastIndexOf('/') + 1); return (/\.md$/i.test(b) ? b.slice(0, -3) : b).toLowerCase(); };
/** Refs of a row as the resolver of `ingest trace` takes them: `stem:REF` (a qualifier may be a path), `PREFIX-CAn`, or `REF` right after a word. A bare ref the resolver cannot place is kept as is only after a word (the caller keeps those whose word is a known stem). */
export function refsOf(text: string, own: string): string[] {
  const toks = text.split(/\s+/).filter(Boolean).slice(0, MAX_TOKENS), out: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = trimTok(toks[i] as string);
    const c = t.lastIndexOf(':');
    if (c > 0 && c < t.length - 1) {
      const q = t.slice(0, c), r = t.slice(c + 1);
      if (REF_BODY.test(r) && /\d/.test(r) && !q.includes('//') && !q.includes(':') && /^[\w./-]+$/.test(q) && r !== own) out.push(`${q}:${r}`);
      continue;
    }
    if (!REF_BODY.test(t) || !/\d/.test(t) || t === own) continue;
    if (PREFIXED.test(t)) { out.push(t); continue; }
    const prev = i > 0 ? trimTok(toks[i - 1] as string) : '';
    if (prev && /^[\w./-]+$/.test(prev)) out.push(`\u0001${prev}\u0001${t}`); // marker: resolved only when the word is a known spec stem
  }
  return [...new Set(out)];
}

/** Resolves the refs of every item against the criteria (same resolver as trace). `\u0001word\u0001REF` becomes `stem:REF` when the word is a spec stem with criteria, and is dropped silently otherwise. */
export function resolveRegisterRefs(items: readonly RegItem[], requirements: readonly TraceRequirement[]): { links: Array<{ from: string; to: string }>; problems: RegProblem[] } {
  const stems = new Set(requirements.flatMap((r) => (typeof r.source === 'string' ? [stemOf(r.source.split('#')[0] as string)] : [])));
  const weak: RegProblem[] = [];
  const tasks = items.flatMap((it) => {
    const coverage = it.refs.flatMap((r) => {
      if (!r.startsWith('\u0001')) return [r];
      const [, w, ref] = r.split('\u0001') as [string, string, string];
      const st = stemOf(w);
      if (!stems.has(st)) return [];
      if (st.length >= 8 && st.includes('-')) return [`${st}:${ref}`]; // a bare ref after a stem word links only for a distinctive stem (rules, plan, data are common words)
      weak.push({ code: 'UNRESOLVED_REF', file: it.file, ref: it.ref, detail: `${w} ${ref}` });
      return [];
    });
    return coverage.length ? [{ key: it.ref, plan: it.file, coverage, enabling: false, specPaths: [] as string[] }] : [];
  });
  const res = resolveTrace({ tasks, requirements: [...requirements] });
  const problems: RegProblem[] = [
    ...weak,
    ...res.unresolved.map((u): RegProblem => ({ code: 'UNRESOLVED_REF', file: items.find((i) => i.ref === u.key)?.file ?? '', ref: u.key, detail: u.ref })),
    ...res.ambiguous.map((a): RegProblem => ({ code: 'AMBIGUOUS_REF', file: items.find((i) => i.ref === a.key)?.file ?? '', ref: a.key, detail: a.ref })),
  ];
  return { links: res.links, problems };
}

/**
 * One item per id over the documents of a run. Rules: the same id in two places with the same text and status is one item. A document that
 * holds every id of another document of the run and more is a merged copy: for an id both hold, the part wins and the merged copy is reported
 * once (DUPLICATE_SOURCE, with the count). Any other disagreement on an id (two parts, or one file twice) is AMBIGUOUS_ID: no item is made.
 */
export function mergeRegisters(docs: ReadonlyArray<{ file: string; items: readonly RegItem[] }>): { items: RegItem[]; problems: RegProblem[] } {
  const ids = new Map(docs.map((d) => [d.file, new Set(d.items.map((i) => i.ref))] as const));
  const merged = new Set<string>();
  for (const d of docs) for (const o of docs) if (o.file !== d.file) { const a = ids.get(d.file) as Set<string>, b = ids.get(o.file) as Set<string>; if (b.size && b.size < a.size && [...b].every((x) => a.has(x))) merged.add(d.file); }
  const problems: RegProblem[] = [], by = new Map<string, RegItem[]>();
  for (const d of docs) for (const i of d.items) { const l = by.get(i.ref); if (l) l.push(i); else by.set(i.ref, [i]); }
  const dup = new Map<string, number>(), out: RegItem[] = [];
  const same = (a: RegItem, b: RegItem): boolean => a.text === b.text && a.status === b.status && a.status_text === b.status_text;
  for (const [ref, all] of [...by].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const parts = all.filter((i) => !merged.has(i.file)), copies = all.filter((i) => merged.has(i.file));
    let pool = parts.length ? parts : copies;
    const known = pool.filter((i) => i.status_text !== ''); // a row with no status cell (an annex table: `id | file:line | suggested wording`) never contradicts the register row that has one
    if (known.length && known.length < pool.length) pool = known;
    if (parts.length) for (const c of copies) dup.set(c.file, (dup.get(c.file) ?? 0) + 1);
    if (pool.every((i) => same(i, pool[0] as RegItem))) out.push(pool[0] as RegItem);
    else problems.push({ code: 'AMBIGUOUS_ID', file: (pool[0] as RegItem).file, ref, detail: [...new Set(pool.map((i) => i.file))].length > 1 ? 'in several documents' : 'twice in one document' });
  }
  for (const [file, n] of [...dup].sort((a, b) => (a[0] < b[0] ? -1 : 1))) problems.push({ code: 'DUPLICATE_SOURCE', file, detail: `${n} id(s) also in parts` });
  return { items: out, problems };
}
