// plangraph graph KEY [--rel R,..] [--depth N] [--reverse] [--type T]: the nodes reachable from a key over the relations of the graph, each
// with its relation path (breadth first, shortest path, `current` schedule version only). KEY is a raw id or a `pg:<type>/<id>` URI. Ids are
// untrusted text: a ticket key prints through oneLine, every other id inside a fence (an xref under its system's name). The answer stays
// under about 250 tokens by default; what is left out is counted on a last line, `-v` lifts the cap.
import { oneLine } from '../../lib/sanitize.ts';
import { openStore } from '../../lib/planstore.ts';
import { epicLabel } from '../../lib/render.ts';
import { CORE_NODE_TYPES, DERIVED_RELATIONS, EXT_REL_RE, RELATIONS, isNodeType } from '../../lib/graph/files.ts';
import type { NodeType } from '../../lib/graph/files.ts';
import { GRAPH_MAX_DEPTH, graphReader } from '../../lib/graph/views.ts';
import { trackerStatuses } from './done-source.ts';
import type { NodeRef, Rel } from '../../lib/graph/views.ts';
import { nodeUri, parseNodeUri } from '../../lib/graph/uri.ts';
import { toDot, toMermaid } from '../../lib/graph/export.ts';
import type { ExportEdge } from '../../lib/graph/export.ts';
import { PlangraphError } from '../errors.ts';
import { fenceBlock, modelFromDb, nextCommand, nextList, readItems, usage, verbose } from './shared.ts';
import { readySet } from '../../lib/ready.ts';
import { buildVizModel } from '../../lib/graph/viz-model.ts';
import { renderVizHtml } from '../../lib/graph/viz-html.ts';
import { resolveKey } from './resolve-key.ts';
import { trackedLine, unknownLine } from './context.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const CHARS = 900; // about 225 tokens of node lines; the truncation line comes on top
const MAX_LINES = 500, MAX_JSON = 2000;
const KNOWN_RELS = [...RELATIONS, ...DERIVED_RELATIONS];
const typeHelp = `${CORE_NODE_TYPES.join(', ')}, x-<sys>.<kind>`;
const uriOf = (type: string, id: string): string | null => { try { return nodeUri(type, id); } catch { return null; } }; // an id outside the id rule has no URI

type Values = { rel?: string; depth?: number; reverse?: boolean; type?: string; format?: string; json?: boolean; html?: boolean };
const FORMATS = ['text', 'mermaid', 'dot'];

/** --html: the whole plan as one offline page (lib/graph/viz-*.ts) on stdout. Read-only, which is why there is no --out: `> plan.html` does the writing. */
async function graphHtml(ctx: Ctx, args: Args<Values>): Promise<number> {
  const v = args.values;
  if (args.positionals.length) throw usage('--html draws the whole plan: give no KEY (filter inside the page)');
  for (const o of ['rel', 'depth', 'reverse', 'type', 'format'] as const) if (v[o] !== undefined) throw usage(`--${o} does not apply to --html`);
  const model = modelFromDb(ctx), { items } = await readItems(ctx);
  const ready = readySet(model, items);
  const epics = ctx.db().all('SELECT id, name FROM epic') as Array<{ id: unknown; name: unknown }>;
  ctx.io.raw(renderVizHtml(buildVizModel(model, ready, epics)));
  return 0;
}

async function graph(ctx: Ctx, args: Args<Values>): Promise<number> {
  if (args.values.html) return graphHtml(ctx, args);
  if (!args.positionals.length) throw usage('graph needs a KEY (or --html for the whole plan)');
  const raw = args.positionals[0] as string, v = args.values, out = ctx.io.out;
  const depth = v.depth ?? 1;
  if (!Number.isInteger(depth) || depth < 1 || depth > GRAPH_MAX_DEPTH) throw usage(`--depth must be a whole number from 1 to ${GRAPH_MAX_DEPTH}`);
  if (v.type !== undefined && !isNodeType(v.type)) throw usage(`--type must be one of: ${typeHelp}`);
  const format = v.format ?? 'text';
  if (!FORMATS.includes(format)) throw usage(`--format must be one of: ${FORMATS.join(', ')}`);
  const rels = v.rel === undefined ? KNOWN_RELS : v.rel.split(',');
  for (const r of rels) if (!(KNOWN_RELS as string[]).includes(r) && !EXT_REL_RE.test(r)) throw usage(`unknown relation ${oneLine(r, 40)}; known: ${KNOWN_RELS.join(', ')}, x-<sys>/<rel>`);
  let id = raw, type = v.type as NodeType | undefined;
  if (raw.startsWith('pg:')) {
    const u = parseNodeUri(raw);
    if (!u) throw usage('the pg: URI is not in the grammar pg:<type>/<id> (percent-encode %, /, #, |, ?, spaces and non-ASCII in the id)');
    if (type !== undefined && type !== u.type) throw usage('the URI type and --type disagree');
    id = u.id; type = u.type as NodeType;
  }
  const { items } = await readItems(ctx);
  const g = graphReader(ctx.db(), items, openStore(ctx).readExtNodes(), trackerStatuses(ctx));
  let found = g.node(id, type), resolvedFrom: string | null = null;
  if (!found.length && !raw.startsWith('pg:') && (type === undefined || type === 'ticket')) { // a tracker key is an xref of a plan ticket: the graph holds the plan key
    const r = resolveKey(ctx, id);
    if (r.key !== null) { out(trackedLine(r)); resolvedFrom = id; id = r.key; found = g.node(id, type); }
    else if (!g.node(id).length) { out(r.fetched.length ? unknownLine(r) : `${unknownLine(r)} (not in the graph)`); return 1; }
  }
  if (!found.length) { out(`${oneLine(id, 120)} not in the graph`); return 1; }
  if (found.length > 1 && type === undefined && found.some((n) => n.type === 'ticket')) found = found.filter((n) => n.type === 'ticket'); // a key that names a ticket and a plan epic is the ticket, as in ticket, try and status --ready
  if (found.length > 1) throw usage(`${oneLine(id, 80)} names nodes of several types (${found.map((n) => n.type).join(', ')}); pass --type`);
  const start = found[0] as NodeRef;
  const extFields = start.type.startsWith('x-') ? g.fields(start.type, start.id) : null, fieldLines = extFields ? Object.keys(extFields).sort().map((k) => `${oneLine(k, 40)} ${oneLine(extFields[k], 200)}`) : [];
  let reached = g.reach(start, rels as Rel[], depth, Boolean(v.reverse));
  if (start.type === 'epic' && !v.reverse) { // an epic has no outgoing relation: its tasks are the nodes that belong to it
    const seen = new Set(reached.map((n) => `${n.type}\u0000${n.id}`));
    reached = [...reached, ...g.reach(start, rels as Rel[], depth, true).filter((n) => !seen.has(`${n.type}\u0000${n.id}`))];
  }
  const nodes = reached.map((n) => ({ id: n.id, type: n.type, depth: n.path.length, rels: n.path.map((s) => s.rel) }));
  const startUri = uriOf(start.type, start.id);
  {
    const shown = nodes.slice(0, MAX_JSON);
    ctx.io.data?.({ start: startUri, ...(resolvedFrom === null ? {} : { resolved_from: oneLine(resolvedFrom, 120) }), depth, reverse: Boolean(v.reverse), nodes: shown.map((n) => ({ id: uriOf(n.type, n.id), type: n.type, depth: n.depth, rels: n.rels })), truncated: nodes.length - shown.length, ...(extFields ? { fields: Object.fromEntries(Object.keys(extFields).sort().map((k) => [oneLine(k, 40), oneLine(extFields[k], 200)])) } : {}) },
      { next: nextList(nodes.filter((n) => n.type === 'ticket').slice(0, 1).map((n) => nextCommand(['ticket', [n.id]]))) });
  }
  if (format !== 'text' && !v.json) { // --json keeps its one shape and ignores --format. Every edge of the walked relations between two reached nodes (not only the shortest-path tree), in its stored direction, so a diamond keeps both arms
    const edges: ExportEdge[] = g.edgesAmong([start, ...reached], rels as Rel[]).map((e) => ({ src: e.src, rel: e.rel, dst: e.dst }));
    if (format === 'mermaid') {
      const m = toMermaid(edges);
      if (!m.ok) throw new PlangraphError('REFUSED', m.reason);
      ctx.io.raw(m.text); // a diagram is one piece: the terse 40-line bound would cut it to no edges
    } else {
      const d = toDot(edges);
      if (d.warning !== null) ctx.io.err(d.warning);
      ctx.io.raw(d.text);
    }
    return 0;
  }
  const long = verbose(args);
  let used = 0, shown = 0;
  const plain: string[] = [], fenced = new Map<string, string[]>();
  for (const n of nodes) {
    const title = n.type === 'epic' ? (ctx.db().get('SELECT summary AS t FROM ticket WHERE "key"=? UNION ALL SELECT name FROM epic WHERE id=?', n.id, n.id) as { t: unknown } | undefined)?.t : undefined; // a plan epic's title is its ticket's summary
    const line = `${n.depth} ${n.rels.join('>')} ${(typeof title === 'string' ? epicLabel(n.id, oneLine(title, 60)) : null) ?? oneLine(n.id, 120)} ${n.type}`;
    if (long ? shown >= MAX_LINES : used + line.length + 1 > CHARS) break;
    used += line.length + 1; shown++;
    if (n.type === 'ticket') { plain.push(line); continue; }
    const src = n.type.startsWith('x-') ? n.type.slice(2, n.type.indexOf('.')) : 'graph';
    const l = fenced.get(src); if (l) l.push(line); else fenced.set(src, [line]);
  }
  if (!nodes.length) out(`no nodes within depth ${depth}`);
  if (fieldLines.length) { out(`${oneLine(id, 120)} ${start.type}`); ctx.io.outBlock(fenceBlock(start.type.slice(2, start.type.indexOf('.')), fieldLines)); }
  for (const l of plain) out(l);
  for (const src of [...fenced.keys()].sort()) ctx.io.outBlock(fenceBlock(src, fenced.get(src) as string[]));
  if (nodes.length > shown) out(`truncated ${nodes.length - shown}, narrow with --rel or --depth`);
  return 0;
}

const B = { type: 'boolean' };
export const commands: CommandMap = {
  graph: {
    run: graph as never, positionals: [0, 1], writes: 'none', guard: 'soft', options: { html: B, rel: { type: 'string' }, depth: { type: 'integer' }, reverse: B, type: { type: 'string' }, format: { type: 'string' } },
    summary: 'KEY [--rel R,..] [--depth N] [--reverse] [--type T] [--format text|mermaid|dot]: nodes reachable from a key (id or pg: URI) with their relation path; current schedule version only. --html (no KEY): the whole plan as one offline page on stdout',
  },
};
