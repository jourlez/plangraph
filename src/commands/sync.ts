// plangraph check --drift: the read-only drift report between the plan files and the observation cache (lib/graph/drift.ts). One bounded line
// per finding, then a push list: what the agent would set in the tracker (through the Atlassian connector, after the user approves). Nothing
// is written. Tracker text (the real assignee, status, sprint) is untrusted and is printed inside a fence, never on a finding line.
import { ident, oneLine } from '../../lib/sanitize.ts';
import { PlangraphError } from '../errors.ts';
import { aliasSites, fenceBlock, identityMapOf, usage, verbose } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const MAX_LINES = 40, MAX_LINES_V = 500, MAX_PUSH = 20, MAX_JSON = 2000, MAX_STATUSES = 10;
const PUSH_OF: Record<string, string> = { DRIFT_ASSIGNEE: 'assignee', DRIFT_SPRINT: 'sprint' }; // the plan is authoritative for these two

/** The rows `check --drift` compares, read from the index: one source for that report and for every command that says what the tracker holds against the plan. */
async function driftInput(ctx: Ctx): Promise<import('../../lib/graph/drift.ts').DriftInput> {
  const { DEFAULT_STALE_DAYS } = await import('../../lib/graph/drift.ts');
  const { closedStatuses } = await import('../../lib/ready.ts');
  const { isoDay } = await import('../../lib/clock.ts');
  const db = ctx.db();
  if (db.older) throw new PlangraphError('STALE', 'the index was built by an older plangraph', { hint: 'run `plangraph maintain build`' });
  const cfg = ctx.config() as { graph?: { stale_days?: unknown } }, sd = cfg.graph?.stale_days;
  const staleDays = Number.isSafeInteger(sd) && (sd as number) >= 0 ? (sd as number) : DEFAULT_STALE_DAYS;
  const identities = identityMapOf(ctx);
  const all = (sql: string) => db.all(sql) as never[];
  return {
    tickets: all('SELECT "key", jira_status, impl_status FROM ticket'),
    schedule: all(`SELECT "key", owner, sprint FROM schedule WHERE version='current'`),
    edges: all('SELECT consumer, producer FROM edge'),
    xrefs: all('SELECT "type", "id", sys, xid FROM xref'),
    obs: all('SELECT sys, xid, "type", fields, links, seen FROM obs'),
    closed: closedStatuses(ctx.config()), staleDays, today: isoDay(ctx.now()), identities, sites: aliasSites(ctx),
  };
}
/** The plan tasks whose tracker issue is closed while the plan still has them open (the DRIFT_DONE findings of `check --drift`), by plan key:
 * the tracker key and its status (untrusted text). Empty when the index is older or holds no tracker observation. */
export async function trackerDoneOpen(ctx: Ctx): Promise<Map<string, { xid: string; status: string }>> {
  const out = new Map<string, { xid: string; status: string }>();
  if (ctx.db().older) return out;
  const { drift } = await import('../../lib/graph/drift.ts');
  for (const f of drift(await driftInput(ctx))) if (f.code === 'DRIFT_DONE' && !out.has(f.key)) out.set(f.key, { xid: f.xid, status: f.ext ?? 'Done' });
  return out;
}

/** The one line that says a plan task is still open in the plan while its tracker issue is closed. */
export const trackerDoneText = (d: { xid: string; status: string }): string => `tracker says ${ident(d.status, 40)} (${ident(d.xid, 60)}): the plan still has it open; run check --drift`;

async function sync(ctx: Ctx, args: Args<{ plan?: boolean }>): Promise<number> {
  if (!args.values.plan) throw usage('usage: plangraph check --drift');
  const { drift, coverage, collapseSites } = await import('../../lib/graph/drift.ts');
  const input = await driftInput(ctx);
  const found = drift(input), cov = coverage(input), same = collapseSites(input.obs, input.sites);
  const counts: Record<string, number> = {};
  for (const f of found) counts[f.code] = (counts[f.code] ?? 0) + 1;
  const push = found.filter((f) => PUSH_OF[f.code] && f.ext !== undefined && f.sys.startsWith('jira'));
  // CODE <plan key> <tracker key> [tracker <status>] [plan <state>]: the tracker side is untrusted text, so it goes through ident (a plain word or two stays, anything else is fenced)
  const line = (f: (typeof found)[number]): string => `${f.code} ${oneLine(f.key, 120)} ${ident(f.xid, 60)}${f.ext !== undefined ? ` tracker ${ident(f.ext, 80)}` : ''}${f.plan !== undefined ? ` plan ${oneLine(f.plan, 80)}` : ''}`;
  const pushLine = (f: (typeof found)[number]): string => `push ${oneLine(f.xid, 60)} ${PUSH_OF[f.code]} ${oneLine(f.plan ?? '', 60)}`;

  ctx.io.data?.({
    findings: found.slice(0, MAX_JSON).map((f) => ({ code: f.code, key: oneLine(f.key, 120), sys: oneLine(f.sys, 60), xid: oneLine(f.xid, 120), plan: f.plan === undefined ? null : oneLine(f.plan, 80), observed: f.ext === undefined ? null : oneLine(f.ext, 200) })),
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
  if (!found.length) { ctx.io.out('no drift'); printSameSite(); printCoverage(); printTrackerOnly(); return 0; }
  const cap = verbose(args) ? MAX_LINES_V : MAX_LINES, shown = found.slice(0, cap);
  // the summary comes first: the output is bounded to 40 lines in all (src/cli.ts), so a line after a long list is a line nobody sees, and this one says how much is not listed
  ctx.io.out(`${found.length} drift finding(s): ${Object.entries(counts).map(([c, n]) => `${c} ${n}`).join(', ')}${found.length > shown.length ? `; listing ${shown.length}, ${verbose(args) ? 'the most -v lists' : '-v lifts the cap'}, --json lists all` : ''}`);
  for (const f of shown) ctx.io.out(line(f));
  if (counts.UNMAPPED_ASSIGNEE) ctx.io.out(`${counts.UNMAPPED_ASSIGNEE} UNMAPPED_ASSIGNEE: no mapping in cache/identities.json for the assignee (refs read jira:ALIAS:NAME, a mapping under another alias also counts); plangraph status --identities --propose lists them`);
  const bySys = new Map<string, string[]>();
  for (const f of shown) if (f.ext !== undefined) { const l = bySys.get(f.sys), t = `${oneLine(f.key, 120)} ${f.code} observed ${oneLine(f.ext, 200)}`; if (l) l.push(t); else bySys.set(f.sys, [t]); }
  for (const s of [...bySys.keys()].sort()) ctx.io.outBlock(fenceBlock(oneLine(s, 60), bySys.get(s) as string[]));
  const pushed = push.slice(0, MAX_PUSH);
  if (pushed.length) { ctx.io.out('push list (apply after approval):'); for (const f of pushed) ctx.io.out(pushLine(f)); }
  if (push.length > pushed.length) ctx.io.out(`truncated ${push.length - pushed.length} push line(s)`);
  printSameSite();
  printCoverage();
  printTrackerOnly();
  return 1; // a drift finding is a negative answer: exit 1
}

export const commands: CommandMap = {
  sync: {
    run: sync as never, positionals: [0, 0], writes: 'none', guard: 'strict', options: { plan: { type: 'boolean' } },
    summary: '--plan: read-only drift report between the plan files and the observation cache (DRIFT_ASSIGNEE, DRIFT_SPRINT, DRIFT_DONE, DRIFT_OPEN, DRIFT_LINK, XREF_STALE, XREF_ORPHAN; TRACKER_ONLY is a summary line, not a finding) with a tracker push list; exits 1 when any finding exists; config.graph.stale_days (default 14)',
  },
};
