// Document classifier: which kind of project document is this file, and does a reader in this build read it (`mined`).
// Pure: a path and the head of the file are handed in, nothing here touches the disk, prints or exits.
// Order (first match wins, the rule is returned in `rule`): 1. the config override `documents: [{path: glob, kind}]`; 2. the census RULES
// (lib/ingest/census.ts, reused through roleOf, not copied: vendored, spec, plan, generated, decision, errata, register, rule, source);
// 3. EXTRA_RULES below, for a text document the census calls plain `doc`: Spanish and English names and headings.
// `kind` is null for a file that is not a project document of these kinds (a plan, code, a test, configuration, a plain document).
import { roleOf, REGISTER_NAME } from './census.ts';
import { atxHeading } from './heading.ts';
import type { Role } from './census.ts';

export const DOC_KINDS = ['requirements', 'decisions', 'openitems', 'errata', 'rules', 'source', 'generated'] as const;
export type DocKind = (typeof DOC_KINDS)[number];
export interface DocumentSet { path: string; kind: DocKind }
export interface Classification { kind: DocKind | null; mined: boolean; why: string; rule: string; role: Role }

/** The kinds a reader reads in this build: criteria (`ingest requirements`), decisions (`ingest docs`), register rows (`ingest registers`), errata (`ingest errata`) and rules (`ingest rules`). `source` and `generated` are indexed only. */
export const MINED_KINDS: ReadonlySet<DocKind> = new Set<DocKind>(['requirements', 'decisions', 'openitems', 'errata', 'rules']);

// ---- config: documents ----
const MAX_SETS = 200, MAX_GLOB = 200;
/** A glob is repo-relative: no leading `/`, no `..` segment, no backslash, no NUL, bounded. Only `*`, `**` and `?` are special; nothing is expanded by a shell. */
export function globProblem(g: unknown): string | null {
  if (typeof g !== 'string' || !g || g.length > MAX_GLOB) return 'a glob of 1 to 200 characters';
  if (g.startsWith('/') || /^[A-Za-z]:/.test(g) || g.includes('\\') || g.includes('\0')) return 'a repo-relative glob';
  if (g.split('/').some((s) => s === '..')) return 'no ".." segment';
  if (g.split('/').some((s) => s.includes('**') && s !== '**')) return '"**" only as a whole segment';
  return null;
}
/** The validated list, or `bad` when the key is not usable (the caller prints `BAD_CONFIG documents` once; no value is ever echoed). Never throws. */
export function readDocumentSets(raw: unknown): { sets: DocumentSet[]; bad: boolean } {
  if (raw === undefined) return { sets: [], bad: false };
  if (!Array.isArray(raw) || raw.length > MAX_SETS) return { sets: [], bad: true };
  const sets: DocumentSet[] = [];
  for (const e of raw as unknown[]) {
    const o = e !== null && typeof e === 'object' && !Array.isArray(e) ? e as Record<string, unknown> : null;
    if (!o || globProblem(o.path) !== null || typeof o.kind !== 'string' || !(DOC_KINDS as readonly string[]).includes(o.kind)) return { sets: [], bad: true };
    sets.push({ path: (o.path as string).replace(/^\.\//, ''), kind: o.kind as DocKind });
  }
  return { sets, bad: false };
}

/** `*` and `?` inside one segment, `**` as a whole segment for any number of segments (also none). Anchored: the whole path must match. Case sensitive. Linear in path times pattern, no regular expression. */
function segMatch(p: string, s: string): boolean {
  let pi = 0, si = 0, star = -1, mark = 0;
  while (si < s.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === s[si]) && p[pi] !== '*') { pi++; si++; }
    else if (pi < p.length && p[pi] === '*') { star = pi++; mark = si; }
    else if (star >= 0) { pi = star + 1; si = ++mark; }
    else return false;
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}
export function globMatch(glob: string, file: string): boolean {
  const gs = glob.split('/'), fs = file.split('/'), memo = new Map<number, boolean>();
  const go = (i: number, j: number): boolean => {
    const k = i * (fs.length + 1) + j, seen = memo.get(k);
    if (seen !== undefined) return seen;
    let r: boolean;
    if (i === gs.length) r = j === fs.length;
    else if (gs[i] === '**') r = go(i + 1, j) || (j < fs.length && go(i, j + 1));
    else r = j < fs.length && segMatch(gs[i] as string, fs[j] as string) && go(i + 1, j + 1);
    memo.set(k, r);
    return r;
  };
  return go(0, 0);
}

// ---- rules ----
const MD = /\.(md|mdx|markdown|txt|rst|adoc|org)$/;
const baseOf = (l: string): string => l.slice(l.lastIndexOf('/') + 1);
const headTitle = (h: string | undefined): string => { // the first heading of the head, lowercased, accents removed
  // an ATX heading of level 1 to 3 with up to 3 leading spaces, read by a linear scan (lib/ingest/heading.ts); a heading with no text is skipped
  for (const ln of (h ?? '').split('\n', 12)) { const t = atxHeading(ln, 1, 3, { indent: 3 })?.text; if (t) return t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); }
  return '';
};
interface Extra { id: string; kind: DocKind; why: string; test: (lower: string, title: string, head: string | undefined) => boolean }
/** Ordered; first match wins. A pending-decisions register is tested before a decisions list, so `decisiones pendientes` is never read as decisions made. */
export const EXTRA_RULES: readonly Extra[] = [
  { id: 'name-openitems', kind: 'openitems', why: 'file name says open or pending decisions, items or questions', test: (l) => MD.test(l) && REGISTER_NAME.test(baseOf(l).replace(MD, '')) },
  { id: 'title-openitems', kind: 'openitems', why: 'first heading names a register of pending or open decisions', test: (_l, t) => /decisiones pendientes|pending decisions|open decisions|open items|open questions|puntos abiertos|decisiones abiertas|preguntas abiertas|puntos pendientes|pendientes de decision|registro de pendientes|decision register|registro de decisiones abiertas/.test(t) },
  { id: 'title-errata', kind: 'errata', why: 'first heading says errata', test: (_l, t) => /^(fe de )?erratas?\b|\berrata\b/.test(t) },
  { id: 'name-requirements', kind: 'requirements', why: 'file name says requirements', test: (l) => MD.test(l) && /(^|[-_.])(requirements?|requisitos?|requerimientos?|especificaci[oó]n(es)?|specifications?)([-_.]|$)/.test(baseOf(l).replace(MD, '')) },
  { id: 'dir-requirements', kind: 'requirements', why: 'Markdown under a requirements folder', test: (l) => MD.test(l) && /(^|\/)(requirements|requisitos|requerimientos)\//.test(l) },
  { id: 'title-requirements', kind: 'requirements', why: 'first heading says requirements', test: (_l, t) => /^(requirements|requisitos|requerimientos|especificacion(es)?|specifications?)\b/.test(t) },
  { id: 'name-decisions', kind: 'decisions', why: 'file name says decisions or ADR', test: (l) => MD.test(l) && /(^|[-_.])(decisions?|decisiones|decisiones-tomadas|adr)([-_.0-9]|$)/.test(baseOf(l).replace(MD, '')) },
  { id: 'title-decisions', kind: 'decisions', why: 'first heading says decisions made or ADR', test: (_l, t) => /^(decisiones|decisions|adr)\b|decisiones tomadas|decisions made/.test(t) },
  { id: 'name-rules', kind: 'rules', why: 'file name says rules', test: (l) => MD.test(l) && /^(reglas|rules|convenciones|conventions)([-_.]|$)/.test(baseOf(l).replace(MD, '')) },
  { id: 'title-rules', kind: 'rules', why: 'first heading says rules or conventions', test: (_l, t) => /^(reglas|rules|convenciones|conventions|project rules)\b/.test(t) },
];

const MADE_NAME = /^(decisiones-tomadas|decisions-made)([-_.]?\d+)?$/;
const KIND_OF_ROLE: Partial<Record<Role, DocKind>> = { spec: 'requirements', decision: 'decisions', register: 'openitems', errata: 'errata', rule: 'rules', source: 'source', generated: 'generated' };
/** The census role a kind is shown as. */
export const ROLE_OF_KIND: Readonly<Record<DocKind, Role>> = { requirements: 'spec', decisions: 'decision', openitems: 'register', errata: 'errata', rules: 'rule', source: 'source', generated: 'generated' };

/** Kind of one file. `head` is the first 2 KiB (may be undefined for a binary file); `sets` are the validated config overrides. Always returns; never throws. */
export function classify(p: string, head?: string, sets: readonly DocumentSet[] = []): Classification {
  const hit = sets.find((s) => globMatch(s.path, p));
  const done = (kind: DocKind | null, why: string, rule: string, role: Role, other = false): Classification => ({ kind, mined: kind === null ? other : MINED_KINDS.has(kind), why, rule, role });
  if (hit) return done(hit.kind, `config documents: ${hit.path}`, 'config', ROLE_OF_KIND[hit.kind]);
  const r = roleOf(p, head);
  if (r.rule === 'generated-head') { // a header marker never hides a document that its name says is a requirements or register document 
    const lower = p.toLowerCase();
    if (MADE_NAME.test(baseOf(lower).replace(MD, ''))) return done('decisions', 'file name says decisions made (a generated list is still read)', 'name-decisions-made', 'decision'); // `decisiones-tomadas.md` is generated from the specs, and is the list
    for (const x of EXTRA_RULES) if ((x.id === 'name-openitems' || x.id === 'name-requirements' || x.id === 'dir-requirements') && x.test(lower, '', head)) return done(x.kind, x.why, x.id, ROLE_OF_KIND[x.kind]);
  }
  const k = KIND_OF_ROLE[r.role];
  if (k) return done(k, r.why, r.rule, r.role);
  if (r.role === 'doc') {
    const lower = p.toLowerCase(), title = headTitle(head);
    for (const x of EXTRA_RULES) if (x.test(lower, title, head)) return done(x.kind, x.why, x.id, ROLE_OF_KIND[x.kind]);
  }
  return done(null, r.why, r.rule, r.role, r.mined); // a plan stays mined (its own reader); code, tests and plain documents are not
}

// ---- census ----
/** A census row as the classifier needs it (the caller's own type has more fields: they are kept). */
interface RowLike { path: string; role: string; mined: boolean; why: string }
const SKIP = new Set(['code', 'test', 'config', 'vendored', 'plan']);
/**
 * Sets `mined` and the role from the classifier's kind (mined is true only for a kind with a reader in this build). Rows of code, tests,
 * configuration, plans, vendored files, ignored paths and unaccounted ones are left as they are, except that a config override applies to any
 * file that was read. `headOf` may throw or return null: the row is then classified by path alone.
 */
export function refineCensus<T extends RowLike>(rows: readonly T[], sets: readonly DocumentSet[], headOf: (path: string) => string | null): T[] {
  return rows.map((r) => {
    if (r.role === 'unaccounted' || (r.role === 'vendored' && (r.why === 'ignored by git' || r.why.startsWith('submodule')) || r.why.endsWith('not read'))) return r;
    if (SKIP.has(r.role) && !sets.some((s) => globMatch(s.path, r.path))) return r;
    let head: string | undefined;
    try { head = headOf(r.path) ?? undefined; } catch { head = undefined; } // unreadable head: classified by path alone (a config override still applies)
    const c = classify(r.path, head, sets);
    return c.kind === null ? r : { ...r, role: c.role, mined: c.mined, why: c.why };
  });
}

/** The config entries that match no file of the census (matching is case sensitive: `Docs/*.md` does not match `docs/a.md`). */
export function unusedSets(sets: readonly DocumentSet[], paths: readonly string[]): DocumentSet[] {
  return sets.filter((s) => !paths.some((p) => globMatch(s.path, p)));
}
