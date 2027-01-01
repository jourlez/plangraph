// Links documents to the repositories and resources they name: `doc -> repo | resource` `mentions` edges, always `inferred`. Run after the sources of an
// ingest, over every stored document that can carry a watch-out (lib/history/warnings.ts), so a repository or resource loaded later is linked too.
import { readHistory } from '../history/index.ts';
import type { HistoryCtx, Row } from '../history/index.ts';
import { HISTORY_VERSION } from '../history/kinds.ts';
import { mentionMatcher } from '../history/mentions.ts';
import type { Named } from '../history/mentions.ts';
import { isWatchDoc } from '../history/warnings.ts';
import type { HistoryRowDraft, HistorySink, PutResult } from './port.ts';

const LANE = { system: 'mentions' };
const live = (rows: readonly Row[]): Row[] => rows.filter((r) => typeof r.gone !== 'string');

/** Writes the `mentions` edges of the graph as it is now; edges whose document no longer names the target are marked gone. */
export async function linkMentions(ctx: HistoryCtx, sink: HistorySink, seen: string): Promise<PutResult & { gone: number }> {
  const docs = live(readHistory(ctx, 'doc')).filter((d) => typeof d.text === 'string' && isWatchDoc(d));
  const named = (kind: string): Named[] => live(readHistory(ctx, kind)).map((r) => ({ id: String(r.id), name: String(r.name), ...(typeof r.type === 'string' ? { type: r.type } : {}) }));
  const match = docs.length ? mentionMatcher(named('repo'), named('resource')) : () => new Set<string>();
  const edges: HistoryRowDraft[] = [];
  for (const d of docs) {
    const id = String(d.id), own = String(d.repo);
    for (const to of [...match(String(d.text))].sort()) {
      if (to === own) continue; // a document of a repository is already its document
      edges.push({ v: HISTORY_VERSION, kind: 'edge', id: `mentions|${id}|${to}`, src: LANE, type: 'mentions', from: id, to, evidence: [{ kind: 'doc_text', ref: String(d.path), weight: 1 }], confidence: 'inferred', confidence_history: [] });
    }
  }
  const put = edges.length ? await sink.put('edge', edges.sort((a, b) => (a.id < b.id ? -1 : 1)), { seen, source: LANE.system, unit: LANE.system, complete: false }) : { added: 0, changed: 0, same: 0 };
  const keep = new Set(edges.map((e) => e.id)), missing = (await sink.existingIds('edge', 'mentions|', LANE)).filter((i) => !keep.has(i));
  return { ...put, gone: missing.length ? await sink.markGone('edge', missing, seen) : 0 };
}
