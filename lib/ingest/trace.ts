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
// both ways as before and is also returned in `mixed`, so a person sees that the two mentions may mean different criteria; when both mentions reach
// the same criteria there is nothing to see and it is not returned.
// Aliases (a criterion row that says `Alias: WID-CA13`, lib/ingest/alias.ts): an alias names the same criterion under another ref, scoped to the holder's
// spec: it resolves only in a plan that names that spec (or qualified with its stem), never store-wide. An alias that is the ref of a real criterion, or
// that two criteria claim, is an ALIAS_CONFLICT (aliasConflicts): not linked, so a spec is never guessed.
// Linear: the maps are built once over the requirements, then each ref is one lookup.

export interface TraceTask { key: string; plan: string; coverage: string[]; enabling: boolean; specPaths: string[]; labels?: Record<string, string[]>; stems?: Record<string, string[]> }
export interface TraceRequirement { id: string; ref?: string; source?: string; scope?: string; aliases?: string[] }
export interface TraceResult {
  links: { from: string; to: string }[];
  unresolved: { key: string; ref: string; also?: string[]; dropped?: true }[];
  mixed: { key: string; ref: string; stem: string }[];
  /** an alias that a criterion claims but another claims too, or that is the ref of a real criterion: reported, never used */
  aliasConflicts: { alias: string; criteria: string[] }[];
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
  // an alias is valid when one criterion claims it and no criterion has it as its own ref; a clash is reported (aliasConflicts) and the alias is not used
  const claims = new Map<string, Set<string>>();
  for (const r of input.requirements) for (const a of r.aliases ?? []) { const c = claims.get(a); if (c) c.add(r.id); else claims.set(a, new Set([r.id])); }
  const aliasConflicts: TraceResult['aliasConflicts'] = [], okAlias: TraceRequirement[] = [];
  for (const [a, ids] of [...claims].sort((x, y) => lt(x[0], y[0]))) {
    const real = live.byRef.get(a) ?? [];
    if (ids.size > 1 || real.length) { aliasConflicts.push({ alias: a, criteria: [...new Set([...ids, ...real])].sort(lt) }); continue; }
    for (const r of input.requirements) if (ids.has(r.id)) okAlias.push({ id: r.id, ref: a, ...(r.source !== undefined ? { source: r.source } : {}) });
  }
  const al = mapsOf(okAlias);
  // an alias reaches only what its holder's spec says: a bare or prefixed alias in the specs the plan names, a qualified one in its stem
  const aliasHits = (ref: string, specs: readonly string[]): string[] => {
    const c = ref.lastIndexOf(':');
    if (c > 0) return hitsOf(al, ref, specs);
    const b = al.bySpec.get(ref);
    return b ? specs.flatMap((sp) => b.get(sp) ?? []) : [];
  };
  const links: TraceResult['links'] = [], unresolved: TraceResult['unresolved'] = [], ambiguous: TraceResult['ambiguous'] = [], mixed: TraceResult['mixed'] = [];
  const seen = new Set<string>(), covered = new Set<string>(), known = new Set([...byStem.keys()].map((k) => k.slice(0, k.indexOf('\u0000'))));
  // a mention after a known stem word is that stem's qualified ref; a bare mention (or one after any other word) stays as written
  // A word before or after a ref names a spec only when it is exactly a stem (any spec), or, for anything shorter, the start (3 letters or more) of exactly one
  // stem of the specs the plan itself names (`CA109 de inspect` in a plan that names `inspect-engine`). Never a word of a stem the plan does not name.
  // The bare ref is dropped only when every word names a spec with that criterion (or is exactly a stem: then the qualified ref is reported as written).
  const mentions = (ref: string, words: string[] | undefined, specs: readonly string[]): string[] => {
    const own = [...new Set(specs.map(stemOf))], qs: string[] = [];
    let all = (words ?? []).length > 0;
    for (const w of words ?? []) {
      let st: string | null = null, sure = false;
      if (known.has(w)) { st = w; sure = true; } else if (w.length >= 3) { const c = own.filter((o) => o.startsWith(w)); if (c.length === 1) { st = c[0] as string; sure = byStem.has(`${st}\u0000${ref}`); } }
      if (st !== null && sure) qs.push(`${st}:${ref}`); else all = false;
    }
    const q = [...new Set(qs)];
    return q.length && all ? q : [...q, ref];
  };
  let enablingTasks = 0;
  const resolved = new Map<string, string>(); // `key\0ref` -> the criteria it reached, for the mixed check
  for (const t of input.tasks) {
    if (t.enabling) enablingTasks++;
    const specs = [...new Set(t.specPaths)];
    const refs = new Set(t.coverage.flatMap((r) => (t.stems && Object.hasOwn(t.stems, r) ? mentions(r, t.stems[r], specs) : [r])));
    const quals = new Map<string, Set<string>>(); // bare ref -> the known stems it is also qualified with in this task
    for (const r of refs) { const c = r.lastIndexOf(':'), q = r.slice(0, c), st = stemOf(q); if (c > 0 && !q.includes('//') && known.has(st)) { const b = r.slice(c + 1), g = quals.get(b); if (g) g.add(st); else quals.set(b, new Set([st])); } }
    for (const [b, sts] of [...quals].sort((x, y) => lt(x[0], y[0]))) if (refs.has(b)) for (const st of [...sts].sort(lt)) mixed.push({ key: t.key, ref: b, stem: st });
    for (const ref of refs) {
      const c = ref.lastIndexOf(':');
      let uniq = [...new Set(hitsOf(live, ref, specs))];
      let via = [...new Set(aliasHits(ref, specs))].filter((x) => !uniq.includes(x));
      if (uniq.length === 0 && via.length) { uniq = via; via = []; } // only an alias: it resolves like a ref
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
      resolved.set(`${t.key}\u0000${ref}`, [...new Set([...tos, ...via])].sort(lt).join('\u0000'));
      for (const to of [...tos, ...via]) {
        const k = `${t.key}\u0000${to}`;
        covered.add(to);
        if (seen.has(k)) continue;
        seen.add(k);
        links.push({ from: t.key, to });
      }
    }
  }
  const kept = mixed.filter((m) => { const a = resolved.get(`${m.key}\u0000${m.ref}`), b = resolved.get(`${m.key}\u0000${m.stem}:${m.ref}`); return a === undefined || b === undefined || a !== b; });
  return { links, unresolved, ambiguous, mixed: kept, aliasConflicts, coveredRequirements: covered.size, totalRequirements: input.requirements.length, enablingTasks };
}
