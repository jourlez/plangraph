// plangraph docs report: generate report.md and report.html from the plan (lib/report.ts, deterministic). It only writes the two files, atomically and
// confined to the repository; publishing and sharing belong to the Artifact and Slack tools, proposed by the plangraph:report skill.
// Race left: between the pre-check and the rename another process could swap a target for a symlink; the rename replaces the link itself.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { oneLine } from '../../lib/sanitize.ts';
import { openStore } from '../../lib/planstore.ts';
import { needBrain, usage, dataError, modelFromDb, readItems, loadJiraSnap, precheckTargets, writeState, rel } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import type { Model } from '../../lib/model.ts';
import type { StaleOpts } from '../../lib/stale.ts';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// The forecast state is the only part that can fail for thin or odd history; the report then says "not computed" rather than failing.
async function forecastTag(ctx: Ctx, model: Model) {
  try {
    const F = await import('../../lib/forecast.ts'), { readCapped } = await import('../../lib/jsonl.ts'), { MAX_DATA } = await import('./shared.ts');
    const rd = (n: string) => { const f = path.join(ctx.dir, n); return fs.existsSync(f) ? readCapped(f, MAX_DATA) : ''; };
    const H = F.parseHistory(rd('history.jsonl')), A = F.parseActuals(rd('actuals.jsonl'));
    const r = F.forecast({ history: H.records, actuals: A.rows, model, config: ctx.config(), seed: 1, sprints: ctx.db().all('SELECT n,"end" AS "end" FROM sprint') as Array<{ n: number; end: unknown }> });
    return { state: r.state, n: r.n };
  } catch { return null; }
}
async function staleCount(ctx: Ctx) {
  try {
    const S = await import('../../lib/stale.ts'), { loadModel } = await import('../../lib/model.ts'), cfg = ctx.config(), ref = S.resolveRef(cfg as { default_ref?: unknown }); // config.json's default_ref sits in PlanConfig's index signature: lib/model.ts does not name it (concern)
    const [reqRows, linkRows] = openStore(ctx).readKinds(['requirement', 'link'], { defaults: false }) as [Record<string, unknown>[], Record<string, unknown>[]]; // one array per kind asked
    const m = loadModel(ctx.dir, { config: cfg }), deps = { ...S.gitDeps(ctx.root, ref, {}), ...(reqRows.some((r) => typeof r.ref === 'string' && r.ref !== '') ? { reqTexts: S.reqTextDep(reqRows, linkRows) } : {}) }; // the same inputs as check --stale
    const res = S.computeStale(m, m.refs, deps, { ref, heading: cfg.ref_heading, rulesVersion: cfg.rules_version, full: false } as StaleOpts); // ref_heading is config text: computeStale uses `heading || DEFAULT_HEADING` and compileHeading refuses a non-string (StaleOpts.heading should be unknown, concern)
    return { count: res.stale.length, ref: oneLine(ref, 60) };
  } catch { return null; }
}

async function clientReport(ctx: Ctx, file: string): Promise<number> {
  const { buildClientReport } = await import('../../lib/client-report.ts'), { currentSprint, sprintDates, sprintLength } = await import('../../lib/sprint-now.ts');
  const { readScheduleHeaders } = await import('../../lib/store2/batches.ts'), { versionList, diffSchedules } = await import('../../lib/changes.ts'), { isClosed } = await import('../../lib/frozen.ts');
  const { isoDay } = await import('../../lib/clock.ts'), { sprintRowsOf } = await import('./sprint-word.ts');
  const model = modelFromDb(ctx), { items } = await readItems(ctx), d = ctx.db(), today = isoDay(ctx.now()), rows = sprintRowsOf(ctx), len = sprintLength(ctx.config());
  const epics = new Set([...model.tickets.values()].map((t) => t.epic).filter((e): e is string => typeof e === 'string' && e !== ''));
  const names = new Map((d.all('SELECT id,name FROM person') as Array<{ id: string; name: unknown }>).filter((p) => typeof p.name === 'string' && p.name !== '').map((p) => [p.id, p.name as string]));
  const tasks = [...model.tickets.values()].filter((t) => !epics.has(t.key)).map((t) => { const p = model.sched.get(t.key); return { key: t.key, title: typeof t.summary === 'string' ? t.summary : '', owner: String(p?.owner ?? t.owner ?? ''), sprint: p && Number.isInteger(p.sprint) ? p.sprint as number : null, closed: isClosed(model, t.key) }; });
  // schedule versions: the end sprint of the plan before the current one, and what each version changed
  const byVersion = new Map<string, Array<{ key: string; owner: string; sprint: number }>>();
  for (const r of d.all('SELECT version,key,owner,sprint FROM schedule') as Array<{ version: string; key: string; owner: unknown; sprint: unknown }>) if (typeof r.owner === 'string' && r.owner !== '' && Number.isInteger(r.sprint)) byVersion.set(r.version, [...(byVersion.get(r.version) ?? []), { key: r.key, owner: r.owner, sprint: r.sprint as number }]);
  const headers = readScheduleHeaders(ctx.dir), list = versionList([...new Set([...byVersion.keys(), ...headers.map((h) => h.name)])], headers), at = (n: string) => byVersion.get(n) ?? [];
  const cur = list.find((v) => v.name === 'current'), prev = cur && list.find((v) => v.name === cur.parent);
  const endOf = (n: string) => at(n).reduce((m, r) => Math.max(m, r.sprint), 0);
  const scope = [...list].reverse().filter((v) => v.parent !== '' && list.some((x) => x.name === v.parent)).map((v) => { const df = diffSchedules(at(v.parent), at(v.name)); return { day: v.at === '' ? '' : v.at.slice(0, 10), reason: v.reason, added: df.added.length, removed: df.removed.length, moved: df.moved.length }; }).filter((s) => s.day !== '');
  const stateFile = path.join(ctx.dir, 'cache', 'client-report.json');
  let reported: Set<string> | null = null;
  try { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { v?: unknown; done?: unknown }; if (s.v === 1 && Array.isArray(s.done)) reported = new Set(s.done.filter((k): k is string => typeof k === 'string')); } catch { reported = null; }
  const cs = currentSprint(rows, today, ctx.config()), endSprint = endOf('current');
  const r = buildClientReport({
    date: today, tasks, person: (o) => names.get(o) ?? o, currentSprint: cs ? cs.n : null, endSprint, sprintEnd: (n) => sprintDates(rows, n, len)?.end ?? null,
    previous: prev && prev.at !== '' ? { name: prev.name, day: prev.at.slice(0, 10), endSprint: endOf(prev.name) } : null,
    scope, reported, decisions: items.filter((i) => i.status !== 'done' && Number.isInteger(i.due_sprint) && (cs === null || (i.due_sprint as number) <= cs.n + 1)).map((i) => ({ text: String(i.text ?? ''), owner: String(i.owner ?? ''), dueSprint: i.due_sprint as number })),
  });
  writeState(ctx, file, r.markdown);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  writeState(ctx, stateFile, `${JSON.stringify({ v: 1, at: today, done: tasks.filter((t) => t.closed).map((t) => t.key).sort() })}\n`);
  ctx.io.out(`wrote ${oneLine(rel(ctx, file), 200)} (${r.words} words); read it before you send it`);
  ctx.io.data?.({ file: rel(ctx, file), words: r.words, tasks: tasks.length, done: tasks.filter((t) => t.closed).length }, { next: [] });
  return 0;
}

/** The id of a snapshot file: the first 12 hex digits of the SHA-256 of its bytes, so the same file always has the same id and any change to it a new one. */
function snapshotId(file: string): string {
  try { return createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12); } catch { return 'unknown'; }
}

async function report(ctx: Ctx, args: Args<{ out?: string; jira?: string; 'as-of'?: string; audience?: string }>): Promise<number> {
  needBrain(ctx);
  const v = args.values, outDir = path.resolve(ctx.root, v.out ?? rel(ctx, ctx.dir));
  if ((v.jira === undefined) !== (v['as-of'] === undefined)) throw usage('--jira and --as-of go together (the snapshot date, YYYY-MM-DD)');
  if (v['as-of'] !== undefined && !DATE.test(v['as-of'])) throw usage('--as-of must be a date like 2026-11-20');
  if (v.audience !== undefined && v.audience !== 'client') throw usage('--audience must be client');
  if (v.audience === 'client' && (v.jira !== undefined)) throw usage('--audience client does not take --jira');
  const files: string[] = v.audience === 'client' ? [path.join(outDir, 'client-report.md')] : [path.join(outDir, 'report.md'), path.join(outDir, 'report.html')];
  precheckTargets(ctx, files);
  try { fs.mkdirSync(outDir, { recursive: true }); } catch { throw dataError('the output path exists and is not a directory', 'choose another --out'); }
  if (v.audience === 'client') return clientReport(ctx, files[0] as string);
  const { buildReport } = await import('../../lib/report.ts'), model = modelFromDb(ctx), { items } = await readItems(ctx);
  const r = buildReport(model, {
    items, statuses: v.jira !== undefined ? await loadJiraSnap(v.jira) : null, jira: v.jira !== undefined ? { date: v['as-of'], id: snapshotId(v.jira) } : null,
    forecast: await forecastTag(ctx, model), stale: await staleCount(ctx),
  });
  writeState(ctx, files[0] as string, r.markdown); writeState(ctx, files[1] as string, r.html);
  ctx.io.out(`wrote ${oneLine(rel(ctx, files[0] as string), 200)} and ${oneLine(rel(ctx, files[1] as string), 200)} (${r.data.tickets} tickets, ${r.data.ready.count} can start, ${r.data.over_cap} person-sprints over cap); publishing is a separate step`);
  return 0;
}

export const commands: CommandMap = {
  'docs report': {
    run: report, positionals: [0, 0], writes: 'text', guard: 'strict', options: { out: { type: 'string' }, jira: { type: 'string' }, 'as-of': { type: 'string' }, audience: { type: 'string', missing: '--audience needs client' } },
    summary: '[--audience client] [--out DIR] [--jira FILE --as-of DATE]: write report.md and report.html (deterministic; sprint load, can-start, blockers, chain), or with --audience client the one-page client-report.md (summary, timeline, done, next, scope changes, decisions needed; no keys, no fence markers); --out creates DIR inside the repository; publishing is separate',
  },
};
