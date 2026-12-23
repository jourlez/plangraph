// What a source run remembers between runs, kept by the caller in the git-ignored cache (never committed): the watermarks of the adapters that read only what is new
// (Jira `updated`, Azure DevOps pull requests, the refs of a clone) and the identity state (lib/sources/identity-store.ts). Both are derived: deleting the file costs a full read, nothing else.
// A watermark store hands the adapters `get` and `set` (lib/sources/git/watermark.ts) and tells the caller which keys were read, so a run can say whether it was a delta read.
import type { Watermarks } from './git/index.ts';
import { MARK_MAX } from './git/watermark.ts';

export interface WatermarkStore extends Watermarks {
  /** The stored value, or undefined (also when the run ignores watermarks). */
  peek(key: string): string | undefined;
  /** True when `get` answered this key with a stored value during this run. */
  hit(key: string): boolean;
  /** The file content to keep (sorted keys), or null when nothing changed. */
  changed(): { v: 1; marks: Record<string, string> } | null;
}

const KEY = /^[^\x00-\x1f\x7f]{1,400}$/;

/** `raw` is the parsed cache file (anything: a file that is not ours reads as empty). With `full` every read answers undefined, so the adapters read everything, and the new marks still replace the old ones. */
export function watermarkStore(raw: unknown, { full }: { full: boolean }): WatermarkStore {
  const marks = new Map<string, string>(), hits = new Set<string>();
  const m = raw !== null && typeof raw === 'object' ? (raw as { v?: unknown; marks?: unknown }).marks : undefined;
  if ((raw as { v?: unknown } | null)?.v === 1 && m !== null && typeof m === 'object') for (const [k, v] of Object.entries(m)) if (KEY.test(k) && typeof v === 'string' && v.length > 0 && v.length <= MARK_MAX) marks.set(k, v);
  let dirty = false;
  const read = (key: string): string | undefined => (full ? undefined : marks.get(key));
  return {
    get(key) { const v = read(key); if (v !== undefined) hits.add(key); return v; },
    set(key, value) { if (!KEY.test(key)) throw new RangeError('watermark key is not plain'); // the same rule as on load: a value too long to be loaded is not kept (the caller reports it), and an older one must not stand in for it
      if (value.length > MARK_MAX) { if (marks.delete(key)) dirty = true; return; }
      if (marks.get(key) !== value) { marks.set(key, value); dirty = true; } },
    peek: read,
    hit: (key) => hits.has(key),
    changed: () => (dirty ? { v: 1, marks: Object.fromEntries([...marks].sort(([a], [b]) => (a < b ? -1 : 1))) } : null),
  };
}
