// plangraph record schedule tracker: build schedule rows (owner, sprint) from the tracker observations of the plan tasks that carry a tracked_by xref.
// The owner is the plan person the local identity map gives for `<obs.sys>:<assignee>` (never a fuzzy match); the sprint is the number the tracker
// sprint name ends with. A row needs both. An existing row is never changed without --overwrite-owner / --overwrite-sprint. Dry run unless --write.
// Tracker text (assignee, status, key) is untrusted and is printed only through ident/fenceInline and one fence per list.
import { resolve } from '../../lib/identity.ts';
import { openStore } from '../../lib/planstore.ts';
import { ident, oneLine } from '../../lib/sanitize.ts';
import { fenceBlock, identityMapOf, needBrain, usage, verbose } from './shared.ts';
import { spErrors } from './integrations.ts';
import { newestObs, obsFor, sprintNo, sysName } from './tracker-obs.ts';
import { pointsOf } from '../../lib/status-derive.ts';
import { syncSprintRows } from './sprint-rows.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Rec = Record<string, unknown>;
const SHOWN = 20;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export async function scheduleTracker(ctx: Ctx, args: Args<{ write?: boolean; 'overwrite-owner'?: boolean; 'overwrite-sprint'?: boolean; sp?: boolean; status?: boolean; sys?: string }>): Promise<number> {
  const v = args.values, out = ctx.io.out;
  try {
    if (v.sys !== undefined && !/^[a-z][a-z0-9_-]*(:[A-Za-z0-9_.-]+)?$/.test(v.sys)) throw usage('--sys needs a tracker system such as jira or jira:eco');
    needBrain(ctx);
    const store = openStore(ctx);
    store.precheck(['schedule', 'ticket']);
    const sr = syncSprintRows(ctx, Boolean(v.write)); if (sr) out(sr.line);
    const tickets = store.readValidated('ticket', {}) as Rec[], xrefs = store.readValidated('xref', {}) as Rec[], schedule = store.readValidated('schedule', {}) as Rec[];
    const numberOf = sprintNo(ctx), map = identityMapOf(ctx), observed = newestObs(ctx), byKey = new Map(tickets.map((t) => [String(t.key), t]));
    const current = new Map<string, number>();
    schedule.forEach((r, i) => { if ((r.version ?? 'current') === 'current') current.set(String(r.key), i); });

    const obsOf = (sys: string, xid: string) => obsFor(observed, sys, xid, v.sys);

    const next = [...schedule], nextTickets = [...tickets];
    const rows: { write: string[]; same: string[]; kept: string[]; unmapped: string[]; noSprint: string[]; epics: string[]; noObs: string[]; sized: string[]; noPoints: string[]; status: string[] } = { write: [], same: [], kept: [], unmapped: [], noSprint: [], epics: [], noObs: [], sized: [], noPoints: [], status: [] };
    const seenKey = new Set<string>();
    const links = xrefs.filter((x) => x.type === 'ticket' && typeof x.sys === 'string' && sysName(x.sys) === 'jira').sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : String(a.xid) < String(b.xid) ? -1 : 1));
    for (const x of links) {
      const key = String(x.id);
      if (!key.includes('/')) { rows.epics.push(key); continue; }
      if (seenKey.has(key)) continue; // one ticket tracked by one key (record link plan --track refuses a second); a repeat is not counted twice
      const o = obsOf(String(x.sys), String(x.xid));
      if (!o) { rows.noObs.push(key); continue; }
      seenKey.add(key);
      const assignee = str(o.fields.assignee), owner = assignee ? resolve(map, `${o.sys}:${assignee}`, assignee) : null, sprint = numberOf(o.fields);
      const at = current.get(key), old = at === undefined ? undefined : (next[at] as Rec);
      if (old === undefined) {
        if (owner === null) rows.unmapped.push(key);
        else if (sprint === null) rows.noSprint.push(key);
        else { next.push({ version: 'current', key, owner, sprint }); rows.write.push(key); }
      } else {
        let row = old, changed = false, differs = false;
        if (owner !== null && owner !== old.owner) { if (v['overwrite-owner']) { row = { ...row, owner }; changed = true; } else differs = true; }
        if (sprint !== null && sprint !== old.sprint) { if (v['overwrite-sprint']) { row = { ...row, sprint }; changed = true; } else differs = true; }
        if (changed) { next[at as number] = row; rows.write.push(key); } else if (differs) rows.kept.push(key); else rows.same.push(key);
      }
      const t = byKey.get(key);
      if (!t) continue;
      let nt = t;
      const pts = pointsOf(o.fields.story_points);
      if (v.sp && (t.sp === null || t.sp === undefined)) { if (pts !== null) { nt = { ...nt, sp: pts }; rows.sized.push(key); } else rows.noPoints.push(key); }
      if (nt !== t) nextTickets[nextTickets.indexOf(t)] = nt;
    }

    out(`schedule from tracker: ${rows.write.length} to write, ${rows.same.length} already scheduled, ${rows.kept.length} kept (plan differs), ${rows.unmapped.length} unmapped assignee, ${rows.noSprint.length} no sprint number, ${rows.epics.length} epics skipped`);
    if (rows.noObs.length) out(`${rows.noObs.length} linked task(s) with no fetched observation (run \`plangraph ingest fetch\`)`);
    if (v.sp) {
      out(`size from tracker: ${rows.sized.length} set (only where the plan has none)${rows.noPoints.length ? `; ${rows.noPoints.length} unsized linked task(s) have no story points in their newest tracker observation` : ''}`);
      if (!rows.sized.length && !rows.noPoints.length) out(`size from tracker: nothing to size: ${rows.noObs.length ? `${rows.noObs.length} linked task(s) have no fetched observation (run \`plangraph ingest fetch\`)` : 'every linked task already has points, or none is linked (record link plan --track)'}`);
    }
    if (v.status) out('status from tracker: nothing stored; a task\'s status is derived from the tracker when the index is built');
    if (verbose(args)) {
      for (const [label, list] of [['to write', rows.write], ['kept (plan differs)', rows.kept], ['unmapped assignee', rows.unmapped], ['no sprint number', rows.noSprint], ['epics skipped', rows.epics]] as const) {
        if (list.length) ctx.io.outBlock(fenceBlock(label, list.slice(0, SHOWN).map((k) => oneLine(k, 120))));
        if (list.length > SHOWN) out(`${list.length - SHOWN} more ${label}`);
      }
      // the unmapped refs, so the owner can map them: tracker text, so shown through ident
      const refs = new Set<string>();
      for (const k of rows.unmapped) { const x = links.find((l) => String(l.id) === k), o = x && obsOf(String(x.sys), String(x.xid)); if (o) refs.add(`${o.sys}:${str(o.fields.assignee)}`); }
      if (refs.size) out(`map with plangraph record link person REF PERSON: ${[...refs].sort().slice(0, SHOWN).map((r) => ident(r, 120)).join(', ')}`);
    }
    const nTickets = rows.sized.length + rows.status.length;
    if (!rows.write.length && !nTickets) return 0;
    if (!v.write) { out(`dry run: nothing written; add --write to write ${rows.write.length} schedule row(s)${nTickets ? ` and update ${new Set([...rows.sized, ...rows.status]).size} ticket(s)` : ''}`); return 0; }
    const entries: Array<{ kind: 'schedule' | 'ticket'; rows: Rec[]; old: Rec[] }> = [];
    if (rows.write.length) entries.push({ kind: 'schedule', rows: next, old: schedule });
    if (nTickets) entries.push({ kind: 'ticket', rows: nextTickets, old: tickets });
    const slots = await import('./plan-slots.ts'), plans = slots.planOf(ctx); // before the write
    store.writeChangedWithDelta(entries, undefined, { validate: true });
    if (rows.write.length) { const line = slots.planSlotsLine(slots.syncPlanSlots(ctx, schedule, next, plans)); if (line !== null) out(line); }
    out(`wrote ${rows.write.length} schedule row(s)${nTickets ? ` and updated ${new Set([...rows.sized, ...rows.status]).size} ticket(s)` : ''}`);
  } catch (e) { spErrors(e); }
  return 0;
}

export const commands: CommandMap = {
  'record schedule tracker': {
    run: scheduleTracker as never, positionals: [0, 0], writes: 'text', guard: 'strict',
    options: { write: { type: 'boolean' }, 'overwrite-owner': { type: 'boolean' }, 'overwrite-sprint': { type: 'boolean' }, sp: { type: 'boolean' }, status: { type: 'boolean' }, sys: { type: 'string', missing: '--sys needs a tracker system such as jira or jira:eco' } },
    summary: 'build schedule rows (owner, sprint) from the fetched tracker tickets of the tasks linked with `record link plan --track`: owner from the identity map, sprint from the sprint name; dry run unless --write; --overwrite-owner/--overwrite-sprint change an existing row; --sp fills empty sizes, --status copies the tracker status; --sys SYS limits the tracker system',
  },
};
