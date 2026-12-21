// lib/split-edges.ts: the dependencies of a split task, redone part by part. Pure.
// A plan edge "C needs P" where C or P was split becomes edges between their parts. The tracker is the evidence: when it holds "pp blocks cp" links between
// parts of P and parts of C, exactly those pairs are the new edges. When it holds none, nothing narrows the need, so every part of C needs every part of P
// (the whole of P was what C needed before the split).
export interface SplitEdge { consumer: string; producer: string; kind?: string | null; note?: string | null; [k: string]: unknown }
export interface EdgePlan { keep: SplitEdge[]; add: SplitEdge[]; drop: SplitEdge[] }

/** @param closed plan task keys the tracker counts finished
 *  @param parts original task key -> its part keys (the task's own first)
 *  @param issueOf plan task key -> its tracker issue key
 *  @param blocks "A>B" for each tracker link "A blocks B" */
export function splitEdges(edges: readonly SplitEdge[], parts: ReadonlyMap<string, readonly string[]>, issueOf: ReadonlyMap<string, string>, blocks: ReadonlySet<string>, closed: ReadonlySet<string> = new Set()): EdgePlan {
  const keep: SplitEdge[] = [], add: SplitEdge[] = [], drop: SplitEdge[] = [], have = new Set(edges.map((e) => `${e.consumer}>${e.producer}`));
  for (const e of edges) {
    if (e.kind === 'split' || (!parts.has(e.consumer) && !parts.has(e.producer))) { keep.push(e); continue; }
    const cs = parts.get(e.consumer) ?? [e.consumer], ps = parts.get(e.producer) ?? [e.producer];
    const all: Array<[string, string]> = cs.flatMap((c) => ps.map((p): [string, string] => [c, p]));
    const proven = all.filter(([c, p]) => { const a = issueOf.get(p), b = issueOf.get(c); return a !== undefined && b !== undefined && blocks.has(`${a}>${b}`); });
    // a finished consumer was delivered without an unfinished part: the tracker has not tied them, so no edge is invented (an edge that already stood is kept as it was)
    const unproven = all.filter(([c, p]) => !(closed.has(c) && !closed.has(p)) || (c === e.consumer && p === e.producer));
    const wanted = proven.length ? proven : unproven, basis = proven.length ? 'tracker blocks link' : 'every part (the tracker narrows nothing)';
    const origin = `${e.consumer}>${e.producer}`;
    const stays = wanted.some(([c, p]) => c === e.consumer && p === e.producer);
    if (stays) keep.push(e); else drop.push(e);
    for (const [c, p] of wanted) {
      const id = `${c}>${p}`;
      if (id === origin || have.has(id)) continue;
      have.add(id);
      add.push({ consumer: c, producer: p, kind: 'split', note: `${e.consumer} needs ${e.producer}: ${basis}`, ...(stays ? {} : { replaces: origin }) }); // replaces: the document edge a re-ingest must not bring back
    }
  }
  return { keep, add, drop };
}

/** The doc edges a re-ingest must not bring back: the `consumer>producer` of every split edge's `replaces`. */
export function replacedEdges(edges: ReadonlyArray<SplitEdge>): Set<string> {
  return new Set(edges.filter((e) => e.kind === 'split' && typeof e.replaces === 'string').map((e) => e.replaces as string));
}
