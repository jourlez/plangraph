// One answer for a key the owner typed: a plan ticket, a tracker key that a plan ticket tracks, or neither.
import { trackedBy, fetchedIn, placeOf, trackerFacts } from './queries.ts';
import type { Ctx } from '../context.ts';

/** `key` is the plan ticket key; `via` is plan (raw is a plan ticket), tracker (a jira or jira:* xref maps raw to one) or null (unknown);
 * `placed` is true when a current schedule row exists; `fetched` lists the jira:<alias> systems whose cache holds raw (empty unless unknown). */
export interface ResolvedKey { key: string | null; via: 'plan' | 'tracker' | null; placed: boolean; asked: string; fetched: string[]; facts: string }

/** Resolve `raw` against the index. Never throws for an unknown key; an older index (no xref/obs views) answers plan keys only.
 * When two xrefs claim one key the lowest plan key wins (trackedBy orders by it); `check` reports the duplicate. */
export function resolveKey(ctx: Ctx, raw: string): ResolvedKey {
  const d = ctx.db(), place = (key: string): boolean => { const s = placeOf(d, key); return !!s && typeof s.owner === 'string' && s.owner !== '' && s.sprint != null; }; // a row with a bad sprint is placed: the move itself refuses it as bad data, not as not placed
  if (d.get('SELECT 1 FROM ticket WHERE key=?', raw)) return { key: raw, via: 'plan', placed: place(raw), asked: raw, fetched: [], facts: '' };
  const by = trackedBy(ctx, raw);
  if (by !== null) return { key: by, via: 'tracker', placed: place(by), asked: raw, fetched: [], facts: '' };
  const fetched = fetchedIn(ctx, raw);
  return { key: null, via: null, placed: false, asked: raw, fetched, facts: fetched.length ? trackerFacts(ctx, raw) : '' };
}
