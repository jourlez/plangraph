// 2.7.1: what `ingest trace` and `check` say about the coverage label setting, and the hint when many criteria are named in plan text but not linked.
// A graph without `requirements.coverage_labels` reads only the bold forms of the default labels (`**Covers:**`), so a project whose plans write
// `Spec CA1.` or `Covers: CA1` covers far less, and nothing else says so. Pure: no I/O.
import { DEFAULT_COVERAGE_LABELS, coverageLabels } from '../integrations/superpowers.ts';

/** The hint shows when at least this many criteria are orphans and they are more than 1 in 10 of the criteria. */
const ORPHAN_HINT_MIN = 20;
const ORPHAN_HINT_SHARE = 0.1;

/** `coverage labels: <list>` for a configured list, `coverage labels: default (...)` when the key is absent. `raw` is the config value. */
export function coverageLabelsLine(raw: unknown): string {
  if (raw === undefined) return `coverage labels: default (bold form only: Spec coverage, ${DEFAULT_COVERAGE_LABELS.join(', ')})`;
  const { labels } = coverageLabels(raw);
  return `coverage labels: ${labels.length ? labels.join(', ') : 'none (the list is empty)'}`;
}

/** The hint line, or null under the threshold. `orphans`: criteria named in plan text (or, for `check`, with no task) and not linked; `total`: the criteria. */
export function orphanHint(orphans: number, total: number, raw: unknown, what: string): string | null {
  if (orphans < ORPHAN_HINT_MIN || orphans <= total * ORPHAN_HINT_SHARE) return null;
  const set = raw !== undefined;
  return `hint: ${orphans} of ${total} criteria ${what}: ${set ? 'check that requirements.coverage_labels lists every label the plans write (Spec, Covers, ...)' : 'the plans may write labels the default does not read as plain lines (it reads only the bold forms); set requirements.coverage_labels in .plangraph/config.json, for example ["Spec", "Covers"]'}`;
}
