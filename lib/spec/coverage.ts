// Spec coverage: one pure function from requirements, links, decisions and task facts to a state per requirement, and one that rolls the states up
// per spec module. No I/O. Two separate axes, as in the traceability matrix: COVERAGE (is a ticket confirmed for it) and DONE (is that ticket finished).
//   covered      a counted ticket holds a full, current link (or partial links the owner marked complete)
//   partial      only partial links, or only links that went suspect (the requirement text changed since the link was confirmed)
//   pending      no confirmed link, but a proposal of medium or high confidence waits for a decision
//   uncovered    no link and no usable proposal (an orphan)
//   waived       the owner decided it does not apply (excluded from every percentage, listed with its reason)
//   informational  a statement the entity does not own (a note, or the client's own duty): kept, never counted
import { requirementState } from '../flow/rtm.ts';
import type { SpecDecision } from './store.ts';

export type CovState = 'covered' | 'partial' | 'uncovered' | 'pending' | 'waived' | 'informational';
export interface CovReq { id: string; module: string; stage: string; line: number; strength: string; fp: string; text: string; supersededBy?: string }
export interface CovLink { from: string; to: string; attrs: Record<string, unknown> }
export interface CovTicket { key: string; done: boolean; proven: boolean; ignored: boolean; sp: number | null; sprintEnd: string | null }
export interface ReqCov { id: string; module: string; stage: string; line: number; strength: string; text: string; state: CovState; suspect: boolean; tickets: string[]; done: 'none' | 'open' | 'implemented' | 'verified'; why?: string }
export interface CoverageInput { reqs: readonly CovReq[]; links: readonly CovLink[]; decisions: readonly SpecDecision[]; tickets: ReadonlyMap<string, CovTicket>; pending: ReadonlySet<string> }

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
  const waived = new Map<string, string>(), complete = new Set<string>();
  for (const d of input.decisions) {
    if (d.ticket !== '') continue;
    if (d.decision === 'waived') waived.set(d.req, d.why);
    else if (d.decision === 'accepted' && d.covers === 'full') complete.add(d.req);
  }
  return input.reqs.map((r): ReqCov => {
    const base = { id: r.id, module: r.module, stage: r.stage, line: r.line, strength: r.strength, text: r.text };
    if (r.strength === 'informational') return { ...base, state: 'informational', suspect: false, tickets: [], done: 'none' };
    if (waived.has(r.id)) return { ...base, state: 'waived', suspect: false, tickets: [], done: 'none', why: waived.get(r.id) as string };
    const counted = (linksTo.get(r.id) ?? []).filter((x) => { const t = input.tickets.get(x.link.from); return t !== undefined && !t.ignored; });
    const current = counted.filter((x) => !x.suspect), full = current.filter((x) => x.link.attrs.covers !== 'partial'), part = current.filter((x) => x.link.attrs.covers === 'partial');
    const keys = [...new Set(current.map((x) => x.link.from))].sort(), facts = keys.map((k) => input.tickets.get(k) as CovTicket);
    const st = requirementState(facts.map((t) => ({ done: t.done, proven: t.proven })));
    const done = st === 'orphan' ? 'none' : st;
    if (full.length > 0 || (part.length > 0 && complete.has(r.id))) return { ...base, state: 'covered', suspect: counted.length > current.length, tickets: keys, done };
    if (part.length > 0 || counted.length > 0) return { ...base, state: 'partial', suspect: counted.length > current.length, tickets: [...new Set(counted.map((x) => x.link.from))].sort(), done };
    return { ...base, state: input.pending.has(r.id) ? 'pending' : 'uncovered', suspect: false, tickets: [], done: 'none' };
  });
}

export interface ModuleInfo { id: string; doc: string; title: string; stage: string }
export interface ModuleCov {
  module: string; title: string; stage: string; reqs: number; mandatory: number; covered: number; partial: number; uncovered: number; pending: number; waived: number; informational: number;
  suspect: number; pctCovered: number | null; pctDone: number | null; pts: number; ptsDone: number; ready: string | null; unplanned: number; deadline: string | null; late: boolean | null;
}
const pct = (a: number, b: number): number | null => (b === 0 ? null : Math.round((a * 100) / b));

/** The rows rolled up per module (sorted by module id; requirements with no module are `(unplaced)`, last). `deadlines`: `<doc>|<stage>` (or `*|<stage>` for any document) -> date. */
export function byModule(rows: readonly ReqCov[], modules: readonly ModuleInfo[], tickets: ReadonlyMap<string, CovTicket>, deadlines: ReadonlyMap<string, string>): ModuleCov[] {
  const info = new Map(modules.map((m) => [m.id, m] as const)), groups = new Map<string, ReqCov[]>();
  for (const m of modules) groups.set(m.id, []);
  for (const r of rows) { const g = groups.get(r.module) ?? []; g.push(r); groups.set(r.module, g); }
  const out = [...groups].map(([id, rs]): ModuleCov => {
    const m = info.get(id), count = (s: CovState): number => rs.filter((r) => r.state === s).length, countable = rs.filter((r) => r.state !== 'informational' && r.state !== 'waived');
    const covered = count('covered'), linked = new Set(rs.filter((r) => r.state === 'covered' || r.state === 'partial').flatMap((r) => r.tickets));
    const ts = [...linked].sort().map((k) => tickets.get(k)).filter((t): t is CovTicket => t !== undefined);
    const ends = ts.map((t) => t.sprintEnd).filter((e): e is string => e !== null).sort(), ready = ends.length > 0 ? (ends[ends.length - 1] as string) : null, unplanned = ts.length - ends.length;
    const stage = m?.stage ?? rs.find((r) => r.stage !== '')?.stage ?? '', deadline = stage === '' ? null : (deadlines.get(`${m?.doc ?? ''}|${stage}`) ?? deadlines.get(`*|${stage}`) ?? null);
    const doneCovered = rs.filter((r) => r.state === 'covered' && (r.done === 'implemented' || r.done === 'verified')).length;
    return {
      module: id, title: m?.title ?? (id === '' ? '(unplaced)' : id), stage, reqs: countable.length + count('waived'), mandatory: rs.filter((r) => r.strength === 'mandatory').length, covered, partial: count('partial'), uncovered: count('uncovered'),
      pending: count('pending'), waived: count('waived'), informational: count('informational'), suspect: rs.filter((r) => r.suspect).length, pctCovered: pct(covered, countable.length), pctDone: pct(doneCovered, covered),
      pts: ts.reduce((a, t) => a + (t.sp ?? 0), 0), ptsDone: ts.filter((t) => t.done).reduce((a, t) => a + (t.sp ?? 0), 0), ready, unplanned, deadline,
      late: ready !== null && deadline !== null ? ready > deadline : null,
    };
  });
  // a parent module with nothing of its own (its statements sit in its submodules) is left out; so is an empty unplaced group
  const hasChild = (id: string): boolean => out.some((o) => o.module.startsWith(`${id}.`) && o.reqs + o.informational > 0);
  return out.filter((m) => (m.module !== '' && !(m.reqs + m.informational === 0 && hasChild(m.module))) || (m.module === '' && m.reqs + m.informational > 0)).sort((a, b) => (a.module === '' ? 1 : b.module === '' ? -1 : a.module < b.module ? -1 : a.module > b.module ? 1 : 0));
}
