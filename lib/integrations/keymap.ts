// lib/integrations/keymap.ts: plan a bulk link of plan tickets to Jira keys from a map file the repository already has (`{ "<id>": "<KEY>" }`, written by
// whatever created the Jira issues). The id format is a pattern the caller supplies, so no repository's convention is built in: group 1 of `epic` is the
// plan slug of an epic, groups 1 and 2 of `id` are the plan slug and the task id. Pure; no I/O. One work item is one Jira key: a task with several keys
// (a task split in Jira) links the first key in id order and reports the rest; nothing is ever replaced.
import { LINE_CAP } from '../regexsafe.ts';
type Rec = Record<string, unknown>;
export interface TrackMapInput { entries: ReadonlyArray<readonly [string, string]>; id: RegExp; epic?: RegExp | undefined; tickets: ReadonlySet<string>; xrefs: readonly Rec[]; names?: ReadonlyMap<string, readonly string[]> | undefined }
export interface TrackMapPlan {
  add: { ticket: string; key: string }[];
  already: number;
  extra: { ticket: string; key: string }[];
  missing: { id: string; key: string }[];
  conflicts: { ticket: string; key: string; why: string }[];
  ignored: number;
  badKey: number;
}
const JIRA_KEY = /^[A-Z][A-Z0-9_]{0,23}-\d{1,9}$/;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function planTrackMap(inp: TrackMapInput): TrackMapPlan {
  const out: TrackMapPlan = { add: [], already: 0, extra: [], missing: [], conflicts: [], ignored: 0, badKey: 0 };
  const isJira = (r: Rec): boolean => r.type === 'ticket' && String(r.sys).split(':')[0] === 'jira';
  const keyOf = new Map<string, string>(), ownerOf = new Map<string, string>();
  for (const r of inp.xrefs) if (isJira(r)) { keyOf.set(String(r.id), String(r.xid)); ownerOf.set(String(r.xid), String(r.id)); }
  // plan slugs, and the same slugs without a leading date (a superpowers plan file is YYYY-MM-DD-name.md; an id may name only `name`)
  const slugs = new Set<string>(), bare = new Map<string, string[]>();
  for (const t of inp.tickets) { const m = /^sp:([^/]+)(?:\/|$)/.exec(t); if (m) slugs.add(m[1] as string); }
  // the plan file names a slug came from (plangraph shortens a long file name in the key), so an id can name the whole file name
  const undated = (n: string): string => n.replace(/^\d{4}-\d{2}-\d{2}-/, '');
  for (const sl of slugs) for (const b of new Set([undated(sl), ...(inp.names?.get(sl) ?? []).flatMap((n) => [n, undated(n)])])) if (b !== sl) bare.set(b, [...(bare.get(b) ?? []), sl]);
  const idD = new RegExp(inp.id.source, `${inp.id.flags.replace('d', '')}d`), epicD = inp.epic && new RegExp(inp.epic.source, `${inp.epic.flags.replace('d', '')}d`);
  interface Row { id: string; key: string; ticket: string; suffix: string; why?: string }
  const rows: Row[] = [];
  for (const [id, key] of inp.entries) {
    if (typeof key !== 'string' || !JIRA_KEY.test(key)) { out.badKey++; continue; }
    if (id.length > LINE_CAP) { out.ignored++; continue; } // a user pattern is never run unanchored on text over the cap (lib/regexsafe.ts)
    const e = epicD?.exec(id) as (RegExpExecArray & { indices: Array<[number, number]> }) | null | undefined, t = e ? null : (idD.exec(id) as (RegExpExecArray & { indices: Array<[number, number]> }) | null);
    const m = e ?? t;
    if (!m) { out.ignored++; continue; }
    const slug = m[1] as string, task = e ? null : (m[2] as string);
    const full = slugs.has(slug) ? slug : bare.get(slug)?.length === 1 ? (bare.get(slug) as string[])[0] as string : null;
    if (full === null) {
      if ((bare.get(slug)?.length ?? 0) > 1) out.conflicts.push({ ticket: `sp:${slug}`, key, why: `${slug} names more than one plan` }); else out.missing.push({ id, key });
      continue;
    }
    rows.push({ id, key, ticket: task === null ? `sp:${full}` : `sp:${full}/${task}`, suffix: id.slice((m.indices[task === null ? 1 : 2] as [number, number])[1]) });
  }
  rows.sort((a, b) => cmp(a.ticket, b.ticket) || cmp(a.suffix, b.suffix) || cmp(a.id, b.id)); // a task with parts: the key without a suffix, then .p1, .p2
  const mapKeys = new Map<string, Set<string>>(); // the keys the map holds per task, to tell a part of a linked task from a stale link
  for (const r of rows) mapKeys.set(r.ticket, (mapKeys.get(r.ticket) ?? new Set<string>()).add(r.key));
  const planned = new Map<string, string>();
  for (const { id, key, ticket, suffix } of rows) {
    if (!inp.tickets.has(ticket)) { out.missing.push({ id, key }); continue; }
    const held = keyOf.get(ticket);
    if (held !== undefined) { if (held === key) out.already++; else if (suffix !== '' && mapKeys.get(ticket)?.has(held)) out.extra.push({ ticket, key }); else out.conflicts.push({ ticket, key, why: `${ticket} already tracks ${held}` }); continue; } // a part of a task already linked is reported again, never a conflict
    if (planned.has(ticket)) { out.extra.push({ ticket, key }); continue; }
    const taken = ownerOf.get(key) ?? [...planned].find(([, k]) => k === key)?.[0];
    if (taken !== undefined) { out.conflicts.push({ ticket, key, why: `${key} is already tracked by ${taken}` }); continue; }
    planned.set(ticket, key); out.add.push({ ticket, key });
  }
  return out;
}
