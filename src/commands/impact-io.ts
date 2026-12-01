// `check --stale --impact` (2.4.0): the change-impact report of lib/impact.ts as text lines and as the `impact` object of `--json`. A changed
// requirement is normal work: the wording is "changed requirement -> impacted tickets to review", never a warning, and the exit code is 0.
// Requirement text, keys and owners come from the data: every such line sits inside one <untrusted> fence. Bounded: at most SHOWN criteria,
// TICKETS tickets per criterion and SHOWN downstream tickets in the text (-v lifts the bound to MAX), and MAX of each in `--json`, with counts.
import { oneLine } from '../../lib/sanitize.ts';
import { fenceBlock } from './shared.ts';
import type { ChangeImpact, ImpactCriterion } from '../../lib/impact.ts';

const SHOWN = 20, TICKETS = 10, MAX = 500, TEXT = 160;
/** What the views show of a ticket besides its key (from the model: tracker status, planned owner and sprint). */
export type TicketFacts = (key: string) => { status?: string | null | undefined; owner?: string | null | undefined; sprint?: number | null | undefined };

const k = (x: string): string => oneLine(x, 120);
const label = (c: ImpactCriterion): string => (c.ref ? `${oneLine(c.ref, 40)} (${k(c.id)})` : k(c.id));

export function impactLines(r: ChangeImpact, facts: TicketFacts, verbose: boolean): { head: string[]; block: string[]; tail: string[]; data: unknown } {
  const cap = verbose ? MAX : SHOWN, tcap = verbose ? MAX : TICKETS;
  const byKey = new Map<string, { epic?: string; tracked?: string[] }>([...r.downstream.map((d) => [d.key, d] as const), ...r.tickets.map((t) => [t.key, t] as const)]);
  const who = (key: string): string => {
    const t = byKey.get(key), f = facts(key), parts = [k(key), ...(t?.tracked?.length ? [`[${t.tracked.map((x) => oneLine(x, 40)).join(', ')}]`] : [])];
    if (f.status) parts.push(oneLine(f.status, 30));
    if (typeof f.sprint === 'number') parts.push(`S${f.sprint}`);
    if (f.owner) parts.push(oneLine(f.owner, 40));
    return parts.join(' ');
  };
  const epicGroups = (keys: readonly string[]): string[] => {
    const by = new Map<string, string[]>();
    for (const key of keys.slice(0, tcap)) { const e = byKey.get(key)?.epic ?? '(no epic)'; by.set(e, [...(by.get(e) ?? []), key]); }
    const out = [...by].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([e, ks]) => `  epic ${oneLine(e, 80)}: ${ks.map(who).join('; ')}`);
    if (keys.length > tcap) out.push(`  +${keys.length - tcap} more ticket(s)`);
    return out;
  };
  const notKept = r.tickets.filter((t) => t.idsNotKept);
  const head = [r.tickets.length
    ? `impact: ${r.changed.length} changed requirement(s), ${r.removed.length} removed, ${r.tickets.length} ticket(s) to review, ${r.downstream.length + r.downstreamMore} downstream (may need adjusting)`
    : 'impact: no requirement changed since the tickets were last stamped (record fingerprints): nothing to review'];
  const body: string[] = [];
  for (const c of r.changed.slice(0, cap)) body.push(`changed requirement ${label(c)}${c.spec ? ` ${oneLine(c.spec, 120)}` : ''}: ${oneLine(c.text ?? '', TEXT)}`, ...epicGroups(c.tickets));
  if (r.changed.length > cap) body.push(`+${r.changed.length - cap} more changed requirement(s)`);
  for (const c of r.removed.slice(0, cap)) body.push(`removed requirement ${label(c)}${c.spec ? ` ${oneLine(c.spec, 120)}` : ''}`, ...epicGroups(c.tickets));
  if (r.removed.length > cap) body.push(`+${r.removed.length - cap} more removed requirement(s)`);
  if (notKept.length) body.push(`criteria changed (ids not kept: a ticket of many criteria): ${notKept.slice(0, tcap).map((t) => who(t.key)).join('; ')}${notKept.length > tcap ? ` +${notKept.length - tcap} more` : ''}`);
  if (r.downstream.length) {
    body.push(`downstream (may need adjusting, up to ${r.depth} levels):`);
    for (const d of r.downstream.slice(0, cap)) body.push(`  ${who(d.key)} via ${k(d.via)} (level ${d.depth})`);
    const more = r.downstream.length - Math.min(cap, r.downstream.length) + r.downstreamMore;
    if (more) body.push(`  +${more} more downstream ticket(s)`);
  }
  const specs = [...new Set([...r.changed, ...r.removed].map((c) => c.spec).filter((x): x is string => x !== undefined))].sort();
  const tail = r.tickets.length ? [
    'after review: plangraph record fingerprints KEY... marks those tickets reviewed (without keys: every ticket)',
    ...(specs.length ? [`the old text: git diff -- ${specs.slice(0, 3).map((x) => oneLine(x, 120)).join(' ')}${specs.length > 3 ? ' ...' : ''} (since the commit the tickets were stamped at)`] : []),
  ] : [];
  const lim = <T>(xs: readonly T[]): T[] => xs.slice(0, MAX);
  const data = {
    changed: lim(r.changed).map((c) => ({ ...c, ...(c.text ? { text: oneLine(c.text, 600) } : {}), tickets: lim(c.tickets) })), removed: lim(r.removed).map((c) => ({ ...c, tickets: lim(c.tickets) })),
    tickets: lim(r.tickets).map((t) => { const f = facts(t.key); return { ...t, ...(f.status ? { status: f.status } : {}), ...(f.owner ? { owner: f.owner } : {}), ...(typeof f.sprint === 'number' ? { sprint: f.sprint } : {}) }; }), downstream: lim(r.downstream),
    counts: { changed: r.changed.length, removed: r.removed.length, tickets: r.tickets.length, downstream: r.downstream.length + r.downstreamMore }, depth: r.depth,
  };
  return { head, block: body.length ? fenceBlock('stale-impact', body) : [], tail, data };
}
