// plangraph find TEXT, trace ID, impact ID: the history queries (docs/QUERY.md) as three read-only top-level commands. They read the index (ctx.db(): a stale index is refused
// like every reader) through the pure functions of lib/history/query.ts; nothing is written. Exit 0 results, 1 nothing found, 2 usage. Also `historyTicket`, the history-tier lines of `ticket`.
import { ident, oneLine } from '../../lib/sanitize.ts';
import { usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import { settingNotes, ticketRepos, watchoutSection } from './history-extras.ts';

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
async function find(ctx: Ctx, args: Args<{ kind?: string[]; limit?: number }>): Promise<number> {
  const text = args.positionals[0] as string, limit = num(args.values.limit, 'limit', 1, 500);
  const { find: run } = await import('../../lib/history/query-find.ts'), db = ctx.db();
  const r = await wrap(() => run(db, text, { ...(args.values.kind?.length ? { kinds: args.values.kind } : {}), ...(limit === undefined ? {} : { limit }) }));
  if (r.hits.length === 0) { ctx.io.out(`nothing found for ${s(text, 80)}`); ctx.io.data?.({ text: s(text, 200), hits: [], truncated: false }, { next: [] }); return 1; }
  for (const h of r.hits) {
    ctx.io.out(`${h.rank.padEnd(5)} ${h.kind} ${s(h.id)}${h.label ? ` ${s(h.label, 80)}` : ''}${h.state ? ` (${s(h.state, 30)})` : ''}${tag(h.gone)} [${h.where.map((w) => s(w, 30)).join(',')}]${h.also ? ` also spelled ${h.also.map((i) => s(i)).join(', ')}` : ''}`);
    for (const [part, x] of Object.entries(h.excerpts ?? {})) ctx.io.out(`  ${s(part, 30)}: ${s(x, 300)}`);
  }
  if (r.truncated) ctx.io.out('... more matched: raise --limit');
  const notes = await settingNotes(ctx, null, r.hits.map((h) => h.id));
  for (const l of notes?.lines ?? []) ctx.io.out(l);
  ctx.io.data?.({ text: s(text, 200), hits: r.hits, truncated: r.truncated, ...(notes ? { not_covered: notes.not_covered } : {}) }, { next: [`plangraph trace ${(r.hits[0] as { id: string }).id}`] });
  return 0;
}

/** The history work_item id an owner-typed key stands for, or null: a plan key goes through its tracked_by xref to the tracker key, a bare tracker key is the `key` of a history work_item (lowest id first, as `ticket` finds it). Query-time, no writes. */
async function historyIdOf(ctx: Ctx, raw: string): Promise<string | null> {
  const d = ctx.db(), { tableOf } = await import('../../lib/history/query-core.ts');
  const find = (k: string): string | null => (d.get(`SELECT id FROM ${tableOf('work_item')} WHERE "key" = ? ORDER BY id LIMIT 1`, k) as { id?: unknown } | undefined)?.id as string | null ?? null;
  const planned = d.get('SELECT 1 AS x FROM ticket WHERE key = ?', raw) !== undefined;
  const keys = planned ? (d.all("SELECT xid FROM xref WHERE type = 'ticket' AND id = ? ORDER BY sys, xid LIMIT 5", raw) as Array<{ xid: unknown }>).map((r) => String(r.xid)) : [raw, raw.toUpperCase()];
  for (const k of keys) { const id = find(k); if (id !== null) return id; }
  const objects = (await import('../../lib/history/query-data.ts')).dataTargets(d, raw); // a table or procedure by name, when only one has it
  if (objects.length === 1) return objects[0] as string;
  const setting = `setting:${raw.replaceAll('__', ':')}`; // a setting is asked for by its name
  const { settingTwins } = await import('../../lib/history/query-core.ts');
  return settingTwins(d, setting).find((id) => d.get(`SELECT id FROM ${tableOf('setting')} WHERE id = ?`, id) !== undefined) ?? null; // .NET and Windows take any case
}
/** Runs a history query on the id as typed; when nothing is found, on the history id the key resolves to, saying so with one line. */
async function resolved<T extends { found: boolean }>(ctx: Ctx, id: string, run: (id: string) => T): Promise<{ r: T; id: string; from: string | null }> {
  const first = await wrap(() => run(id));
  if (first.found) return { r: first, id, from: null };
  const h = await historyIdOf(ctx, id);
  if (h === null || h === id) return { r: first, id, from: null };
  const r = await wrap(() => run(h));
  if (!r.found) return { r: first, id, from: null };
  ctx.io.out(`resolved ${s(id, 100)} -> ${s(h, 100)}`);
  return { r, id: h, from: id };
}

const cleanRoot = <T extends { root: string; nodes: Array<{ id: string }> }>(r: T): T => ({ ...r, root: s(r.root, 200), nodes: r.nodes.map((n) => ({ ...n, id: s(n.id, 200) })) });

/** `trace ID --plan [--owners] [--rel R]...`: the plan links and the history edges as one graph (lib/history/query-span.ts), each edge with its class and where it comes from, each node with the weakest class on its path. */
async function traceAcross(ctx: Ctx, id: string, depth: number | undefined, args: Args<{ owners?: boolean; rel?: string[]; type?: string[]; suggest?: boolean; files?: boolean }>): Promise<number> {
  const { span } = await import('../../lib/history/query-span.ts'), db = ctx.db();
  const suggest = args.values.suggest ? await (async () => { const { linkOpts } = await import('./check-links.ts'), o = linkOpts(ctx); return { strip: o.strip, minScore: o.minScore }; })() : undefined;
  const { r, from } = await resolved(ctx, id, (x) => span(db, x, { ...(depth === undefined ? {} : { depth }), ...(args.values.owners ? { owners: true } : {}), ...(args.values.rel?.length ? { rels: args.values.rel } : {}), ...(args.values.type?.length ? { types: args.values.type } : {}), ...(suggest ? { suggest } : {}), ...(args.values.files ? { files: true } : {}) }));
  if (!r.found) { ctx.io.out(`nothing found for ${s(id, 80)}`); ctx.io.data?.(cleanRoot(r), { next: [] }); return 1; }
  ctx.io.out(`${s(r.root)}: ${r.nodes.length - 1} nodes, ${r.edges.length} edges across the plan and the history; weakest class on the path to each node: ${Object.entries(r.byPath).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'}${r.truncated ? ' [clipped]' : ''}`);
  const path = new Map(r.nodes.map((n) => [n.id, n.path])), notes = await settingNotes(ctx, r.root, r.nodes.map((n) => n.id));
  for (const l of notes?.lines ?? []) ctx.io.out(l); // before the edges: the output limit cuts the end of a long answer
  for (const e of r.edges) { const other = e.followed === 'out' ? e.to : e.from; ctx.io.out(`${'  '.repeat(e.depth)}${e.followed === 'out' ? '->' : '<-'} ${e.type} ${s(other)}${e.depth > 1 ? ` (${e.followed === 'out' ? 'from' : 'to'} ${s(e.followed === 'out' ? e.from : e.to)})` : ''} [${e.confidence}; ${e.tier}: ${s(e.basis, 90)}; path ${path.get(other) ?? e.confidence}]${tag(e.gone)}`); }
  ctx.io.data?.({ ...cleanRoot(r), ...(from === null ? {} : { resolved: { from: s(from, 200), to: s(r.root, 200) } }), ...(notes ? { not_covered: notes.not_covered } : {}) }, { next: [] });
  return 0;
}

async function trace(ctx: Ctx, args: Args<{ depth?: number; type?: string[]; direction?: string; plan?: boolean; owners?: boolean; rel?: string[]; suggest?: boolean; files?: boolean; deployments?: boolean; changes?: boolean; since?: string; until?: string }>): Promise<number> {
  const id = args.positionals[0] as string, dir = args.values.direction ?? 'both', depth = num(args.values.depth, 'depth', 1, 8);
  const v = args.values;
  if (v.deployments || v.changes) { // the two answers that stand alone (src/commands/history-answers.ts): no edges, so no option of the walk applies
    if (v.deployments && v.changes) throw usage('--deployments and --changes are two answers: ask for one');
    if (v.depth !== undefined || v.type?.length || v.direction !== undefined || v.plan || v.owners || v.rel?.length || v.suggest || v.files) throw usage('--deployments and --changes take only -v, and --changes its --since and --until');
    const answers = await import('./history-answers.ts'), long = (v as { verbose?: boolean }).verbose === true;
    if (v.deployments) { if (v.since !== undefined || v.until !== undefined) throw usage('--since and --until go with --changes'); return answers.deploymentsAnswer(ctx, id, long); }
    if (v.since === undefined) throw usage('--changes needs --since DATE, such as --since 2026-06-01');
    return answers.changesAnswer(ctx, id, v.since, v.until, long);
  }
  if (v.since !== undefined || v.until !== undefined) throw usage('--since and --until go with --changes');
  if (!['in', 'out', 'both'].includes(dir)) throw usage('--direction is in, out or both');
  if (args.values.plan) {
    if (args.values.direction !== undefined) throw usage('--plan follows both directions: --direction goes with the history trace alone');
    return traceAcross(ctx, id, depth, args);
  }
  if (args.values.owners || args.values.rel?.length || args.values.suggest || args.values.files) throw usage('--owners, --rel, --suggest and --files go with --plan');
  const { trace: run } = await import('../../lib/history/query-trace.ts'), db = ctx.db();
  const { r, from } = await resolved(ctx, id, (x) => run(db, x, { ...(depth === undefined ? {} : { depth }), direction: dir as 'in' | 'out' | 'both', ...(args.values.type?.length ? { types: args.values.type } : {}) }));
  if (!r.found) { ctx.io.out(`nothing found for ${s(id, 80)}`); ctx.io.data?.(cleanRoot(r), { next: [] }); return 1; }
  ctx.io.out(`${s(r.root)}: ${r.nodes.length - 1} nodes, ${r.edges.length} edges (${Object.entries(r.byConfidence).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'})${r.truncated ? ' [clipped]' : ''}`);
  const notes = await settingNotes(ctx, r.root, r.nodes.map((n) => n.id));
  for (const l of notes?.lines ?? []) ctx.io.out(l); // before the edges: the output limit cuts the end of a long answer
  // each edge row is distinct (its id is type|from|to), but a line names one end only: name the node it was followed from too (past the first hop, where it is the root), or edges that share one end read as repeats
  for (const e of r.edges) ctx.io.out(`${'  '.repeat(e.depth)}${e.followed === 'out' ? '->' : '<-'} ${e.type} ${s(e.followed === 'out' ? e.to : e.from)}${e.depth > 1 ? ` (${e.followed === 'out' ? 'from' : 'to'} ${s(e.followed === 'out' ? e.from : e.to)})` : ''} [${e.confidence}]${tag(e.gone)}`);
  const dep = r.nodes[0]?.kind === 'resource' ? await (await import('./history-deploy.ts')).deploymentLines(ctx, r.root, (args.values as { verbose?: boolean }).verbose === true) : null; // an app also shows what was deployed to it
  for (const l of dep?.lines ?? []) ctx.io.out(l);
  ctx.io.data?.({ ...cleanRoot(r), ...(dep === null ? {} : { deployments: dep.data }), ...(notes ? { not_covered: notes.not_covered } : {}), ...(from === null ? {} : { resolved: { from: s(from, 200), to: s(r.root, 200) } }) }, { next: [] });
  return 0;
}

/** `impact --file PATH`: the tickets whose commits changed that path, and the plan tasks that list it. */
/** The plan side of a tracker key: the plan ticket that tracks it, its owner and status as `ticket` shows them, and the requirements it satisfies; '' when no plan ticket tracks it. */
async function planContext(ctx: Ctx, key: string): Promise<string> {
  const d = ctx.db(), x = d.get("SELECT x.id FROM xref x JOIN ticket t ON t.key = x.id WHERE x.type = 'ticket' AND x.xid = ? ORDER BY x.id LIMIT 1", key) as { id?: unknown } | undefined;
  if (x === undefined) return '';
  const pk = String(x.id), t = d.get('SELECT impl_status FROM ticket WHERE key = ?', pk) as { impl_status?: unknown } | undefined, eff = (await import('./done-source.ts')).effectiveStatuses(ctx).get(pk)?.status ?? '';
  const place = (await import('./queries.ts')).placeOf(d, pk) as { owner?: unknown; sprint?: unknown } | undefined, fm = (await import('./flow-util.ts')).flowMarks(ctx, [pk]).get(pk);
  const status = fm ? (fm.state === 'done' ? 'done (flow)' : fm.state) : t?.impl_status || eff;
  const reqs = (d.all("SELECT \"to\" AS r FROM link WHERE from_type = 'ticket' AND \"from\" = ? AND rel = 'satisfies' AND to_type = 'requirement' ORDER BY \"to\" LIMIT 4", pk) as Array<{ r: unknown }>).map((r) => ident(r.r, 40));
  return ` | plan ${ident(pk, 60)}${place && place.owner ? ` owner ${ident(place.owner, 40)}` : ''}${status ? ` ${ident(status, 30)}` : ''}${reqs.length ? ` satisfies ${reqs.join(', ')}` : ''}`;
}

async function impactFile(ctx: Ctx, file: string, long: boolean): Promise<number> {
  const { fileTickets } = await import('../../lib/history/query-files.ts'), db = ctx.db(), r = await wrap(() => fileTickets(db, file, { limit: long ? 100 : 20 }));
  const tasks = (db.all(`SELECT r."key" AS k FROM ref r, json_each(r."files") j WHERE j."key" = ? ORDER BY r."key" LIMIT ?`, file, long ? 101 : 21) as Array<{ k: string }>).map((x) => x.k);
  const cap = long ? 100 : 20, shown = tasks.slice(0, cap);
  const names = new Map<string, string>(), { readGitPeople } = await import('../../lib/history/people.ts'), git = readGitPeople(ctx.dir);
  for (const t of r.tickets) for (const a of t.authors) if (!names.has(a.author)) {
    const row = db.get(`SELECT display_name AS n FROM ${(await import('../../lib/history/query-core.ts')).tableOf('person')} WHERE id = ?`, a.author) as { n?: unknown } | undefined;
    names.set(a.author, typeof row?.n === 'string' && row.n ? row.n : git[a.author] ?? a.author);
  }
  const plans = new Map<string, string>();
  for (const t of r.tickets) plans.set(t.key, await planContext(ctx, t.key));
  const data = { path: s(file, 300), commits: r.commits, total: r.total, truncated: r.truncated, tickets: r.tickets.map((t) => ({ ...t, key: s(t.key, 60), plan: (plans.get(t.key) ?? '').replace(/^ \| /, ''), authors: t.authors.map((a) => ({ ...a, author: s(names.get(a.author), 60) })) })), planTasks: shown.map((k) => s(k, 60)), planTasksTruncated: tasks.length > cap };
  const repos: string[] = [];
  for (const t of r.tickets.slice(0, 5)) repos.push(...await ticketRepos(ctx, t.key));
  const watch = await watchoutSection(ctx, { tasks: shown, ids: repos });
  for (const l of watch?.lines ?? []) ctx.io.out(l); // first: the output limit cuts the end of a long answer
  if (r.commits === 0) ctx.io.out(`no commit changed ${s(file, 200)}: paths may not be recorded (re-run ingest source git)`);
  else {
    ctx.io.out(`${s(file, 200)}: ${r.total} tickets from ${r.commits} commits${r.truncated ? ' [clipped]' : ''}`);
    for (const t of r.tickets) ctx.io.out(`${ident(t.key, 60)} ${t.commits} commit${t.commits === 1 ? '' : 's'} newest ${s(t.newest, 40).slice(0, 10)}${t.confidence ? ` [${t.confidence}]` : ''}${t.authors.length ? ` by ${t.authors.map((a) => `${ident(names.get(a.author), 40)} ${a.commits}`).join(', ')}` : ''}${plans.get(t.key) ?? ''}`);
    if (r.total === 0) ctx.io.out('no ticket is linked to those commits');
  }
  for (const k of shown) ctx.io.out(`plan task ${ident(k, 60)} lists it`);
  if (tasks.length > cap) ctx.io.out('... more plan tasks list it: use -v');
  ctx.io.data?.({ ...data, ...(watch ? { watchouts: watch.data } : {}) }, { next: [] });
  return r.commits === 0 && tasks.length === 0 ? 1 : 0;
}

/** `impact ID --plan`: what a plan task holds up and what it waits for, over the plan's needs links (lib/history/query-span.ts planImpact), with the points, owners and sprints. */
async function impactPlan(ctx: Ctx, idRaw: string, side: string, depth: number | undefined): Promise<number> {
  if (!['up', 'down', 'both'].includes(side)) throw usage('--side is up, down or both');
  const { planImpact } = await import('../../lib/history/query-span.ts'), { closedTasks } = await import('./done-source.ts'), db = ctx.db();
  let id = idRaw;
  if (db.get('SELECT 1 AS x FROM ticket WHERE "key" = ?', id) === undefined) { // a tracker key resolves to the plan task that tracks it
    const x = db.get("SELECT \"id\" AS id FROM xref WHERE \"type\" = 'ticket' AND xid = ? ORDER BY \"id\" LIMIT 1", id) as { id?: unknown } | undefined;
    if (typeof x?.id === 'string') { ctx.io.out(`resolved ${s(id, 100)} -> ${s(x.id, 100)}`); id = x.id; }
  }
  const r = await wrap(() => planImpact(db, id, { ...(depth === undefined ? {} : { depth }), side: side as 'up' | 'down' | 'both', closed: closedTasks(ctx).closed }));
  if (!r.found) { ctx.io.out(`nothing found for ${s(idRaw, 80)}`); ctx.io.data?.({ root: s(id, 200), found: false }, { next: [] }); return 1; }
  const line = (n: 'downstream' | 'upstream'): string => { const t = r.totals[n]; return `${n === 'downstream' ? 'holds up' : 'waits for'} ${t.tasks} task${t.tasks === 1 ? '' : 's'}: ${t.open} open, ${t.points} points${t.sprints ? `, sprints S${t.sprints[0]} to S${t.sprints[1]}` : ''}${t.owners.length ? `, owners ${t.owners.map((o) => ident(o, 40)).join(', ')}` : ''}`; };
  ctx.io.out(`${ident(r.root, 120)}: ${side === 'up' ? line('upstream') : side === 'down' ? line('downstream') : `${line('downstream')}; ${line('upstream')}`}${r.truncated ? ' [clipped]' : ''}`);
  const watch = await watchoutSection(ctx, { tasks: [r.root, ...r.nodes.filter((n) => n.side === 'downstream' && n.open).map((n) => n.id)] });
  for (const l of watch?.lines ?? []) ctx.io.out(l);
  for (const n of r.nodes) ctx.io.out(`${n.side === 'downstream' ? 'down' : 'up  '} ${n.depth} ${ident(n.id, 120)} ${n.open ? 'open' : 'done'}${n.sp === null ? '' : ` ${n.sp}SP`}${n.sprint === null ? '' : ` S${n.sprint}`}${n.owner === null ? '' : ` ${ident(n.owner, 40)}`}${n.summary ? ` ${s(n.summary, 60)}` : ''} [${s(n.via, 30)}]`);
  ctx.io.data?.({ ...r, ...(watch ? { watchouts: watch.data } : {}), root: s(r.root, 200), nodes: r.nodes.map((n) => ({ ...n, id: s(n.id, 200), summary: n.summary === null ? null : s(n.summary, 120), via: s(n.via, 40) })) }, { next: [] });
  return 0;
}

async function impact(ctx: Ctx, args: Args<{ depth?: number; side?: string; file?: string; plan?: boolean }>): Promise<number> {
  const file = args.values.file;
  if (args.values.plan) {
    if (file !== undefined) throw usage('--plan goes with an ID, not --file');
    if (args.positionals.length === 0) throw usage('impact --plan needs a plan task or a tracker key');
    return impactPlan(ctx, args.positionals[0] as string, args.values.side ?? 'both', num(args.values.depth, 'depth', 1, 8));
  }
  if (file !== undefined) {
    if (args.positionals.length > 0) throw usage('impact takes an ID or --file PATH, not both');
    if (args.values.depth !== undefined || args.values.side !== undefined) throw usage('--depth and --side belong to impact ID, not --file');
    if (file === '') throw usage('--file needs a path');
    return impactFile(ctx, file, (args.values as { verbose?: boolean }).verbose === true);
  }
  if (args.positionals.length === 0) throw usage('impact needs an ID or --file PATH');
  const id = args.positionals[0] as string, side = args.values.side ?? 'both', depth = num(args.values.depth, 'depth', 1, 8);
  if (!['up', 'down', 'both'].includes(side)) throw usage('--side is up, down or both');
  const { impact: run } = await import('../../lib/history/query-impact.ts'), db = ctx.db();
  if (args.values.depth === undefined && args.values.side === undefined) { // a database object has its own answer: writers, readers, repositories
    const done = await (await import('./history-data.ts')).dataAnswer(ctx, id, (args.values as { verbose?: boolean }).verbose === true);
    if (done !== null) return done;
  }
  const { r, from } = await resolved(ctx, id, (x) => run(db, x, { ...(depth === undefined ? {} : { depth }), side: side === 'up' ? 'upstream' : side === 'down' ? 'downstream' : 'both' }));
  if (!r.found) { ctx.io.out(`nothing found for ${s(id, 80)}`); ctx.io.data?.(cleanRoot(r), { next: [] }); return 1; }
  ctx.io.out(`${s(r.root)}: ${r.nodes.length} nodes${r.truncated ? ' [clipped]' : ''}`);
  // both before the nodes (the output limit cuts the end of a long answer); targets: the root first, then what the change reaches, nearest first
  const notes = await settingNotes(ctx, r.root, [r.root, ...r.nodes.map((n) => n.id)]), watch = await watchoutSection(ctx, { ids: [r.root, ...r.nodes.filter((n) => n.kind === 'repo' || n.kind === 'resource').sort((a, b) => a.depth - b.depth).map((n) => n.id)] });
  for (const l of [...(notes?.lines ?? []), ...(watch?.lines ?? [])]) ctx.io.out(l);
  for (const n of r.nodes) ctx.io.out(`${n.side === 'downstream' ? 'down' : 'up  '} ${n.depth} ${n.kind ?? '?'} ${s(n.id)}${n.label ? ` ${s(n.label, 60)}` : ''} [${n.confidence}]${tag(n.gone)}`);
  ctx.io.data?.({ ...cleanRoot(r), ...(notes ? { not_covered: notes.not_covered } : {}), ...(watch ? { watchouts: watch.data } : {}), ...(from === null ? {} : { resolved: { from: s(from, 200), to: s(r.root, 200) } }) }, { next: [] });
  return 0;
}

/** The history-tier detail of a ticket as text lines (comments, changelog, commits, pull requests, repos), or null when the index has no history or no such ticket. */
export async function historyTicket(ctx: Ctx, key: string, long = false): Promise<{ lines: string[]; data: unknown } | null> {
  const db = ctx.db();
  const { ticket } = await import('../../lib/history/query-views.ts'), t = ticket(db, key);
  if (!t.found) return null;
  const d = (t.detail ?? {}) as { comments?: Array<{ created?: unknown; author?: unknown; body?: unknown }>; changelog?: Array<{ created?: unknown; items: Array<{ field?: unknown; from?: unknown; to?: unknown }> }> };
  const lines = [`${s(t.id)}: ${t.commits.total} commits, ${t.pullRequests.length} pull requests, ${t.repos.length} repos`];
  if (t.commits.total > 0 && t.id) { // the files line: query-time, from the file lists of the commits already linked (bounded like the ticket view)
    const f = (await import('../../lib/history/query-files.ts')).ticketFiles(db, t.id, long ? 20 : 5);
    lines.push(f.recorded === 0 ? '  files: not recorded (re-run ingest source git)' : `  files: ${f.paths} distinct paths changed by ${f.recorded} commits; most touched: ${f.top.map((p) => `${s(p.path, 100)} (${p.commits} commits)`).join(', ')}`);
  }
  for (const c of d.comments ?? []) lines.push(`  comment ${s(c.created, 40).slice(0, 10)} ${s(c.author, 40)}: ${s(c.body, long ? 2000 : 100)}`);
  for (const c of d.changelog ?? []) for (const i of c.items) lines.push(`  change ${s(c.created, 40).slice(0, 10)} ${s(i.field, 30)}: ${s(i.from, 30)} -> ${s(i.to, 30)}`);
  for (const c of t.commits.recent) lines.push(`  commit ${s(c.repoName ?? c.repo, 40)}@${s(c.sha, 40).slice(0, 8)} ${s(c.date, 40).slice(0, 10)} ${s(c.subject, 80)} [${c.confidence}]`);
  for (const p of t.pullRequests) lines.push(`  pr ${s(p.repoName ?? p.repo, 40)}#${p.number} ${s(p.state, 20)} ${s(p.title, 80)} [${p.confidence}]`);
  for (const r of t.repos) lines.push(`  repo ${s(r.name, 60)} (${r.state})`);
  return { lines, data: t };
}

export const commands: CommandMap = {
  find: { run: find as never, positionals: [1, 1], writes: 'none', guard: 'soft', options: { kind: { type: 'string', multiple: true }, limit: { type: 'integer' } },
    summary: 'TEXT [--kind K]... [--limit N]: find one text across every history kind (ticket keys, repos, commits, pull requests, documents, resources...), ranked id, key, label, text; gone rows are marked' },
  trace: { run: trace as never, positionals: [1, 1], writes: 'none', guard: 'soft', options: { depth: { type: 'integer' }, type: { type: 'string', multiple: true }, direction: { type: 'string' }, plan: { type: 'boolean' }, owners: { type: 'boolean' }, rel: { type: 'string', multiple: true }, suggest: { type: 'boolean' }, files: { type: 'boolean' }, deployments: { type: 'boolean' }, changes: { type: 'boolean' }, since: { type: 'string' }, until: { type: 'string' } },
    summary: 'ID [--depth N] [--type T]... [--direction in|out|both] | --plan [--owners] [--suggest] [--files] [--rel R]... [--type T]... | --deployments | --changes --since DATE [--until DATE]: the history edges around one id, each with its confidence class (declared, deterministic, inferred) and gone marks; --plan crosses into the plan graph (needs, satisfies, tracker link, owner) and the weakest class on each path; --suggest adds the best title match of a plan task with no tracker link as an inferred edge with its score; --files adds the files a plan task lists and a commit changed, a file listed by several tasks being an inferred link; --deployments (ID an app: its resource id or name) prints only what was deployed to it and when, newest first; --changes (ID a repository: its id or name) prints the commits and pull requests of the days --since to --until (YYYY-MM-DD, UTC, --until defaults to today); both print 10 or 15 rows of a kind (100 with -v) and end with a refreshed: line that states the last run of each source of those rows' },
  impact: { run: impact as never, positionals: [0, 1], writes: 'none', guard: 'soft', options: { depth: { type: 'integer' }, side: { type: 'string' }, file: { type: 'string' }, plan: { type: 'boolean' } },
    summary: 'ID [--depth N] [--side up|down|both] [--plan] | --file PATH: with --plan the answer is about the plan task (or the tracker key of one): what it holds up and what it waits for over the needs links of the plan, with points, owners and sprints; with --file (instead of ID) the tickets whose commits changed that path, with commits, newest date, authors and the confidence of the link, and the plan tasks that list it; for a database object (its id, schema.name or name) the exact totals of the database objects and repositories that write, read, call or map it; otherwise (or with --depth or --side) what a change to one id reaches downstream and what feeds it upstream, with the weakest confidence on each path' },
};
