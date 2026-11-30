// Whole-repository evidence for criteria (`ingest trace`): which files of the repository cite a criterion, split into code, test and doc. Pure
// apart from the injected `read`: the caller lists the files and reads them (confined to the repository). Report only: a citation proves that a
// file names the criterion, not that it does what the criterion says.
// A file cites a criterion by its qualified id: a ref with a project prefix (`PIX-CA20`) that one criterion holds; a stem-qualified ref
// (`gadget-rules:CA66`, the qualifier reduced to a stem as trace does; a known stem that does not hold the ref credits nobody); or a bare ref that one
// criterion holds, or, when several specs hold it, that the file's path or text pairs, as a whole word, with exactly one of their spec stems. Pass every
// criterion, covered or not: a bare ref another spec holds is then seen as shared. A bare ref that stays ambiguous is not counted.
// The class comes from the path (lib/ingest/census.ts roleOf): code, test, or doc (document, register, decision, errata, rules file). Specs, plans,
// generated, vendored, configuration and binary files are not scanned: the specs and plans cite every id they define.
// Bounded: at most `maxFiles` files and `maxBytes` bytes are read, in path order; the rest is counted in `cut` and the caller reports it.
import { roleOf } from './census.ts';

export interface RepoCriterion { id: string; ref: string; stem: string }
export interface RepoFile { path: string; bytes: number }
export type EvidenceClass = 'code' | 'test' | 'doc';
export interface CriterionFiles { code: string[]; test: string[]; doc: string[]; n: Record<EvidenceClass, number> }
export interface RepoEvidence {
  byCriterion: Map<string, CriterionFiles>;
  scanned: number;
  scannedBytes: number;
  /** files left unread and their bytes because a limit was reached */
  cut: { files: number; bytes: number };
  /** files not scanned by their role (spec, plan, config, generated, vendored, other), or unreadable */
  skipped: number;
}

export const REPO_EVIDENCE_MAX_FILES = 20000;
export const REPO_EVIDENCE_MAX_BYTES = 256 << 20;
export const FILES_LISTED = 3; // paths kept per class and criterion
const CLASS_OF: Record<string, EvidenceClass | undefined> = { code: 'code', test: 'test', doc: 'doc', register: 'doc', decision: 'doc', errata: 'doc', rule: 'doc' };
const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isPrefixedRef = (ref: string): boolean => /^[A-Z][A-Z0-9]{1,5}-[A-Z]/.test(ref);
const stemOf = (spec: string): string => { const b = spec.slice(spec.lastIndexOf('/') + 1); return (/\.md$/i.test(b) ? b.slice(0, -3) : b).toLowerCase(); };

const stemRes = new Map<string, RegExp>();
/** A stem as a whole word (`rules` is not in `rulesets` or `sprocket-rules`), lowercase text. */
function stemRe(st: string): RegExp { let r = stemRes.get(st); if (!r) { r = new RegExp(`(?<![a-z0-9_-])${esc(st)}(?![a-z0-9_-])`); if (stemRes.size < 5000) stemRes.set(st, r); } return r; }

/** The class of a repo-relative path for evidence, or null when the file is not scanned. */
export const evidenceClassOf = (p: string): EvidenceClass | null => CLASS_OF[roleOf(p).role] ?? null;

export function findRepoEvidence(input: { criteria: readonly RepoCriterion[]; files: readonly RepoFile[]; read: (path: string) => string | null; maxFiles?: number; maxBytes?: number }): RepoEvidence {
  const maxFiles = input.maxFiles ?? REPO_EVIDENCE_MAX_FILES, maxBytes = input.maxBytes ?? REPO_EVIDENCE_MAX_BYTES;
  const byCriterion = new Map<string, CriterionFiles>(), out: RepoEvidence = { byCriterion, scanned: 0, scannedBytes: 0, cut: { files: 0, bytes: 0 }, skipped: 0 };
  const byRef = new Map<string, RepoCriterion[]>();
  for (const c of input.criteria) { const l = byRef.get(c.ref); if (l) l.push(c); else byRef.set(c.ref, [c]); }
  if (!byRef.size) return out;
  const refs = [...byRef.keys()].sort((a, b) => b.length - a.length);
  // an optional qualifier (`gadget-rules:`) then a ref, as whole words: `CA1` is not inside `CA12`, `xCA1` or `CA1_x`
  const re = new RegExp(`(?<![A-Za-z0-9_-])(?:([A-Za-z0-9._/-]{1,80}):)?(${refs.map(esc).join('|')})(?![A-Za-z0-9_])`, 'g');
  const stems = new Set(input.criteria.map((c) => c.stem));
  const ordered = [...input.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const f of ordered) {
    const cls = evidenceClassOf(f.path);
    if (!cls) { out.skipped++; continue; }
    if (out.scanned >= maxFiles || out.scannedBytes + f.bytes > maxBytes) { out.cut.files++; out.cut.bytes += f.bytes; continue; }
    const text = input.read(f.path);
    if (text === null) { out.skipped++; continue; }
    out.scanned++; out.scannedBytes += f.bytes;
    let lower: string | null = null;
    const mentions = (st: string): boolean => { lower ??= `${f.path.toLowerCase()}\n${text.toLowerCase()}`; return stemRe(st).test(lower); };
    const cited = new Set<string>();
    for (const m of text.matchAll(re)) {
      const crits = byRef.get(m[2] as string) ?? [];
      const q = m[1] !== undefined && !m[1].includes('//') && !m[1].includes(':') ? stemOf(m[1]) : null;
      let hit: RepoCriterion[];
      if (q !== null && stems.has(q)) hit = crits.filter((c) => c.stem === q); // a real stem qualifies: only its own criterion, never the bare rule
      else if (crits.length === 1) hit = crits;
      else if (isPrefixedRef(m[2] as string)) hit = [];
      else { const paired = crits.filter((c) => mentions(c.stem)); hit = paired.length === 1 ? paired : []; }
      for (const c of hit) cited.add(c.id);
    }
    for (const id of cited) {
      let e = byCriterion.get(id);
      if (!e) { e = { code: [], test: [], doc: [], n: { code: 0, test: 0, doc: 0 } }; byCriterion.set(id, e); }
      e.n[cls]++;
      if (e[cls].length < FILES_LISTED) e[cls].push(f.path);
    }
  }
  return out;
}
