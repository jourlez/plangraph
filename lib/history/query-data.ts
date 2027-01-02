// What uses a database object (docs/QUERY.md): the database objects and the repositories that write, read, call, reference or map it, with exact totals, and the repositories that
// reach it through procedures, views or functions that use it. Read-only, over the `data_object` rows and the `uses` edges that point at them.
import { HARD, parseRow, tableOf } from './query-core.ts';
import type { Db } from './query-core.ts';

/** The ways of using, strongest first: a user is listed under the first one it has. */
const ACCESSES = ['sql_write', 'sql_exec', 'sql_trigger', 'sql_foreign_key', 'sql_read', 'ef_mapping', 'name_literal'] as const;
export type AccessKind = (typeof ACCESSES)[number];
/** Through these a change behind an object reaches its own users: a foreign key or a trigger does not make the table's users the other table's. */
const CARRIES: ReadonlySet<string> = new Set(['sql_write', 'sql_exec', 'sql_read']);
const MAX_MODULES = 10000;

export interface DataUser { id: string; name: string; kind: string; accesses: AccessKind[]; files: string[] }
export interface DataUsage {
  id: string; name: string; kind: string; database: string; gone: string | null;
  /** database objects that use it directly */ objects: DataUser[];
  /** repositories whose code names it */ repositories: DataUser[];
  /** repositories that do not name it but use an object that (directly or through others) uses it, with those objects */
  through: Array<{ id: string; name: string; objects: string[] }>;
  /** direct users (objects and repositories) per way of using; a user with two ways counts in both */
  counts: Record<AccessKind, number>;
  /** true when the walk through objects was stopped at its limit */ truncated: boolean;
}

interface Info { id: string; name: string; kind: string; database: string; gone: string | null }
const infoOf = (db: Db, id: string): Info | null => {
  const r = db.get(`SELECT json, gone FROM ${tableOf('data_object')} WHERE id = ?`, id) as { json: unknown; gone: unknown } | undefined;
  if (!r) return null;
  const row = parseRow(r.json, 'data_object');
  return { id, name: String(row.full_name), kind: String(row.object_kind), database: String(row.database), gone: typeof r.gone === 'string' ? r.gone : null };
};
const repoName = (db: Db, id: string): string => {
  const r = db.get(`SELECT "name" AS n FROM ${tableOf('repo')} WHERE id = ?`, id) as { n?: unknown } | undefined;
  return typeof r?.n === 'string' ? r.n : id.slice(id.lastIndexOf('/') + 1);
};

/**
 * The object ids a text stands for: an id, `schema.name` or a name, brackets and case aside. Rows marked gone are left out, except for a whole id.
 */
export function dataTargets(db: Db, text: string): string[] {
  if (infoOf(db, text)) return [text];
  const plain = text.replace(/[[\]]/g, '').trim();
  if (!plain || plain.length > 300) return [];
  const rows = (column: 'full_name' | 'name'): string[] => (db.all(`SELECT id FROM ${tableOf('data_object')} WHERE "${column}" = ? COLLATE NOCASE AND gone IS NULL ORDER BY id LIMIT ?`, plain, HARD.fanout) as Array<{ id: string }>).map((r) => r.id);
  return plain.includes('.') ? rows('full_name') : rows('name');
}

/** The live `uses` edges that point at `id`: who, and how. */
function usersOf(db: Db, id: string): Array<{ from: string; accesses: AccessKind[]; files: string[] }> {
  const rows = db.all(`SELECT json FROM ${tableOf('edge')} WHERE "to" = ? AND type = 'uses' AND gone IS NULL ORDER BY id`, id) as Array<{ json: unknown }>;
  return rows.map((r) => {
    const e = parseRow(r.json, 'edge'), ev = (e.evidence ?? []) as Array<{ kind: string; ref?: string }>;
    return { from: String(e.from), accesses: ACCESSES.filter((a) => ev.some((x) => x.kind === a)), files: [...new Set(ev.map((x) => x.ref ?? '').filter(Boolean))] };
  });
}

const rank = (u: DataUser): number => (u.accesses.length ? ACCESSES.indexOf(u.accesses[0] as AccessKind) : ACCESSES.length);
const order = (a: DataUser, b: DataUser): number => rank(a) - rank(b) || (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1);

export function dataUsage(db: Db, id: string): DataUsage | null {
  const root = infoOf(db, id);
  if (!root) return null;
  const objects: DataUser[] = [], repositories: DataUser[] = [];
  const counts = Object.fromEntries(ACCESSES.map((a) => [a, 0])) as Record<AccessKind, number>;
  const queue: Array<{ id: string; name: string }> = [], seen = new Set<string>([id]);
  for (const u of usersOf(db, id)) {
    const info = infoOf(db, u.from);
    const user: DataUser = { id: u.from, name: info?.name ?? repoName(db, u.from), kind: info?.kind ?? 'repository', accesses: u.accesses, files: u.files };
    (info ? objects : repositories).push(user);
    for (const a of u.accesses) counts[a]++;
    if (info) { seen.add(u.from); if (u.accesses.some((a) => CARRIES.has(a))) queue.push({ id: u.from, name: info.name }); }
  }
  // the repositories behind the objects that use it, breadth first
  const direct = new Set(repositories.map((r) => r.id)), through = new Map<string, Set<string>>();
  let truncated = false;
  for (let i = 0; i < queue.length; i++) {
    const via = queue[i] as { id: string; name: string };
    for (const u of usersOf(db, via.id)) {
      const info = infoOf(db, u.from);
      if (!info) { if (!direct.has(u.from)) (through.get(u.from) ?? through.set(u.from, new Set()).get(u.from) as Set<string>).add(via.name); continue; }
      if (seen.has(u.from) || !u.accesses.some((a) => CARRIES.has(a))) continue;
      if (queue.length >= MAX_MODULES) { truncated = true; continue; }
      seen.add(u.from); queue.push({ id: u.from, name: info.name });
    }
  }
  return {
    id, name: root.name, kind: root.kind, database: root.database, gone: root.gone, counts, truncated,
    objects: objects.sort(order), repositories: repositories.sort(order),
    through: [...through].map(([repo, names]) => ({ id: repo, name: repoName(db, repo), objects: [...names].sort() })).sort((a, b) => (a.name < b.name ? -1 : 1)),
  };
}
