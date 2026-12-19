// Code to tickets and tickets to code, read at query time from the history index only (no stored data, no index change): the files the commits of one ticket changed
// (`ticketFiles`) and the tickets whose commits changed one path (`fileTickets`). Both read the `paths` field of commit_ref rows, which exists only when `ingest source git` recorded file lists.
import { COMMIT_ID, HARD, clamp, edgesAt, tableOf, weakest } from './query-core.ts';
import type { Confidence, Db } from './query-core.ts';

const CHUNK = 100, TICKET_EDGES = 1000, SCAN = 2000;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const keyOf = (id: string): string => id.slice(id.indexOf(':') + 1);
const keyCmp = (a: string, b: string): number => { const x = /^(.*?)(\d+)$/.exec(a), y = /^(.*?)(\d+)$/.exec(b); return x && y ? cmp(x[1] as string, y[1] as string) || Number(x[2]) - Number(y[2]) : cmp(a, b); };
const pathsOf = (v: unknown): string[] | null => { try { const p = typeof v === 'string' ? JSON.parse(v) : null; return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : null; } catch { return null; } };

export interface TicketFiles {
  /** commits linked to the ticket (at most TICKET_EDGES edges are read) */
  commits: number;
  /** commits among them that carry a file list */
  recorded: number;
  paths: number;
  top: Array<{ path: string; commits: number }>;
}
/** The files changed by the commits that reference a ticket id: distinct paths, and the paths most often touched (ties by path), at most `top` of them. */
export function ticketFiles(db: Db, id: string, top = 5): TicketFiles {
  const ids = [...new Set(edgesAt(db, 'to', id, ['references'], TICKET_EDGES).map((e) => e.from).filter((f) => COMMIT_ID.test(f)))];
  const per = new Map<string, number>();
  let recorded = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    for (const r of db.all(`SELECT json_extract(json,'$.paths') AS p FROM ${tableOf('commit_ref')} WHERE id IN (${part.map(() => '?').join(',')})`, ...part) as Array<{ p: unknown }>) {
      const p = pathsOf(r.p);
      if (p === null) continue;
      recorded++;
      for (const x of new Set(p)) per.set(x, (per.get(x) ?? 0) + 1);
    }
  }
  const ranked = [...per.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
  return { commits: ids.length, recorded, paths: per.size, top: ranked.slice(0, top).map(([path, commits]) => ({ path, commits })) };
}

export interface FileTicket { id: string; key: string; commits: number; newest: string; confidence: Confidence | null; authors: Array<{ author: string; commits: number }> }
export interface FileTickets {
  path: string;
  /** commits whose file list holds the path (at most SCAN, newest first) */
  commits: number;
  tickets: FileTicket[];
  /** tickets before the cap */
  total: number;
  truncated: boolean;
}
/** The tickets whose commits changed exactly this path: most commits first, then key. The ticket of a commit is its `work_items` list, else its `references` edges. */
export function fileTickets(db: Db, file: string, opts: { limit?: number } = {}): FileTickets {
  const limit = clamp(opts.limit, 20, HARD.limit, 'limit');
  const rows = db.all(`SELECT id, date, author, json_extract(json,'$.work_items') AS wi FROM ${tableOf('commit_ref')} c WHERE EXISTS (SELECT 1 FROM json_each(c.json,'$.paths') j WHERE j.value = ?) ORDER BY date DESC, id LIMIT ?`, file, SCAN + 1) as Array<{ id: string; date: unknown; author: unknown; wi: unknown }>;
  const scanned = rows.slice(0, SCAN), by = new Map<string, FileTicket & { who: Map<string, number> }>();
  for (const r of scanned) {
    const edges = edgesAt(db, 'from', r.id, ['references'], 50).filter((e) => !e.to.includes('@') && !e.to.includes('#')), conf = new Map(edges.map((e) => [e.to, e.confidence] as const));
    let listed: string[] = [];
    try { const w = typeof r.wi === 'string' ? JSON.parse(r.wi) : null; if (Array.isArray(w)) listed = w.filter((x): x is string => typeof x === 'string'); } catch { /* a damaged list reads as none */ }
    for (const t of new Set(listed.length ? listed : edges.map((e) => e.to))) {
      let a = by.get(t);
      if (!a) { a = { id: t, key: keyOf(t), commits: 0, newest: '', confidence: null, authors: [], who: new Map() }; by.set(t, a); }
      a.commits++;
      const d = String(r.date ?? '');
      if (d > a.newest) a.newest = d;
      const c = conf.get(t);
      if (c) a.confidence = a.confidence === null ? c : weakest(a.confidence, c);
      const w = typeof r.author === 'string' ? r.author : '';
      if (w) a.who.set(w, (a.who.get(w) ?? 0) + 1);
    }
  }
  const all = [...by.values()].sort((a, b) => b.commits - a.commits || keyCmp(a.key, b.key));
  const tickets = all.slice(0, limit).map(({ who, ...t }) => ({ ...t, authors: [...who.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).slice(0, 5).map(([author, commits]) => ({ author, commits })) }));
  return { path: file, commits: scanned.length, tickets, total: all.length, truncated: rows.length > SCAN || all.length > limit };
}
