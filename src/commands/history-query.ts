// plangraph find TEXT, trace ID, impact ID: the history queries (docs/QUERY.md) as three read-only top-level commands. They read the index (ctx.db(): a stale index is refused
// like every reader) through the pure functions of lib/history/query.ts; nothing is written. Exit 0 results, 1 nothing found, 2 usage. Also `historyTicket`, the history-tier lines of `ticket`.
import { oneLine } from '../../lib/sanitize.ts';
import { historyTableName } from '../../lib/history/tables.ts';
import { usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import type { Db } from '../../lib/history/query.ts';

const s = (v: unknown, n = 120): string => oneLine(String(v ?? ''), n);
const tag = (gone: string | null): string => (gone ? ` [gone ${s(gone, 20)}]` : '');
const num = (v: number | undefined, what: string, lo: number, hi: number): number | undefined => {
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || v < lo || v > hi) throw usage(`--${what} must be a whole number from ${lo} to ${hi}`);
  return v;
};
const wrap = async <T>(fn: () => Promise<T> | T): Promise<T> => {
  try { return await fn(); } catch (e) {
    if (e instanceof (await import('../../lib/history/query-core.ts')).QueryError) throw usage(e.message);
    throw e;
  }
};
/** true when the index holds the history tables (an index built before any `ingest source` has none). */
const hasHistory = (db: Db): boolean => Boolean(db.get("SELECT 1 x FROM sqlite_master WHERE type='table' AND name=?", historyTableName('work_item')));

async function find(ctx: Ctx, args: Args<{ kind?: string[]; limit?: number }>): Promise<number> {
  const text = args.positionals[0] as string, limit = num(args.values.limit, 'limit', 1, 500);
  const { find: run } = await import('../../lib/history/query-find.ts'), db = ctx.db();
  if (!hasHistory(db)) { ctx.io.out('no history: run `plangraph ingest source all`'); ctx.io.data?.({ text: s(text, 200), hits: [], truncated: false }, { next: [] }); return 1; }
  const r = await wrap(() => run(db, text, { ...(args.values.kind?.length ? { kinds: args.values.kind } : {}), ...(limit === undefined ? {} : { limit }) }));
  if (r.hits.length === 0) { ctx.io.out(`nothing found for ${s(text, 80)}`); ctx.io.data?.({ text: s(text, 200), hits: [], truncated: false }, { next: [] }); return 1; }
  for (const h of r.hits) ctx.io.out(`${h.rank.padEnd(5)} ${h.kind} ${s(h.id)}${h.label ? ` ${s(h.label, 80)}` : ''}${h.state ? ` (${s(h.state, 30)})` : ''}${tag(h.gone)} [${h.where.map((w) => s(w, 30)).join(',')}]`);
  if (r.truncated) ctx.io.out('... more matched: raise --limit');
  ctx.io.data?.({ text: s(text, 200), hits: r.hits, truncated: r.truncated }, { next: r.hits[0] ? [`plangraph trace ${r.hits[0].id}`] : [] });
  return 0;
}

const cleanRoot = <T extends { root: string; nodes: Array<{ id: string }> }>(r: T): T => ({ ...r, root: s(r.root, 200), nodes: r.nodes.map((n) => ({ ...n, id: s(n.id, 200) })) });

async function trace(ctx: Ctx, args: Args<{ depth?: number; type?: string[]; direction?: string }>): Promise<number> {
  const id = args.positionals[0] as string, dir = args.values.direction ?? 'both', depth = num(args.values.depth, 'depth', 1, 8);
  if (!['in', 'out', 'both'].includes(dir)) throw usage('--direction is in, out or both');
  const { trace: run } = await import('../../lib/history/query-trace.ts'), db = ctx.db();
  if (!hasHistory(db)) { ctx.io.out('no history: run `plangraph ingest source all`'); return 1; }
  const r = await wrap(() => run(db, id, { ...(depth === undefined ? {} : { depth }), direction: dir as 'in' | 'out' | 'both', ...(args.values.type?.length ? { types: args.values.type } : {}) }));
  if (!r.found) { ctx.io.out(`nothing found for ${s(id, 80)}`); ctx.io.data?.(cleanRoot(r), { next: [] }); return 1; }
  ctx.io.out(`${s(r.root)}: ${r.nodes.length - 1} nodes, ${r.edges.length} edges (${Object.entries(r.byConfidence).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'})${r.truncated ? ' [clipped]' : ''}`);
  for (const e of r.edges) ctx.io.out(`${'  '.repeat(e.depth)}${e.followed === 'out' ? '->' : '<-'} ${e.type} ${s(e.followed === 'out' ? e.to : e.from)} [${e.confidence}]${tag(e.gone)}`);
  ctx.io.data?.(cleanRoot(r), { next: [] });
  return 0;
}

async function impact(ctx: Ctx, args: Args<{ depth?: number; side?: string }>): Promise<number> {
  const id = args.positionals[0] as string, side = args.values.side ?? 'both', depth = num(args.values.depth, 'depth', 1, 8);
  if (!['up', 'down', 'both'].includes(side)) throw usage('--side is up, down or both');
  const { impact: run } = await import('../../lib/history/query-impact.ts'), db = ctx.db();
  if (!hasHistory(db)) { ctx.io.out('no history: run `plangraph ingest source all`'); return 1; }
  const r = await wrap(() => run(db, id, { ...(depth === undefined ? {} : { depth }), side: side === 'up' ? 'upstream' : side === 'down' ? 'downstream' : 'both' }));
  if (!r.found) { ctx.io.out(`nothing found for ${s(id, 80)}`); ctx.io.data?.(cleanRoot(r), { next: [] }); return 1; }
  ctx.io.out(`${s(r.root)}: ${r.nodes.length} nodes${r.truncated ? ' [clipped]' : ''}`);
  for (const n of r.nodes) ctx.io.out(`${n.side === 'downstream' ? 'down' : 'up  '} ${n.depth} ${n.kind ?? '?'} ${s(n.id)}${n.label ? ` ${s(n.label, 60)}` : ''} [${n.confidence}]${tag(n.gone)}`);
  ctx.io.data?.(cleanRoot(r), { next: [] });
  return 0;
}

/** The history-tier detail of a ticket as text lines (comments, changelog, commits, pull requests, repos), or null when the index has no history or no such ticket. */
export async function historyTicket(ctx: Ctx, key: string): Promise<{ lines: string[]; data: unknown } | null> {
  const db = ctx.db();
  if (!hasHistory(db)) return null;
  const { ticket } = await import('../../lib/history/query-views.ts'), t = ticket(db, key);
  if (!t.found) return null;
  const d = (t.detail ?? {}) as { comments?: Array<{ created?: unknown; author?: unknown; body?: unknown }>; changelog?: Array<{ created?: unknown; items?: Array<{ field?: unknown; from?: unknown; to?: unknown }> }> };
  const lines = [`${s(t.id)}: ${t.commits.total} commits, ${t.pullRequests.length} pull requests, ${t.repos.length} repos`];
  for (const c of d.comments ?? []) lines.push(`  comment ${s(c.created, 40).slice(0, 10)} ${s(typeof c.author === 'string' ? c.author : (c.author as { id?: unknown } | null)?.id, 40)}: ${s(c.body, 100)}`);
  for (const c of d.changelog ?? []) for (const i of c.items ?? []) lines.push(`  change ${s(c.created, 40).slice(0, 10)} ${s(i.field, 30)}: ${s(i.from, 30)} -> ${s(i.to, 30)}`);
  for (const c of t.commits.recent) lines.push(`  commit ${s(c.repoName ?? c.repo, 40)}@${s(c.sha, 40).slice(0, 8)} ${s(c.date, 40).slice(0, 10)} ${s(c.subject, 80)} [${c.confidence}]`);
  for (const p of t.pullRequests) lines.push(`  pr ${s(p.repoName ?? p.repo, 40)}#${p.number} ${s(p.state, 20)} ${s(p.title, 80)} [${p.confidence}]`);
  for (const r of t.repos) lines.push(`  repo ${s(r.name, 60)} (${r.state})`);
  return { lines, data: t };
}

export const commands: CommandMap = {
  find: { run: find as never, positionals: [1, 1], writes: 'none', guard: 'soft', options: { kind: { type: 'string', multiple: true }, limit: { type: 'integer' } },
    summary: 'TEXT [--kind K]... [--limit N]: find one text across every history kind (ticket keys, repos, commits, pull requests, documents, resources...), ranked id, key, label, text; gone rows are marked' },
  trace: { run: trace as never, positionals: [1, 1], writes: 'none', guard: 'soft', options: { depth: { type: 'integer' }, type: { type: 'string', multiple: true }, direction: { type: 'string' } },
    summary: 'ID [--depth N] [--type T]... [--direction in|out|both]: the history edges around one id, each with its confidence class (declared, deterministic, inferred) and gone marks' },
  impact: { run: impact as never, positionals: [1, 1], writes: 'none', guard: 'soft', options: { depth: { type: 'integer' }, side: { type: 'string' } },
    summary: 'ID [--depth N] [--side up|down|both]: what a change to one id reaches downstream and what feeds it upstream, with the weakest confidence on each path' },
};
