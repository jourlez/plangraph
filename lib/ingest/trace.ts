// Plan task coverage to requirement criteria (spec "Resolution"): the pure join behind `plangraph ingest trace`. No I/O; the command reads the
// plans and the requirement nodes, calls resolveTrace and writes the links.
// A bare ref (`CA12`, `AC-3`) resolves only inside the specs the task's plan names on its `**Spec:**` line: the path part of a requirement's
// `source` (before `#`) must be one of the plan's specPaths. A prefixed ref (`PAT-CA1`: a project prefix, a hyphen, then a letter) resolves to the
// criterion with that `ref` anywhere. No match is unresolved; more than one is ambiguous with every candidate listed, and no link is written:
// a candidate is never picked. An enabling task (`none directly (enabling: ...)`) is counted, never unresolved. A task with neither coverage nor
// enabling is not traced and not counted.
// Linear: the two maps are built once over the requirements, then each ref is one lookup.

export interface TraceTask { key: string; plan: string; coverage: string[]; enabling: boolean; specPaths: string[] }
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
export const isPrefixedRef = (ref: string): boolean => /^[A-Z][A-Z0-9]{1,5}-[A-Z]/.test(ref);
/** The document path of a requirement source (`docs/specs/a.md#acceptance-criteria` gives `docs/specs/a.md`). */
const specOf = (source: string): string => { const i = source.indexOf('#'); return i < 0 ? source : source.slice(0, i); };
const lt = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function resolveTrace(input: { tasks: TraceTask[]; requirements: TraceRequirement[] }): TraceResult {
  const bySpec = new Map<string, Map<string, string[]>>(), byRef = new Map<string, string[]>();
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
  }
  const links: TraceResult['links'] = [], unresolved: TraceResult['unresolved'] = [], ambiguous: TraceResult['ambiguous'] = [];
  const seen = new Set<string>(), covered = new Set<string>();
  let enablingTasks = 0;
  for (const t of input.tasks) {
    if (t.enabling) enablingTasks++;
    const specs = [...new Set(t.specPaths)];
    for (const ref of new Set(t.coverage)) {
      let hits: string[];
      if (isPrefixedRef(ref)) hits = byRef.get(ref) ?? [];
      else { const m = bySpec.get(ref); hits = m ? specs.flatMap((s) => m.get(s) ?? []) : []; }
      const uniq = [...new Set(hits)];
      if (uniq.length === 0) { unresolved.push({ key: t.key, ref }); continue; }
      if (uniq.length > 1) { ambiguous.push({ key: t.key, ref, candidates: uniq.sort(lt) }); continue; }
      const to = uniq[0] as string, k = `${t.key}\u0000${to}`;
      covered.add(to);
      if (seen.has(k)) continue;
      seen.add(k);
      links.push({ from: t.key, to });
    }
  }
  return { links, unresolved, ambiguous, coveredRequirements: covered.size, totalRequirements: input.requirements.length, enablingTasks };
}
