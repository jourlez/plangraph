// plangraph check --done: is the code of each Done task there? A read-only report: one verdict per Done task (lib/done-evidence.ts)
// from the files the plan lists, the files in the repository and the commits that name the task's tracker key. `record reopen --unfound [--cascade]` reopens the
// not_found ones (a claim whose code cannot be found after this search is treated as not done), with the reason kept as a proof record, and refuses while a Done
// task needs one of them unless --cascade reopens those too, so no Done task is ever left over an open producer.
import { doneVerdict, cascadeOf, type DoneVerdict } from '../../lib/done-evidence.ts';
import { closedTasks, verifiedAt, verifiedCommits } from './done-source.ts';
import { gitBytes } from '../../lib/gitsafe.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { commitFilesForKeys, repoFiles } from './evidence-io.ts';
import { applyReopen } from './audit.ts';
import { sysName } from './tracker-obs.ts';
import { usage, fenceBlock } from './shared.ts';
import type { Ctx } from '../context.ts';

type Rec = Record<string, unknown>;
const SAMPLE = 20, SHOWN = 30;

interface DoneRow { key: string; verdict: DoneVerdict; tracker: string }
function doneRows(ctx: Ctx): { rows: DoneRow[]; edges: Array<{ consumer: string; producer: string }>; closed: Set<string>; cut: string | null } {
  const d = ctx.db();
  const files = new Map<string, string[]>();
  for (const r of d.all('SELECT "key", files FROM ref') as Rec[]) { try { const f = JSON.parse(String(r.files ?? '{}')) as Record<string, unknown>; files.set(String(r.key), Object.keys(f)); } catch { /* a row with unreadable files lists none */ } }
  const tracker = new Map<string, string>();
  for (const x of d.all('SELECT "type", "id", sys, xid FROM xref ORDER BY "id", sys, xid') as Rec[]) if (x.type === 'ticket' && sysName(String(x.sys)) === 'jira' && !tracker.has(String(x.id))) tracker.set(String(x.id), String(x.xid));
  const { closed } = closedTasks(ctx);
  const repo = repoFiles(ctx), present = new Set(repo?.files.map((f) => f.path) ?? []);
  const wanted = new Set([...closed].flatMap((k) => (tracker.has(k) ? [tracker.get(k) as string] : [])));
  const { byKey, cut } = commitFilesForKeys(ctx.root, wanted);
  const read = verifiedAt(ctx); // tasks whose code was read (`record verify`, a flow done with evidence) and not reopened since: that outranks a search of files and commits
  const rows: DoneRow[] = [...closed].sort().map((k) => {
    const listed = files.get(k) ?? [], tk = tracker.get(k) ?? '';
    const v = doneVerdict({ files: listed, present: listed.filter((p) => present.has(p)), keyed: tk === '' ? [] : byKey.get(tk) ?? [] });
    return { key: k, tracker: tk, verdict: read.has(k) && v !== 'built' ? 'verified' : v };
  });
  return { rows, edges: d.all('SELECT consumer, producer FROM edge') as Array<{ consumer: string; producer: string }>, closed, cut };
}

/** The tasks verified by reading their code (`record verify`, with the commit it was read at) whose listed files changed in a later commit: the verification may no longer hold, so these are the ones to read again.
 *  One `git diff --name-only COMMIT HEAD` per distinct commit; a commit git cannot resolve (rewritten history) counts as unknown, never as unchanged. */
function staleVerified(ctx: Ctx, closed: ReadonlySet<string>): { checked: number; stale: Array<{ key: string; files: string[] }>; unknown: string[] } {
  const commits = verifiedCommits(ctx), files = new Map<string, string[]>();
  for (const r of ctx.db().all('SELECT "key", files FROM ref') as Rec[]) { try { files.set(String(r.key), Object.keys(JSON.parse(String(r.files ?? '{}')) as Record<string, unknown>)); } catch { /* unreadable list: none */ } }
  const changed = new Map<string, Set<string> | null>(), stale: Array<{ key: string; files: string[] }> = [], unknown: string[] = [];
  let checked = 0;
  for (const [key, commit] of [...commits].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (!closed.has(key)) continue;
    checked++;
    if (!changed.has(commit)) {
      try { changed.set(commit, new Set(gitBytes(ctx.root, ['diff', '--name-only', '-z', commit, 'HEAD'], { timeoutMs: 30000, stderr: 'ignore' }).toString('utf8').split('\0').filter(Boolean))); } catch { changed.set(commit, null); }
    }
    const set = changed.get(commit) as Set<string> | null;
    if (set === null) { unknown.push(key); continue; }
    const hit = (files.get(key) ?? []).filter((f) => set.has(f));
    if (hit.length) stale.push({ key, files: hit.slice(0, 5) });
  }
  return { checked, stale, unknown };
}

export function checkDone(ctx: Ctx, opts: { verbose: boolean }): number {
  const { rows, cut, closed } = doneRows(ctx);
  const n = (v: DoneVerdict): number => rows.filter((r) => r.verdict === v).length;
  ctx.io.out(`done: ${rows.length} Done task(s) checked: ${n('built')} built, ${n('partial')} partial, ${n('not_found')} not_found, ${n('unchecked')} unchecked (no file list)${n('verified') ? `, ${n('verified')} verified by reading` : ''}${cut ? `; ${cut}` : ''}`);
  const notFound = rows.filter((r) => r.verdict === 'not_found');
  const shown = opts.verbose ? 200 : SHOWN;
  if (notFound.length) { ctx.io.out('not_found (no listed file present and no commit names the task\'s tracker key; `plangraph record reopen --unfound` reopens them):'); ctx.io.outBlock(fenceBlock('done', [...notFound.slice(0, shown).map((r) => oneLine(`${r.key} not_found${r.tracker ? ` ${r.tracker}` : ''}`, 200)), ...(notFound.length > shown ? [`${notFound.length - shown} more not shown`] : [])])); }
  const partial = rows.filter((r) => r.verdict === 'partial');
  if (opts.verbose && partial.length) { ctx.io.out(`partial (some listed file is present but no commit that names the task's tracker key touched it, or a keyed commit exists but no listed file does; read the code before trusting them):`); ctx.io.outBlock(fenceBlock('done', [...partial.slice(0, 200).map((r) => oneLine(`${r.key} partial${r.tracker ? ` ${r.tracker}` : ''}`, 200)), ...(partial.length > 200 ? [`${partial.length - 200} more not shown`] : [])])); }
  const sv = staleVerified(ctx, closed);
  if (sv.checked) {
    ctx.io.out(`verified by reading: ${sv.checked} task(s) with the commit they were read at; ${sv.stale.length} had a listed file change since${sv.unknown.length ? `, ${sv.unknown.length} at a commit git no longer knows` : ''}${sv.stale.length ? ' (read these again):' : ''}`);
    if (sv.stale.length) ctx.io.outBlock(fenceBlock('done', sv.stale.slice(0, opts.verbose ? 200 : SHOWN).map((x) => oneLine(`${x.key} changed ${x.files.join(' ')}`, 240))));
  }
  const sample = rows.filter((r) => r.verdict === 'built' || r.verdict === 'partial').slice(0, SAMPLE);
  if (sample.length) { ctx.io.out(`sample of ${sample.length} verdicts to hand-check before trusting the rest:`); ctx.io.outBlock(fenceBlock('done', sample.map((r) => oneLine(`${r.key} ${r.verdict}`, 200)))); }
  ctx.io.data?.({ checked: rows.length, built: n('built'), partial: n('partial'), not_found: n('not_found'), unchecked: n('unchecked'), ...(n('verified') ? { verified_by_reading: n('verified') } : {}), notFound: notFound.map((r) => r.key), ...(sv.checked ? { verified: { checked: sv.checked, stale: sv.stale, unknown: sv.unknown } } : {}) }, { next: ['plangraph record reopen --unfound'] });
  return 0;
}

/** `record reopen --unfound [--cascade]`: reopens the Done tasks `check --done` calls not_found, with the reason kept as a proof record; refuses while a Done task needs one of them unless `cascade` reopens those too, so no Done task is left over an open producer. */
export function reopenUnfound(ctx: Ctx, cascade: boolean): number {
  const { rows, edges, closed } = doneRows(ctx), notFound = rows.filter((r) => r.verdict === 'not_found');
  if (!notFound.length) { ctx.io.out('nothing to reopen'); return 0; }
  const reopen = notFound.map((r) => r.key), also = cascadeOf(reopen, edges, closed);
  if (also.length && !cascade) throw usage(`${also.length} Done task(s) need a task that would be reopened (${also.slice(0, 5).map((k) => oneLine(k, 80)).join(', ')}${also.length > 5 ? ', ...' : ''}); run with --cascade to reopen those too, or fix them first`);
  applyReopen(ctx, reopen, 'check --done: no listed file is present and no commit names the tracker key', false);
  if (also.length) applyReopen(ctx, also, 'check --done: needs a task reopened because its code cannot be found', false);
  ctx.io.out(`reopened ${reopen.length} task(s)${also.length ? ` and ${also.length} that need them` : ''}; run \`plangraph maintain build\``);
  return 0;
}
