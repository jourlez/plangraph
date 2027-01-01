// impact: where a change to one id reaches (downstream) and what feeds it (upstream), over the flow of change that the graph records:
//   ticket -> commit and pull request -> repo -> pipeline and deployed resource;  package -> repo;  directory -> app registration -> user flow;  parent resource -> hosted resource.
// A hop is an edge of one of the flow types below, or a field that names a repo (a commit, a pull request or a pipeline row). Organizational edges
// (sprint, parent ticket, relates, owns, documents) are not flow and are left out; `trace` shows them. Bounded in depth, node count and fan-out, cycle-safe.
import { DEFAULTS, HARD, SETTING_TYPES, COMMIT_ID, PR_ID, clamp, edgesAt, nodeInfo, tableOf, weakest } from './query-core.ts';
import type { Confidence, Db, EdgeInfo, NodeInfo } from './query-core.ts';

/** Edge types where the change flows from the `to` end to the `from` end (the ticket drives the commit that references it; a package drives the repo that pins it). */
const TO_FROM: ReadonlySet<string> = new Set(['references', 'pins', 'in', 'uses', 'implements']);
/** Edge types where the change flows from the `from` end to the `to` end (a repo is deployed as a resource; an app registration is listed by a flow; a ticket is fixed in a release). */
const FROM_TO: ReadonlySet<string> = new Set(['deployed_as', 'attached_to', 'fixed_in']);

/** @public */
export type Side = 'downstream' | 'upstream';
export interface ImpactOptions {
  /** Hops from the start (default 3, at most 8). */
  depth?: number;
  /** `downstream`, `upstream` or `both` (default). */
  side?: Side | 'both';
  /** Stop adding nodes at this many over both sides (default 500, at most 2000). */
  maxNodes?: number;
  /** At most this many links per node and relation (default 100, at most 500). */
  maxFanout?: number;
}
/** @public */
export interface ImpactHop { /** the node this hop reached */ id: string; /** `edge:<type>` or `field:<name>` */ via: string; confidence: Confidence; gone: string | null }
/** @public */
export interface ImpactNode extends NodeInfo {
  side: Side;
  depth: number;
  /** the hops from the start to this node, in order */
  path: ImpactHop[];
  /** the weakest confidence class on the path (a field hop counts as declared): `inferred` means some hop is a guess */
  confidence: Confidence;
}
export interface Impact { root: string; found: boolean; nodes: ImpactNode[]; /** counts per kind and side */ summary: Record<string, { downstream: number; upstream: number }>; truncated: boolean; nodesClipped: boolean; fanoutClipped: string[]; depthLimited: boolean }

interface Link { id: string; via: string; confidence: Confidence; gone: string | null }
const hit = (e: EdgeInfo, id: string): Link => ({ id, via: `edge:${e.type}`, confidence: e.confidence, gone: e.gone });

/** The links one node has on one side. `fan` bounds each relation; `more` is set when a relation had more than it returned. */
function links(db: Db, node: NodeInfo, side: Side, fan: number, more: () => void): Link[] {
  const out: Link[] = [];
  const edgeLinks = (end: 'from' | 'to', types: readonly string[]): void => {
    const found = edgesAt(db, end, node.id, types, fan + 1);
    if (found.length > fan) more();
    for (const e of found.slice(0, fan)) out.push(hit(e, end === 'from' ? e.to : e.from));
  };
  // flow types by the end the node sits at: downstream of a node is where change leaves it
  const leavesFrom = side === 'downstream' ? [...FROM_TO] : [...TO_FROM], leavesTo = side === 'downstream' ? [...TO_FROM] : [...FROM_TO];
  edgeLinks('from', leavesFrom);
  edgeLinks('to', leavesTo);
  if (side === 'downstream' && node.kind === 'setting') edgeLinks('to', SETTING_TYPES); // who declares or reads it
  const byField = (kind: string, col: string, value: string, order: string): void => {
    const rows = db.all(`SELECT id, gone FROM ${tableOf(kind)} WHERE ${col} = ? ORDER BY ${order} LIMIT ?`, value, fan + 1) as Array<{ id: string; gone: unknown }>;
    if (rows.length > fan) more();
    for (const r of rows.slice(0, fan)) out.push({ id: r.id, via: `field:${kind}.repo`, confidence: 'declared', gone: typeof r.gone === 'string' ? r.gone : null });
  };
  if (node.kind === 'repo') {
    if (side === 'downstream') byField('pipeline', '"repo"', node.id, 'id');
    else { byField('pull_request', '"repo"', node.id, 'id DESC'); byField('commit_ref', '"repo"', node.id, '"date" DESC, id'); }
  }
  if (side === 'downstream' && (node.kind === 'commit_ref' || node.kind === 'pull_request')) {
    const m = (node.kind === 'commit_ref' ? COMMIT_ID : PR_ID).exec(node.id);
    if (m?.[1]) out.push({ id: m[1], via: `field:${node.kind}.repo`, confidence: 'declared', gone: null });
  }
  if (side === 'upstream' && node.kind === 'pipeline') {
    const r = db.get(`SELECT "repo" FROM ${tableOf('pipeline')} WHERE id = ?`, node.id) as { repo: unknown } | undefined;
    if (typeof r?.repo === 'string') out.push({ id: r.repo, via: 'field:pipeline.repo', confidence: 'declared', gone: null });
  }
  return out;
}

export function impact(db: Db, id: string, opts: ImpactOptions = {}): Impact {
  const depthMax = clamp(opts.depth, DEFAULTS.depth, HARD.depth, 'depth'), maxNodes = Math.max(1, clamp(opts.maxNodes, DEFAULTS.nodes, HARD.nodes, 'maxNodes')), fan = Math.max(1, clamp(opts.maxFanout, DEFAULTS.fanout, HARD.fanout, 'maxFanout'));
  const sides: Side[] = opts.side === 'downstream' ? ['downstream'] : opts.side === 'upstream' ? ['upstream'] : ['downstream', 'upstream'];
  const cache = new Map<string, NodeInfo>(), start = nodeInfo(db, id, cache);
  const result: ImpactNode[] = [], clipped = new Set<string>();
  let nodesClipped = false, depthLimited = false, count = 1;
  for (const side of sides) {
    const seen = new Set<string>([id]);
    let frontier: ImpactNode[] = [{ ...start, side, depth: 0, path: [], confidence: 'deterministic' }];
    for (let d = 0; d < depthMax && frontier.length > 0; d++) {
      const next: ImpactNode[] = [];
      for (const at of frontier) {
        const mine: Link[] = links(db, at, side, fan, () => clipped.add(at.id));
        mine.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.via < b.via ? -1 : 1));
        for (const l of mine) {
          if (seen.has(l.id)) continue;
          if (count >= maxNodes) { nodesClipped = true; continue; }
          seen.add(l.id); count++;
          const info = nodeInfo(db, l.id, cache);
          const n: ImpactNode = { ...info, side, depth: d + 1, path: [...at.path, { id: l.id, via: l.via, confidence: l.confidence, gone: l.gone }], confidence: weakest(at.confidence, l.confidence) };
          result.push(n); next.push(n);
        }
      }
      frontier = next;
    }
    for (const at of frontier) { // the nodes of the last hop: is there anything further that was not followed?
      if (links(db, at, side, fan, () => undefined).some((l) => !seen.has(l.id))) { depthLimited = true; break; }
    }
  }
  result.sort((a, b) => (a.side === b.side ? 0 : a.side === 'downstream' ? -1 : 1) || a.depth - b.depth || (a.id < b.id ? -1 : 1));
  const summary: Impact['summary'] = {};
  for (const n of result) { const s = summary[n.kind ?? 'unknown'] ?? { downstream: 0, upstream: 0 }; s[n.side]++; summary[n.kind ?? 'unknown'] = s; }
  return { root: id, found: start.kind !== null || result.length > 0, nodes: result, summary, truncated: nodesClipped || clipped.size > 0 || depthLimited, nodesClipped, fanoutClipped: [...clipped].sort().slice(0, 50), depthLimited };
}
