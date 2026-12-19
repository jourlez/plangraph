// The `spec` section of config.json: one profile per specification document, the lexicon extras, the stage deadlines and the proposer settings.
// Config text is untrusted: every pattern goes through lib/regexsafe.ts and a length cap, a bad entry is skipped and reported by its position
// (`BAD_PATTERN spec.documents[1].modules.line`), never by its value. Pure.
import { regexSafe } from '../regexsafe.ts';

const MAX_DOCS = 20, MAX_MODULES = 500;
export const PATTERN_MAX = 200;
export const DEFAULT_BULLETS: readonly string[] = ['●', '○', '•', '▪', '◦', '-', '*', '+', '–'];
/** An id-shaped first cell of a table row (`FR-12`, `REQ3`). */
const DEFAULT_ID = '^[A-Za-z]{1,6}-?\\d{1,5}[a-z]?$';
const DOC_ID = /^[a-z0-9][a-z0-9-]{0,31}$/, LANG = /^[a-z]{2,3}$/, DATE = /^\d{4}-\d{2}-\d{2}$/, STAGE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

export interface Profile {
  id: string; path: string; lang: string; strip: RegExp[];
  modules: { mode: 'heading' | 'line' | 'list'; line: RegExp | null; levels: { re: RegExp; level: number }[]; stage: RegExp | null; minLevel: number; maxLevel: number; caps: boolean; declared: string[] };
  statements: { mandatory: string[] | null; optional: string[] | null; leadIn: RegExp | null; bullets: string[]; splitOn: 'sentence' | 'block'; ignoreActor: RegExp | null; optionalRe: RegExp[]; id: RegExp; /** the longest verbless list item that is a fragment (null: the lexicon's number; 0: none) */ fragmentWords: number | null };
}
export interface LinkConfig { topK: number; /** candidates per statement among the project's own requirements: a judge needs a wider list than a plan has tickets worth reading */ bridgeK: number; minScore: number; /** the score floor for those: lower, because the project's requirements are written in the statement's own register */ bridgeMin: number; high: number; medium: number; synonyms: string[][]; moduleMatch: boolean; bridge: boolean; prior: boolean; history: boolean;
  /** line citations in a project requirement's text (lib/spec/cite.ts): `on` (default true), marker, joiner and `to` words added to the lexicons' own, and per document the labels that say a citation is about it */
  cite: { on: boolean; markers: string[]; joiners: string[]; to: string[]; labels: Record<string, string[]> } }
interface StageConfig { id: string; doc: string | null; deadline: string }
/** The word lists of the delivered layer that the config replaces (an absent list keeps the shipped one, lib/spec/delivered.json) */
export interface DeliveredOverrides { notDelivered?: string[]; mergedStates?: string[]; skipPrefixes?: string[]; docsExt?: string[] }
/** The publish rule: a headline percentage needs `minLabels` testable audit labels and a Wilson lower bound of covered precision of at least `threshold` */
export interface AuditConfig { threshold: number; minLabels: number }
export interface SpecConfig { documents: Profile[]; extraLex: Record<string, Record<string, unknown>>; stages: StageConfig[]; link: LinkConfig; /** leave fragments (headings, names) out of the requirement counts and percentages: false by default, they count until the owner waives them */ excludeFragments: boolean; delivered: DeliveredOverrides; audit: AuditConfig; problems: string[] }

const isDate = (s: string): boolean => DATE.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s; // 2027-02-30 is not a day
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const strList = (v: unknown, max: number): string[] | null => (Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string' && x.length <= PATTERN_MAX) ? (v as string[]) : null);

/** Compiles a configured pattern; null (and a BAD_PATTERN line naming `where`) when it is not a string, too long, refused by regexSafe or invalid. */
function compile(src: unknown, flags: string, where: string, problems: string[]): RegExp | null {
  if (typeof src !== 'string' || src.length === 0 || src.length > PATTERN_MAX || !regexSafe(src, flags)) { problems.push(`BAD_PATTERN ${where}`); return null; }
  try { return new RegExp(src, flags); } catch { problems.push(`BAD_PATTERN ${where}`); return null; }
}
function compileList(v: unknown, flags: string, where: string, problems: string[]): RegExp[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 50) { problems.push(`BAD_CONFIG ${where}`); return []; }
  return v.flatMap((s, i) => { const r = compile(s, flags, `${where}[${i}]`, problems); return r === null ? [] : [r]; });
}

function parseDoc(raw: unknown, i: number, problems: string[]): Profile | null {
  const w = `spec.documents[${i}]`;
  if (!isObj(raw)) { problems.push(`BAD_CONFIG ${w}`); return null; }
  if (typeof raw.id !== 'string' || !DOC_ID.test(raw.id)) { problems.push(`BAD_CONFIG ${w}.id`); return null; }
  if (typeof raw.path !== 'string' || raw.path === '' || raw.path.length > 300) { problems.push(`BAD_CONFIG ${w}.path`); return null; }
  const lang = raw.lang === undefined ? 'en' : raw.lang;
  if (typeof lang !== 'string' || !LANG.test(lang)) { problems.push(`BAD_CONFIG ${w}.lang`); return null; }
  const m = isObj(raw.modules) ? raw.modules : {}, s = isObj(raw.statements) ? raw.statements : {};
  if (raw.modules !== undefined && !isObj(raw.modules)) problems.push(`BAD_CONFIG ${w}.modules`);
  if (raw.statements !== undefined && !isObj(raw.statements)) problems.push(`BAD_CONFIG ${w}.statements`);
  const mode = m.mode === undefined ? (m.line !== undefined || m.levels !== undefined ? 'line' : 'heading') : m.mode;
  if (mode !== 'heading' && mode !== 'line' && mode !== 'list') { problems.push(`BAD_CONFIG ${w}.modules.mode`); return null; }
  const declared = m.declared === undefined ? [] : strList(m.declared, MAX_MODULES);
  if (declared === null) problems.push(`BAD_CONFIG ${w}.modules.declared`);
  const levels: { re: RegExp; level: number }[] = [];
  if (m.levels !== undefined) {
    if (!Array.isArray(m.levels) || m.levels.length > 10) problems.push(`BAD_CONFIG ${w}.modules.levels`);
    else for (const [k, e] of m.levels.entries()) {
      const re = isObj(e) ? compile(e.match, '', `${w}.modules.levels[${k}]`, problems) : (problems.push(`BAD_CONFIG ${w}.modules.levels[${k}]`), null);
      if (re !== null && isObj(e) && Number.isInteger(e.level) && (e.level as number) >= 1 && (e.level as number) <= 6) levels.push({ re, level: e.level as number });
      else if (re !== null) problems.push(`BAD_CONFIG ${w}.modules.levels[${k}]`);
    }
  }
  const num = (v: unknown, d: number, lo: number, hi: number, where: string): number => {
    if (v === undefined) return d;
    if (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi) return v as number;
    problems.push(`BAD_CONFIG ${where}`);
    return d;
  };
  const bullets = s.bullet_chars === undefined ? [...DEFAULT_BULLETS] : strList(s.bullet_chars, 20)?.filter((c) => c.length > 0 && c.length <= 4);
  if (bullets === undefined || bullets === null) problems.push(`BAD_CONFIG ${w}.statements.bullet_chars`);
  const mods = s.modals === undefined || s.modals === null ? null : isObj(s.modals) ? s.modals : (problems.push(`BAD_CONFIG ${w}.statements.modals`), null);
  const phr = (k: string): string[] | null => (mods === null || mods[k] === undefined ? null : (strList(mods[k], 200) ?? (problems.push(`BAD_CONFIG ${w}.statements.modals.${k}`), null)));
  const splitOn = s.split_on === undefined ? 'sentence' : s.split_on;
  if (splitOn !== 'sentence' && splitOn !== 'block') problems.push(`BAD_CONFIG ${w}.statements.split_on`);
  return {
    id: raw.id, path: raw.path, lang, strip: compileList(raw.strip, '', `${w}.strip`, problems),
    modules: {
      mode, line: m.line === undefined ? null : compile(m.line, '', `${w}.modules.line`, problems), levels, stage: m.stage === undefined ? null : compile(m.stage, '', `${w}.modules.stage`, problems),
      minLevel: num(m.min_heading_level, 1, 1, 6, `${w}.modules.min_heading_level`), maxLevel: num(m.max_heading_level, 2, 1, 6, `${w}.modules.max_heading_level`), caps: m.caps === true, declared: declared ?? [],
    },
    statements: {
      mandatory: phr('mandatory'), optional: phr('optional'), leadIn: s.lead_in === undefined ? null : compile(s.lead_in, 'i', `${w}.statements.lead_in`, problems),
      bullets: bullets ?? [...DEFAULT_BULLETS], splitOn: splitOn === 'block' ? 'block' : 'sentence', ignoreActor: s.ignore_actor === undefined ? null : compile(s.ignore_actor, '', `${w}.statements.ignore_actor`, problems),
      optionalRe: compileList(s.optional, 'i', `${w}.statements.optional`, problems),
      fragmentWords: ((): number | null => { const v = num(s.fragment_words, -1, 0, 30, `${w}.statements.fragment_words`); return v < 0 ? null : v; })(),
      id: raw.id_pattern === undefined ? new RegExp(DEFAULT_ID) : (compile(raw.id_pattern, '', `${w}.id_pattern`, problems) ?? new RegExp(DEFAULT_ID)),
    },
  };
}

/** The `spec` section of a config (anything else, or no section, is an empty configuration). */
export function specConfig(cfg: unknown): SpecConfig {
  const problems: string[] = [], sec = isObj(cfg) && isObj(cfg.spec) ? cfg.spec : {};
  if (isObj(cfg) && cfg.spec !== undefined && !isObj(cfg.spec)) problems.push('BAD_CONFIG spec');
  const documents: Profile[] = [];
  if (sec.documents !== undefined) {
    if (!Array.isArray(sec.documents)) problems.push('BAD_CONFIG spec.documents');
    else {
      if (sec.documents.length > MAX_DOCS) problems.push(`BAD_CONFIG spec.documents holds over ${MAX_DOCS} entries: the rest are ignored`);
      const seen = new Set<string>();
      for (const [i, d] of sec.documents.slice(0, MAX_DOCS).entries()) {
        const p = parseDoc(d, i, problems);
        if (p === null) continue;
        if (seen.has(p.id)) { problems.push(`BAD_CONFIG spec.documents[${i}].id repeats an earlier id`); continue; }
        seen.add(p.id); documents.push(p);
      }
    }
  }
  const extraLex: Record<string, Record<string, unknown>> = {};
  const lx = isObj(sec.lexicons) ? sec.lexicons : {};
  if (isObj(lx.extra)) for (const [lang, v] of Object.entries(lx.extra).slice(0, 20)) { if (LANG.test(lang) && isObj(v)) extraLex[lang] = v; else problems.push('BAD_CONFIG spec.lexicons.extra'); }
  const stages: StageConfig[] = [];
  if (sec.stages !== undefined) {
    if (!Array.isArray(sec.stages) || sec.stages.length > 100) problems.push('BAD_CONFIG spec.stages');
    else for (const [i, e] of sec.stages.entries()) {
      if (isObj(e) && typeof e.id === 'string' && STAGE.test(e.id) && typeof e.deadline === 'string' && isDate(e.deadline) && (e.doc === undefined || (typeof e.doc === 'string' && DOC_ID.test(e.doc)))) stages.push({ id: e.id, doc: typeof e.doc === 'string' ? e.doc : null, deadline: e.deadline });
      else problems.push(`BAD_CONFIG spec.stages[${i}]`);
    }
  }
  const l = isObj(sec.link) ? sec.link : {};
  const frac = (v: unknown, d: number, where: string): number => { if (v === undefined) return d; if (typeof v === 'number' && v > 0 && v <= 1) return v; problems.push(`BAD_CONFIG spec.link.${where}`); return d; };
  const link: LinkConfig = { topK: 5, bridgeK: 15, minScore: frac(l.min_score, 0.15, 'min_score'), bridgeMin: 0.08, high: 0.45, medium: 0.25, synonyms: [], moduleMatch: l.module_match !== false, bridge: l.bridge !== false, prior: l.prior !== false, history: l.history !== false, cite: { on: true, markers: [], joiners: [], to: [], labels: {} } };
  if (l.top_k !== undefined) { if (Number.isInteger(l.top_k) && (l.top_k as number) >= 1 && (l.top_k as number) <= 20) link.topK = l.top_k as number; else problems.push('BAD_CONFIG spec.link.top_k'); }
  if (l.bridge_top_k !== undefined) { if (Number.isInteger(l.bridge_top_k) && (l.bridge_top_k as number) >= 1 && (l.bridge_top_k as number) <= 20) link.bridgeK = l.bridge_top_k as number; else problems.push('BAD_CONFIG spec.link.bridge_top_k'); }
  link.bridgeMin = frac(l.bridge_min_score, link.bridgeMin, 'bridge_min_score');
  if (isObj(l.bands)) { link.high = frac(l.bands.high, 0.45, 'bands.high'); link.medium = frac(l.bands.medium, 0.25, 'bands.medium'); }
  if (link.medium > link.high || link.minScore > link.medium) { problems.push('BAD_CONFIG spec.link.bands'); link.high = 0.45; link.medium = 0.25; link.minScore = Math.min(link.minScore, 0.15); }
  if (link.bridgeMin > link.minScore) { if (l.bridge_min_score !== undefined) problems.push('BAD_CONFIG spec.link.bridge_min_score'); link.bridgeMin = Math.min(link.bridgeMin, link.minScore); }
  if (l.synonyms !== undefined) {
    if (!Array.isArray(l.synonyms) || l.synonyms.length > 200) problems.push('BAD_CONFIG spec.link.synonyms');
    else for (const g of l.synonyms) { const gl = strList(g, 20); if (gl !== null && gl.length >= 2) link.synonyms.push(gl); else problems.push('BAD_CONFIG spec.link.synonyms'); }
  }
  if (l.cite !== undefined) {
    const c = l.cite;
    if (c === false) link.cite.on = false;
    else if (!isObj(c)) problems.push('BAD_CONFIG spec.link.cite');
    else {
      if (c.on === false) link.cite.on = false;
      for (const k of ['markers', 'joiners', 'to'] as const) {
        if (c[k] === undefined) continue;
        const ws = strList(c[k], 20);
        if (ws !== null && ws.every((x) => /^\p{L}{1,12}$/u.test(x))) link.cite[k] = ws; else problems.push(`BAD_CONFIG spec.link.cite.${k}`);
      }
      if (c.labels !== undefined) {
        if (!isObj(c.labels)) problems.push('BAD_CONFIG spec.link.cite.labels');
        else for (const [doc, v] of Object.entries(c.labels).slice(0, MAX_DOCS)) { const ls = strList(v, 10); if (DOC_ID.test(doc) && ls !== null && ls.every((x) => x.length <= 40)) link.cite.labels[doc] = ls; else problems.push('BAD_CONFIG spec.link.cite.labels'); }
      }
    }
  }
  const fr = isObj(sec.fragments) ? sec.fragments : {};
  if (sec.fragments !== undefined && !isObj(sec.fragments)) problems.push('BAD_CONFIG spec.fragments');
  const delivered: DeliveredOverrides = {}, dv = isObj(sec.delivered) ? sec.delivered : {};
  if (sec.delivered !== undefined && !isObj(sec.delivered)) problems.push('BAD_CONFIG spec.delivered');
  for (const [k, key] of [['not_delivered_resolutions', 'notDelivered'], ['merged_states', 'mergedStates'], ['skip_subject_prefixes', 'skipPrefixes'], ['docs_extensions', 'docsExt']] as const) {
    if (dv[k] === undefined) continue;
    const ls = strList(dv[k], 100);
    if (ls !== null && ls.every((x) => x.length <= 60)) delivered[key] = ls; else problems.push(`BAD_CONFIG spec.delivered.${k}`);
  }
  const au = isObj(sec.audit) ? sec.audit : {}, audit: AuditConfig = { threshold: 0.85, minLabels: 30 };
  if (sec.audit !== undefined && !isObj(sec.audit)) problems.push('BAD_CONFIG spec.audit');
  if (au.threshold !== undefined) { if (typeof au.threshold === 'number' && au.threshold > 0 && au.threshold <= 1) audit.threshold = au.threshold; else problems.push('BAD_CONFIG spec.audit.threshold'); }
  if (au.min_labels !== undefined) { if (Number.isInteger(au.min_labels) && (au.min_labels as number) >= 1 && (au.min_labels as number) <= 100000) audit.minLabels = au.min_labels as number; else problems.push('BAD_CONFIG spec.audit.min_labels'); }
  return { documents, extraLex, stages, link, excludeFragments: fr.exclude === true, delivered, audit, problems: [...new Set(problems)] };
}
