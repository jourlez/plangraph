// `spec init`: a draft profile for one document, from what its text shows (headings, standalone capital lines that repeat, repeated page markers,
// a declared list of modules, bullet marks, the language by stop-word votes). Read-only and deterministic: it proposes, the owner (through the skill)
// decides. Every pattern it writes passes regexSafe; one that does not is left out with a note.
import { regexSafe } from '../regexsafe.ts';
import { DEFAULT_BULLETS, specConfig } from './config.ts';
import { extractSpec } from './extract.ts';
import { guessLang, lexiconFor, shippedLangs, shippedLexicon } from './lexicon.ts';
import type { Lexicon } from './lexicon.ts';
import { cleanDoc, fold, words } from './text.ts';

export interface Draft { profile: Record<string, unknown>; notes: string[]; stats: { statements: number; mandatory: number; optional: number; informational: number; modules: number; skipped: number } }
const ATX = /^(#{1,6})\s+\S/;
const ROMAN = /^(?:[IVX]{1,6}|\d{1,2})$/;
const esc = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
/** A letter pattern that accepts an accented and an unaccented spelling: `MÓDULO` becomes `M[OÓ]DULO`. */
const letters = (w: string): string => [...w].map((c) => { const b = fold(c).toUpperCase(); return b !== c && /^[A-Z]$/.test(b) ? `[${b}${c}]` : esc(c); }).join('');
const bare = (t: string): string => t.replace(/^\d+(?:\.\d+)*[.)]?\s+/, '');
const isCaps = (t: string): boolean => t.length >= 4 && t.length <= 80 && t === t.toUpperCase() && t !== t.toLowerCase() && !/[.;:!?]$/.test(t);

export function draftProfile(text: string, opts: { id: string; path: string; lang?: string | undefined }): Draft {
  const lines = cleanDoc(text).split('\n').map((l) => l.trim()), notes: string[] = [];
  const lexicons = shippedLangs().map((l) => shippedLexicon(l)).filter((l): l is Lexicon => l !== null);
  const guessed = opts.lang === undefined ? guessLang(text, lexicons) : null, lang = opts.lang ?? guessed ?? 'en';
  if (opts.lang === undefined) notes.push(guessed === null ? 'language: not clear from the text, en assumed; pass --lang' : `language: ${guessed} (by stop words; pass --lang to override)`);
  const profile: Record<string, unknown> = { id: opts.id, path: opts.path, lang };
  // repeated short lines that differ only in digits are page markers
  const shapes = new Map<string, { n: number; sample: string }>();
  for (const t of lines) if (t !== '' && t.length <= 60 && /\d/.test(t)) { const k = t.replace(/\d+/g, '#'), e = shapes.get(k); if (e) e.n++; else shapes.set(k, { n: 1, sample: t }); }
  const strip: string[] = [];
  for (const [k, e] of [...shapes].sort((a, b) => b[1].n - a[1].n || (a[0] < b[0] ? -1 : 1))) {
    if (e.n < 3) continue;
    const src = `^${k.split('#').map(esc).join('\\d+')}$`;
    if (/^\^\\d\+\$$/.test(src) || !regexSafe(src, '')) continue; // a bare number is not a marker; an unsafe pattern is left out
    strip.push(src);
    if (strip.length === 5) break;
  }
  if (strip.length > 0) { profile.strip = strip; notes.push(`strip: ${strip.length} repeated page-marker pattern(s) found`); }
  // modules: markdown headings, else standalone capital lines that repeat their first word
  const heads = lines.flatMap((t) => { const m = ATX.exec(t); return m === null ? [] : [(m[1] as string).length]; });
  const modules: Record<string, unknown> = {};
  if (heads.length >= 2) {
    const level1 = heads.filter((h) => h === 1).length, min = level1 === 1 && heads.length > 2 ? 2 : Math.min(...heads);
    modules.mode = 'heading'; modules.min_heading_level = min; modules.max_heading_level = Math.min(6, min + 1);
    notes.push(`modules: ${heads.length} markdown headings; levels ${min} to ${Math.min(6, min + 1)} are modules`);
  } else {
    const first = new Map<string, { n: number; at: number; more: number }>(), stageLike = new Map<string, number>();
    for (const [i, raw] of lines.entries()) {
      const t = bare(raw);
      if (!isCaps(t)) continue;
      const ws = t.split(/\s+/), w0 = ws[0] as string;
      if (ws.length === 2 && ROMAN.test(ws[1] as string)) { stageLike.set(w0, (stageLike.get(w0) ?? 0) + 1); continue; }
      const e = first.get(w0) ?? { n: 0, at: i, more: 0 };
      e.n++; if (ws.length > 1) e.more++;
      first.set(w0, e);
    }
    const stageWords = [...stageLike].filter(([, n]) => n >= 2).map(([w]) => w).sort();
    const mw = [...first].filter(([w, e]) => e.n >= 2 && e.more >= 1 && /^\p{L}+$/u.test(w) && !stageWords.includes(w)).sort((a, b) => a[1].at - b[1].at).slice(0, 6);
    if (mw.length > 0) {
      const alt = mw.map(([w]) => letters(w)).join('|'), line = `^(?:${alt})\\b`;
      if (regexSafe(line, '')) {
        modules.mode = 'line'; modules.line = line; modules.caps = true;
        modules.levels = mw.map(([w], i) => ({ match: `^${letters(w)}\\b`, level: i + 1 })).filter((l) => regexSafe(l.match, ''));
        notes.push(`modules: standalone capital lines starting with ${mw.map(([w]) => w).join(', ')} (levels by first appearance)`);
      }
    }
    if (stageWords.length > 0) {
      const st = `^(?:${stageWords.map(letters).join('|')})\\s+([IVX]+|\\d+)$`;
      if (regexSafe(st, '')) { modules.stage = st; notes.push(`stages: lines like ${stageWords[0]} I mark a stage; deadlines go in spec.stages (never guessed)`); }
    }
    if (mw.length === 0) notes.push('modules: none detected (no headings, no repeated capital lines); statements will have no module (NO_MODULES)');
  }
  // a declared inventory: the bullet list after a line that names modules
  const lex = lexiconFor(lang) ?? lexicons[0] ?? null, declared: string[] = [];
  const bullet = new RegExp(`^(?:${DEFAULT_BULLETS.map(esc).join('|')})\\s+(\\S.*)$`);
  for (const [i, t] of lines.entries()) {
    if (lex === null || !t.endsWith(':') || !words(t).some((w) => lex.moduleWords.has(w))) continue;
    for (const next of lines.slice(i + 1, i + 42).filter((l) => l !== '')) { const m = bullet.exec(next); if (m === null) break; declared.push((m[1] as string).trim().slice(0, 120)); }
    if (declared.length > 0) break;
  }
  if (declared.length >= 2) { modules.declared = declared.slice(0, 100); notes.push(`modules.declared: ${declared.length} names from a list; a name with no content is reported as DECLARED_EMPTY`); }
  if (Object.keys(modules).length > 0) profile.modules = modules;
  const used = DEFAULT_BULLETS.filter((c) => lines.filter((l) => l.startsWith(`${c} `)).length >= 2);
  if (used.some((c) => !/^[\x20-\x7e]+$/.test(c))) profile.statements = { bullet_chars: used }; // only a mark outside ASCII needs saying
  notes.push('statements: set statements.ignore_actor (a pattern for the client\'s own duties) and statements.lead_in if the document needs them');
  // what the draft would read
  const cfg = specConfig({ spec: { documents: [profile] } });
  for (const p of cfg.problems) notes.push(p);
  const doc = cfg.documents[0], stats = { statements: 0, mandatory: 0, optional: 0, informational: 0, modules: 0, skipped: 0 };
  if (doc !== undefined) {
    const r = extractSpec(text, doc, lexiconFor(lang));
    stats.statements = r.nodes.length; stats.modules = r.modules.length; stats.skipped = r.skipped.length;
    for (const n of r.nodes) { const s = n.strength; if (s === 'mandatory' || s === 'optional' || s === 'informational') stats[s]++; }
    const codes = [...new Set(r.problems.map((p) => p.code))].sort();
    if (codes.length > 0) notes.push(`a first reading reports: ${codes.join(', ')}`);
  }
  return { profile, notes, stats };
}
