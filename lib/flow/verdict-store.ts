// Reads the verdict nodes of a plan directory (nodes/evidence/, kind `verdict`) and folds them. Read-only; a damaged node file is left out
// (plangraph check reports it). The writer is src/commands/verdict-io.ts; the pure rules are lib/flow/verdict.ts.
import { readNodes } from '../store2/nodes.ts';
import { foldAll, verdictRows } from './verdict.ts';
import type { Folded, VerdictRow } from './verdict.ts';

export const VERDICT_KIND = 'evidence';

export function readVerdicts(dir: string): VerdictRow[] {
  return verdictRows(readNodes(dir, VERDICT_KIND).nodes);
}
/** criterion id -> the label shown in rtm.md and flow status; a criterion with no verdict has no entry (not reviewed). */
export function verdictLabels(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, f] of foldAll(readVerdicts(dir)) as Map<string, Folded>) out.set(id, f.label);
  return out;
}
