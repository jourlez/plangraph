// lib/review.ts: the sprint review: what was committed, what was done, what was added after the start, what carries over. Pure: plain rows in, numbers out.
// Definitions (docs in the task text): committed = points the last schedule version on or before the sprint's start placed in it; scope = those tickets and the tickets the
// current schedule places in it; each scope ticket is done, descoped (dropped) or carried over (open); added = points placed in it now that the commit version did not place there.
export interface ReviewRow { key: string; owner: string; sprint: number }
export interface ReviewVersion { name: string; at: string; rows: readonly ReviewRow[] }
export interface ReviewTicket { sp: number; closed: boolean; dropped?: boolean }
export interface ReviewInput { sprint: { n: number; state?: unknown; start?: unknown; end?: unknown }; versions: readonly ReviewVersion[]; tickets: ReadonlyMap<string, ReviewTicket> }
export interface Review {
  sprint: number; start: string | null; end: string | null; state: string | null; over: boolean;
  committed: number | null; commitVersion: { name: string; at: string } | null;
  done: number; sayDo: number | null; added: number | null;
  carried: { points: number; keys: string[] }; descoped: { points: number; keys: string[] };
  people: Array<{ person: string; committed: number | null; done: number; carried: number }>;
}
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayOf = (x: unknown): string | null => (typeof x === 'string' && DAY.test(x) ? x : null);

export function commitVersion(versions: readonly ReviewVersion[], startDay: string | null): ReviewVersion | null {
  if (startDay === null) return null;
  let best: ReviewVersion | null = null;
  for (const v of versions) if (v.at !== '' && v.at.slice(0, 10) <= startDay && (best === null || v.at >= best.at)) best = v;
  return best;
}

export function buildReview(i: ReviewInput, today: string): Review {
  const n = i.sprint.n, start = dayOf(i.sprint.start), end = dayOf(i.sprint.end), state = typeof i.sprint.state === 'string' && i.sprint.state !== '' ? i.sprint.state.toLowerCase() : null;
  const cur = i.versions.find((v) => v.name === 'current'), now = new Map((cur?.rows ?? []).filter((r) => r.sprint === n).map((r) => [r.key, r.owner]));
  const cv = commitVersion(i.versions, start), com = cv ? new Map(cv.rows.filter((r) => r.sprint === n).map((r) => [r.key, r.owner])) : null;
  const sp = (k: string): number => i.tickets.get(k)?.sp ?? 0, sum = (ks: Iterable<string>): number => { let s = 0; for (const k of ks) s += sp(k); return s; };
  const who = new Map<string, { committed: number | null; done: number; carried: number }>(), person = (p: string) => { const x = who.get(p) ?? { committed: com ? 0 : null, done: 0, carried: 0 }; who.set(p, x); return x; };
  let done = 0; const carried: string[] = [], descoped: string[] = [];
  for (const k of [...new Set([...(com?.keys() ?? []), ...now.keys()])].sort()) {
    const t = i.tickets.get(k); if (!t) continue; // a ticket the plan no longer holds at all says nothing
    const p = person(com?.get(k) ?? now.get(k) ?? '');
    if (com?.has(k)) p.committed = (p.committed ?? 0) + t.sp;
    if (t.dropped) descoped.push(k); else if (t.closed) { done += t.sp; p.done += t.sp; } else { carried.push(k); p.carried += t.sp; }
  }
  const committed = com ? sum([...com.keys()].filter((k) => i.tickets.has(k))) : null;
  return {
    sprint: n, start, end, state, over: state === 'closed' || (end !== null && end < today),
    committed, commitVersion: cv ? { name: cv.name, at: cv.at } : null, done,
    sayDo: committed !== null && committed > 0 ? Math.round((100 * done) / committed) : null,
    added: com ? sum([...now.keys()].filter((k) => !com.has(k))) : null,
    carried: { points: sum(carried), keys: carried }, descoped: { points: sum(descoped), keys: descoped },
    people: [...who].filter(([p]) => p !== '').sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([p, x]) => ({ person: p, ...x })),
  };
}
