// Where "done" comes from: the index status (derived at build time, format 6: the owner's reopening and done marker, else the tracker's own word), then the newest tracker observation of the Jira issue the ticket is linked to
// (cache/*.jsonl and the history tier). The rule itself is lib/done.ts; this file only gathers its two inputs. Tracker text is untrusted: it is compared and counted, never printed.
import fs from 'node:fs';
import path from 'node:path';
import { effectiveStatus } from '../../lib/done.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { newestObs } from './tracker-obs.ts';
import { reopenStands, reopenedMap, trackerStatusesOf } from '../../lib/status-derive.ts';
import type { EffectiveStatus } from '../../lib/done.ts';
import type { Model } from '../../lib/model.ts';
import { openStore } from '../../lib/planstore.ts';
import type { Ctx } from '../context.ts';

type Row = Record<string, unknown>;
const memo = new WeakMap<Ctx, { tracker: Map<string, string>; all: Map<string, EffectiveStatus> }>();

/** plan ticket key -> status of the newest observation of its Jira xref (xref rows type 'ticket', sys jira*): the cache and the history tier of `ingest source jira`. Empty when neither holds one;
 *  `maxCacheBytes` skips the tracker tier (empty map) when a cache file is bigger, for the hooks that must stay fast. */
export function trackerStatuses(ctx: Ctx, opts: { maxCacheBytes?: number; db?: { all(sql: string, ...a: unknown[]): unknown[] }; updated?: Map<string, string> } = {}): Map<string, string> {
  const out = new Map<string, string>();
  const cache = path.join(ctx.dir, 'cache');
  let files: string[] = []; try { files = fs.readdirSync(cache).filter((f) => f.endsWith('.jsonl')); } catch { /* no cache directory: the history tier can still answer */ }
  if (opts.maxCacheBytes !== undefined) for (const f of files) { try { if (fs.statSync(path.join(cache, f)).size > opts.maxCacheBytes) return out; } catch { /* a vanished file: no tier */ } }
  const observed = newestObs(ctx);
  if (!observed.size) return out;
  const xrefs = (opts.db ?? ctx.db()).all('SELECT "type", "id", sys, xid FROM xref ORDER BY "id", sys, xid') as Row[];
  return trackerStatusesOf(observed, xrefs, opts.updated);
}

/** key -> the plan's own jira_status (the snapshot tier alone): what `check --drift` compares with the tracker, so a tracker Done never silences DRIFT_DONE. */
export function planTierStatuses(ctx: Ctx): Map<string, string> {
  return new Map((ctx.db().all('SELECT "key", jira_status FROM ticket') as Row[]).map((r) => [String(r.key), typeof r.jira_status === 'string' ? r.jira_status : '']));
}

/** key -> EffectiveStatus for every plan ticket. */
export function effectiveStatuses(ctx: Ctx): Map<string, EffectiveStatus> {
  const hit = memo.get(ctx);
  if (hit) return hit.all;
  const tracker = trackerStatuses(ctx), all = new Map<string, EffectiveStatus>();
  for (const [key, plan] of planTierStatuses(ctx)) { const tr = tracker.get(key); all.set(key, plan !== '' && tr === plan ? { status: plan, tier: 'tracker' } : effectiveStatus(plan, tr)); } // format 6: the index status is derived, so a status that is the tracker's own is the tracker's; only a done marker or a reopening is the plan's word
  memo.set(ctx, { tracker, all });
  return all;
}

/** { done, fromPlan, fromTracker } over tasks (not epics: keys without a `/` under `sp:`), `done` by closedStatuses(config) or impl_status done. */
export function doneCounts(ctx: Ctx, model: Model): { tasks: number; done: number; fromPlan: number; fromTracker: number } {
  const closed = closedStatuses(model.config), eff = effectiveStatuses(ctx);
  const c = { tasks: 0, done: 0, fromPlan: 0, fromTracker: 0 };
  for (const [key, t] of model.tickets) {
    if (key.startsWith('sp:') && !key.includes('/')) continue;
    c.tasks++;
    const e = eff.get(key) ?? { status: '', tier: 'none' as const };
    if (closed.has(e.status)) { c.done++; if (e.tier === 'plan') c.fromPlan++; else if (e.tier === 'tracker') c.fromTracker++; } else if (key.startsWith('sp:') && t.impl_status === 'done') c.done++;
  }
  return c;
}

/** task key -> when it was last reopened, for the tasks whose newest proof is a reopening (a later reopen_undone cancels it). A graph written before proof records
 *  has only the ticket's `reopened` text (`reason (YYYY-MM-DD)`): its date, as the end of that day, stands in for the proof; an unreadable date counts as later than any tracker change. */
export function reopenedAt(ctx: Ctx): Map<string, string> {
  const store = openStore(ctx);
  return reopenedMap(store, new Map((store.readKind('ticket', { defaults: false }) as Array<Record<string, unknown>>).map((t) => [String(t.key), t.reopened])));
}
export { reopenStands };
