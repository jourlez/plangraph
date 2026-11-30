// The one-shot form of the history builder for tests: the command streams snapshots through fileHistoryBuilder, tests hand it a list.
import { fileHistoryBuilder, PAIR_BUDGET } from '../../lib/ingest/history.ts';
import type { FileHistory, HistoryOpts, Snapshot } from '../../lib/ingest/history.ts';

/** Revisions of every criterion of one spec file, from its snapshots (oldest first). Deterministic: the same snapshots give the same bytes. */
export function buildFileHistory(spec: string, snaps: readonly Snapshot[], opts: HistoryOpts = {}, pairBudget: number = PAIR_BUDGET): FileHistory {
  const b = fileHistoryBuilder(spec, opts, pairBudget);
  for (const s of snaps) b.add(s);
  return b.done();
}
