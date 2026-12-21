// span: one read-only traversal across the plan graph and the history tier. The two sides already share one database and one id for a tracker issue
// (`jira:KEY` is the target of the plan's `tracked_by` link and the id of the history work item), so the seam needs no stored data: this walks the plan links
// (g_links) and the history edges (edge table) as one graph, breadth first, bounded like `trace`.
// Every edge carries a confidence class and where it comes from. Every node carries the WEAKEST class on the path that reached it, so a long path is never
// read as stronger than its weakest hop. A link that cannot tell tasks apart is `inferred`, never stronger: a tracker issue claimed by several plan tasks
// (split tasks share one issue) does not say which task a commit belongs to. Nothing is written and nothing is stored; only `trace --plan` calls this.
import { bestIssue } from '../link-suggest.ts';
import { COMMIT_ID, DEFAULTS, HARD, QueryError, checkTypes, clamp, edgesAt, nodeInfo, tableOf, weakest } from './query-core.ts';
import type { Confidence, Db, EdgeInfo, NodeInfo } from './query-core.ts';

/** Plan relations followed by default: the work itself. The hubs (a sprint, a person, an epic hold hundreds of tasks) join unrelated work, so they are left out unless asked for. */
const SPAN_RELS: readonly string[] = Object.freeze(['needs', 'satisfies', 'tracked_by', 'implements', 'part_of']);
const HUB_RELS: readonly string[] = Object.freeze(['assigned_to', 'scheduled_in', 'belongs_to']);

export interface SpanOptions {
  /** Hops from the start (default 3, at most 8). */
  depth?: number;
  /** Plan relations to follow (default SPAN_RELS). */
  rels?: readonly string[];
  /** Add the files as nodes: a plan task lists them, a commit changed them. A file listed by several plan tasks cannot tell them apart, so that link is `inferred` (measured: a shared file is the main reason path evidence is weak). */
  files?: boolean;
  /** Only these history edge types (the registry's list); default all. */
  types?: readonly string[];
  /** Also follow the owner link (`assigned_to`): who owns the tasks on a path. */
  owners?: boolean;
  /** Stop adding nodes at this many (default 500, at most 2000). */
  maxNodes?: number;
  /** At most this many links per node and side are followed (default 100, at most 500). */
  maxFanout?: number;
  /** For a plan task with no tracker link, add its best title match among the history work items as an `inferred` edge (a suggestion with its score, never a stored link). */
  suggest?: { strip: RegExp | null; minScore: number };
  /** false leaves out history edges and nodes marked gone. */
  includeGone?: boolean;
}
type Tier = 'plan' | 'history';
interface SpanEdge {
  id: string; tier: Tier; type: string; from: string; to: string; confidence: Confidence;
  /** where the class comes from, one short phrase */ basis: string;
  depth: number; followed: 'out' | 'in'; gone: string | null;
}
interface SpanNode { id: string; tier: Tier; kind: string | null; label: string | null; state: string | null; gone: string | null; depth: number; via: string | null; parent: string | null; /** the weakest class on the path from the start to this node */ path: Confidence }
export interface Span {
  root: string; found: boolean; nodes: SpanNode[]; edges: SpanEdge[];
  /** nodes per path class: how much of the picture rests on each */ byPath: Record<string, number>;
  truncated: boolean; nodesClipped: boolean; fanoutClipped: string[]; depthLimited: boolean;
}

type Cand = { edge: Omit<SpanEdge, 'depth' | 'followed'>; other: string; followed: 'out' | 'in' };
interface PlanLink { src: string; src_type: string; rel: string; dst: string; dst_type: string }
const planAt = (db: Db, end: 'src' | 'dst', id: string, rels: readonly string[], limit: number): PlanLink[] =>
  db.all(`SELECT src, src_type, rel, dst, dst_type FROM g_links WHERE ${end} = ? AND rel IN (${rels.map(() => '?').join(',')}) ORDER BY rel, src, dst LIMIT ?`, id, ...rels, limit) as PlanLink[];
const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : 1);

export function span(db: Db, id: string, opts: SpanOptions = {}): Span {
  const depthMax = clamp(opts.depth, DEFAULTS.depth, HARD.depth, 'depth'), maxNodes = Math.max(1, clamp(opts.maxNodes, DEFAULTS.nodes, HARD.nodes, 'maxNodes')), fan = Math.max(1, clamp(opts.maxFanout, DEFAULTS.fanout, HARD.fanout, 'maxFanout'));
  const rels = [...new Set([...(opts.rels ?? SPAN_RELS), ...(opts.owners ? ['assigned_to'] : [])])];
  for (const r of rels) if (!SPAN_RELS.includes(r) && !HUB_RELS.includes(r)) throw new QueryError(`unknown plan relation ${r.slice(0, 40)}; use ${[...SPAN_RELS, ...HUB_RELS].join(', ')}`);
  const live = opts.includeGone === false, types = checkTypes(opts.types);
  const cache = new Map<string, NodeInfo>(), planType = new Map<string, string>(), shared = new Map<string, number>();
  const sharedBy = (tracker: string): number => { // how many plan tasks claim this tracker issue
    let n = shared.get(tracker);
    if (n === undefined) { n = (db.get("SELECT COUNT(*) AS n FROM g_links WHERE rel = 'tracked_by' AND dst = ?", tracker) as { n: number }).n; shared.set(tracker, n); }
    return n;
  };
  const labelOf = (nid: string): NodeInfo => {
    if (opts.files && nid.startsWith('file:')) return { id: nid, kind: 'file', label: nid.slice(5), state: `listed by ${ownersOf(nid.slice(5)).length} plan task(s)`, gone: null };
    const h = nodeInfo(db, nid, cache);
    if (h.kind !== null) return h;
    const t = db.get('SELECT summary, impl_status FROM ticket WHERE "key" = ?', nid) as { summary?: unknown; impl_status?: unknown } | undefined;
    if (t !== undefined) return { id: nid, kind: planType.get(nid) ?? 'ticket', label: typeof t.summary === 'string' ? t.summary : null, state: typeof t.impl_status === 'string' ? t.impl_status : null, gone: null };
    return planType.has(nid) ? { id: nid, kind: planType.get(nid) as string, label: null, state: null, gone: null } : h;
  };
  const tierOf = (n: NodeInfo): Tier => (nodeInfo(db, n.id, cache).kind !== null ? 'history' : 'plan'); // a row of the history tier, else a node of the plan
  let issues: Array<{ id: string; key: string; title: string }> | null = null; // the history work items, read once and only when a suggestion is asked for
  const suggestion = (nid: string): Cand | null => {
    if (opts.suggest === undefined || !nid.includes('/') || planAt(db, 'src', nid, ['tracked_by'], 1).length > 0) return null;
    const t = db.get('SELECT summary FROM ticket WHERE "key" = ?', nid) as { summary?: unknown } | undefined;
    if (typeof t?.summary !== 'string' || t.summary === '') return null;
    issues ??= (db.all(`SELECT id, "key", summary FROM ${tableOf('work_item')}`) as Array<{ id: string; key: string; summary: string | null }>).map((r) => ({ id: r.id, key: r.key, title: r.summary ?? '' }));
    const m = bestIssue(t.summary, issues, opts.suggest);
    const hit = m === null ? undefined : issues.find((x) => x.key === m.key);
    if (m === null || hit === undefined) return null;
    return { edge: { id: `s:suggested_tracker|${nid}|${hit.id}`, tier: 'plan', type: 'suggested_tracker', from: nid, to: hit.id, confidence: 'inferred', basis: `title similarity ${m.score}: a suggestion, not a link`, gone: null }, other: hit.id, followed: 'out' };
  };
  let owners: Map<string, string[]> | null = null; // file -> the plan tasks that list it, read once and only when files are asked for
  const ownersOf = (path: string): string[] => {
    if (owners === null) {
      owners = new Map();
      for (const r of db.all('SELECT "key", files FROM ref ORDER BY "key"') as Array<{ key: string; files: unknown }>) {
        let f: unknown; try { f = typeof r.files === 'string' ? JSON.parse(r.files) : null; } catch { f = null; }
        if (f !== null && typeof f === 'object' && !Array.isArray(f)) for (const p of Object.keys(f as Record<string, unknown>)) (owners.get(p) ?? owners.set(p, []).get(p) as string[]).push(r.key);
      }
    }
    return owners.get(path) ?? [];
  };
  const fileCands = (at: string, limit: number): Cand[] => {
    if (!opts.files) return [];
    const out: Cand[] = [], fileId = (p: string): string => `file:${p}`;
    const lists = (task: string, p: string, followed: 'out' | 'in'): Cand => {
      const n = ownersOf(p).length, shared = n > 1;
      return { edge: { id: `f:lists|${task}|${fileId(p)}`, tier: 'plan', type: 'lists', from: task, to: fileId(p), confidence: shared ? 'inferred' : 'declared', basis: shared ? `file listed by ${n} plan tasks: it cannot tell them apart` : 'file listed by this one plan task', gone: null }, other: followed === 'out' ? fileId(p) : task, followed };
    };
    const changed = (commit: string, p: string, followed: 'out' | 'in'): Cand => ({ edge: { id: `f:changed|${commit}|${fileId(p)}`, tier: 'history', type: 'changed', from: commit, to: fileId(p), confidence: 'deterministic', basis: "path in the commit's changed files", gone: null }, other: followed === 'out' ? fileId(p) : commit, followed });
    if (at.startsWith('file:')) {
      const p = at.slice(5);
      for (const t of ownersOf(p).slice(0, limit)) out.push(lists(t, p, 'in'));
      for (const r of db.all(`SELECT id FROM ${tableOf('commit_ref')} c WHERE EXISTS (SELECT 1 FROM json_each(c.json,'$.paths') j WHERE j.value = ?) ORDER BY date DESC, id LIMIT ?`, p, limit) as Array<{ id: string }>) out.push(changed(r.id, p, 'in'));
    } else if (COMMIT_ID.test(at)) {
      const r = db.get(`SELECT json_extract(json,'$.paths') AS p FROM ${tableOf('commit_ref')} WHERE id = ?`, at) as { p?: unknown } | undefined;
      let list: unknown; try { list = typeof r?.p === 'string' ? JSON.parse(r.p) : null; } catch { list = null; }
      if (Array.isArray(list)) for (const p of [...new Set(list.filter((x): x is string => typeof x === 'string'))].sort().slice(0, limit)) out.push(changed(at, p, 'out'));
    } else if (at.startsWith('sp:') && at.includes('/')) {
      const r = db.get('SELECT files FROM ref WHERE "key" = ?', at) as { files?: unknown } | undefined;
      let f: unknown; try { f = typeof r?.files === 'string' ? JSON.parse(r.files) : null; } catch { f = null; }
      if (f !== null && typeof f === 'object' && !Array.isArray(f)) for (const p of Object.keys(f as Record<string, unknown>).sort().slice(0, limit)) out.push(lists(at, p, 'out'));
    }
    return out;
  };
  const nodes = new Map<string, SpanNode>(), edges = new Map<string, SpanEdge>(), fanoutClipped = new Set<string>();
  let nodesClipped = false, depthLimited = false;
  const start = labelOf(id);
  nodes.set(id, { ...start, tier: tierOf(start), depth: 0, via: null, parent: null, path: 'deterministic' });
  const candidates = (at: string, limit: number): Cand[] => {
    const out: Cand[] = [];
    for (const end of ['from', 'to'] as const) {
      for (const e of edgesAt(db, end, at, types, limit) as EdgeInfo[]) {
        if (live && e.gone !== null) continue;
        out.push({ edge: { id: `h:${e.id}`, tier: 'history', type: e.type, from: e.from, to: e.to, confidence: e.confidence, basis: `history edge (${e.evidence[0]?.kind ?? e.confidence})`, gone: e.gone }, other: end === 'from' ? e.to : e.from, followed: end === 'from' ? 'out' : 'in' });
      }
    }
    for (const end of ['src', 'dst'] as const) {
      for (const l of planAt(db, end, at, rels, limit)) {
        planType.set(l.src, l.src_type); planType.set(l.dst, l.dst_type);
        let confidence: Confidence = 'declared', basis = 'written in the plan';
        if (l.rel === 'tracked_by') { const n = sharedBy(l.dst); if (n > 1) { confidence = 'inferred'; basis = `tracker issue shared by ${n} plan tasks: it cannot tell them apart`; } else basis = 'plan task linked to its tracker issue'; }
        out.push({ edge: { id: `p:${l.rel}|${l.src}|${l.dst}`, tier: 'plan', type: l.rel, from: l.src, to: l.dst, confidence, basis, gone: null }, other: end === 'src' ? l.dst : l.src, followed: end === 'src' ? 'out' : 'in' });
      }
    }
    out.push(...fileCands(at, limit));
    const sug = suggestion(at);
    if (sug !== null) out.push(sug);
    return out.sort((a, b) => (a.edge.id < b.edge.id ? -1 : 1));
  };
  let frontier = [id];
  for (let d = 0; d < depthMax && frontier.length > 0; d++) {
    const next: string[] = [];
    for (const at of frontier) {
      const found = candidates(at, fan + 1);
      const histAll = found.filter((c) => c.edge.tier === 'history'), planAll = found.filter((c) => c.edge.tier === 'plan');
      if (histAll.length > fan || planAll.length > fan) fanoutClipped.add(at);
      const hist = histAll.slice(0, fan), plan = planAll.slice(0, fan);
      const from = nodes.get(at) as SpanNode;
      for (const c of [...hist, ...plan].sort((a, b) => (a.edge.id < b.edge.id ? -1 : 1))) {
        let known = nodes.get(c.other);
        if (!known) {
          if (nodes.size >= maxNodes) { nodesClipped = true; continue; }
          const info = labelOf(c.other);
          if (live && info.gone !== null) continue;
          known = { ...info, tier: tierOf(info), depth: d + 1, via: c.edge.id, parent: at, path: weakest(from.path, c.edge.confidence) };
          nodes.set(c.other, known);
          next.push(c.other);
        }
        if (!edges.has(c.edge.id)) edges.set(c.edge.id, { ...c.edge, depth: d + 1, followed: c.followed });
      }
    }
    frontier = next.sort();
  }
  if (frontier.length > 0) for (const at of frontier) if (candidates(at, fan).some((c) => !edges.has(c.edge.id))) { depthLimited = true; break; }
  const edgeList = [...edges.values()].sort((a, b) => a.depth - b.depth || byId(a, b)), byPath: Record<string, number> = {};
  for (const n of nodes.values()) if (n.id !== id) byPath[n.path] = (byPath[n.path] ?? 0) + 1;
  const nodeList = [...nodes.values()].sort((a, b) => a.depth - b.depth || byId(a, b));
  return { root: id, found: start.kind !== null || edgeList.length > 0 || planType.has(id), nodes: nodeList, edges: edgeList, byPath, truncated: nodesClipped || fanoutClipped.size > 0 || depthLimited, nodesClipped, fanoutClipped: [...fanoutClipped].sort().slice(0, 20), depthLimited };
}

// ---------- impact across the plan ----------
export interface PlanImpactNode { id: string; side: 'downstream' | 'upstream'; depth: number; via: string; summary: string | null; sp: number | null; owner: string | null; sprint: number | null; status: string; open: boolean }
export interface PlanImpact {
  root: string; found: boolean; nodes: PlanImpactNode[]; truncated: boolean;
  /** per side: tasks reached, how many are still open, their points and the sprints they sit in (null when none is placed) */
  totals: Record<'downstream' | 'upstream', { tasks: number; open: number; points: number; sprints: [number, number] | null; owners: string[] }>;
}
/** What a plan task holds up (downstream: the tasks that need it, directly or through others) and what it waits for (upstream), over the plan's `needs` links, with the points, owners and sprints
 *  of each task and the totals per side. Read-only; the only question it answers is "if this slips, what slips with it". */
export function planImpact(db: Db, id: string, opts: { depth?: number; side?: 'up' | 'down' | 'both'; maxNodes?: number; closed?: ReadonlySet<string> } = {}): PlanImpact {
  const depthMax = clamp(opts.depth, DEFAULTS.depth, HARD.depth, 'depth'), maxNodes = Math.max(1, clamp(opts.maxNodes, DEFAULTS.nodes, HARD.nodes, 'maxNodes')), closed = opts.closed ?? new Set(['Done']);
  const info = (k: string): { summary: string | null; sp: number | null; owner: string | null; sprint: number | null; status: string; open: boolean } => {
    const r = db.get(`SELECT t.summary AS summary, t.sp AS sp, COALESCE(t.jira_status, '') AS st, COALESCE(t.impl_status, '') AS im, s.owner AS owner, s.sprint AS sprint FROM ticket t LEFT JOIN schedule s ON s."key" = t."key" AND s.version = 'current' WHERE t."key" = ?`, k) as { summary?: unknown; sp?: unknown; st?: unknown; im?: unknown; owner?: unknown; sprint?: unknown } | undefined;
    const st = typeof r?.st === 'string' ? r.st : '', done = closed.has(st) || r?.im === 'done';
    return { summary: typeof r?.summary === 'string' ? r.summary : null, sp: typeof r?.sp === 'number' ? r.sp : null, owner: typeof r?.owner === 'string' ? r.owner : null, sprint: typeof r?.sprint === 'number' ? r.sprint : null, status: st || (typeof r?.im === 'string' ? r.im : ''), open: r !== undefined && !done };
  };
  const exists = db.get('SELECT 1 AS x FROM ticket WHERE "key" = ?', id) !== undefined;
  const nodes: PlanImpactNode[] = [];
  let truncated = false;
  for (const side of opts.side === 'up' ? (['upstream'] as const) : opts.side === 'down' ? (['downstream'] as const) : (['downstream', 'upstream'] as const)) {
    const seen = new Set<string>([id]);
    let frontier = [id];
    for (let d = 1; d <= depthMax && frontier.length > 0; d++) {
      const next: string[] = [];
      for (const at of frontier) {
        const rows = (side === 'downstream'
          ? db.all("SELECT src AS other, kind FROM g_links WHERE rel = 'needs' AND dst = ? ORDER BY src", at)
          : db.all("SELECT dst AS other, kind FROM g_links WHERE rel = 'needs' AND src = ? ORDER BY dst", at)) as Array<{ other: string; kind: string | null }>;
        for (const r of rows) {
          if (seen.has(r.other)) continue;
          if (nodes.length >= maxNodes) { truncated = true; continue; }
          seen.add(r.other); next.push(r.other);
          nodes.push({ id: r.other, side, depth: d, via: r.kind ?? 'needs', ...info(r.other) });
        }
      }
      frontier = next.sort();
    }
    if (frontier.length > 0 && depthMax >= 1) { // is there more beyond the last hop?
      for (const at of frontier) if ((side === 'downstream' ? db.get("SELECT 1 AS x FROM g_links WHERE rel = 'needs' AND dst = ? LIMIT 1", at) : db.get("SELECT 1 AS x FROM g_links WHERE rel = 'needs' AND src = ? LIMIT 1", at)) !== undefined) { truncated = true; break; }
    }
  }
  const total = (side: 'downstream' | 'upstream') => {
    const own = nodes.filter((n) => n.side === side), open = own.filter((n) => n.open), sprints = open.map((n) => n.sprint).filter((x): x is number => x !== null);
    return { tasks: own.length, open: open.length, points: open.reduce((a, n) => a + (n.sp ?? 0), 0), sprints: sprints.length ? ([Math.min(...sprints), Math.max(...sprints)] as [number, number]) : null, owners: [...new Set(open.map((n) => n.owner).filter((x): x is string => x !== null))].sort() };
  };
  return { root: id, found: exists, nodes: nodes.sort((a, b) => (a.side === b.side ? 0 : a.side === 'downstream' ? -1 : 1) || a.depth - b.depth || (a.id < b.id ? -1 : 1)), truncated, totals: { downstream: total('downstream'), upstream: total('upstream') } };
}
