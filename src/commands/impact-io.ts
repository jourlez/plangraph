// `check --stale --impact` (2.4.0): the change-impact report of lib/impact.ts as text lines and as the `impact` object of `--json`. A changed
// requirement is normal work: the wording is "changed requirement -> impacted tickets to review", never an error; the caller exits 1 when a ticket
// needs review (a negative answer a CI job can gate on) and 0 when none does. Each ticket line says who is affected: status, sprint, owner; a
// task that is already done is marked `DONE`.
// Requirement text, keys, titles and owners come from the data: every such line sits inside one <untrusted> fence. Bounded: at most SHOWN
// criteria per section, TICKETS tickets per criterion and SHOWN downstream tickets in the text (-v lifts the bound to MAX), and MAX of each in
// `--json`, with complete counts.
import { oneLine } from '../../lib/sanitize.ts';
import { fenceBlock } from './shared.ts';
import type { ChangeImpact, ImpactCriterion } from '../../lib/impact.ts';

const SHOWN = 20, TICKETS = 10, MAX = 500, TEXT = 160;
/** What the views show of a ticket besides its key (from the model: title, tracker status, planned owner and sprint). */
export type TicketFacts = (key: string) => { title?: string | null | undefined; status?: string | null | undefined; owner?: string | null | undefined; sprint?: number | null | undefined; /** the task is finished (tracker Done or closed, or flow done) */ done?: boolean | undefined };

const k = (x: string): string => oneLine(x, 120);
const label = (c: ImpactCriterion): string => (c.ref ? `${oneLine(c.ref, 40)} (${k(c.id)})` : k(c.id));

const factsData = (f: ReturnType<TicketFacts>) => ({ ...(f.title ? { title: oneLine(f.title, 200) } : {}), ...(f.status ? { status: oneLine(f.status, 80) } : {}), ...(f.owner ? { owner: oneLine(f.owner, 80) } : {}), ...(typeof f.sprint === 'number' ? { sprint: f.sprint } : {}) });

export function impactLines(r: ChangeImpact, facts: TicketFacts, verbose: boolean): { head: string[]; block: string[]; tail: string[]; data: unknown } {
  const cap = verbose ? MAX : SHOWN, tcap = verbose ? MAX : TICKETS;
  const byKey = new Map<string, { epic?: string; tracked?: string[] }>([...r.downstream.map((d) => [d.key, d] as const), ...r.tickets.map((t) => [t.key, t] as const)]);
  const who = (key: string, direct = false): string => {
    const t = byKey.get(key), f = facts(key), parts = [k(key), ...(t?.tracked?.length ? [`[${t.tracked.map((x) => oneLine(x, 40)).join(', ')}]`] : [])];
    if (f.title) parts.push(`"${oneLine(f.title, 60)}"`);
    if (f.status) parts.push(oneLine(f.status, 30));
    if (typeof f.sprint === 'number') parts.push(`S${f.sprint}`);
    if (f.owner) parts.push(oneLine(f.owner, 40));
    if (direct && f.done) parts.push('DONE (done task invalidated)');
    return parts.join(' ');
  };
  const epicGroups = (keys: readonly string[]): string[] => {
    const by = new Map<string, string[]>();
    for (const key of keys.slice(0, tcap)) { const e = byKey.get(key)?.epic ?? '(no epic)', l = by.get(e); if (l) l.push(key); else by.set(e, [key]); }
    const out = [...by].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([e, ks]) => `  epic ${oneLine(e, 80)}: ${ks.map((x) => who(x, true)).join('; ')}`);
    if (keys.length > tcap) out.push(`  +${keys.length - tcap} more ticket(s)`);
    return out;
  };
  const notKept = r.tickets.filter((t) => t.idsNotKept);
  const doneInvalid = r.tickets.filter((t) => facts(t.key).done).length;
  const counts = { changed: r.changed.length, added: r.added.length, unlinked: r.unlinked.length, removed: r.removed.length, tickets: r.tickets.length, doneInvalidated: doneInvalid, idsNotKept: notKept.length, downstream: r.downstream.length + r.downstreamMore };
  const others = [counts.added ? `${counts.added} newly linked` : '', counts.unlinked ? `${counts.unlinked} no longer linked` : '', counts.removed ? `${counts.removed} removed` : '', counts.doneInvalidated ? `${counts.doneInvalidated} done task(s) invalidated` : '', counts.idsNotKept ? `criteria changed (ids not kept) on ${counts.idsNotKept} ticket(s)` : ''].filter(Boolean);
  const head = [!r.stamped
    ? 'impact: no ticket has a criteria stamp yet, so changed requirements cannot be told apart: run plangraph record fingerprints --reqs first (it stamps the requirement baseline only; audit freshness is unchanged)'
    : r.tickets.length
      ? `impact: ${counts.changed} changed requirement(s), ${counts.tickets} ticket(s) to review, ${counts.downstream} downstream (may need adjusting)${others.length ? `; also ${others.join(', ')}` : ''}`
      : 'impact: no requirement changed since the tickets were last stamped (record fingerprints): nothing to review'];
  const body: string[] = [];
  const section = (name: string, cs: readonly ImpactCriterion[], text: boolean): void => {
    for (const c of cs.slice(0, cap)) body.push(`${name} ${label(c)}${c.spec ? ` ${oneLine(c.spec, 120)}` : ''}${text ? `: ${oneLine(c.text ?? '', TEXT)}` : ''}`, ...epicGroups(c.tickets));
    if (cs.length > cap) body.push(`+${cs.length - cap} more ${name}`);
  };
  section('changed requirement', r.changed, true);
  section('newly linked', r.added, true);
  section('no longer linked', r.unlinked, false);
  section('removed requirement', r.removed, false);
  const keptSpecs = [...new Set(notKept.flatMap((t) => t.specs ?? []))].sort();
  if (notKept.length) body.push(`criteria changed (ids not kept), ${notKept.length} ticket(s): compare ${keptSpecs.length ? `${keptSpecs.slice(0, 5).map((x) => oneLine(x, 120)).join(' ')}${keptSpecs.length > 5 ? ' ...' : ''}` : 'the specs they satisfy'}`, ...epicGroups(notKept.map((t) => t.key)));
  if (r.downstream.length) {
    body.push(`downstream (may need adjusting, up to ${r.depth} levels):`);
    for (const d of r.downstream.slice(0, cap)) body.push(`  ${who(d.key)} via ${k(d.via)} (level ${d.depth})`);
    const more = r.downstream.length - Math.min(cap, r.downstream.length) + r.downstreamMore;
    if (more) body.push(`  +${more} more downstream ticket(s)`);
  }
  // the old text: each impacted ticket's stamp names the commit it was stamped at (`audited_at`)
  const specs = [...new Set([...[...r.changed, ...r.removed].map((c) => c.spec).filter((x): x is string => x !== undefined), ...keptSpecs])].sort();
  const stamps = [...new Set(r.tickets.map((t) => t.at).filter((x): x is string => x !== undefined))].sort();
  const tail = r.tickets.length ? [
    'after review: plangraph record fingerprints KEY... marks those tickets reviewed (without keys: every ticket)',
    ...(specs.length ? [`the old text: git diff ${stamps.length === 1 ? oneLine(stamps[0], 40) : '<the commit of the last stamp>'} -- ${specs.slice(0, 3).map((x) => oneLine(x, 120)).join(' ')}${specs.length > 3 ? ' ...' : ''}${stamps.length > 1 ? ` (stamped at ${stamps.slice(0, 3).map((x) => oneLine(x, 40)).join(', ')}${stamps.length > 3 ? ', ...' : ''})` : ''}`] : []),
  ] : [];
  const lim = <T>(xs: readonly T[]): T[] => xs.slice(0, MAX);
  const crit = (cs: readonly ImpactCriterion[]) => lim(cs).map((c) => ({ ...c, ...(c.text ? { text: oneLine(c.text, 600) } : {}), tickets: lim(c.tickets) }));
  const data = {
    stamped: r.stamped, changed: crit(r.changed), added: crit(r.added), unlinked: crit(r.unlinked), removed: crit(r.removed),
    tickets: lim(r.tickets).map((t) => ({ ...t, ...factsData(facts(t.key)), ...(facts(t.key).done ? { done: true, invalidated: 'done task invalidated' } : {}) })),
    downstream: lim(r.downstream).map((d) => ({ ...d, ...factsData(facts(d.key)), ...(facts(d.key).done ? { done: true } : {}) })), counts, depth: r.depth,
  };
  return { head, block: body.length ? fenceBlock('stale-impact', body) : [], tail, data };
}
