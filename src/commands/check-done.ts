// plangraph check --done [--write [--cascade]]: is the code of each Done task there? Read-only report by default: one verdict per Done task (lib/done-evidence.ts)
// from the files the plan lists, the files in the repository and the commits that name the task's tracker key. --write reopens the not_found ones (a claim whose
// code cannot be found after this search is treated as not done), with the reason kept as a proof record, and refuses while a Done task needs one of them unless
// --cascade reopens those too, so no Done task is ever left over an open producer.
import { doneVerdict, cascadeOf, type DoneVerdict } from '../../lib/done-evidence.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { isEpicKey } from '../../lib/sizegate.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { commitFilesForKeys, repoFiles } from './evidence-io.ts';
import { applyReopen } from './audit.ts';
import { sysName } from './tracker-obs.ts';
import { usage, fenceBlock } from './shared.ts';
import type { Ctx } from '../context.ts';

type Rec = Record<string, unknown>;
const SAMPLE = 20, SHOWN = 30;

export interface DoneRow { key: string; verdict: DoneVerdict; tracker: string }
export function doneRows(ctx: Ctx): { rows: DoneRow[]; edges: Array<{ consumer: string; producer: string }>; closed: Set<string>; cut: string | null } {
  const d = ctx.db(), closedSt = closedStatuses(ctx.config());
  const files = new Map<string, string[]>();
  for (const r of d.all('SELECT "key", files FROM ref') as Rec[]) { try { const f = JSON.parse(String(r.files ?? '{}')) as Record<string, unknown>; files.set(String(r.key), Object.keys(f)); } catch { /* a row with unreadable files lists none */ } }
  const tracker = new Map<string, string>();
  for (const x of d.all('SELECT "type", "id", sys, xid FROM xref ORDER BY "id", sys, xid') as Rec[]) if (x.type === 'ticket' && sysName(String(x.sys)) === 'jira' && !tracker.has(String(x.id))) tracker.set(String(x.id), String(x.xid));
  const closed = new Set<string>();
  for (const t of d.all('SELECT "key", jira_status, impl_status FROM ticket') as Rec[]) {
    const k = String(t.key);
    if (k.startsWith('sp:') && !isEpicKey(k) && (closedSt.has(String(t.jira_status ?? '')) || t.impl_status === 'done')) closed.add(k);
  }
  const repo = repoFiles(ctx), present = new Set(repo?.files.map((f) => f.path) ?? []);
  const wanted = new Set([...closed].flatMap((k) => (tracker.has(k) ? [tracker.get(k) as string] : [])));
  const { byKey, cut } = commitFilesForKeys(ctx.root, wanted);
  const rows: DoneRow[] = [...closed].sort().map((k) => {
    const listed = files.get(k) ?? [], tk = tracker.get(k) ?? '';
    return { key: k, tracker: tk, verdict: doneVerdict({ files: listed, present: listed.filter((p) => present.has(p)), keyed: tk === '' ? [] : byKey.get(tk) ?? [] }) };
  });
  return { rows, edges: d.all('SELECT consumer, producer FROM edge') as Array<{ consumer: string; producer: string }>, closed, cut };
}

export function checkDone(ctx: Ctx, opts: { write: boolean; cascade: boolean; verbose: boolean }): number {
  if (opts.cascade && !opts.write) throw usage('--cascade goes with --write');
  const { rows, edges, closed, cut } = doneRows(ctx);
  const n = (v: DoneVerdict): number => rows.filter((r) => r.verdict === v).length;
  ctx.io.out(`done: ${rows.length} Done task(s) checked: ${n('built')} built, ${n('partial')} partial, ${n('not_found')} not_found, ${n('unchecked')} unchecked (no file list)${cut ? `; ${cut}` : ''}`);
  const notFound = rows.filter((r) => r.verdict === 'not_found');
  const shown = opts.verbose ? 200 : SHOWN;
  if (notFound.length) { ctx.io.out('not_found (no listed file present and no commit names the task\'s tracker key):'); ctx.io.outBlock(fenceBlock('done', [...notFound.slice(0, shown).map((r) => oneLine(`${r.key} not_found${r.tracker ? ` ${r.tracker}` : ''}`, 200)), ...(notFound.length > shown ? [`${notFound.length - shown} more not shown`] : [])])); }
  const sample = rows.filter((r) => r.verdict === 'built' || r.verdict === 'partial').slice(0, SAMPLE);
  if (sample.length && !opts.write) { ctx.io.out(`sample of ${sample.length} verdicts to hand-check before trusting the rest:`); ctx.io.outBlock(fenceBlock('done', sample.map((r) => oneLine(`${r.key} ${r.verdict}`, 200)))); }
  ctx.io.data?.({ checked: rows.length, built: n('built'), partial: n('partial'), not_found: n('not_found'), unchecked: n('unchecked'), notFound: notFound.map((r) => r.key) }, { next: ['plangraph check --done --write [--cascade]'] });
  if (!opts.write) return 0;
  if (!notFound.length) { ctx.io.out('nothing to reopen'); return 0; }
  const reopen = notFound.map((r) => r.key), also = cascadeOf(reopen, edges, closed);
  if (also.length && !opts.cascade) throw usage(`${also.length} Done task(s) need a task that would be reopened (${also.slice(0, 5).map((k) => oneLine(k, 80)).join(', ')}${also.length > 5 ? ', ...' : ''}); run with --cascade to reopen those too, or fix them first`);
  applyReopen(ctx, reopen, 'check --done: no listed file is present and no commit names the tracker key', false);
  if (also.length) applyReopen(ctx, also, 'check --done: needs a task reopened because its code cannot be found', false);
  ctx.io.out(`reopened ${reopen.length} task(s)${also.length ? ` and ${also.length} that need them` : ''}; run \`plangraph maintain build\``);
  return 0;
}
