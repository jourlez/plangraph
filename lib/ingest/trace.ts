// Plan task coverage to requirement criteria (spec "Resolution"): the pure join behind `plangraph ingest trace`. No I/O; the command reads the
// plans and the requirement nodes, calls resolveTrace and writes the links.
// A bare ref (`CA12`, `AC-3`) resolves only inside the specs the task's plan names on its `**Spec:**` line: the path part of a requirement's
// `source` (before `#`) must be one of the plan's specPaths. A prefixed ref (`PAT-CA1`: a project prefix, a hyphen, then a letter) resolves to the
// criterion with that `ref` anywhere. No match is unresolved; more than one is ambiguous with every candidate listed, and no link is written:
// a candidate is never picked. An enabling task (`none directly (enabling: ...)`) is counted, never unresolved. A task with neither coverage nor
// enabling is not traced and not counted.
// A spec-qualified ref (`gadget-rules:CA66`, as parsePlan keeps it) resolves only among the criteria whose spec file stem (the basename without
// `.md`) is the qualifier reduced to a stem the same way (`gadget-rules.md`, `docs/specs/gadget-rules` and `docs/specs/Gadget-Rules.MD` all give
// `gadget-rules`), compared case-insensitively, whatever specs the plan names: never in the plan's own spec. A URL-looking qualifier (`http://x`,
// `//x`) names no spec and is unresolved. No match is unresolved (the whole qualified ref is reported), more than one is ambiguous.
// Rule R-b1: a task of a plan that names several specs may carry labels (ref -> spec file stems, from a leading spec word on its coverage
// line; parsePlan coverageSpecs). Only a bare ref with more than one hit uses them: the hits are narrowed per labelled stem, and when every
// labelled stem leaves exactly one hit, each of those is linked. Otherwise the ref stays ambiguous; a ref that resolves without labels never changes.
// A spec file stem written right before a ref (`widget-ledger CA36`; parsePlan coverageWords, ref -> the words before its mentions, '' for a
// mention without one): a word that is exactly the file stem of a spec with criteria makes that mention the qualified ref `<stem>:<ref>`, resolved
// only in that spec, never in the plan's own one. Any other word is ignored: the mention stays bare. A ref mentioned both ways resolves both ways.
// 2.1.1, typo help (never a link): an unresolved bare ref that a spec the plan does not name holds is returned with those specs' stems (`also`);
// an unresolved ref that only a dropped criterion would match, in the same scope, is returned with `dropped` (DROPPED_REF). A ref of a task
// mentioned both bare and qualified by a spec stem with criteria (`gadget-rules CA36` and `CA36`, or `gadget-rules:CA36` and `CA36`) resolves
// both ways as before and is also returned in `mixed`, so a person sees that the two mentions may mean different criteria.
// Linear: the maps are built once over the requirements, then each ref is one lookup.

export interface TraceTask { key: string; plan: string; coverage: string[]; enabling: boolean; specPaths: string[]; labels?: Record<string, string[]>; stems?: Record<string, string[]> }
export interface TraceRequirement { id: string; ref?: string; source?: string }
export interface TraceResult {
  links: { from: string; to: string }[];
  unresolved: { key: string; ref: string; also?: string[]; dropped?: true }[];
  mixed: { key: string; ref: string; stem: string }[];
  ambiguous: { key: string; ref: string; candidates: string[] }[];
  coveredRequirements: number;
  totalRequirements: number;
  enablingTasks: number;
}

/** A ref that carries a project prefix (`PAT-CA1`, `PAT-AC-1`): letters and digits, a hyphen, then a letter. `AC-1` and `CA12` are bare. */
const isPrefixedRef = (ref: string): boolean => /^[A-Z][A-Z0-9]{1,5}-[A-Z]/.test(ref);
/** The document path of a requirement source (`docs/specs/a.md#acceptance-criteria` gives `docs/specs/a.md`). */
const specOf = (source: string): string => { const i = source.indexOf('#'); return i < 0 ? source : source.slice(0, i); };
const lt = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** The file stem of a spec path, lowercased (`docs/specs/Gadget-Rules.md` gives `gadget-rules`). */
const stemOf = (spec: string): string => { const b = spec.slice(spec.lastIndexOf('/') + 1); return (/\.md$/i.test(b) ? b.slice(0, -3) : b).toLowerCase(); };

type Maps = { bySpec: Map<string, Map<string, string[]>>; byRef: Map<string, string[]>; byStem: Map<string, string[]> };
function mapsOf(reqs: readonly TraceRequirement[]): Maps {
  const bySpec = new Map<string, Map<string, string[]>>(), byRef = new Map<string, string[]>(), byStem = new Map<string, string[]>();
  for (const r of reqs) {
    if (typeof r.ref !== 'string' || !r.ref) continue;
    const all = byRef.get(r.ref);
    if (all) all.push(r.id); else byRef.set(r.ref, [r.id]);
    if (typeof r.source !== 'string') continue;
    const spec = specOf(r.source);
    let m = bySpec.get(r.ref);
    if (!m) { m = new Map(); bySpec.set(r.ref, m); }
    const ids = m.get(spec);
    if (ids) ids.push(r.id); else m.set(spec, [r.id]);
    const sk = `${stemOf(spec)}\u0000${r.ref}`, st = byStem.get(sk);
    if (st) st.push(r.id); else byStem.set(sk, [r.id]);
  }
  return { bySpec, byRef, byStem };
}
/** The criteria a ref names in its scope: a qualified ref in its spec stem, a prefixed ref anywhere, a bare ref in the plan's specs. */
function hitsOf(m: Maps, ref: string, specs: readonly string[]): string[] {
  const c = ref.lastIndexOf(':'); // a criterion ref never holds ':' (refProblem), a URL qualifier may
  if (c > 0) { const q = ref.slice(0, c); return q.includes('//') || q.includes(':') ? [] : m.byStem.get(`${stemOf(q)}\u0000${ref.slice(c + 1)}`) ?? []; }
  if (isPrefixedRef(ref)) return m.byRef.get(ref) ?? [];
  const b = m.bySpec.get(ref);
  return b ? specs.flatMap((s) => b.get(s) ?? []) : [];
}

/** dropped: the criteria with status `dropped` (never linked; only for DROPPED_REF). */
export function resolveTrace(input: { tasks: TraceTask[]; requirements: TraceRequirement[]; dropped?: TraceRequirement[] }): TraceResult {
  const live = mapsOf(input.requirements), { bySpec, byStem } = live, gone = mapsOf(input.dropped ?? []);
  const links: TraceResult['links'] = [], unresolved: TraceResult['unresolved'] = [], ambiguous: TraceResult['ambiguous'] = [], mixed: TraceResult['mixed'] = [];
  const seen = new Set<string>(), covered = new Set<string>(), known = new Set([...byStem.keys()].map((k) => k.slice(0, k.indexOf('\u0000'))));
  // a mention after a known stem word is that stem's qualified ref; a bare mention (or one after any other word) stays as written
  const mentions = (ref: string, words: string[] | undefined): string[] => {
    const q = (words ?? []).filter((w) => known.has(w)).map((w) => `${w}:${ref}`);
    return q.length && (words ?? []).every((w) => known.has(w)) ? q : [...q, ref];
  };
  let enablingTasks = 0;
  for (const t of input.tasks) {
    if (t.enabling) enablingTasks++;
    const specs = [...new Set(t.specPaths)];
    const refs = new Set(t.coverage.flatMap((r) => (t.stems && Object.hasOwn(t.stems, r) ? mentions(r, t.stems[r]) : [r])));
    const quals = new Map<string, Set<string>>(); // bare ref -> the known stems it is also qualified with in this task
    for (const r of refs) { const c = r.lastIndexOf(':'), q = r.slice(0, c), st = stemOf(q); if (c > 0 && !q.includes('//') && known.has(st)) { const b = r.slice(c + 1), g = quals.get(b); if (g) g.add(st); else quals.set(b, new Set([st])); } }
    for (const [b, sts] of [...quals].sort((x, y) => lt(x[0], y[0]))) if (refs.has(b)) for (const st of [...sts].sort(lt)) mixed.push({ key: t.key, ref: b, stem: st });
    for (const ref of refs) {
      const c = ref.lastIndexOf(':');
      const uniq = [...new Set(hitsOf(live, ref, specs))];
      if (uniq.length === 0) {
        if (hitsOf(gone, ref, specs).length) { unresolved.push({ key: t.key, ref, dropped: true }); continue; }
        const also = c < 0 && !isPrefixedRef(ref) ? [...new Set([...(bySpec.get(ref)?.keys() ?? [])].map(stemOf))].sort(lt) : [];
        unresolved.push({ key: t.key, ref, ...(also.length ? { also } : {}) });
        continue;
      }
      let tos = uniq;
      if (uniq.length > 1) {
        const stems = c < 0 && !isPrefixedRef(ref) && t.labels && Object.hasOwn(t.labels, ref) ? t.labels[ref] as string[] : null; // hasOwn tested
        const m = bySpec.get(ref), picked = stems?.map((st) => [...new Set(specs.filter((s) => stemOf(s) === st).flatMap((s) => m?.get(s) ?? []))]);
        if (!picked?.length || picked.some((p) => p.length !== 1)) { ambiguous.push({ key: t.key, ref, candidates: uniq.sort(lt) }); continue; }
        tos = [...new Set(picked.map((p) => p[0] as string))]; // each has exactly one
      }
      for (const to of tos) {
        const k = `${t.key}\u0000${to}`;
        covered.add(to);
        if (seen.has(k)) continue;
        seen.add(k);
        links.push({ from: t.key, to });
      }
    }
  }
  return { links, unresolved, ambiguous, mixed, coveredRequirements: covered.size, totalRequirements: input.requirements.length, enablingTasks };
}
