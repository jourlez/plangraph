// What the history adds to an answer besides its rows: the watch-outs of the repositories and resources a ticket or an impact touches (shown by `ticket`,
// `flow brief` and `impact`), and what an answer about a setting must say it did not look at.
import { oneLine } from '../../lib/sanitize.ts';
import { slugOf } from '../../lib/graph/repo.ts';
import { fenceBlock } from './shared.ts';
import type { Ctx } from '../context.ts';
import type { Db } from '../../lib/history/query-core.ts';

export interface WatchoutSection { lines: string[]; data: { total: number; items: Array<{ doc: string; heading: string; text: string }> } }

/** The history repositories that the `touches` links of these plan tasks mean (a plan repository id is the slug of the name). */
function touched(db: Db, tasks: readonly string[], table: string): string[] {
  const slugs = new Set<string>();
  for (const k of tasks) for (const r of db.all(`SELECT "to" AS r FROM link WHERE from_type = 'ticket' AND "from" = ? AND rel = 'touches' AND to_type = 'repo' ORDER BY "to"`, k) as Array<{ r: unknown }>) slugs.add(String(r.r).replace(/^repo:/, ''));
  if (!slugs.size) return [];
  const repos = db.all(`SELECT id, name FROM ${table} WHERE gone IS NULL ORDER BY id`) as Array<{ id: string; name: string }>;
  return [...slugs].flatMap((s) => repos.filter((r) => slugOf(r.name) === s).map((r) => r.id));
}
/** The files a plan task lists. */
function filesOf(db: Db, task: string): string[] {
  const r = db.get('SELECT files FROM ref WHERE "key" = ?', task) as { files?: unknown } | undefined;
  try { const f: unknown = JSON.parse(String(r?.files)); return typeof f === 'object' && f !== null && !Array.isArray(f) ? Object.keys(f) : []; } catch { return []; }
}

/** The section for these targets: at most five watch-outs, inside one fence; null when there is none. */
export async function watchoutSection(ctx: Ctx, targets: { tasks?: readonly string[]; ids?: readonly string[] }): Promise<WatchoutSection | null> {
  const db = ctx.db(), { tableOf } = await import('../../lib/history/query-core.ts'), { watchouts } = await import('../../lib/history/query-watchouts.ts');
  const tasks = (targets.tasks ?? []).slice(0, 20), ids = [...touched(db, tasks, tableOf('repo')), ...(targets.ids ?? [])];
  if (!ids.length) return null;
  const w = watchouts(db, ids, { files: tasks.flatMap((t) => filesOf(db, t)) });
  if (!w.total) return null;
  const items = w.items.map((i) => ({ doc: oneLine(i.doc, 100), heading: oneLine(i.heading, 80), text: oneLine(i.text, 220) }));
  return { lines: [`watch-outs (${items.length} of ${w.total}):`, ...fenceBlock('watch-outs', items.map((i) => `- ${i.doc}${i.heading ? ` [${i.heading}]` : ''}: ${i.text}`))], data: { total: w.total, items } };
}

/** The repositories a ticket's commits and pull requests are in, as the history holds them. */
export async function ticketRepos(ctx: Ctx, key: string): Promise<string[]> {
  const { ticket } = await import('../../lib/history/query-views.ts');
  return ticket(ctx.db(), key).repos.map((r) => r.id);
}

/** For an answer that names settings: the homes that were not looked at, and for one setting the side nothing was found on. `null` when no setting is in it. */
export async function settingNotes(ctx: Ctx, root: string | null, ids: readonly string[]): Promise<{ lines: string[]; not_covered: string } | null> {
  if (!ids.some((i) => i.startsWith('setting:'))) return null;
  const { NOT_COVERED } = await import('../../lib/settings/names.ts'), lines: string[] = [];
  if (root?.startsWith('setting:')) {
    const { edgesAt, settingTwins, SETTING_TYPES } = await import('../../lib/history/query-core.ts'), also = settingTwins(ctx.db(), root).filter((i) => i !== root), found = new Set(edgesAt(ctx.db(), 'to', root, SETTING_TYPES, 2000).filter((e) => e.gone === null).map((e) => e.type));
    if (also.length > 0) lines.push(`one setting to .NET and Windows, also spelled: ${also.map((i) => oneLine(i, 120)).join(', ')}`);
    for (const [type, what] of [['declares', 'declaration'], ['reads', 'read']] as const) if (!found.has(type)) lines.push(`no ${what} found in the files read (a candidate, not a fact)`);
  }
  return { lines: [...lines, NOT_COVERED], not_covered: NOT_COVERED };
}
