// Spec coverage: one pure function from requirements, links, decisions and task facts to a state per requirement, and one that rolls the states up
// per spec module. No I/O. Two separate axes, as in the traceability matrix: COVERAGE (is a ticket confirmed for it) and DONE (is that ticket finished).
//   covered      a counted ticket holds a full, current link (or partial links the owner marked complete)
//   partial      only partial links, or only links that went suspect (the requirement text changed since the link was confirmed)
//   specified    the requirement was matched to a project requirement (a detailed requirement of the project's own specs) that no ticket satisfies yet: documented, not planned
//   pending      no confirmed link, but a proposal of medium or high confidence waits for a decision
//   uncovered    no link and no usable proposal (an orphan)
//   waived       the owner decided it does not apply (excluded from every percentage, listed with its reason)
//   informational  a statement the entity does not own (a note, or the client's own duty): kept, never counted
//   fragment     only when the project sets spec.fragments.exclude: a heading or a name the reader kept (a list item with no verb), left out of every percentage; by default a fragment has the state of any statement and `fragment` marks the row, so it can be listed as a waive candidate
import { requirementState } from '../flow/rtm.ts';
import type { SpecDecision } from './store.ts';

type CovState = 'covered' | 'partial' | 'specified' | 'uncovered' | 'pending' | 'waived' | 'informational' | 'fragment';
export interface CovReq { id: string; module: string; stage: string; line: number; strength: string; fp: string; text: string; /** how the reader found it (`fragment`: a heading or a name) */ form?: string; supersededBy?: string }
export interface CovLink { from: string; to: string; attrs: Record<string, unknown> }
export interface CovTicket { key: string; done: boolean; proven: boolean; ignored: boolean; sp: number | null; sprintEnd: string | null; /** the flow's own state and whether its events say done (the delivered layer tells them from the plan's status) */ flow?: { state: string; done: boolean } }
export interface ReqCov { id: string; module: string; stage: string; line: number; strength: string; text: string; state: CovState; /** a heading or a name (form `fragment`): a waive candidate */ fragment?: true; suspect: boolean; tickets: string[]; done: 'none' | 'open' | 'implemented' | 'verified'; /** the project requirements accepted for it */ via: string[]; why?: string }
export interface CoverageInput { reqs: readonly CovReq[]; links: readonly CovLink[]; decisions: readonly SpecDecision[]; tickets: ReadonlyMap<string, CovTicket>; pending: ReadonlySet<string>;
  /** the project requirements a decision may name: their text fingerprint and the tickets that satisfy them (the chain: spec requirement, project requirement, tickets) */
  targets?: ReadonlyMap<string, { fp: string; tickets: readonly string[] }>;
  /** leave fragments out of every count and percentage (the default counts them until the owner waives them) */
  excludeFragments?: boolean }

const MAX_CHAIN = 10;
/** The requirement a (possibly replaced) requirement id stands for now: follows `superseded_by` links, at most MAX_CHAIN steps, never in a loop. */
export function resolveSuccessor(id: string, next: ReadonlyMap<string, string>): string {
  const seen = new Set<string>([id]);
  let cur = id;
  for (let i = 0; i < MAX_CHAIN; i++) {
    const n = next.get(cur);
    if (n === undefined || seen.has(n)) break;
    seen.add(n); cur = n;
  }
  return cur;
}

export function coverage(input: CoverageInput, replaced: ReadonlyMap<string, string> = new Map()): ReqCov[] {
  const byId = new Map(input.reqs.map((r) => [r.id, r] as const));
  const linksTo = new Map<string, { link: CovLink; suspect: boolean }[]>();
  for (const l of input.links) {
    const target = resolveSuccessor(l.to, replaced), req = byId.get(target);
    if (req === undefined) continue;
    const fp = l.attrs.fp, suspect = target !== l.to || (typeof fp === 'string' && fp !== req.fp);
    const list = linksTo.get(target) ?? [];
    list.push({ link: l, suspect });
    linksTo.set(target, list);
  }
  // the chain: a requirement accepted for a project requirement reaches the tickets that satisfy that one; a change of either text makes it suspect
  const chain = new Map<string, { suspect: boolean }[]>(), via = new Map<string, string[]>();
  // a decision made on an older id of an edited statement is judged again once the same target is accepted or rejected for the current id: the older one is then history, not a suspect link
  const judgedAgain = new Set(input.decisions.filter((d) => d.kind === 'requirement' && (d.decision === 'accepted' || d.decision === 'rejected') && resolveSuccessor(d.req, replaced) === d.req).map((d) => `${d.req}\0${d.ticket}`));
  for (const d of input.decisions) {
    if (d.kind !== 'requirement' || d.decision !== 'accepted') continue;
    const id = resolveSuccessor(d.req, replaced), req = byId.get(id), t = input.targets?.get(d.ticket);
    if (req === undefined) continue;
    if (id !== d.req && judgedAgain.has(`${id}\0${d.ticket}`)) continue;
    const suspect = id !== d.req || (d.fp !== undefined && d.fp !== req.fp) || t === undefined || (d.tfp !== undefined && d.tfp !== t.fp);
    chain.set(id, [...(chain.get(id) ?? []), { suspect }]);
    via.set(id, [...new Set([...(via.get(id) ?? []), d.ticket])].sort());
    for (const key of t?.tickets ?? []) { const list = linksTo.get(id) ?? []; list.push({ link: { from: key, to: id, attrs: { covers: d.covers === 'partial' ? 'partial' : 'full' } }, suspect }); linksTo.set(id, list); }
  }
  const waived = new Map<string, string>(), complete = new Set<string>();
  for (const d of input.decisions) {
    if (d.ticket !== '' || d.kind === 'requirement') continue;
    if (d.decision === 'waived') waived.set(d.req, d.why);
    else if (d.decision === 'accepted' && d.covers === 'full') complete.add(d.req);
  }
  return input.reqs.map((r): ReqCov => {
    const base = { ...(r.form === 'fragment' ? { fragment: true as const } : {}), id: r.id, module: r.module, stage: r.stage, line: r.line, strength: r.strength, text: r.text, via: via.get(r.id) ?? [] };
    if (r.strength === 'informational') return { ...base, state: 'informational', suspect: false, tickets: [], done: 'none' };
    if (waived.has(r.id)) return { ...base, state: 'waived', suspect: false, tickets: [], done: 'none', why: waived.get(r.id) as string };
    if (r.form === 'fragment' && input.excludeFragments === true) return { ...base, state: 'fragment', suspect: false, tickets: [], done: 'none' };
    const counted = (linksTo.get(r.id) ?? []).filter((x) => { const t = input.tickets.get(x.link.from); return t !== undefined && !t.ignored; });
    const current = counted.filter((x) => !x.suspect), full = current.filter((x) => x.link.attrs.covers !== 'partial'), part = current.filter((x) => x.link.attrs.covers === 'partial');
    const keys = [...new Set(current.map((x) => x.link.from))].sort(), facts = keys.map((k) => input.tickets.get(k) as CovTicket);
    const st = requirementState(facts.map((t) => ({ done: t.done, proven: t.proven })));
    const done = st === 'orphan' ? 'none' : st;
    if (full.length > 0 || (part.length > 0 && complete.has(r.id))) return { ...base, state: 'covered', suspect: counted.length > current.length, tickets: keys, done };
    if (part.length > 0 || counted.length > 0) return { ...base, state: 'partial', suspect: counted.length > current.length, tickets: [...new Set(counted.map((x) => x.link.from))].sort(), done };
    if (chain.has(r.id)) return { ...base, state: 'specified', suspect: (chain.get(r.id) as { suspect: boolean }[]).every((c) => c.suspect), tickets: [], done: 'none' };
    return { ...base, state: input.pending.has(r.id) ? 'pending' : 'uncovered', suspect: false, tickets: [], done: 'none' };
  });
}

export interface ModuleInfo { id: string; doc: string; title: string; stage: string }
export interface ModuleCov {
  module: string; title: string; stage: string; reqs: number; mandatory: number; covered: number; partial: number; specified: number; /** the three layers besides `reqs`: with an accepted project requirement, reaching at least one ticket, done */ bridged: number; reaching: number; finished: number; uncovered: number; pending: number; waived: number; informational: number; fragment: number;
  suspect: number; pctCovered: number | null; pctDone: number | null; pts: number; ptsDone: number; ready: string | null; unplanned: number; deadline: string | null; late: boolean | null;
}
const pct = (a: number, b: number): number | null => (b === 0 ? null : Math.round((a * 100) / b));

/** The rows rolled up per module (sorted by module id; requirements with no module are `(unplaced)`, last). `deadlines`: `<doc>|<stage>` (or `*|<stage>` for any document) -> date. */
export function byModule(rows: readonly ReqCov[], modules: readonly ModuleInfo[], tickets: ReadonlyMap<string, CovTicket>, deadlines: ReadonlyMap<string, string>): ModuleCov[] {
  const info = new Map(modules.map((m) => [m.id, m] as const)), groups = new Map<string, ReqCov[]>();
  for (const m of modules) groups.set(m.id, []);
  for (const r of rows) { const g = groups.get(r.module) ?? []; g.push(r); groups.set(r.module, g); }
  const out = [...groups].map(([id, rs]): ModuleCov => {
    const m = info.get(id), count = (s: CovState): number => rs.filter((r) => r.state === s).length, countable = rs.filter((r) => r.state !== 'informational' && r.state !== 'waived' && r.state !== 'fragment');
    const covered = count('covered'), linked = new Set(rs.filter((r) => r.state === 'covered' || r.state === 'partial').flatMap((r) => r.tickets));
    const ts = [...linked].sort().map((k) => tickets.get(k)).filter((t): t is CovTicket => t !== undefined);
    const ends = ts.map((t) => t.sprintEnd).filter((e): e is string => e !== null).sort(), ready = ends.length > 0 ? (ends[ends.length - 1] as string) : null, unplanned = ts.length - ends.length;
    const stage = m?.stage ?? rs.find((r) => r.stage !== '')?.stage ?? '', deadline = stage === '' ? null : (deadlines.get(`${m?.doc ?? ''}|${stage}`) ?? deadlines.get(`*|${stage}`) ?? null);
    const doneCovered = rs.filter((r) => r.state === 'covered' && (r.done === 'implemented' || r.done === 'verified')).length;
    return {
      module: id, title: m?.title ?? (id === '' ? '(unplaced)' : id), stage, reqs: countable.length + count('waived'), mandatory: rs.filter((r) => r.strength === 'mandatory' && r.state !== 'fragment').length, covered, partial: count('partial'), specified: count('specified'), bridged: countable.filter((r) => r.via.length > 0).length, reaching: countable.filter((r) => r.tickets.length > 0).length, finished: countable.filter((r) => r.done === 'implemented' || r.done === 'verified').length, uncovered: count('uncovered'),
      pending: count('pending'), waived: count('waived'), informational: count('informational'), fragment: rs.filter((r) => r.fragment === true && r.state !== 'waived' && r.state !== 'informational').length, suspect: rs.filter((r) => r.suspect).length, pctCovered: pct(covered, countable.length), pctDone: pct(doneCovered, covered),
      pts: ts.reduce((a, t) => a + (t.sp ?? 0), 0), ptsDone: ts.filter((t) => t.done).reduce((a, t) => a + (t.sp ?? 0), 0), ready, unplanned, deadline,
      late: ready !== null && deadline !== null ? ready > deadline : null,
    };
  });
  // a parent module with nothing of its own (its statements sit in its submodules) is left out; so is an empty unplaced group
  const hasChild = (id: string): boolean => out.some((o) => o.module.startsWith(`${id}.`) && o.reqs + o.informational + o.fragment > 0);
  return out.filter((m) => (m.module !== '' && !(m.reqs + m.informational + m.fragment === 0 && hasChild(m.module))) || (m.module === '' && m.reqs + m.informational + m.fragment > 0)).sort((a, b) => (a.module === '' ? 1 : b.module === '' ? -1 : a.module < b.module ? -1 : a.module > b.module ? 1 : 0));
}
