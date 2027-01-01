// trace: the neighbourhood of one id in the edge table, breadth first, both directions or one, bounded in depth, node count and fan-out, safe on cycles.
// Every edge keeps its confidence class, its evidence and its gone mark, so a caller can show what is declared or deterministic and what is inferred.
import { WALKED, DEFAULTS, HARD, QueryError, checkTypes, clamp, edgesAt, nodeInfo } from './query-core.ts';
import type { Db, EdgeInfo, NodeInfo } from './query-core.ts';

/** @public */
export type Direction = 'out' | 'in' | 'both';
export interface TraceOptions {
  /** Hops from the start (default 3, at most 8). */
  depth?: number;
  /** Only these edge types (the registry's list); default all. */
  types?: readonly string[];
  /** `out` follows edges that start at a node, `in` edges that end at it, `both` (default) either. */
  direction?: Direction;
  /** Stop adding nodes at this many (default 500, at most 2000). */
  maxNodes?: number;
  /** At most this many edges per node and direction are followed (default 100, at most 500). */
  maxFanout?: number;
  /** false leaves out edges and nodes that are marked gone (default true: they are returned and flagged). */
  includeGone?: boolean;
}
/** @public */
export interface TraceNode extends NodeInfo { depth: number; /** the edge that first reached this node (null for the start) */ via: string | null; /** the node that edge was followed from */ parent: string | null }
/** @public */
export interface TraceEdge extends EdgeInfo { /** hops from the start: 1 for an edge at the start node */ depth: number; /** `out` when it was followed from its `from` end, `in` from its `to` end */ followed: 'out' | 'in' }
export interface Trace {
  root: string;
  /** false when no row of any node kind has the id and no edge touches it */
  found: boolean;
  nodes: TraceNode[];
  edges: TraceEdge[];
  /** nodes per confidence class over the edges that reached them: how much of the picture is declared, deterministic or inferred */
  byConfidence: Record<string, number>;
  /** true when a bound cut the answer short: `nodesClipped` (the node cap), `fanoutClipped` (ids that have more edges than were followed), `depthLimited` (nodes at the last hop that have edges beyond) */
  truncated: boolean;
  nodesClipped: boolean;
  fanoutClipped: string[];
  depthLimited: boolean;
}

/** Ids are unique in the maps this sorts, so two entries never tie. */
const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : 1);

export function trace(db: Db, id: string, opts: TraceOptions = {}): Trace {
  const depthMax = clamp(opts.depth, DEFAULTS.depth, HARD.depth, 'depth'), maxNodes = Math.max(1, clamp(opts.maxNodes, DEFAULTS.nodes, HARD.nodes, 'maxNodes')), fan = Math.max(1, clamp(opts.maxFanout, DEFAULTS.fanout, HARD.fanout, 'maxFanout'));
  const dir = opts.direction ?? 'both';
  if (dir !== 'out' && dir !== 'in' && dir !== 'both') throw new QueryError('direction must be out, in or both');
  const types = checkTypes(opts.types), live = opts.includeGone === false;
  const cache = new Map<string, NodeInfo>();
  const nodes = new Map<string, TraceNode>(), edges = new Map<string, TraceEdge>(), fanoutClipped = new Set<string>();
  let nodesClipped = false, depthLimited = false;
  const start = nodeInfo(db, id, cache);
  nodes.set(id, { ...start, depth: 0, via: null, parent: null });
  let frontier = [id];
  for (let d = 0; d < depthMax && frontier.length > 0; d++) {
    const next: string[] = [];
    for (const at of frontier) {
      for (const end of dir === 'both' ? (['from', 'to'] as const) : dir === 'out' ? (['from'] as const) : (['to'] as const)) {
        const found = edgesAt(db, end, at, types ?? (d === 0 && start.kind === 'setting' ? undefined : WALKED), fan + 1);
        if (found.length > fan) fanoutClipped.add(at);
        for (const e of found.slice(0, fan)) {
          if (live && e.gone !== null) continue;
          const other = end === 'from' ? e.to : e.from;
          let known = nodes.get(other);
          if (!known) {
            if (nodes.size >= maxNodes) { nodesClipped = true; continue; }
            const info = nodeInfo(db, other, cache);
            if (live && info.gone !== null) continue;
            known = { ...info, depth: d + 1, via: e.id, parent: at };
            nodes.set(other, known);
            next.push(other);
          }
          if (!edges.has(e.id)) edges.set(e.id, { ...e, depth: d + 1, followed: end === 'from' ? 'out' : 'in' });
        }
      }
    }
    frontier = next.sort();
  }
  if (frontier.length > 0) { // nodes at the last hop: do they have edges that were not followed?
    for (const at of frontier) {
      for (const end of dir === 'both' ? (['from', 'to'] as const) : dir === 'out' ? (['from'] as const) : (['to'] as const)) {
        if (edgesAt(db, end, at, types ?? WALKED, fan).some((e) => !edges.has(e.id) && !(live && e.gone !== null))) { depthLimited = true; break; }
      }
      if (depthLimited) break;
    }
  }
  const edgeList = [...edges.values()].sort(byId), byConfidence: Record<string, number> = {};
  const reached = new Map<string, string>();
  for (const e of edgeList) for (const n of [e.from, e.to]) if (nodes.get(n)?.via === e.id) reached.set(n, e.confidence);
  for (const c of reached.values()) byConfidence[c] = (byConfidence[c] ?? 0) + 1;
  const nodeList = [...nodes.values()].sort((a, b) => a.depth - b.depth || byId(a, b));
  return { root: id, found: start.kind !== null || edgeList.length > 0, nodes: nodeList, edges: edgeList, byConfidence, truncated: nodesClipped || fanoutClipped.size > 0 || depthLimited, nodesClipped, fanoutClipped: [...fanoutClipped].sort().slice(0, 50), depthLimited };
}
