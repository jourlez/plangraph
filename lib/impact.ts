// The change-impact report (2.4.0): requirements change as a project evolves, and this says which tickets to review when they do. It reads the
// suspect links of lib/stale.ts (`fp_reqs` stamps against the criteria as they are now), so it needs no git and stores nothing. For each criterion
// that changed since the tickets were stamped: its ref, spec and current text, and the tickets that satisfy it (directly impacted, to review);
// a criterion that is no longer stored or is dropped is listed apart as removed; then the tickets that consume from the impacted ones
// (downstream, may need adjusting), level by level up to a depth cap, never marked stale. Pure and linear in the rows it is given.
import { reqChanges, reqTextDep } from './stale.ts';

type Row = Record<string, unknown>;
/** One changed or removed criterion and the tickets that satisfy it (sorted keys). */
export interface ImpactCriterion { id: string; ref?: string; spec?: string; text?: string; tickets: string[] }
/** One directly impacted ticket: its plan epic, the tracker keys that track it (`**Ticket:**`), and the changed criteria (ids). `idsNotKept`:
 *  its stamp is the aggregate form, so the criteria that changed are not known one by one. */
interface ImpactTicket { key: string; epic?: string; tracked?: string[]; criteria: string[]; idsNotKept?: true }
/** One downstream ticket: it consumes (directly or through others) from an impacted ticket; `via` is the nearest impacted producer path step. */
interface ImpactDownstream { key: string; via: string; depth: number; epic?: string; tracked?: string[] }
export interface ChangeImpact { changed: ImpactCriterion[]; removed: ImpactCriterion[]; tickets: ImpactTicket[]; downstream: ImpactDownstream[]; downstreamMore: number; depth: number }
export interface ImpactInput {
  refs: readonly Row[]; requirements: readonly Row[]; links: readonly Row[]; xrefs: readonly Row[];
  /** the plan epic of a ticket */ epicOf: (key: string) => string | undefined;
  /** the tickets that consume from `key` directly (needs links) */ consumers: (key: string) => readonly string[];
}
/** Downstream tickets are followed at most this many levels from an impacted ticket, and at most DOWNSTREAM_MAX of them are listed. */
const DEPTH = 3, DOWNSTREAM_MAX = 500;
const lt = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const str = (x: unknown): string | undefined => (typeof x === 'string' && x !== '' ? x : undefined);

export function changeImpact(input: ImpactInput): ChangeImpact {
  const byId = new Map(input.requirements.filter((r) => typeof r.id === 'string').map((r) => [r.id as string, r] as const));
  const changes = reqChanges(input.refs, reqTextDep(input.requirements, input.links));
  const tracked = new Map<string, string[]>();
  for (const x of input.xrefs) { const id = str(x.id), xid = str(x.xid); if (x.type === 'ticket' && id && xid) tracked.set(id, [...(tracked.get(id) ?? []), xid].sort(lt)); }
  const crit = new Map<string, Set<string>>(), tickets: ImpactTicket[] = [];
  for (const [key, ids] of [...changes].sort((a, b) => lt(a[0], b[0]))) {
    const live = ids.filter((id) => id === '*' || byId.get(id)?.scope !== 'cross-cutting'); // a cross-cutting rule is not a criterion a ticket satisfies
    if (!live.length) continue;
    const t: ImpactTicket = { key, criteria: live.filter((id) => id !== '*') };
    const epic = input.epicOf(key), tr = tracked.get(key);
    if (epic) t.epic = epic;
    if (tr) t.tracked = tr;
    if (live.includes('*')) t.idsNotKept = true;
    tickets.push(t);
    for (const id of t.criteria) { const s = crit.get(id) ?? new Set<string>(); s.add(key); crit.set(id, s); }
  }
  const changed: ImpactCriterion[] = [], removed: ImpactCriterion[] = [];
  for (const [id, keys] of [...crit].sort((a, b) => lt(a[0], b[0]))) {
    const r = byId.get(id), c: ImpactCriterion = { id, tickets: [...keys].sort(lt) };
    const ref = str(r?.ref), src = str(r?.source), text = str(r?.text);
    if (ref) c.ref = ref;
    if (src) c.spec = src.includes('#') ? src.slice(0, src.indexOf('#')) : src;
    if (r && r.status !== 'dropped') { if (text) c.text = text; changed.push(c); } else removed.push(c);
  }
  // downstream: breadth first from the impacted tickets over their consumers, nearest first, never an impacted ticket itself
  const impacted = new Set(tickets.map((t) => t.key)), seen = new Map<string, ImpactDownstream>();
  let frontier = [...impacted].sort(lt);
  const over = new Set<string>();
  for (let depth = 1; depth <= DEPTH && frontier.length; depth++) {
    const next: string[] = [];
    for (const p of frontier) for (const c of [...input.consumers(p)].sort(lt)) {
      if (impacted.has(c) || seen.has(c)) continue;
      if (seen.size >= DOWNSTREAM_MAX) { over.add(c); continue; }
      const d: ImpactDownstream = { key: c, via: p, depth }, epic = input.epicOf(c), tr = tracked.get(c);
      if (epic) d.epic = epic;
      if (tr) d.tracked = tr;
      seen.set(c, d); next.push(c);
    }
    frontier = next.sort(lt);
  }
  return { changed, removed, tickets, downstream: [...seen.values()].sort((a, b) => a.depth - b.depth || lt(a.key, b.key)), downstreamMore: over.size, depth: DEPTH };
}
