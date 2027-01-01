// plangraph maintain scrub: removes the secrets the graph already holds. Without --write it only says what it found, by rule and row, never a value:
// that list is also what a person has to rotate, because removing a value here does not undo that it is readable at its source.
import fs from 'node:fs';
import path from 'node:path';
import { INDEX_FILE } from '../db.ts';
import { scrubGraph } from '../../lib/secrets/scrub.ts';
import type { Keep, ScrubHit } from '../../lib/secrets/scrub.ts';
import { DEFAULT_CAPS } from '../../lib/sources/ado/index.ts';
import { markCuts } from '../../lib/sources/ado/cuts.ts';
import { parseSourcesConfig } from '../../lib/sources/config.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { needBrain, nextList } from './shared.ts';
import { rebuild, takeRunLock } from './ingest-source.ts';
import type { Args, Ctx } from '../context.ts';
import type { CommandMap } from '../registry.ts';

// with the summary and the two "more" lines, below the 40 lines a command prints without -v (src/cli.ts OUTPUT_LIMIT)
const SHOWN = 30, SHOWN_PLAN = 5;
const line = (h: ScrubHit): string => `${h.rule}: ${h.kind} ${h.id}`;

async function scrub(ctx: Ctx, args: Args<{ write?: boolean; verbose?: boolean }>): Promise<number> {
  needBrain(ctx);
  const write = args.values.write === true;
  using _run = write ? await takeRunLock(ctx, true) : undefined; // a source run writes the same shards
  // before the first write, so that a run that stops halfway leaves no index that still holds the text; a new file, not an update in place: freed pages of the old one would still hold it
  const dropIndex = (): void => { for (const f of fs.readdirSync(ctx.dir)) if (f.startsWith(INDEX_FILE)) fs.rmSync(path.join(ctx.dir, f), { force: true }); };
  const caps = { ...DEFAULT_CAPS, ...parseSourcesConfig(ctx.config()).sources.ado?.caps };
  const keep: Keep = (kind, row) => (kind === 'pull_request' ? markCuts(row, caps) : undefined);
  const r = scrubGraph(ctx.dir, { write, beforeWrite: dropIndex, keep });
  const unique = (hits: readonly ScrubHit[]): string[] => [...new Set(hits.map(line))].sort();
  const found = unique(r.hits), plan = unique(r.plan), [limit, planLimit] = args.values.verbose ? [Infinity, Infinity] : [SHOWN, SHOWN_PLAN];
  const counts: Record<string, number> = {};
  for (const h of r.hits) counts[h.rule] = (counts[h.rule] ?? 0) + 1;
  let unbuilt = ''; // the removal is done by now: a build that fails is said, and does not take the answer with it
  if (write && r.hits.length > 0) {
    ctx.release?.();
    fs.mkdirSync(path.join(ctx.dir, '.txn'), { recursive: true });
    try { await rebuild(ctx); } catch (e) { unbuilt = oneLine(e instanceof Error ? e.message : String(e), 200); }
  }
  // the summary first: a long list is cut at its end
  ctx.io.out(r.hits.length === 0 ? 'scrub: no secret in the history tier or the caches' : write ? `scrub: ${r.hits.length} secret(s) removed from ${r.files} file(s); ${unbuilt === '' ? 'index rebuilt' : `the index was not rebuilt (${unbuilt}): fix that and run plangraph maintain build`}. Rotate the real ones: they are still readable at their source` : `scrub: ${r.hits.length} secret(s) in ${r.files} file(s); nothing written (--write removes them)`);
  for (const l of found.slice(0, limit)) ctx.io.out(oneLine(l, 300));
  if (found.length > limit) ctx.io.out(`... ${found.length - limit} more (-v prints all)`);
  for (const l of plan.slice(0, planLimit)) ctx.io.out(oneLine(`in the plan text, not changed: ${l}`, 300));
  if (plan.length > planLimit) ctx.io.out(`... ${plan.length - planLimit} more in the plan text (-v prints all)`);
  ctx.io.data?.({ written: write, found: r.hits.length, files: r.files, rules: counts, plan: r.plan.length }, { next: nextList(!write && r.hits.length ? ['plangraph maintain scrub --write'] : []) });
  return unbuilt === '' ? 0 : 1;
}

export const commands: CommandMap = {
  'maintain scrub': {
    run: scrub as never, positionals: [0, 0], writes: 'text', guard: 'soft', options: { write: { type: 'boolean' } },
    summary: '[--write]: find the secrets the history tier and the caches hold and, with --write, replace them; prints rule and row, never a value',
  },
};
