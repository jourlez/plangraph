// What `spec ingest` writes, as a pure plan: the nodes of one document laid over the stored ones. A node the document no longer holds is marked `gone`
// (or dropped with --prune). When a gone node and a new node of the same module are mostly the same words, the old one gets `superseded_by`: the text was
// edited, so every ticket linked to the old statement is linked to a statement that changed, and coverage reads such a link as suspect until it is confirmed again.
import { canon } from '../store2/pg.ts';
import type { Node } from '../store2/pg.ts';
import { words } from './text.ts';

export interface IngestPlan { writes: Node[]; created: number; changed: number; same: number; gone: number; superseded: number; dropped: number }
const MIN_SIMILAR = 0.5;
const wordSet = (n: Node): Set<string> => new Set(words(typeof n.text === 'string' ? n.text : ''));
function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  const all = a.size + b.size - both;
  return all === 0 ? 0 : both / all;
}

export function planIngest(existing: readonly Node[], doc: string, fresh: readonly Node[], prune: boolean): IngestPlan {
  const byId = new Map(existing.map((n) => [n.id, n] as const)), freshIds = new Set(fresh.map((n) => n.id));
  const plan: IngestPlan = { writes: [], created: 0, changed: 0, same: 0, gone: 0, superseded: 0, dropped: 0 };
  for (const n of fresh) {
    const old = byId.get(n.id);
    const merged: Node = old ? { ...old, ...n, status: old.status === 'dropped' || old.status === undefined ? 'proposed' : old.status } : { ...n };
    delete merged.gone; delete merged.superseded_by; // back in the document
    if (!old) { plan.created++; plan.writes.push(merged); } else if (canon(merged) === canon(old)) plan.same++; else { plan.changed++; plan.writes.push(merged); }
  }
  const mine = existing.filter((n) => n.doc === doc && n.status !== 'dropped' && !freshIds.has(n.id)).sort((a, b) => (a.id < b.id ? -1 : 1));
  const taken = new Set<string>(), added = fresh.filter((n) => !byId.has(n.id)), sets = new Map(added.map((n) => [n.id, wordSet(n)] as const));
  for (const g of mine) {
    let sup = typeof g.superseded_by === 'string' ? g.superseded_by : '';
    if (sup === '') {
      const gs = wordSet(g);
      let best: { id: string; s: number } | null = null;
      for (const n of added) {
        if (taken.has(n.id) || n.module !== g.module) continue;
        const s = jaccard(gs, sets.get(n.id) as Set<string>);
        if (s >= MIN_SIMILAR && (best === null || s > best.s || (s === best.s && n.id < best.id))) best = { id: n.id, s };
      }
      if (best !== null) { sup = best.id; taken.add(best.id); plan.superseded++; }
    }
    const next: Node = { ...g, gone: true, ...(sup !== '' ? { superseded_by: sup } : {}), ...(prune ? { status: 'dropped' } : {}) };
    if (g.gone !== true) plan.gone++;
    if (prune) plan.dropped++;
    if (canon(next) !== canon(g)) plan.writes.push(next);
  }
  return plan;
}
