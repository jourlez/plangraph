// plangraph check --refs: every open task whose plan section names another task that no link ties to it, directly or through others, in either
// direction. A `**Not needed:** Task N — reason` line in the section silences that pair. Reads the plan documents; writes nothing.
import path from 'node:path';

import { keySlug, LIMITS, parsePlan, readSpFile, type ParsedPlan, type SpTask } from '../../lib/integrations/superpowers.ts';
import { planNamed, planWords, plansWith, refIds, type TaskRef } from '../../lib/integrations/taskrefs.ts';
import { assertInside } from '../../lib/fsafe.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { closedTasks } from './done-source.ts';
import { fenceBlock } from './shared.ts';
import type { Ctx } from '../context.ts';

type Rec = Record<string, unknown>;
const SHOWN = 30, NAMED = 8;
export interface Unlinked { from: string; to: string[]; plan: string; line: number; text: string }

export function unlinkedRefs(ctx: Ctx): { rows: Unlinked[]; unread: string[] } {
  const d = ctx.db(), skip = new Set<unknown>(ctx.config().ignore_link_kinds || []);
  const tickets = new Set((d.all('SELECT "key" FROM ticket') as Rec[]).map((r) => String(r.key)));
  const slugs = new Map<string, string>(), numbered = new Map<string, Set<string>>(); // lowercase slug -> slug; slug -> its task ids
  for (const k of tickets) {
    const m = /^sp:([^/]+)(?:\/(.+))?$/.exec(k);
    if (!m) continue;
    const slug = m[1] as string, ids = numbered.get(slug) ?? new Set<string>();
    slugs.set(slug.toLowerCase(), slug); numbered.set(slug, ids);
    if (m[2] !== undefined) ids.add(m[2]);
  }
  const words = new Map((d.all('SELECT "key", summary FROM ticket') as Rec[]).flatMap((r) => { const m = /^sp:([^/]+)$/.exec(String(r.key)); return m ? [[m[1] as string, planWords(m[1] as string, String(r.summary ?? ''))] as const] : []; }));
  // the section of each task: its plan document (parsed once) and the task id in it
  const docs = new Map<string, { plan: ParsedPlan; lines: string[] } | null>(), sections = new Map<string, { task: SpTask; plan: string; lines: string[] }>(), unread = new Set<string>();
  for (const r of d.all('SELECT "key", plans FROM ref ORDER BY "key"') as Rec[]) {
    const key = String(r.key);
    if (!key.startsWith('sp:') || !tickets.has(key)) continue;
    let entries: Array<{ plan?: unknown; task?: unknown } | null> = []; try { entries = JSON.parse(String(r.plans ?? '[]')) as typeof entries; } catch { /* unreadable: no section */ }
    for (const e of Array.isArray(entries) ? entries : []) {
      const rel = typeof e?.plan === 'string' ? e.plan : '';
      if (!rel) continue;
      let doc = docs.get(rel);
      if (doc === undefined) {
        try {
          const text = readSpFile(assertInside(ctx.root, path.join(ctx.root, rel)), { max: LIMITS.planBytes });
          doc = { plan: parsePlan(text, rel, { mentions: true }), lines: text.split(/\r?\n/) };
        } catch { doc = null; unread.add(rel); }
        docs.set(rel, doc);
      }
      const task = doc?.plan.tasks.find((t) => t.id === String(e?.task));
      if (doc && task) sections.set(key, { task, plan: rel, lines: doc.lines });
    }
  }
  const targets = (key: string, x: TaskRef): Array<{ to: string; known: boolean; any?: string[] }> => {
    const own = key.slice(3, key.indexOf('/'));
    let slug = x.qual === undefined ? own : planNamed(x.qual, slugs, keySlug);
    const like = slug === null ? plansWith(x.qual as string, words, own) : [];
    if (slug === null && !x.strong && !like.length) slug = own;
    // a word of other plans' names: reported as written, and settled by a link to (or from) that task of any of them
    if (slug === null) return [{ to: x.sp ? `sp:${x.qual}/${x.id}` : `${x.qual} Task ${x.id}`, known: false, any: like.flatMap((o) => refIds(x, numbered.get(o) ?? new Set<string>(), LIMITS.tasks).map((id) => `sp:${o}/${id}`)) }];
    return refIds(x, numbered.get(slug) ?? new Set<string>(), LIMITS.tasks).map((id) => ({ to: `sp:${slug}/${id}`, known: true })).filter((t) => tickets.has(t.to));
  };
  const silenced = new Set<string>();
  for (const [key, s] of sections) for (const x of s.task.notNeeded ?? []) for (const t of targets(key, x)) { silenced.add(`${key}\u0000${t.to}`); silenced.add(`${t.to}\u0000${key}`); }
  const next = new Map<string, string[]>();
  for (const e of d.all('SELECT consumer, producer, kind FROM edge') as Array<{ consumer: string; producer: string; kind: unknown }>) if (!skip.has(e.kind)) (next.get(e.consumer) ?? (next.set(e.consumer, []).get(e.consumer) as string[])).push(e.producer);
  const reached = new Map<string, Set<string>>();
  const needs = (a: string): Set<string> => {
    let seen = reached.get(a);
    if (seen) return seen;
    seen = new Set<string>(); const queue = [a];
    while (queue.length) for (const n of next.get(queue.pop() as string) ?? []) if (!seen.has(n)) { seen.add(n); queue.push(n); }
    reached.set(a, seen);
    return seen;
  };
  const { tasks, closed } = closedTasks(ctx), rows: Unlinked[] = [], told = new Set<string>(), at = new Map<string, Unlinked>(); // one finding per task and line: `Tasks 1-40` is one, not forty
  for (const [key, s] of sections) {
    if (!tasks.has(key) || closed.has(key)) continue;
    for (const x of s.task.mentions ?? []) for (const t of targets(key, x)) {
      const pair = `${key}\u0000${t.to}`;
      const ordered = (to: string): boolean => needs(key).has(to) || needs(to).has(key);
      if (t.to === key || told.has(pair) || silenced.has(pair) || (t.known ? ordered(t.to) : (t.any ?? []).some(ordered))) continue;
      told.add(pair);
      const where = `${key}\u0000${x.line}`, row = at.get(where);
      if (row) { row.to.push(t.to); continue; }
      const made = { from: key, to: [t.to], plan: s.plan, line: x.line, text: oneLine((s.lines[x.line - 1] ?? '').trim(), 120) };
      at.set(where, made); rows.push(made);
    }
  }
  return { rows, unread: [...unread] };
}

export function checkRefs(ctx: Ctx, verbose: boolean): number {
  const { rows, unread } = unlinkedRefs(ctx), shown = verbose ? 500 : SHOWN;
  ctx.io.out(`refs: ${rows.length} line(s) in open tasks name a task with no link`);
  if (unread.length) ctx.io.out(`warning: ${unread.length} plan document(s) could not be read; their tasks are not checked`);
  if (rows.length) {
    ctx.io.out('add a `**Depends on:**` line (or `**Not needed:** Task N — reason`) to the section, then run plangraph ingest plan:');
    ctx.io.outBlock(fenceBlock('refs', [...rows.slice(0, shown).map((r) => oneLine(`UNLINKED_REF ${r.from} names ${r.to.slice(0, NAMED).join(', ')}${r.to.length > NAMED ? ` (+${r.to.length - NAMED} more)` : ''} at ${r.plan}:${r.line}: ${r.text}`, 400)), ...(rows.length > shown ? [`${rows.length - shown} more not shown`] : [])]));
  }
  ctx.io.data?.({ unlinked: rows.slice(0, 500), total: rows.length, unread }, { next: [] });
  return rows.length ? 1 : 0;
}
