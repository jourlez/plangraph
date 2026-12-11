// A deterministic mid-size graph from a COPY of a large one (Task 12b): every other epic by id is kept until about `target` tickets remain; the tickets of the other epics,
// their `needs` links to and from kept tickets and their schedule rows are removed. Works on the copy only (the caller copies with size.ts first); the plangraph
// store API does the writes, so nothing here knows the file format.
import fs from 'node:fs';
import path from 'node:path';
import { readNodes, withNodes } from '../../lib/store2/nodes.ts';

export type SubsetResult = { epics: string[]; keptTickets: number; droppedTickets: number };

/** Choose the epics to keep: sorted by id, take the first, third, fifth... and stop once at least `target` tickets are kept; a graph already at or under the target keeps everything. */
export function pickEpics(sizes: ReadonlyMap<string, number>, target: number): string[] {
  const ids = [...sizes.keys()].sort(), total = ids.reduce((n, e) => n + (sizes.get(e) ?? 0), 0);
  if (total <= target) return ids;
  const kept: string[] = [];
  let n = 0;
  for (let i = 0; i < ids.length && n < target; i += 2) { const e = ids[i] as string; kept.push(e); n += sizes.get(e) ?? 0; }
  return kept;
}

/** Reduce the graph directory `dir` (a copy) in place. */
export function subsetGraph(dir: string, target = 300): SubsetResult {
  const tickets = readNodes(dir, 'ticket').nodes, epicOf = new Map(tickets.map((t) => [t.id, typeof t.epic === 'string' ? t.epic : ''] as const));
  const epicIds = new Set([...epicOf.values()].filter(Boolean)), sizes = new Map<string, number>();
  for (const [id, e] of epicOf) if (e && id !== e) sizes.set(e, (sizes.get(e) ?? 0) + 1);
  const keep = new Set(pickEpics(sizes, target));
  const dropEpic = (e: string): boolean => epicIds.has(e) && !keep.has(e);
  const gone = new Set(tickets.filter((t) => dropEpic(epicOf.get(t.id) ?? '') || (epicIds.has(t.id) && !keep.has(t.id))).map((t) => t.id));
  withNodes(dir, (tx) => {
    for (const id of gone) tx.remove('ticket', id);
    for (const t of tickets) {
      if (gone.has(t.id) || !Array.isArray(t.links)) continue;
      const links = (t.links as Array<Record<string, unknown>>).filter((l) => !(typeof l.to === 'string' && gone.has(l.to)));
      if (links.length !== t.links.length) tx.write('ticket', { ...t, links });
    }
    for (const e of tx.read('epic')) if (gone.has(e.id)) tx.remove('epic', e.id);
  });
  const sched = path.join(dir, 'schedules');
  if (fs.existsSync(sched)) for (const f of fs.readdirSync(sched).filter((x) => x.endsWith('.jsonl'))) {
    const file = path.join(sched, f), rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const kept = rows.filter((l) => { try { return !gone.has(String((JSON.parse(l) as { key?: unknown }).key)); } catch { return true; } });
    if (kept.length !== rows.length) fs.writeFileSync(file, kept.length ? `${kept.join('\n')}\n` : '');
  }
  return { epics: [...keep].sort(), keptTickets: tickets.length - gone.size, droppedTickets: gone.size };
}
