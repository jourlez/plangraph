// plangraph check --drift: the read-only drift report between the plan files and the observation cache (lib/graph/drift.ts). One bounded line
// per finding, then a push list: what the agent would set in the tracker (through the Atlassian connector, after the user approves). Nothing
// is written. Tracker text (the real assignee, status, sprint) is untrusted and is printed inside a fence, never on a finding line.
import { ident, oneLine } from '../../lib/sanitize.ts';
import { aliasSites, dataError, fenceBlock, identityMapOf, needBrain, readJsonInput, usage, verbose } from './shared.ts';
import { withHistoryObs } from './history-obs.ts';
import { openStore } from '../../lib/planstore.ts';
import { effectiveStatuses, planTierStatuses } from './done-source.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { withDerivedStatus } from '../../lib/status-derive.ts';
import type { Ctx, Args } from '../context.ts';
import { buildModel } from '../../lib/model.ts';
import type { Model } from '../../lib/model.ts';
import { verifyPlan } from '../../lib/verify.ts';
import type { CommandMap } from '../registry.ts';

const MAX_LINES = 40, MAX_LINES_V = 500, MAX_PUSH = 20, MAX_JSON = 2000, MAX_STATUSES = 10;
const PUSH_OF: Record<string, string> = { DRIFT_ASSIGNEE: 'assignee', DRIFT_SPRINT: 'sprint', DRIFT_PARENT: 'parent', DRIFT_TITLE: 'title' }; // the plan is authoritative for these two

/** Which pushed fields `check --drift` also reports as drift: the title only when config tracker.push names it, the parent unless tracker.push leaves it out. */
function pushOf(ctx: Ctx): { title: boolean; parent: boolean } {
  const t = (ctx.config() as { tracker?: { push?: unknown } }).tracker, push = Array.isArray(t?.push) ? (t.push as unknown[]) : null;
  return { title: push !== null && push.includes('title'), parent: push === null || push.includes('parent') };
}

/** The rows `check --drift` compares, read from the index: one source for that report and for every command that says what the tracker holds against the plan. */
async function driftInput(ctx: Ctx): Promise<import('../../lib/graph/drift.ts').DriftInput> {
  const { DEFAULT_STALE_DAYS } = await import('../../lib/graph/drift.ts');
  const { closedStatuses } = await import('../../lib/ready.ts');
  const { isoDay } = await import('../../lib/clock.ts');
  const db = ctx.db();
  const cfg = ctx.config() as { graph?: { stale_days?: unknown } }, sd = cfg.graph?.stale_days;
  const staleDays = Number.isSafeInteger(sd) && (sd as number) >= 0 ? (sd as number) : DEFAULT_STALE_DAYS;
  const identities = identityMapOf(ctx);
  const all = (sql: string) => db.all(sql) as never[], plan = planTierStatuses(ctx);
  return {
    tickets: (all('SELECT "key", impl_status, summary, epic FROM ticket') as Array<{ key: string; impl_status: unknown; summary: unknown; epic: unknown }>).map((t) => ({ ...t, jira_status: plan.get(t.key) ?? '' })) as never, // the plan tier alone: drift compares the plan snapshot with the tracker (lib/done.ts)
    schedule: all(`SELECT "key", owner, sprint FROM schedule WHERE version='current'`),
    // a link removed by hand (`record link needs --remove`) counts as settled: the tracker still holding it is not drift, and --from-tracker does not bring it back
    edges: [...all('SELECT consumer, producer FROM edge'), ...(all(`SELECT "key", json_extract(extra, '$.unlinked') AS u FROM ticket WHERE json_extract(extra, '$.unlinked') IS NOT NULL`) as Array<{ key: string; u?: unknown }>).flatMap((t) => (typeof t.u === 'string' ? (JSON.parse(t.u) as string[]) : []).map((producer) => ({ consumer: t.key, producer })))] as never,
    xrefs: all('SELECT "type", "id", sys, xid FROM xref'),
    obs: withHistoryObs(ctx, all('SELECT sys, xid, "type", fields, links, seen FROM obs')) as never, // the cache and the history tier of `ingest source jira`
    check: pushOf(ctx), sprintNo: (await import('./tracker-obs.ts')).sprintNo(ctx), closed: closedStatuses(ctx.config()), staleDays, today: isoDay(ctx.now()), identities, sites: aliasSites(ctx),
  };
}
/** The plan tasks whose tracker issue is closed while the plan still has them open (the DRIFT_DONE findings of `check --drift`), by plan key:
 * the tracker key and its status (untrusted text). Empty when the index holds no tracker observation. */
export async function trackerDoneOpen(ctx: Ctx): Promise<Map<string, { xid: string; status: string }>> {
  const out = new Map<string, { xid: string; status: string }>();
  const { drift } = await import('../../lib/graph/drift.ts');
  for (const f of drift(await driftInput(ctx))) if (f.code === 'DRIFT_DONE' && !out.has(f.key)) out.set(f.key, { xid: f.xid, status: f.ext ?? 'Done' });
  return out;
}

/** The plan lag: the plan tasks (not epics) the tracker has closed while the plan still has them open (`check --drift` DRIFT_DONE), how many and their points. The effective status of a task is
 *  the plan's own when it has one (the tracker answers only for a task whose plan status is empty, and that task is already counted done), so these count as open everywhere (done, forecast, ready) until the plan is updated; this is what says so. */
export async function trackerLag(ctx: Ctx, model: Model): Promise<{ tasks: number; pts: number }> {
  let tasks = 0, pts = 0;
  try {
    const eff = effectiveStatuses(ctx), closed = closedStatuses(model.config);
    for (const key of (await trackerDoneOpen(ctx)).keys()) {
      const t = model.tickets.get(key);
      if (!t || (key.startsWith('sp:') && !key.includes('/')) || closed.has(eff.get(key)?.status ?? '')) continue; // a task the done count already takes from the tracker (empty plan status) does not lag
      tasks++; if (typeof t.sp === 'number' && Number.isFinite(t.sp) && t.sp > 0) pts += t.sp;
    }
  } catch { /* no index or no tracker data: nothing is known to lag */ }
  return { tasks, pts };
}

/** The line that names the plan lag, or null when there is none: `lead` opens the sentence. */
export function lagText(lag: { tasks: number; pts: number }, lead: string): string | null {
  return lag.tasks === 0 ? null : `${lead}the tracker says ${lag.tasks} more task${lag.tasks === 1 ? '' : 's'} (${Math.round(lag.pts * 10) / 10} pts) ${lag.tasks === 1 ? 'is' : 'are'} Done, still open in the plan: plangraph check --drift`;
}

/** The one line that says a plan task is still open in the plan while its tracker issue is closed. */
export const trackerDoneText = (d: { xid: string; status: string }): string => `tracker says ${ident(d.status, 40)} (${ident(d.xid, 60)}): the plan still has it open; run check --drift`;

async function sync(ctx: Ctx, args: Args<{ plan?: boolean }>): Promise<number> {
  if (!args.values.plan) throw usage('usage: plangraph check --drift');
  const { drift, coverage, collapseSites, sprintObserved } = await import('../../lib/graph/drift.ts');
  const input = await driftInput(ctx);
  const found = drift(input), cov = coverage(input), same = collapseSites(input.obs, input.sites);
  const counts: Record<string, number> = {};
  for (const f of found) counts[f.code] = (counts[f.code] ?? 0) + 1;
  // why a task stays open while its kept issue is Done: a later split part (another tracker issue of the same task) is still open; no reason is claimed otherwise
  const partsOpen = new Map<string, string[]>();
  if (counts.DRIFT_DONE) {
    const closedSt = new Set([...input.closed].map((x) => x.toLowerCase())), openIssue = new Set<string>();
    for (const o of input.obs) { let f: unknown = o.fields; if (typeof f === 'string') { try { f = JSON.parse(f); } catch { f = null; } } const st = f !== null && typeof f === 'object' ? (f as Record<string, unknown>).status : ''; if (o.type === 'ticket' && typeof st === 'string' && st !== '' && !closedSt.has(st.toLowerCase())) openIssue.add(o.xid); }
    for (const v of (await import('./check-links.ts')).linkReport(ctx).violators) { const open = v.extra.filter((x) => openIssue.has(x)); if (open.length) partsOpen.set(v.task, open); }
  }
  const why = (f: (typeof found)[number]): string | null => (f.code === 'DRIFT_DONE' && partsOpen.has(f.key) ? `later part ${(partsOpen.get(f.key) as string[]).slice(0, 3).map((x) => oneLine(x, 40)).join(', ')} still open` : null);
  const push = found.filter((f) => PUSH_OF[f.code] && f.ext !== undefined && f.sys.startsWith('jira'));
  // CODE <plan key> <tracker key> [tracker <status>] [plan <state>]: the tracker side is untrusted text, so it goes through ident (a plain word or two stays, anything else is fenced)
  const line = (f: (typeof found)[number]): string => `${f.code} ${oneLine(f.key, 120)} ${ident(f.xid, 60)}${f.ext !== undefined ? ` tracker ${ident(f.ext, 80)}` : ''}${f.plan !== undefined ? ` plan ${oneLine(f.plan, 80)}` : ''}${why(f) !== null ? ` (${why(f)})` : ''}`;
  const pushLine = (f: (typeof found)[number]): string => `push ${oneLine(f.xid, 60)} ${PUSH_OF[f.code]} ${oneLine(f.plan ?? '', 60)}`;

  ctx.io.data?.({
    findings: found.slice(0, MAX_JSON).map((f) => ({ code: f.code, key: oneLine(f.key, 120), sys: oneLine(f.sys, 60), xid: oneLine(f.xid, 120), plan: f.plan === undefined ? null : oneLine(f.plan, 80), observed: f.ext === undefined ? null : oneLine(f.ext, 200), ...(why(f) !== null ? { why: why(f) } : {}) })),
    counts, coverage: cov.map((c) => ({ ...c, sys: oneLine(c.sys, 60), byStatus: Object.fromEntries(Object.entries(c.byStatus).slice(0, MAX_STATUSES).map(([k, n]) => [oneLine(k, 40), n])) })), truncated: Math.max(0, found.length - MAX_JSON), push: push.slice(0, MAX_JSON).map((f) => ({ xid: oneLine(f.xid, 60), field: PUSH_OF[f.code], value: oneLine(f.plan ?? '', 60) })),
  }, { next: [] });
  // what the fetch holds against the plan: counts only (a fetched issue with no plan ticket is not drift); the tracker's status words are fenced
  const printSameSite = (): void => { if (same.copies) ctx.io.out(`${same.copies} cached row(s) repeat an issue held under another label of the same Jira site (${same.labels.map((l) => ident(l, 60)).join(', ')}): drift reads the newest copy once; plangraph ingest drop --sys LABEL removes the old label's rows`); };
  const printCoverage = (): void => {
    for (const c of cov) {
      ctx.io.out(`${oneLine(c.sys, 60)}: ${c.fetched} fetched, ${c.linked} linked to a plan ticket, ${c.fetchedOnly} fetched only, ${c.linkedNotFetched} plan xref(s) not fetched; ${c.tasksWithoutKey} plan task(s) with no Jira key`);
      const st = Object.entries(c.byStatus).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)), shown = st.slice(0, MAX_STATUSES);
      ctx.io.outBlock(fenceBlock(`${oneLine(c.sys, 60)} statuses`, [shown.map(([k, n]) => `${oneLine(k, 40)} ${n}`).join(', ') + (st.length > shown.length ? `, ${st.length - shown.length} more` : '')]));
    }
  };
  // TRACKER_ONLY: a summary of fetched tracker issues with no plan task (at most five keys). Never a finding: it does not change the exit code.
  const printTrackerOnly = (): void => {
    for (const c of cov) if (c.fetchedOnly > 0) ctx.io.out(`TRACKER_ONLY ${oneLine(c.sys, 60)}: ${c.fetchedOnly} tracker issues have no plan task, e.g. ${c.fetchedOnlyKeys.map((k) => ident(k, 60)).join(', ')}`);
  };
  // two hint lines, from counts already held: assignees nobody mapped (UNMAPPED_ASSIGNEE), and a cache that never carried the sprint field
  const printHints = (): void => {
    if (counts.UNMAPPED_ASSIGNEE) ctx.io.out(`${counts.UNMAPPED_ASSIGNEE} assignees are unmapped: run plangraph status --identities --propose`);
    const sp = sprintObserved(input);
    if (sp.held > 0 && sp.withSprint === 0) ctx.io.out('sprint drift not checked: the fetched issues carry no sprint field; request the sprint field');
  };
  if (!found.length) { ctx.io.out('no drift'); printSameSite(); printCoverage(); printTrackerOnly(); printHints(); return 0; }
  const cap = verbose(args) ? MAX_LINES_V : MAX_LINES, shown = found.slice(0, cap);
  // the output is bounded to 40 lines in all (src/cli.ts), so every summary line (counts, coverage, TRACKER_ONLY, the hints) comes BEFORE the list of findings and the one
  // "... M more" tail comes last: a cut can only take findings, never a summary line
  ctx.io.out(`${found.length} drift finding(s): ${Object.entries(counts).map(([c, n]) => `${c} ${n}`).join(', ')}${found.length > shown.length ? `; listing ${shown.length}, ${verbose(args) ? 'the most -v lists' : '-v lifts the cap'}, --json lists all` : ''}`);
  printSameSite();
  printCoverage();
  printTrackerOnly();
  printHints();
  if (counts.UNMAPPED_ASSIGNEE) ctx.io.out('UNMAPPED_ASSIGNEE: no mapping in cache/identities.json for the assignee (refs read jira:ALIAS:NAME, a mapping under another alias also counts)');
  for (const f of shown) ctx.io.out(line(f));
  const bySys = new Map<string, string[]>();
  for (const f of shown) if (f.ext !== undefined) { const l = bySys.get(f.sys), t = `${oneLine(f.key, 120)} ${f.code} observed ${oneLine(f.ext, 200)}`; if (l) l.push(t); else bySys.set(f.sys, [t]); }
  for (const s of [...bySys.keys()].sort()) ctx.io.outBlock(fenceBlock(oneLine(s, 60), bySys.get(s) as string[]));
  const pushed = push.slice(0, MAX_PUSH);
  if (pushed.length) { ctx.io.out('push list (apply after approval):'); for (const f of pushed) ctx.io.out(pushLine(f)); }
  if (push.length > pushed.length) ctx.io.out(`truncated ${push.length - pushed.length} push line(s)`);
  if (found.length > shown.length) ctx.io.out(`... ${found.length - shown.length} more findings not listed`);
  return 1; // a drift finding is a negative answer: exit 1
}

/** The Lag each task declares (its plan's `**Lag:**` line, kept on the ticket). */
const lagsOf = (tickets: ReadonlyArray<Record<string, unknown>>): Map<string, number> => new Map(tickets.flatMap((t) => (typeof t.lag === 'number' && t.lag > 0 ? [[String(t.key), t.lag] as const] : [])));

/** `record link needs CONSUMER PRODUCER [--why TEXT | --remove]`: one edge by hand (CONSUMER needs PRODUCER). Keys are matched exactly. */
function oneNeed(ctx: Ctx, consumer: string, producer: string, remove: boolean, why: string | undefined, gap: number | undefined): number {
  needBrain(ctx);
  const store = openStore(ctx), tickets = store.readValidated('ticket', {}) as Array<Record<string, unknown>>, have = new Set(tickets.map((t) => String(t.key))), lag = gap ?? lagsOf(tickets).get(consumer);
  if (gap !== undefined && !(Number.isInteger(gap) && gap >= 1 && gap <= 99)) throw usage('--lag is a whole number of sprints from 1 to 99');
  const there = (store.readKind('edge', { defaults: false }) as Array<Record<string, unknown>>).find((e) => e.consumer === consumer && e.producer === producer);
  const unknown = [consumer, producer].filter((k) => !have.has(k));
  if (unknown.length && !(remove && there)) throw usage(`no such ticket: ${unknown.map((k) => ident(k, 120)).join(', ')}`); // a link that is stored can always be taken out, also when one end was dropped from the plan since
  if (consumer === producer) throw usage('a task cannot need itself');
  const name = `${ident(consumer, 120)} needs ${ident(producer, 120)}`;
  const unlinked = (on: boolean): void => { // kept on the consumer, so a removal outlives the tracker's copy of the link
    const t = tickets.find((x) => String(x.key) === consumer);
    if (t === undefined) return; // the consumer was dropped from the plan: it holds no removal list
    const was = Array.isArray(t.unlinked) ? (t.unlinked as string[]) : [];
    if (was.includes(producer) === on) return;
    const list = on ? [...was, producer].sort() : was.filter((p) => p !== producer), { unlinked: _gone, ...rest } = t;
    store.writeChangedWithDelta([{ kind: 'ticket', rows: tickets.map((x) => (x === t ? { ...rest, ...(list.length ? { unlinked: list } : {}) } : x)) as never, old: tickets as never }], undefined, { validate: true });
  };
  if (remove) {
    if (!there) { ctx.io.out(`no link to remove: the plan does not hold "${name}"`); return 1; }
    store.removeRows('edge', [{ consumer, producer }], { precheck: true });
    unlinked(true);
    ctx.io.out(`removed: ${name}; run plangraph maintain build, then plangraph check`);
    return 0;
  }
  if (there && gap !== undefined) { // the gap of an existing link: the row is rewritten, its kind and note stay
    store.removeRows('edge', [{ consumer, producer }], { precheck: true });
    store.addRows('edge', [{ ...there, lag: gap }], { precheck: true });
    ctx.io.out(`lag ${gap}: ${name}; run plangraph maintain build, then plangraph check`);
    return 0;
  }
  unlinked(false);
  if (there) { ctx.io.out(`already recorded: ${name}`); return 0; }
  store.addRows('edge', [{ consumer, producer, kind: 'manual', note: oneLine(why ?? '', 200) || 'added by hand', ...(lag ? { lag } : {}) }], { precheck: true });
  ctx.io.out(`recorded: ${name}; run plangraph maintain build, then plangraph check`);
  return 0;
}

const FILE_FIELDS: ReadonlySet<string> = new Set(['consumer', 'producer', 'why', 'lag', 'remove']), MAX_FILE_LINKS = 5000, MAX_BREAKS = 20;
const FILE_SHAPE = 'a JSON array of {"consumer": KEY, "producer": KEY, "why": TEXT, "lag": N, "remove": true} objects (why, lag and remove are optional)';
/** `record link needs --from FILE [--dry-run]`: every link of FILE added or removed in one write (one index update). All entries are checked first: when one is wrong nothing is written and each wrong entry is
 *  listed with its reason (exit 2). An entry is wrong when it is not an object of the known fields, names a ticket the plan does not hold, names one ticket twice, repeats a pair, removes a link that is not there,
 *  or adds a link that would close a loop. The ordering rules the new links break in the current schedule (HANDOFF, checked by lib/verify.ts) are listed, with and without --dry-run: they do not stop the write,
 *  because a link states a fact and the schedule is repaired after it. */
function manyNeeds(ctx: Ctx, file: string, dry: boolean): number {
  needBrain(ctx);
  const input = readJsonInput(file, 'links file', undefined, { expect: `expected ${FILE_SHAPE}` });
  if (!Array.isArray(input)) throw dataError(`links file: expected ${FILE_SHAPE}`);
  if (input.length > MAX_FILE_LINKS) throw dataError(`links file: ${input.length} entries, the limit is ${MAX_FILE_LINKS}`);
  type Row = Record<string, unknown>;
  const store = openStore(ctx), tickets = store.readValidated('ticket', {}) as Row[], have = new Set(tickets.map((t) => String(t.key))), lags = lagsOf(tickets);
  const edges = store.readKind('edge', { defaults: false }) as Row[], pair = (c: unknown, p: unknown): string => `${String(c)}\u0000${String(p)}`;
  const stored = new Map(edges.map((e) => [pair(e.consumer, e.producer), e])), listed = new Set<string>(), problems: string[] = [];
  const adds: Array<{ n: number; consumer: string; producer: string; why: string; lag: number | undefined }> = [], removes = new Map<string, { consumer: string; producer: string }>();
  input.forEach((raw: unknown, i: number) => {
    const bad = (why: string): void => { problems.push(`entry ${i + 1}: ${why}`); };
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { bad('not an object'); return; }
    const r = raw as Row, c = r.consumer, p = r.producer, extra = Object.keys(r).find((k) => !FILE_FIELDS.has(k));
    if (extra !== undefined) { bad(`unknown field ${ident(extra, 40)}`); return; }
    if (typeof c !== 'string' || typeof p !== 'string' || c === '' || p === '') { bad('consumer and producer must be ticket keys'); return; }
    const unknown = [c, p].filter((k) => !have.has(k));
    if (unknown.length && !(r.remove === true && stored.has(pair(c, p)))) { bad(`no such ticket: ${unknown.map((k) => ident(k, 120)).join(', ')}`); return; }
    if (c === p) { bad(`${ident(c, 120)} cannot need itself`); return; }
    if (listed.has(pair(c, p))) { bad(`${ident(c, 120)} needs ${ident(p, 120)} is listed twice`); return; }
    listed.add(pair(c, p));
    if (r.remove !== undefined && typeof r.remove !== 'boolean') { bad('remove must be true or false'); return; }
    if (r.why !== undefined && typeof r.why !== 'string') { bad('why must be text'); return; }
    if (r.lag !== undefined && !(Number.isInteger(r.lag) && (r.lag as number) >= 1 && (r.lag as number) <= 99)) { bad('lag is a whole number of sprints from 1 to 99'); return; }
    if (r.remove === true) {
      if (r.why !== undefined || r.lag !== undefined) { bad('an entry that removes a link takes no why and no lag'); return; }
      if (!stored.has(pair(c, p))) { bad(`no link to remove: the plan does not hold "${ident(c, 120)} needs ${ident(p, 120)}"`); return; }
      removes.set(pair(c, p), { consumer: c, producer: p });
    } else adds.push({ n: i + 1, consumer: c, producer: p, why: typeof r.why === 'string' ? r.why : '', lag: r.lag as number | undefined });
  });
  // loops: the links that stay, then each new link in file order (a link whose producer already needs its consumer would close one); a restated link adds nothing, so it closes none
  const needs = new Map<string, Set<string>>(), link = (c: string, p: string): void => { const set = needs.get(c) ?? new Set<string>(); set.add(p); needs.set(c, set); };
  for (const [k, e] of stored) if (!removes.has(k)) link(String(e.consumer), String(e.producer));
  const reaches = (from: string, to: string): boolean => { const seen = new Set([from]), stack = [from]; while (stack.length) { const u = stack.pop() as string; if (u === to) return true; for (const p of needs.get(u) ?? []) if (!seen.has(p)) { seen.add(p); stack.push(p); } } return false; };
  for (const a of adds.filter((x) => !stored.has(pair(x.consumer, x.producer)))) { if (reaches(a.producer, a.consumer)) problems.push(`entry ${a.n}: ${ident(a.consumer, 120)} needs ${ident(a.producer, 120)} would close a loop (${ident(a.producer, 120)} already needs ${ident(a.consumer, 120)})`); else link(a.consumer, a.producer); }
  if (problems.length) {
    problems.sort((x, y) => Number(/^entry (\d+)/.exec(x)?.[1]) - Number(/^entry (\d+)/.exec(y)?.[1]));
    for (const p of problems) ctx.io.out(p);
    throw dataError(`links file: ${problems.length} of ${input.length} entries are wrong; nothing was written`);
  }
  // what changes: a new pair, a pair whose gap changes, a pair that is already there (left alone), a removed pair
  const fresh = adds.filter((a) => !stored.has(pair(a.consumer, a.producer))), regap = adds.filter((a) => stored.has(pair(a.consumer, a.producer)) && a.lag !== undefined && a.lag !== stored.get(pair(a.consumer, a.producer))?.lag);
  const same = adds.length - fresh.length - regap.length, changed = new Map(regap.map((a) => [pair(a.consumer, a.producer), a.lag as number]));
  const next: Row[] = [...edges.filter((e) => !removes.has(pair(e.consumer, e.producer))).map((e) => (changed.has(pair(e.consumer, e.producer)) ? { ...e, lag: changed.get(pair(e.consumer, e.producer)) as number } : e)),
    ...fresh.map((a) => { const lag = a.lag ?? lags.get(a.consumer); return { consumer: a.consumer, producer: a.producer, kind: 'manual', note: oneLine(a.why, 200) || 'added by hand', ...(lag ? { lag } : {}) }; })];
  // the removal list of each consumer (kept so a removal outlives the tracker's copy of the link): a removed pair joins it, an added pair leaves it
  const off = new Map<string, Set<string>>(), on = new Map<string, Set<string>>(), into = (m: Map<string, Set<string>>, c: string, p: string): void => { const set = m.get(c) ?? new Set<string>(); set.add(p); m.set(c, set); };
  for (const r of removes.values()) into(off, r.consumer, r.producer);
  for (const a of adds) into(on, a.consumer, a.producer);
  const nextTickets = tickets.map((t) => {
    const key = String(t.key), was = Array.isArray(t.unlinked) ? (t.unlinked as string[]) : [], list = [...new Set([...was.filter((p) => !on.get(key)?.has(p)), ...(off.get(key) ?? [])])].sort();
    if (list.length === was.length && list.every((p, i) => p === was[i])) return t;
    const { unlinked: _gone, ...rest } = t;
    return { ...rest, ...(list.length ? { unlinked: list } : {}) };
  });
  // the ordering rules the links break in the schedule as it is now
  const schedule = store.readKind('schedule', { defaults: false }) as Row[], config = ctx.config();
  const seen = withDerivedStatus(ctx.dir, store, tickets as Array<Row & { key: string }>, closedStatuses(config)); // the status is derived, never stored: a producer Done in the tracker binds nothing, as in check. Read-only: never written
  const handoffs = (rows: Row[]): Set<string> => new Set(verifyPlan(buildModel({ tickets: seen, edges: rows, schedule, config } as never)).filter((v) => v.code === 'HANDOFF').map((v) => `HANDOFF ${ident(String(v.key), 120)}: ${oneLine(v.detail, 200)}`));
  const before = handoffs(edges), breaks = [...handoffs(next)].filter((v) => !before.has(v)).sort();
  const head = `links file: ${input.length} entries: ${fresh.length} to add, ${removes.size} to remove, ${regap.length} lag change${regap.length === 1 ? '' : 's'}, ${same} already recorded`;
  for (const b of breaks.slice(0, MAX_BREAKS)) ctx.io.out(`breaks: ${b}`);
  if (breaks.length > MAX_BREAKS) ctx.io.out(`breaks: ... and ${breaks.length - MAX_BREAKS} more`);
  const data = { entries: input.length, add: fresh.length, remove: removes.size, lag: regap.length, same, breaks: breaks.length };
  if (dry) { ctx.io.out(`${head}; ${breaks.length} ordering rule${breaks.length === 1 ? '' : 's'} broken in the current schedule; dry run, nothing written`); ctx.io.data?.({ ...data, written: false }, { next: [] }); return 0; }
  if (!fresh.length && !removes.size && !regap.length && nextTickets.every((t, i) => t === tickets[i])) { ctx.io.out(`${head}; nothing to write`); ctx.io.data?.({ ...data, written: false }, { next: [] }); return 0; }
  store.writeChangedWithDelta([{ kind: 'ticket', rows: nextTickets as never, old: tickets as never }], { kind: 'edge', old: edges as never, next: next as never }, { validate: true }); // edges as a delta: they were read before the store lock, and a link another process added since stays
  ctx.io.out(`${head}; written${breaks.length ? `; ${breaks.length} ordering rule${breaks.length === 1 ? '' : 's'} broken in the current schedule: run plangraph check` : '; run plangraph check'}`);
  ctx.io.data?.({ ...data, written: true }, { next: ['plangraph check'] });
  return 0;
}

/** `record link needs --from-tracker [--write]`: adopt the tracker's "A blocks B" links as plan edges (`B needs A`, kind `tracker_blocks`) for every pair `check --drift` reports
 *  as a DRIFT_LINK. The tracker stays the source of those dependencies; the edges are ordinary rows of edges.jsonl, so `check`, `try` and the solver see them. A dry run unless --write. */
async function linkNeeds(ctx: Ctx, args: Args<{ 'from-tracker'?: boolean; write?: boolean; remove?: boolean; why?: string; lag?: number; from?: string; 'dry-run'?: boolean }>): Promise<number> {
  const keys = args.positionals, v = args.values;
  if (v.from !== undefined) {
    if (keys.length || v['from-tracker'] || v.write || v.remove || v.why !== undefined || v.lag !== undefined) throw usage('usage: plangraph record link needs --from FILE [--dry-run] (no other argument: the file names each link, its reason, its gap and whether it is removed)');
    return manyNeeds(ctx, v.from, v['dry-run'] === true);
  }
  if (v['dry-run']) throw usage('--dry-run goes with --from FILE');
  if (keys.length === 2 && !args.values['from-tracker']) return oneNeed(ctx, keys[0] as string, keys[1] as string, args.values.remove === true, args.values.why, args.values.lag);
  if (keys.length || !args.values['from-tracker']) throw usage('usage: plangraph record link needs CONSUMER PRODUCER [--why TEXT | --remove], record link needs --from FILE [--dry-run], or record link needs --from-tracker [--write]');
  needBrain(ctx);
  const { drift } = await import('../../lib/graph/drift.ts');
  const found = drift(await driftInput(ctx)).filter((f) => f.code === 'DRIFT_LINK' && f.needs !== undefined);
  const rows = found.map((f) => {
    const xid = /^([A-Za-z0-9][A-Za-z0-9_.:-]{0,40}) blocks it/.exec(f.plan ?? '')?.[1];
    return { consumer: f.key, producer: f.needs as string, kind: 'tracker_blocks', note: xid ? `${xid} blocks this in the tracker` : 'blocked in the tracker' };
  });
  if (!rows.length) { ctx.io.out('no tracker link is missing from the plan, nothing to add'); ctx.io.data?.({ missing: 0, written: 0 }, { next: [] }); return 0; }
  const people = new Set(rows.map((r) => r.consumer));
  const head = `${rows.length} plan edge(s) missing for ${people.size} task(s): the tracker holds a "blocks" link for each`;
  for (const r of rows.slice(0, 10)) ctx.io.out(`${oneLine(r.consumer, 120)} needs ${oneLine(r.producer, 120)} (${oneLine(r.note, 80)})`);
  if (rows.length > 10) ctx.io.out(`... and ${rows.length - 10} more`);
  if (!args.values.write) { ctx.io.out(`${head}; dry run, nothing written; add --write to record them as edges of kind tracker_blocks`); ctx.io.data?.({ missing: rows.length, written: 0 }, { next: [] }); return 0; }
  const store = openStore(ctx);
  const lags = lagsOf(openStore(ctx).readKind('ticket', { defaults: false }) as Array<Record<string, unknown>>);
  store.addRows('edge', rows.map((r) => ({ ...r, ...(lags.has(r.consumer) ? { lag: lags.get(r.consumer) as number } : {}) })), { precheck: true });
  ctx.io.out(`${head}; wrote ${rows.length} edge(s) of kind tracker_blocks; run plangraph maintain build, then plangraph check`);
  ctx.io.data?.({ missing: rows.length, written: rows.length }, { next: ['plangraph maintain build'] });
  return 0;
}

export const commands: CommandMap = {
  needs: {
    run: linkNeeds as never, positionals: [0, 2], writes: 'text', guard: 'soft', options: { 'from-tracker': { type: 'boolean' }, write: { type: 'boolean' }, remove: { type: 'boolean' }, why: { type: 'string' }, lag: { type: 'integer' }, from: { type: 'string' }, 'dry-run': { type: 'boolean' } },
    summary: 'CONSUMER PRODUCER [--why TEXT] [--lag N] | --remove: add or take out one edge by hand; --from FILE [--dry-run]: every link of a JSON file in one write, nothing written when an entry is wrong; --from-tracker [--write]: record the tracker\'s "A blocks B" links the plan lacks as plan edges (B needs A, kind tracker_blocks); a dry run unless --write',
  },
  sync: {
    run: sync as never, positionals: [0, 0], writes: 'none', guard: 'strict', options: { plan: { type: 'boolean' } },
    summary: '--plan: read-only drift report between the plan files and the observation cache (DRIFT_ASSIGNEE, DRIFT_SPRINT, DRIFT_DONE, DRIFT_OPEN, DRIFT_LINK, XREF_STALE, XREF_ORPHAN; TRACKER_ONLY is a summary line, not a finding) with a tracker push list; exits 1 when any finding exists; config.graph.stale_days (default 14)',
  },
};
