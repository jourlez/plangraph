// `status --module ID`: the brief of one product module in one call (lib/brief.ts). Read-only. Sources: the progress rows (Task 5), cache/module-links.jsonl,
// modules.jsonl, the github and document caches, decisions through lib/extras.ts, saved-output stamps (lib/knowledge.ts). Text from any of them is printed through
// ident or oneLine by lib/brief.ts; a document or pull request matches the module by ticket key or path only, never by a guess from free text.
import path from 'node:path';
import { buildBrief } from '../../lib/brief.ts';
import { codeDrift } from '../../lib/code-drift.ts';
import { isoDay } from '../../lib/clock.ts';
import { ticketKeys } from '../../lib/graph/github.ts';
import { loadExtras } from '../../lib/extras.ts';
import { knowledgeFreshness, readKnowledgeRows } from '../../lib/knowledge.ts';
import { parseJsonl, presentDataFile, readDataCapped } from '../../lib/jsonl.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { readCommitFacts } from '../../lib/modules/evidence.ts';
import { progressByModule } from '../../lib/progress.ts';
import { readModules } from '../../lib/modules/store.ts';
import { newestObs, sysName } from './tracker-obs.ts';
import { progressRows } from './progress-view.ts';
import { pullRequests, trackerKeys } from './drift-code.ts';
import { needBrain, usage, indexKind } from './shared.ts';
import type { Ctx } from '../context.ts';

const STALE_DAYS = 14, CANDIDATES = 10;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The module the argument names: the exact id, `mod:` plus it, else the one id that ends with it. */
function resolveModule(ids: readonly string[], arg: string): string {
  const exact = ids.find((i) => i === arg || i === `mod:${arg}`);
  if (exact) return exact;
  const ends = arg === '' ? [] : ids.filter((i) => i.endsWith(arg));
  if (ends.length === 1) return ends[0] as string;
  const list = (ends.length ? ends : ids).slice(0, CANDIDATES).map((i) => oneLine(i, 60)).join(', ');
  throw usage(`${ends.length ? 'ambiguous module' : 'unknown module'} ${oneLine(arg, 60)}; candidates: ${list || 'none (run plangraph ingest modules)'}`);
}

/** The literal directory prefix of a glob (`apps/web/**` gives `apps/web/`), or '' when too short to mean anything. */
const prefixOf = (g: string): string => { const p = g.split(/[*?[{]/)[0] ?? ''; return p.length >= 4 && p.includes('/') ? p : ''; };

export function moduleBrief(ctx: Ctx, o: { module: string }): number {
  needBrain(ctx);
  const got = progressRows(ctx);
  if (got.problem === 'no-modules') { ctx.io.out('no modules: run plangraph ingest modules'); return 1; }
  if (got.problem === 'old-links') { ctx.io.out('module links are missing or older than modules.jsonl: run plangraph ingest modules'); return 1; }
  const row = readModules(ctx.dir).filter((m) => m.stale !== true), id = resolveModule(row.map((m) => m.id), o.module), mod = row.find((m) => m.id === id) as (typeof row)[number];
  const mine = got.rows.filter((r) => r.module === id), leaves = mine.filter((r) => r.leaf), p = progressByModule(got.rows).modules.find((m) => m.module === id) ?? null;
  const links = path.join(ctx.dir, 'cache', 'module-links.jsonl'), conf = new Map<string, string>();
  if (presentDataFile(links)) for (const r of parseJsonl(readDataCapped(links, 16 * 1024 * 1024), 'module-links.jsonl')) if (typeof r.key === 'string') conf.set(r.key, str(r.conf));
  const strong = mine.filter((r) => ['high', 'medium'].includes(conf.get(r.key) ?? '')).length;
  const tally = new Map<string, number>();
  for (const r of mine) { const w = got.model.sched.get(r.key)?.owner; if (typeof w === 'string' && w !== '') tally.set(w, (tally.get(w) ?? 0) + 1); }
  const top = [...tally].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
  const via = mod.source === 'codeowners' ? 'CODEOWNERS' : mod.source === 'owner' ? 'modules.jsonl' : mod.source;
  const xids = trackerKeys(ctx), keys = new Set(leaves.flatMap((r) => (xids.has(r.key) ? [xids.get(r.key) as string] : []))), mineKeys = new Set(mine.map((r) => r.key));
  const next = leaves.filter((r) => !r.done).sort((a, b) => (a.sprint ?? 1e9) - (b.sprint ?? 1e9) || (a.key < b.key ? -1 : 1)).map((r) => ({ key: r.key, sprint: r.sprint ?? null }));
  // code evidence: the same figure as check --drift --code, for this module only
  const commits = readCommitFacts(ctx), prs = pullRequests(ctx);
  let trustPct: number | null | 'none' = 'none';
  if (commits.length || prs.length) {
    const t = codeDrift({ tickets: mine.filter((r) => xids.has(r.key)).map((r) => ({ key: r.key, xid: xids.get(r.key) as string, done: r.done, module: id })), commits, prs, windowDays: 30, today: isoDay(ctx.now()) }).trust.find((x) => x.module === id);
    trustPct = t?.pct ?? null;
  }
  const recent = prs.filter((r) => r.merged && r.keys.some((k) => keys.has(k))).sort((a, b) => (a.mergedAt < b.mergedAt ? 1 : a.mergedAt > b.mergedAt ? -1 : b.number - a.number)).map((r) => ({ number: r.number, mergedAt: r.mergedAt }));
  const extras = loadExtras(ctx, { model: got.model, index: indexKind(ctx) }), satisfied = new Set(extras.requirements.filter((q) => q.satisfiedBy.some((k) => mineKeys.has(k))).map((q) => q.id));
  const decisions = extras.decisions.filter((d) => d.affects.some((a) => satisfied.has(a))).map((d) => ({ id: d.id, status: str(d.status) }));
  const prefixes = mod.paths.map(prefixOf).filter(Boolean), documents: Array<{ sys: string; xid: string; title: string; fetched: string }> = [];
  for (const d of newestObs(ctx).values()) {
    if (!['confluence', 'generic'].includes(sysName(d.sys))) continue;
    const title = str(d.fields.title), at = `${str(d.fields.path)}`, listed = str(d.fields.keys) ? str(d.fields.keys).split(',') : [];
    if ([...listed, ...ticketKeys(title, null)].some((k) => keys.has(k) || mineKeys.has(k)) || (at !== '' && prefixes.some((x) => at.startsWith(x)))) documents.push({ sys: d.sys, xid: d.xid, title, fetched: str(d.fields.fetched_at) || d.seen });
  }
  documents.sort((a, b) => (a.fetched < b.fetched ? 1 : a.fetched > b.fetched ? -1 : a.xid < b.xid ? -1 : 1));
  const brief = buildBrief({
    id, paths: mod.paths, ownerRows: mod.owners.map((person) => ({ person, via })), progress: p, coveragePct: mine.length ? Math.round((100 * strong) / mine.length) : null,
    ticketOwners: top ? [{ person: top[0], pct: Math.round((100 * top[1]) / mine.length) }] : [], next, trustPct, prs: recent, decisions, documents,
    knowledge: knowledgeFreshness(readKnowledgeRows(ctx.dir), isoDay(ctx.now()), STALE_DAYS), staleDays: STALE_DAYS,
  });
  for (const l of brief.lines) ctx.io.out(l);
  ctx.io.data?.(brief.data, { next: [] });
  return 0;
}
