// plangraph check --conformance: the rules the plan config names (config.json `conformance`, lib/conformance.ts), one count per rule, the first violations,
// exit 1 on any violation. Read-only. It says for each rule what it proves and what it cannot.
import { conformance, type ConfInput, type ConfTask, type RuleResult } from '../../lib/conformance.ts';
import { isEpicKey } from '../../lib/sizegate.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { newestObs, sysName } from './tracker-obs.ts';
import { closedTasks } from './done-source.ts';
import { linkReport } from './check-links.ts';
import { fenceBlock, usage } from './shared.ts';
import { planOf } from './plan-slots.ts';
import type { Ctx } from '../context.ts';

type Rec = Record<string, unknown>;
const SHOWN = 15;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const nums = (v: unknown): Record<string, number> => Object.fromEntries(Object.entries(v !== null && typeof v === 'object' ? (v as Rec) : {}).filter(([, x]) => typeof x === 'number') as Array<[string, number]>);

async function requirementsOf(ctx: Ctx): Promise<ConfInput['requirements']> {
  try {
    const io = await import('./spec-io.ts'), st = io.loadState(ctx);
    if (st.reqs.length === 0) return null;
    const { rows } = io.covered(ctx, st);
    return {
      uncovered: rows.filter((r) => r.state === 'uncovered').map((r) => r.id).sort(),
      fragments: rows.filter((r) => r.fragment === true && r.state !== 'waived' && r.state !== 'informational' && r.tickets.length === 0).map((r) => r.id).sort(),
      suspect: rows.filter((r) => r.suspect).map((r) => r.id).sort(),
    };
  } catch { return null; }
}

async function conformanceInput(ctx: Ctx, wantReq: boolean): Promise<ConfInput> {
  const d = ctx.db(), cfg = ctx.config() as unknown as Rec, { closed } = closedTasks(ctx);
  const sched = new Map<string, { owner: string | null; sprint: number | null }>();
  for (const r of d.all(`SELECT "key", owner, sprint FROM schedule WHERE version='current'`) as Rec[]) sched.set(String(r.key), { owner: str(r.owner) || null, sprint: typeof r.sprint === 'number' ? r.sprint : null });
  const refs = new Map<string, { plan: string | null; files: number }>();
  const noFilesOf = new Map<string, string>(), own = planOf(ctx); // a ticket may name a second plan document (`record link plan`): the rules count its own
  for (const r of d.all('SELECT "key", plans, files, extra FROM ref') as Rec[]) {
    let plan: string | null = null, files = 0;
    try { const x = JSON.parse(String(r.extra ?? '{}')) as Rec; if (typeof x.nofiles === 'string') noFilesOf.set(String(r.key), x.nofiles); } catch { /* no marker */ }
    try { const p = JSON.parse(String(r.plans ?? '[]')) as Array<Rec>; plan = own.get(String(r.key)) ?? (typeof p[0]?.plan === 'string' ? p[0].plan : null); } catch { /* none */ }
    try { files = Object.keys(JSON.parse(String(r.files ?? '{}')) as Rec).length; } catch { /* none */ }
    refs.set(String(r.key), { plan, files });
  }
  const issuesOf = new Map<string, string[]>();
  for (const x of d.all('SELECT "type", "id", sys, xid FROM xref ORDER BY "id", sys, xid') as Rec[]) if (x.type === 'ticket' && sysName(String(x.sys)) === 'jira') (issuesOf.get(String(x.id)) ?? issuesOf.set(String(x.id), []).get(String(x.id)) as string[]).push(String(x.xid));
  const tickets = d.all('SELECT "key", summary, epic, sp FROM ticket ORDER BY "key"') as Rec[];
  const tasks: ConfTask[] = [], epicIssue = new Map<string, string | null>();
  for (const r of tickets) {
    const key = String(r.key);
    if (!key.startsWith('sp:')) continue;
    if (isEpicKey(key)) { epicIssue.set(key, issuesOf.get(key)?.[0] ?? null); continue; }
    const s = sched.get(key), ref = refs.get(key);
    tasks.push({ key, title: str(r.summary), sp: typeof r.sp === 'number' ? r.sp : null, owner: s?.owner ?? null, sprint: s?.sprint ?? null, open: !closed.has(key), epic: str(r.epic) || null, plan: ref?.plan ?? null, files: ref?.files ?? 0, noFiles: noFilesOf.get(key) ?? null, issues: issuesOf.get(key) ?? [] });
  }
  const observed = newestObs(ctx), parentOf = new Map<string, string | null>(), epicTyped = new Set<string>();
  for (const o of observed.values()) {
    if (sysName(o.sys) !== 'jira') continue;
    if (str(o.fields.issue_type).toLowerCase() === 'epic') epicTyped.add(o.xid);
    else if (o.fields.parent !== undefined || o.fields.issue_type !== undefined) parentOf.set(o.xid, str(o.fields.parent) || null);
  }
  const edges = (d.all('SELECT consumer, producer FROM edge ORDER BY consumer, producer') as Rec[]).map((e) => ({ consumer: String(e.consumer), producer: String(e.producer) }));
  const doneOverOpen = edges.filter((e) => e.consumer.startsWith('sp:') && closed.has(e.consumer) && !closed.has(e.producer) && e.producer.startsWith('sp:')).map((e) => `${e.consumer} needs ${e.producer}`);
  const link = linkReport(ctx), inScope = new Set([...epicIssue.values()].filter((x): x is string => x !== null)), unownedIssues = link.orphans.map((o) => o.key).filter((k) => !epicTyped.has(k) && inScope.has(parentOf.get(k) ?? '')).sort(); // in scope: an issue under the tracker epic of a plan
  return { tasks, epicIssue, edges, parentOf, unownedIssues, firstSprint: Number.isSafeInteger(cfg.first_sprint) ? (cfg.first_sprint as number) : null, caps: nums(cfg.caps), minPerSprint: nums(cfg.min_per_sprint), requirements: wantReq ? await requirementsOf(ctx) : null, doneOverOpen };
}

/** The rule results of config `conformance`, or null when the config names no rule. */
async function runConformance(ctx: Ctx): Promise<RuleResult[] | null> {
  const raw = (ctx.config() as unknown as Rec).conformance;
  if (raw === undefined || raw === null || typeof raw !== 'object' || Object.keys(raw as Rec).filter((k) => k !== 'block_apply').length === 0) return null;
  try { return conformance(await conformanceInput(ctx, (raw as Rec).requirements !== undefined && (raw as Rec).requirements !== false), raw); } catch (e) { throw usage(e instanceof Error ? e.message : String(e)); }
}

/** The broken rules (name and violation count) when the plan has a conformance section that fails and does not turn `block_apply` off; the empty list otherwise. The tracker writer refuses while it is not empty. */
export async function conformanceBlocking(ctx: Ctx): Promise<Array<{ rule: string; violations: number }>> {
  const raw = (ctx.config() as unknown as Rec).conformance;
  if (raw !== null && typeof raw === 'object' && (raw as Rec).block_apply === false) return [];
  return ((await runConformance(ctx)) ?? []).filter((r) => r.violations.length > 0).map((r) => ({ rule: r.rule, violations: r.violations.length }));
}

export async function checkConformance(ctx: Ctx, opts: { verbose: boolean }): Promise<number> {
  const results = await runConformance(ctx);
  if (results === null) { ctx.io.out('conformance: no rules; add a `conformance` section to config.json (rules: load, handoff, epics, parent, one_to_one, max_points, titles, files, requirements, done_over_open; block_apply: false lets the tracker writer send while a rule is broken)'); return 0; }
  const bad = results.filter((r) => r.violations.length > 0), shown = opts.verbose ? 500 : SHOWN;
  ctx.io.out(`conformance: ${bad.length === 0 ? 'all' : `${results.length - bad.length} of ${results.length}`} rule(s) hold${bad.length ? `; ${bad.length} broken (${bad.reduce((a, r) => a + r.violations.length, 0)} violation(s))` : ''}`);
  for (const r of results) ctx.io.out(`${r.violations.length === 0 ? 'ok  ' : 'FAIL'} ${r.rule}: ${r.violations.length} violation(s) in ${r.checked} checked. Proves: ${r.proves}. Cannot prove: ${r.cannot}`);
  for (const r of bad) ctx.io.outBlock(fenceBlock(r.rule, [...r.violations.slice(0, shown).map((x) => oneLine(x, 240)), ...(r.violations.length > shown ? [`${r.violations.length - shown} more not shown (-v lifts the cap, --json lists all)`] : [])]));
  ctx.io.data?.({ ok: bad.length === 0, rules: results.map((r) => ({ rule: r.rule, checked: r.checked, violations: r.violations.length, list: r.violations.slice(0, 2000), proves: r.proves, cannot: r.cannot })) }, { next: [] });
  return bad.length === 0 ? 0 : 1;
}
