// The module brief: what is going on in one product module, in at most 40 lines. Pure: facts in, a structure and its lines out. Every piece of text that came
// from a tracker, a document or a repository goes through `ident`/`fenceInline`; numbers, ids of our own and dates are printed as they are.
import { ident, oneLine } from './sanitize.ts';
import type { KnowledgeFreshness } from './knowledge.ts';

export interface BriefInput {
  id: string; paths: readonly string[]; ownerRows: ReadonlyArray<{ person: string; via: string }>;
  progress: { pctPts: number | null; donePts: number; pts: number; pctCount: number; done: number; tickets: number; open: number; openPts: number } | null;
  coveragePct: number | null; ticketOwners: ReadonlyArray<{ person: string; pct: number }>;
  next: ReadonlyArray<{ key: string; sprint: number | null }>;
  trustPct: number | null | 'none';
  prs: ReadonlyArray<{ number: number; mergedAt: string }>;
  decisions: ReadonlyArray<{ id: string; status: string }>;
  documents: ReadonlyArray<{ sys: string; xid: string; title: string; fetched: string }>;
  knowledge: KnowledgeFreshness; staleDays: number;
}
export interface Brief { id: string; lines: string[]; data: Record<string, unknown> }
const MAX_LINES = 40;
const day = (s: string): string => (/^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '?');
const pct = (x: number | null): string => (x === null ? 'n/a' : `${x}%`);
const num = (x: number): string => String(Math.round(x * 10) / 10);
const cap = <T>(xs: readonly T[], n: number): T[] => xs.slice(0, n);

export function buildBrief(i: BriefInput): Brief {
  const p = i.progress, lines: string[] = [];
  lines.push(`${i.id} (${cap(i.paths, 3).map((x) => ident(x, 80)).join(', ') || 'no paths'}), ${p ? `${pct(p.pctPts)} pts (${num(p.donePts)}/${num(p.pts)})` : 'no tickets'}, coverage ${pct(i.coveragePct)}`);
  const owners = [...i.ownerRows.map((o) => `${ident(o.person, 60)} (${o.via})`), ...i.ticketOwners.map((o) => `${ident(o.person, 60)} (${o.pct}% of tickets)`)];
  lines.push(`owners: ${owners.length ? cap(owners, 4).join(', ') : 'none known'}`);
  lines.push(p && p.open > 0 ? `open: ${num(p.openPts)} pts in ${p.open} tickets; next: ${i.next.length ? cap(i.next, 8).map((n) => `${ident(n.key, 60)}${n.sprint === null ? '' : ` S${n.sprint}`}`).join(', ') : 'none placed'}` : 'open: nothing');
  lines.push(i.trustPct === null ? 'trust: no done tickets yet' : i.trustPct === 'none' ? 'trust: no code evidence (run plangraph ingest fetch for github, or work in a git checkout)' : `trust: ${pct(i.trustPct)} of done tickets have merged code`);
  lines.push(i.prs.length ? `recent pull requests: ${cap(i.prs, 5).map((r) => `#${r.number} merged ${day(r.mergedAt)}`).join(', ')}` : 'recent pull requests: none cached');
  lines.push(i.decisions.length ? `decisions: ${cap(i.decisions, 5).map((d) => `${ident(d.id, 40)} ${ident(d.status || 'proposed', 30)}`).join(', ')}` : 'decisions: none');
  lines.push(i.documents.length ? `documents: ${cap(i.documents, 5).map((d) => `${oneLine(d.sys.split(':')[0], 20)} ${ident(d.xid, 40)} "${ident(d.title, 60)}" fetched ${day(d.fetched)}`).join('; ')}` : 'documents: none');
  const k = i.knowledge;
  lines.push(k.sources ? `knowledge: ${k.sources} saved sources, newest ${k.newest ?? '?'} (stale after ${i.staleDays} days${k.stale ? `; ${k.stale} stale` : ''})` : 'knowledge: no saved sources');
  const data = { module: i.id, paths: cap(i.paths, 20).map((x) => oneLine(x, 120)), progress: p, coverage: i.coveragePct, owners: owners.map((o) => oneLine(o, 120)), nextTickets: cap(i.next, 8).map((n) => ({ key: oneLine(n.key, 120), sprint: n.sprint })), trust: i.trustPct, pullRequests: cap(i.prs, 5), decisions: cap(i.decisions, 5).map((d) => ({ id: oneLine(d.id, 60), status: oneLine(d.status, 30) })), documents: cap(i.documents, 5).map((d) => ({ sys: oneLine(d.sys.split(':')[0], 20), id: oneLine(d.xid, 40), title: oneLine(d.title, 80), fetched: day(d.fetched) })), knowledge: k };
  return { id: i.id, lines: lines.slice(0, MAX_LINES).map((l) => (l.includes('\n') ? l.replace(/\s+/g, ' ') : l)), data };
}
