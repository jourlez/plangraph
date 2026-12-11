// modules.jsonl: the product modules of the project, one row each, reviewable and owner-editable. A derivation never overwrites what the owner changed:
// a row carries `derived`, the fingerprint of the row as it was derived, and a row whose content no longer matches it is the owner's.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { writeAtomicSafe } from '../fsafe.ts';
import { parseJsonl, presentDataFile, readDataCapped } from '../jsonl.ts';
import { canonFile } from '../store.ts';
import type { ProductModule } from './derive.ts';

const FILE = 'modules.jsonl';
const ORDER = ['id', 'name', 'source', 'conf', 'paths', 'owners', 'repo', 'epics', 'tickets', 'stale', 'derived'];
const SPEC = { file: FILE, order: ORDER, sets: ['owners'], defaults: {}, id: (r: Record<string, unknown>) => String(r.id), sort: (r: Record<string, unknown>) => String(r.id) };
const CONTENT = ['id', 'name', 'paths', 'source', 'conf', 'owners', 'repo', 'epics', 'tickets'] as const;
const strs = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** The fingerprint of a row's content (not of `derived` or `stale`). */
export const fingerprint = (m: ProductModule): string => createHash('sha256').update(JSON.stringify(CONTENT.map((k) => m[k] ?? null))).digest('hex').slice(0, 16);

function problem(r: Record<string, unknown>): string | null {
  if (typeof r.id !== 'string' || !/^mod:[a-z0-9-]{1,60}$/.test(r.id)) return '"id" is not a module id (mod:<slug>)';
  if (typeof r.name !== 'string' || r.name.length > 200) return '"name" is not a short text';
  if (!strs(r.paths) || r.paths.length > 100) return '"paths" is not a list of paths';
  if (!['manifest', 'codeowners', 'directory', 'cochange', 'owner'].includes(r.source as string)) return '"source" is not a module source';
  if (!['high', 'medium', 'low'].includes(r.conf as string)) return '"conf" is not high, medium or low';
  if (!strs(r.owners)) return '"owners" is not a list of person ids';
  for (const k of ['epics', 'tickets']) if (r[k] !== undefined && !strs(r[k])) return `"${k}" is not a list of ids`;
  return null;
}

/** The rows of `<dir>/modules.jsonl` (none when the file is absent). A bad row is refused with its line number. */
export function readModules(dir: string): ProductModule[] {
  const f = path.join(dir, FILE);
  if (!presentDataFile(f)) return [];
  return parseJsonl(readDataCapped(f, 8 * 1024 * 1024), FILE, { validate: problem }) as unknown as ProductModule[];
}

/** Atomic write in canonical order (sorted by id, fixed key order). */
export function writeModules(dir: string, rows: readonly ProductModule[]): void {
  writeAtomicSafe(path.join(dir, FILE), canonFile(rows as unknown as Array<Record<string, unknown>>, SPEC as never), { root: dir });
}

/** The existing rows laid over a fresh derivation. An edited row (`source: 'owner'`, no fingerprint, or content that no longer matches it) is kept as the
 *  owner's; an unedited derived row is replaced by the new derivation of its id, or kept with `stale: true` when the id is gone; new ids are added. */
export function mergeModules(existing: readonly ProductModule[], derived: readonly ProductModule[]): ProductModule[] {
  const fresh = new Map(derived.map((d) => [d.id, d]));
  const out = new Map<string, ProductModule>();
  for (const e of existing) {
    const edited = e.source === 'owner' || e.derived === undefined || e.derived !== fingerprint(e);
    if (edited) { const { derived: _d, stale: _s, ...rest } = e; out.set(e.id, { ...rest, source: 'owner' }); continue; }
    const d = fresh.get(e.id);
    if (d) out.set(e.id, { ...d, derived: fingerprint(d) });
    else out.set(e.id, { ...e, stale: true });
  }
  for (const d of derived) if (!out.has(d.id)) out.set(d.id, { ...d, derived: fingerprint(d) });
  return [...out.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}
