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
// Linear: the two maps are built once over the requirements, then each ref is one lookup.

export interface TraceTask { key: string; plan: string; coverage: string[]; enabling: boolean; specPaths: string[]; labels?: Record<string, string[]>; stems?: Record<string, string[]> }
export interface TraceRequirement { id: string; ref?: string; source?: string }
export interface TraceResult {
  links: { from: string; to: string }[];
  unresolved: { key: string; ref: string }[];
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

export function resolveTrace(input: { tasks: TraceTask[]; requirements: TraceRequirement[] }): TraceResult {
  const bySpec = new Map<string, Map<string, string[]>>(), byRef = new Map<string, string[]>(), byStem = new Map<string, string[]>();
  for (const r of input.requirements) {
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
  const links: TraceResult['links'] = [], unresolved: TraceResult['unresolved'] = [], ambiguous: TraceResult['ambiguous'] = [];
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
    for (const ref of new Set(t.coverage.flatMap((r) => (t.stems && Object.hasOwn(t.stems, r) ? mentions(r, t.stems[r]) : [r])))) {
      let hits: string[];
      const c = ref.lastIndexOf(':'); // a criterion ref never holds ':' (refProblem), a URL qualifier may
      if (c > 0) { const q = ref.slice(0, c); hits = q.includes('//') || q.includes(':') ? [] : byStem.get(`${stemOf(q)}\u0000${ref.slice(c + 1)}`) ?? []; }
      else if (isPrefixedRef(ref)) hits = byRef.get(ref) ?? [];
      else { const m = bySpec.get(ref); hits = m ? specs.flatMap((s) => m.get(s) ?? []) : []; }
      const uniq = [...new Set(hits)];
      if (uniq.length === 0) { unresolved.push({ key: t.key, ref }); continue; }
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
  return { links, unresolved, ambiguous, coveredRequirements: covered.size, totalRequirements: input.requirements.length, enablingTasks };
}
