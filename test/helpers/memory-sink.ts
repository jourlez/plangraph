// An in-memory HistorySink for adapter tests: it keeps the latest draft per kind and id, counts adds, changes and same, and records gone ids.
import type { HistoryRowDraft, HistorySink, PutResult } from '../../lib/sources/port.ts';

export interface MemorySink extends HistorySink {
  rows(kind: string): HistoryRowDraft[];
  kinds(): string[];
  gone(kind: string): string[];
  batches: Array<{ kind: string; count: number; complete: boolean; unit: string }>;
}

export function memorySink(): MemorySink {
  const store = new Map<string, Map<string, HistoryRowDraft>>();
  const goneIds = new Map<string, Set<string>>();
  const batches: MemorySink['batches'] = [];
  return {
    batches,
    async put(kind, rows, opts): Promise<PutResult> {
      const m = store.get(kind) ?? new Map<string, HistoryRowDraft>();
      store.set(kind, m);
      const r: PutResult = { added: 0, changed: 0, same: 0 };
      for (const row of rows) {
        const before = m.get(row.id);
        if (!before) r.added++; else if (JSON.stringify(before) === JSON.stringify(row)) r.same++; else r.changed++;
        m.set(row.id, row);
      }
      batches.push({ kind, count: rows.length, complete: opts.complete, unit: opts.unit });
      return r;
    },
    async markGone(kind, ids): Promise<number> { const s = goneIds.get(kind) ?? new Set<string>(); goneIds.set(kind, s); for (const i of ids) s.add(i); return ids.length; },
    async existingIds(kind, prefix, lane): Promise<string[]> { return [...(store.get(kind)?.values() ?? [])].filter((r) => r.id.startsWith(prefix) && (!lane || (r.src.system === lane.system && (lane.native_id === undefined || r.src.native_id === lane.native_id)))).map((r) => r.id).sort(); },
    async stored(kind, ids) { const m = store.get(kind); return new Map(ids.flatMap((id) => { const r = m?.get(id); return r ? [[id, r] as const] : []; })); },
    rows: (kind) => [...(store.get(kind)?.values() ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    kinds: () => [...store.keys()].sort(),
    gone: (kind) => [...(goneIds.get(kind) ?? [])].sort(),
  };
}
