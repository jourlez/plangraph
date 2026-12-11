// The knowledge layer: output another tool saved (Slack, Drive, an Atlassian server) is filed by `ingest saved --sys generic --source LABEL`, which stamps every
// row with where it came from (`source`) and when (`fetched_at`, the injected clock). This file reads those stamps back and says how fresh they are. Pure
// except `readKnowledgeRows`, which reads one capped cache file and never follows a link.
import path from 'node:path';
import { parseJsonl, presentDataFile, readDataCapped } from './jsonl.ts';
import { obsProblem } from './graph/obs.ts';

export const SOURCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export interface KnowledgeFreshness { sources: number; newest: string | null; stale: number }
const DAY = 86_400_000, ISO = /^\d{4}-\d{2}-\d{2}$/;

/** How many stamped rows there are, the newest `fetched_at`, and how many are older than `staleDays` days at `today`. A row without both stamps is not knowledge. */
export function knowledgeFreshness(rows: ReadonlyArray<{ fields: Readonly<Record<string, unknown>> }>, today: string, staleDays = 14): KnowledgeFreshness {
  let sources = 0, stale = 0, newest: string | null = null;
  for (const r of rows) {
    const at = r.fields.fetched_at;
    if (typeof r.fields.source !== 'string' || typeof at !== 'string' || !ISO.test(at)) continue;
    sources++;
    if (newest === null || at > newest) newest = at;
    if ((Date.parse(today) - Date.parse(at)) / DAY > staleDays) stale++;
  }
  return { sources, newest, stale };
}

/** The stamped rows of cache/generic.jsonl (none when the file is absent or damaged). */
export function readKnowledgeRows(dir: string): Array<{ fields: Record<string, unknown> }> {
  const f = path.join(dir, 'cache', 'generic.jsonl');
  try {
    if (!presentDataFile(f)) return [];
    return parseJsonl(readDataCapped(f, 64 * 1024 * 1024), 'generic.jsonl', { validate: obsProblem }).map((r) => ({ fields: r.fields as Record<string, unknown> }));
  } catch { return []; }
}
