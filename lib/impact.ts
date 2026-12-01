// The change-impact report (2.4.0): requirements change as a project evolves, and this says which tickets to review when they do. It reads the
// suspect links of lib/stale.ts (`fp_reqs` stamps against the criteria as they are now), so it needs no git and stores nothing. Id by id against
// each ticket's stamp: a criterion whose text changed (the headline: changed requirements, with the tickets that satisfy it, to review); a
// criterion linked since the stamp (newly linked); one still live but no longer linked to that ticket (no longer linked); one no longer stored or
// dropped (removed); and a ticket whose stamp is the aggregate form (ids not kept). Then the tickets that consume from the impacted ones
// (downstream, may need adjusting), level by level up to a depth cap, never marked stale. Pure and linear in the rows it is given.
import { reqDiffs, reqTextDep } from './stale.ts';

type Row = Record<string, unknown>;
/** One criterion of a category and the tickets it concerns (sorted keys). */
export interface ImpactCriterion { id: string; ref?: string; spec?: string; text?: string; tickets: string[] }
/** One directly impacted ticket: its plan epic, the tracker keys that track it (`**Ticket:**`), the criteria of each category (ids), the commit
 *  it was stamped at. `idsNotKept`: its stamp is the aggregate form, so which criteria changed is not known. */
interface ImpactTicket { key: string; epic?: string; tracked?: string[]; changed: string[]; added: string[]; unlinked: string[]; removed: string[]; at?: string; idsNotKept?: true; /** with idsNotKept: the specs of the criteria it satisfies now (at most 5) */ specs?: string[] }
/** One downstream ticket: it consumes (directly or through others) from an impacted ticket; `via` is the producer it was reached from. */
interface ImpactDownstream { key: string; via: string; depth: number; epic?: string; tracked?: string[] }
export interface ChangeImpact {
  /** false: no ticket carries an `fp_reqs` stamp yet (a store stamped before 2.4.0), so no change can be told apart */ stamped: boolean;
  changed: ImpactCriterion[]; added: ImpactCriterion[]; unlinked: ImpactCriterion[]; removed: ImpactCriterion[];
  tickets: ImpactTicket[]; downstream: ImpactDownstream[]; downstreamMore: number; depth: number;
}
export interface ImpactInput {
  refs: readonly Row[]; requirements: readonly Row[]; links: readonly Row[]; xrefs: readonly Row[];
  /** the plan epic of a ticket */ epicOf: (key: string) => string | undefined;
  /** the tickets that consume from `key` directly (the model's `cons`: ignored link kinds left out) */ consumers: (key: string) => readonly string[];
}
/** Downstream tickets are followed at most this many levels from an impacted ticket, and at most DOWNSTREAM_MAX of them are listed. */
const DEPTH = 3, DOWNSTREAM_MAX = 500;
const lt = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const str = (x: unknown): string | undefined => (typeof x === 'string' && x !== '' ? x : undefined);

export function changeImpact(input: ImpactInput): ChangeImpact {
  const byId = new Map(input.requirements.filter((r) => typeof r.id === 'string').map((r) => [r.id as string, r] as const));
  const live = (id: string): boolean => { const r = byId.get(id); return r !== undefined && r.status !== 'dropped'; };
  const rule = (id: string): boolean => byId.get(id)?.scope === 'cross-cutting'; // a cross-cutting rule is not a criterion a ticket satisfies
  const texts = reqTextDep(input.requirements, input.links), diffs = reqDiffs(input.refs, texts);
  const specOf = (id: string): string | undefined => { const src = str(byId.get(id)?.source); return src === undefined ? undefined : src.includes('#') ? src.slice(0, src.indexOf('#')) : src; };
  const tracked = new Map<string, string[]>();
  for (const x of input.xrefs) { const id = str(x.id), xid = str(x.xid); if (x.type === 'ticket' && id && xid) { const l = tracked.get(id); if (l) l.push(xid); else tracked.set(id, [xid]); } }
  for (const l of tracked.values()) l.sort(lt);
  const cats = { changed: new Map<string, string[]>(), added: new Map<string, string[]>(), unlinked: new Map<string, string[]>(), removed: new Map<string, string[]>() };
  const put = (m: Map<string, string[]>, id: string, key: string): void => { const l = m.get(id); if (l) l.push(key); else m.set(id, [key]); };
  const tickets: ImpactTicket[] = [];
  for (const [key, d] of [...diffs].sort((a, b) => lt(a[0], b[0]))) {
    const t: ImpactTicket = { key, changed: d.changed.filter((id) => !rule(id)), added: d.added.filter((id) => !rule(id)), unlinked: d.gone.filter((id) => !rule(id) && live(id)), removed: d.gone.filter((id) => !rule(id) && !live(id)) };
    if (!d.agg && !t.changed.length && !t.added.length && !t.unlinked.length && !t.removed.length) continue;
    const epic = input.epicOf(key), tr = tracked.get(key);
    if (epic) t.epic = epic;
    if (tr) t.tracked = tr;
    if (d.at) t.at = d.at;
    if (d.agg) { t.idsNotKept = true; const sp = [...new Set(texts(key).map((q) => specOf(q.id)).filter((x): x is string => x !== undefined))].sort(lt).slice(0, 5); if (sp.length) t.specs = sp; }
    tickets.push(t);
    for (const c of ['changed', 'added', 'unlinked', 'removed'] as const) for (const id of t[c]) put(cats[c], id, key);
  }
  const list = (m: Map<string, string[]>, withText: boolean): ImpactCriterion[] => [...m].sort((a, b) => lt(a[0], b[0])).map(([id, keys]) => {
    const r = byId.get(id), c: ImpactCriterion = { id, tickets: keys.sort(lt) };
    const ref = str(r?.ref), src = str(r?.source), text = str(r?.text);
    if (ref) c.ref = ref;
    if (src) c.spec = src.includes('#') ? src.slice(0, src.indexOf('#')) : src;
    if (withText && text) c.text = text;
    return c;
  });
  // downstream: breadth first from the impacted tickets over their consumers, nearest first, never an impacted ticket itself
  const impacted = new Set(tickets.map((t) => t.key)), seen = new Map<string, ImpactDownstream>(), over = new Set<string>();
  let frontier = [...impacted].sort(lt);
  for (let depth = 1; depth <= DEPTH && frontier.length; depth++) {
    const next: string[] = [];
    for (const p of frontier) for (const c of input.consumers(p)) {
      if (impacted.has(c) || seen.has(c)) continue;
      if (seen.size >= DOWNSTREAM_MAX) { over.add(c); continue; }
      const d: ImpactDownstream = { key: c, via: p, depth }, epic = input.epicOf(c), tr = tracked.get(c);
      if (epic) d.epic = epic;
      if (tr) d.tracked = tr;
      seen.set(c, d); next.push(c);
    }
    frontier = next.sort(lt);
  }
  return {
    stamped: !input.requirements.some((r) => typeof r.ref === 'string' && r.ref !== '') || input.refs.some((r) => r.fp_reqs !== undefined), // without criteria there is nothing to stamp
    changed: list(cats.changed, true), added: list(cats.added, true), unlinked: list(cats.unlinked, false), removed: list(cats.removed, false),
    tickets, downstream: [...seen.values()].sort((a, b) => a.depth - b.depth || lt(a.key, b.key)), downstreamMore: over.size, depth: DEPTH,
  };
}
