// Today's scope snapshot (runs/scope/, committed): the plan's tasks with the effective status of the plan and the tracker (the fetch cache and the history tier). Written after a Jira
// fetch (`ingest fetch`) and after `ingest source jira`, so the burn-up fills from the day either one is first run. It never fails the command that calls it.
import fs from 'node:fs';
import path from 'node:path';
import { isoDay } from '../../lib/clock.ts';
import { effectiveStatus } from '../../lib/done.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { sysOk } from '../../lib/graph/files.ts';
import { readScope, snapshotRow, upsertScope, writeScope } from '../../lib/scope.ts';
import { planTierStatuses, trackerStatuses } from './done-source.ts';
import type { Ctx } from '../context.ts';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Writes (or replaces) today's snapshot row. Only for a configured Jira (`jira.tenant` or `sources.jira`) that the tracker tier knows something about (a cache file or Jira work items in the history tier). Returns whether a row was written. */
export function writeScopeSnapshot(ctx: Ctx): boolean {
  try {
    const cfg = ctx.config() as { jira?: unknown; sources?: unknown }, jiraCfg = cfg.jira;
    const tenant = isObj(jiraCfg) && typeof jiraCfg.tenant === 'string' && sysOk(`jira:${jiraCfg.tenant}`) ? jiraCfg.tenant : '';
    if (tenant === '' && !(isObj(cfg.sources) && isObj(cfg.sources.jira))) return false; // no Jira configured, under `jira.tenant` or `sources.jira`
    const fresh = { ...ctx } as Ctx; // a new key for the per-context memos: an ingest in this very command changed the history tier they hold
    const closed = closedStatuses(ctx.config()), tracker = trackerStatuses(fresh), plan = planTierStatuses(ctx);
    if (tracker.size === 0 && !fs.existsSync(path.join(ctx.dir, 'cache', 'jira.jsonl'))) return false; // the tracker tier holds nothing for this plan: no fetch cache and no linked Jira work item
    const tasks = (ctx.db().all('SELECT "key", sp, impl_status FROM ticket') as Array<{ key: string; sp: unknown; impl_status: unknown }>)
      .filter((t) => !(t.key.startsWith('sp:') && !t.key.includes('/')))
      .map((t) => ({ sp: t.sp, done: closed.has(effectiveStatus(plan.get(t.key), tracker.get(t.key)).status) || (t.key.startsWith('sp:') && t.impl_status === 'done') }));
    const rows = upsertScope(readScope(ctx.dir), snapshotRow(isoDay(ctx.now()), tenant === '' ? 'jira' : `jira:${tenant}`, tasks));
    // the target is a directory of month folders (writeScope confines and writes it in one transaction): it may exist, it must not be a symlink or a file
    try { const st = fs.lstatSync(path.join(ctx.dir, 'runs', 'scope')); if (!st.isDirectory()) return false; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
    writeScope(ctx.dir, ctx.root, rows);
    return true;
  } catch { return false; /* a snapshot that cannot be written leaves the history as it was */ }
}
