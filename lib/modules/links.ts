// Ticket to product module: one primary module per ticket from ranked evidence, with a confidence, so that percentages over modules add up. The first
// source that yields a module wins: (1) the owner's own link in modules.jsonl, (2) files of the pull requests that carry the ticket, (3) files of commits
// that carry its key, (4) the files the ticket declares, (5) its Jira components, (6) the module most of its epic's mapped tickets are in. A ticket nothing
// maps is `unknown` and stays out of every module. Pure: paths and ids in, links out; every path is untrusted text and is only ever matched, never printed.
import { globRe } from '../graph/repo.ts';
import { RANK } from '../graph/touches.ts';
import type { Glob } from '../graph/repo.ts';
import type { Conf } from '../graph/touches.ts';
import type { ProductModule } from './derive.ts';

export interface ModuleLinkInput {
  modules: readonly ProductModule[];
  tickets: ReadonlyArray<{ key: string; epic?: string | null; files?: readonly string[]; components?: readonly string[]; commitFiles?: readonly string[]; prFiles?: readonly string[] }>;
  componentMap?: Readonly<Record<string, string>>; // config.modules.components: Jira component name -> module id
}
interface ModuleLink { key: string; module: string; conf: Conf | 'unknown'; why: string; spans: number; also: string[] }
interface Coverage { tickets: number; mapped: number; pct: number; low: number; unknown: number; spans: number }
export interface ModuleMap { links: ModuleLink[]; coverage: Coverage; byModule: Map<string, string[]> }

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const safePath = (p: unknown): p is string => typeof p === 'string' && p.length > 0 && p.length <= 500 && !p.startsWith('/') && !/[\u0000-\u001f\u007f]/.test(p) && !p.split('/').includes('..');

/** The module of each path (the longest matching glob wins, a tie goes to the smaller id), or '' when none matches. */
function matcher(modules: readonly ProductModule[]): (p: string) => string {
  const globs = modules.flatMap((m) => m.paths.map((g) => ({ id: m.id, len: g.length, re: globRe(g) as Glob }))), memo = new Map<string, string>();
  return (p) => {
    const hit = memo.get(p);
    if (hit !== undefined) return hit;
    let best: { id: string; len: number } | undefined;
    for (const g of globs) if (g.re.test(p) && (!best || g.len > best.len || (g.len === best.len && g.id < best.id))) best = g;
    memo.set(p, best?.id ?? '');
    return best?.id ?? '';
  };
}
/** Modules of a file list by number of files, most first (a tie: smaller id), files outside every module ignored. */
function tally(files: readonly string[] | undefined, of: (p: string) => string): Array<[string, number]> {
  const n = new Map<string, number>();
  for (const f of files ?? []) { if (!safePath(f)) continue; const m = of(f); if (m) n.set(m, (n.get(m) ?? 0) + 1); }
  return [...n].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
}

export function linkTickets(i: ModuleLinkInput): ModuleMap {
  const of = matcher(i.modules), known = new Set(i.modules.map((m) => m.id));
  const owned = new Map<string, string>(), ownedEpic = new Map<string, string>();
  for (const m of [...i.modules].sort((a, b) => cmp(a.id, b.id))) {
    for (const t of m.tickets ?? []) if (!owned.has(t)) owned.set(t, m.id);
    for (const e of m.epics ?? []) if (!ownedEpic.has(e)) ownedEpic.set(e, m.id);
  }
  const tickets = [...i.tickets].sort((a, b) => cmp(a.key, b.key));
  const links = new Map<string, ModuleLink>();
  const make = (key: string, module: string, conf: ModuleLink['conf'], why: string, files: readonly string[] | undefined): ModuleLink => {
    const set = new Set(tally(files, of).map((e) => e[0]));
    if (module) set.add(module);
    return { key, module, conf, why: why.slice(0, 60), spans: set.size, also: [...set].filter((m) => m !== module).sort(cmp) };
  };
  for (const t of tickets) {
    const mine = owned.get(t.key), byEpic = t.epic ? ownedEpic.get(t.epic) : undefined;
    const pr = tally(t.prFiles, of), commit = tally(t.commitFiles, of), declared = tally(t.files, of);
    const total = (t.files ?? []).filter(safePath).length;
    const comp = (t.components ?? []).map((c) => i.componentMap?.[c]).filter((m): m is string => m !== undefined && known.has(m)).sort(cmp)[0];
    let link: ModuleLink;
    if (mine) link = make(t.key, mine, 'high', 'owner', t.files);
    else if (byEpic) link = make(t.key, byEpic, 'high', 'owner epic', t.files);
    else if (pr[0]) link = make(t.key, pr[0][0], 'high', 'PR files', t.prFiles);
    else if (commit[0]) link = make(t.key, commit[0][0], 'high', 'commits', t.commitFiles);
    else if (declared[0]) link = make(t.key, declared[0][0], declared[0][1] >= 0.8 * total ? 'high' : 'medium', 'declared files', t.files);
    else if (comp) link = make(t.key, comp, 'medium', 'Jira component', undefined);
    else link = { key: t.key, module: '', conf: 'unknown', why: '', spans: 0, also: [] };
    links.set(t.key, link);
  }
  // sources 1-4 of the siblings decide the last step; a sibling mapped only by a component never counts
  const strong = new Map<string, Map<string, number>>();
  for (const t of tickets) {
    const l = links.get(t.key) as ModuleLink;
    if (!t.epic || l.conf === 'unknown' || l.why === 'Jira component') continue;
    const m = strong.get(t.epic) ?? new Map<string, number>();
    m.set(l.module, (m.get(l.module) ?? 0) + 1);
    strong.set(t.epic, m);
  }
  for (const t of tickets) {
    const l = links.get(t.key) as ModuleLink, sib = t.epic ? strong.get(t.epic) : undefined;
    if (l.conf !== 'unknown' || !sib) continue;
    const n = [...sib.values()].reduce((a, b) => a + b, 0), top = [...sib].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0];
    if (n >= 2 && top && top[1] * 2 > n) links.set(t.key, { key: t.key, module: top[0], conf: 'low', why: 'epic siblings', spans: 1, also: [] });
  }
  const out = [...links.values()], byModule = new Map<string, string[]>();
  for (const l of out) if (l.module) byModule.set(l.module, [...(byModule.get(l.module) ?? []), l.key]);
  const mapped = out.filter((l) => l.conf !== 'unknown' && RANK[l.conf] >= RANK.medium).length;
  return {
    links: out,
    coverage: { tickets: out.length, mapped, pct: out.length ? Math.round((100 * mapped) / out.length) : 0, low: out.filter((l) => l.conf === 'low').length, unknown: out.filter((l) => l.conf === 'unknown').length, spans: out.filter((l) => l.spans > 1).length },
    byModule,
  };
}
