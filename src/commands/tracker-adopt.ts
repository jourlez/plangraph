// plangraph ingest adopt: plan tasks from the tracker issues the plan lacks. The scope is the open issues under the named epics (or every open issue with
// --all-open); the issues are the observations already fetched (`ingest fetch`, `ingest source jira`). A preview unless --write. Each issue becomes the task
// `sp:adopt-<epic>/<ISSUE-KEY>` under an epic ticket `sp:adopt-<epic>`, linked to its issue by a tracked_by xref, with the points, the blockers (as edges between
// adopted tasks), and then the owner and sprint (the assignee becomes a plan person first). Safe to run again: an issue already linked is skipped, a row is never rewritten.
import { identityMapOf, needBrain, usage, fenceBlock } from './shared.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { writeIdentityMap } from '../../lib/identity.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { pointsOf } from '../../lib/status-derive.ts';
import { newestObs, sysName } from './tracker-obs.ts';
import { scheduleTracker } from './schedule-tracker.ts';
import { scanHistory } from '../../lib/history/shards.ts';
import path from 'node:path';
import { checkOut } from '../../lib/docs/registry.ts';
import { realFs } from '../../lib/docs/realfs.ts';
import { acceptanceSection, criteriaDoc } from '../../lib/tracker-criteria.ts';
import { commands as ingestCmds } from './ingest.ts';
import { spErrors } from './integrations.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Rec = Record<string, unknown>;
const KEY = /^[A-Z][A-Z0-9_]{0,23}-\d{1,9}$/;
const PERSON_ID = /^[a-z0-9][a-z0-9-]{0,59}$/;
const SHOWN = 25;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const slug = (s: string): string => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 59).replace(/-+$/, '');

interface Adopt { epic?: string[]; 'all-open'?: boolean; 'include-closed'?: boolean; write?: boolean; criteria?: boolean; sys?: string }

/** The acceptance criteria of the issues in scope (history tier descriptions, `ingest source jira`): each issue's become a document under the generated-documents folder, loaded as
 * requirements and linked (`satisfies`) to the issue's task, whether it was adopted now or earlier. One summary line, never one warning per file. */
async function adoptCriteria(ctx: Ctx, issues: ReadonlyArray<{ xid: string; fields: Rec }>, write: boolean): Promise<void> {
  const want = new Map(issues.map((o) => [`jira:${o.xid}`, o])), docs: Array<{ key: string; rel: string; text: string }> = [];
  const out = checkOut(ctx.config());
  let sections = 0, bare = 0;
  scanHistory(ctx.dir, 'work_item_detail', (r) => {
    const o = want.get(String(r.id)), section = o && typeof r.description === 'string' ? acceptanceSection(r.description) : '';
    if (!o || section === '') return;
    sections++;
    const text = criteriaDoc(o.xid, str(o.fields.title) || str(o.fields.summary), section);
    if (text === '') bare++; else docs.push({ key: o.xid, rel: `${out}/tracker/${o.xid}.md`, text });
  });
  docs.sort((a, b) => (a.rel < b.rel ? -1 : 1));
  const without = bare ? `; ${bare} section(s) hold no bullet, checkbox or numbered line` : '';
  if (!write || !docs.length) { ctx.io.out(`criteria: ${sections} of ${issues.length} issue(s) in scope have an acceptance criteria section${without}`); return; }
  const fsx = realFs(ctx.root);
  fsx.mkdirp(`${out}/tracker`);
  for (const d of docs) fsx.write(d.rel, d.text);
  const quiet = { ...ctx, io: { ...ctx.io, out: () => {}, outBlock: () => {}, data: () => {} } } as Ctx;
  await (ingestCmds.ingest as { run: (c: Ctx, a: unknown) => Promise<number> }).run(quiet, { positionals: ['requirements', ...docs.map((d) => path.join(ctx.root, d.rel))], values: {} });
  const store = openStore(ctx), bySource = new Map(docs.map((d) => [d.rel, d.key]));
  const taskOf = new Map(store.readKind('xref', { defaults: false }).filter((x) => x.type === 'ticket' && sysName(String(x.sys)) === 'jira').map((x) => [String(x.xid), String(x.id)]));
  const links = store.readKind('link', { defaults: false }), have = new Set(links.map((l) => `${String(l.from)}\0${String(l.rel)}\0${String(l.to)}`)), add: Rec[] = [];
  let loaded = 0;
  for (const r of store.readKind('requirement', { defaults: false })) {
    const key = bySource.get(String(r.source ?? '').split('#')[0] as string);
    if (key === undefined || r.status === 'dropped') continue;
    loaded++;
    const task = taskOf.get(key);
    if (task !== undefined && !have.has(`${task}\0satisfies\0${String(r.id)}`)) add.push({ from: task, from_type: 'ticket', rel: 'satisfies', to: String(r.id), to_type: 'requirement', attrs: { conf: 1, why: 'tracker' } });
  }
  if (add.length) store.addRows('link', add as never, { precheck: true });
  ctx.io.out(`criteria: ${loaded} loaded from ${docs.length} issue(s), ${add.length} newly linked to their tasks${without}`);
}

async function adopt(ctx: Ctx, args: Args<Adopt>): Promise<number> {
  const v = args.values, out = ctx.io.out;
  try {
    const epics = v.epic ?? [];
    if (!epics.length && !v['all-open']) throw usage('usage: plangraph ingest adopt (--epic KEY... | --all-open) [--include-closed] [--sys jira:NAME] [--write]');
    for (const e of epics) if (!KEY.test(e)) throw usage(`--epic ${oneLine(e, 40)} is not a tracker key such as ABC-12`);
    needBrain(ctx);
    const store = openStore(ctx), closed = closedStatuses(ctx.config());
    const tickets = store.readValidated('ticket', {}) as Rec[], xrefs = store.readValidated('xref', {}) as Rec[], edges = store.readValidated('edge', {}) as Rec[];
    const tracked = new Set(xrefs.filter((x) => x.type === 'ticket' && typeof x.sys === 'string' && sysName(x.sys) === 'jira').map((x) => String(x.xid)));
    const obs = [...newestObs(ctx).values()].filter((o) => sysName(o.sys) === 'jira' && (v.sys === undefined || o.sys === v.sys));
    if (!obs.length) { out('adopt: no fetched tracker issue (run `plangraph ingest fetch` or `plangraph ingest source jira`)'); return 0; }
    const byKey = new Map(obs.map((o) => [o.xid, o])), epicSet = new Set(epics);
    const isEpic = (o: (typeof obs)[number]): boolean => /epic/i.test(str(o.fields.issue_type));
    const scoped = obs.filter((o) => !isEpic(o) && (epicSet.size ? epicSet.has(str(o.fields.parent)) : true) && (v['include-closed'] || !closed.has(str(o.fields.status))));
    const fresh = scoped.filter((o) => !tracked.has(o.xid)).sort((a, b) => (a.xid < b.xid ? -1 : 1));
    const epicOf = (o: (typeof obs)[number]): string => slug(str(o.fields.parent)) || 'none';
    const keyOf = (o: (typeof obs)[number]): string => `sp:adopt-${epicOf(o)}/${o.xid}`;
    const adoptedKey = new Map(fresh.map((o) => [o.xid, keyOf(o)]));
    // blockers: an issue that blocks another is its producer; only between issues of this run or tasks already adopted earlier (one run per scope is the normal case)
    const have = new Map(xrefs.filter((x) => x.type === 'ticket' && sysName(String(x.sys)) === 'jira').map((x) => [String(x.xid), String(x.id)]));
    const keyFor = (x: string): string | undefined => adoptedKey.get(x) ?? have.get(x);
    const newEdges: Rec[] = [];
    const edgeSeen = new Set(edges.map((e) => `${String(e.consumer)}\0${String(e.producer)}`));
    for (const o of scoped) {
      const consumerOf = (blocked: string): void => {
        const prod = keyFor(o.xid), cons = keyFor(blocked);
        if (!prod || !cons || prod === cons || edgeSeen.has(`${cons}\0${prod}`) || (!adoptedKey.has(o.xid) && !adoptedKey.has(blocked))) return;
        edgeSeen.add(`${cons}\0${prod}`); newEdges.push({ consumer: cons, producer: prod, kind: 'plan_need', note: `tracker: ${o.xid} blocks ${blocked}` });
      };
      const raw = (o.links ?? []) as Array<{ rel?: string; xid?: string }>;
      for (const l of raw) if (l.rel === 'x-jira/blocks' && typeof l.xid === 'string' && byKey.has(l.xid)) consumerOf(l.xid);
    }
    // the history tier (`ingest source jira`) stores a blocker link as an edge row: `from` blocks `to`, work items `jira:KEY`
    scanHistory(ctx.dir, 'edge', (r) => {
      if (r.type !== 'blocks' || typeof r.from !== 'string' || typeof r.to !== 'string') return;
      const from = r.from.replace(/^jira:/, ''), to = r.to.replace(/^jira:/, ''), prod = keyFor(from), cons = keyFor(to);
      if (!prod || !cons || prod === cons || edgeSeen.has(`${cons}\0${prod}`) || (!adoptedKey.has(from) && !adoptedKey.has(to))) return;
      edgeSeen.add(`${cons}\0${prod}`); newEdges.push({ consumer: cons, producer: prod, kind: 'plan_need', note: `tracker: ${from} blocks ${to}` });
    });
    // people: every assignee of the issues in scope, with the id a person row would get; one with a mapping already is left alone
    const map = identityMapOf(ctx), people = store.readKind('person', { defaults: false }), taken = new Set(people.map((p) => String(p.id)));
    const wanted = new Map<string, { ref: string; name: string; id: string }>();
    for (const o of fresh) {
      const name = str(o.fields.assignee); if (!name) continue;
      const ref = `${o.sys}:${name}`; if (map.byRef[ref] !== undefined || wanted.has(ref)) continue;
      const known = people.find((p) => str(p.name) === name);
      let id = known ? String(known.id) : slug(name); if (!PERSON_ID.test(id)) continue;
      if (!known) { let n = 2; const base = id; while (taken.has(id) || [...wanted.values()].some((w) => w.id === id && w.name !== name)) id = `${base.slice(0, 56)}-${n++}`; }
      wanted.set(ref, { ref, name, id });
    }
    const unsized = fresh.filter((o) => pointsOf(o.fields.story_points) === null);
    out(`adopt: ${scoped.length} issue(s) in scope (${epics.length ? `epics ${epics.join(', ')}` : 'all open'}${v['include-closed'] ? ', closed too' : ', open only'}); ${scoped.length - fresh.length} already in the plan, ${fresh.length} to adopt`);
    out(`adopt: ${fresh.length - unsized.length} with points, ${unsized.length} without; ${newEdges.length} blocker edge(s); ${wanted.size} new person mapping(s)`);
    if (wanted.size) ctx.io.outBlock(fenceBlock('people', [...wanted.values()].slice(0, SHOWN).map((w) => oneLine(`${w.name} as person ${w.id}`, 120))));
    if (fresh.length) ctx.io.outBlock(fenceBlock('adopt', fresh.slice(0, SHOWN).map((o) => oneLine(`${keyOf(o)} ${str(o.fields.title) || str(o.fields.summary)}`, 160))));
    if (fresh.length > SHOWN) out(`${fresh.length - SHOWN} more not shown`);
    if (v.criteria && (!fresh.length || !v.write)) await adoptCriteria(ctx, scoped, Boolean(v.write));
    if (!fresh.length) return 0;
    if (!v.write) { out(`dry run: nothing written; add --write to adopt ${fresh.length} issue(s), add ${wanted.size} people and write their owner and sprint`); return 0; }
    const heading = new Map<string, string>();
    for (const o of fresh) { const parent = str(o.fields.parent), po = byKey.get(parent); heading.set(epicOf(o), po ? (str(po.fields.title) || str(po.fields.summary) || parent) : parent || 'tracker issues without an epic'); }
    const ticketKeys = new Set(tickets.map((t) => String(t.key)));
    const newTickets: Rec[] = [];
    for (const [e, title] of [...heading].sort()) if (!ticketKeys.has(`sp:adopt-${e}`)) newTickets.push({ key: `sp:adopt-${e}`, summary: title, epic: '', sp: 0, jira_status: '', verdict: '', verdict_source: 'tracker-adopt' });
    for (const o of fresh) newTickets.push({ key: keyOf(o), summary: str(o.fields.title) || str(o.fields.summary) || o.xid, epic: `sp:adopt-${epicOf(o)}`, sp: pointsOf(o.fields.story_points), jira_status: '', verdict: '', verdict_source: 'tracker-adopt' });
    const newX = fresh.map((o) => ({ type: 'ticket', id: keyOf(o), sys: o.sys, xid: o.xid }));
    if (wanted.size) {
      const add = [...wanted.values()].filter((w) => !people.some((p) => String(p.id) === w.id)).map((w) => ({ id: w.id, name: w.name, active: true }));
      const seenId = new Set<string>(); const rows = [...people, ...add.filter((a) => (seenId.has(a.id) ? false : (seenId.add(a.id), true)))];
      if (rows.length !== people.length) store.writeKind('person', rows, { precheck: true });
      for (const w of wanted.values()) map.byRef[w.ref] = w.id;
      writeIdentityMap(ctx.dir, map);
    }
    store.writeChangedWithDelta([{ kind: 'ticket', rows: [...tickets, ...newTickets], old: tickets }, { kind: 'edge', rows: [...edges, ...newEdges], old: edges }, { kind: 'xref', rows: [...xrefs, ...newX], old: xrefs }], undefined, { validate: true });
    out(`adopted ${fresh.length} task(s) under ${heading.size} epic(s), ${newEdges.length} edge(s), ${wanted.size} people`);
    await scheduleTracker(ctx, { ...args, values: { write: true, sp: true, ...(v.sys !== undefined ? { sys: v.sys } : {}) }, positionals: [] } as never);
    if (v.criteria) await adoptCriteria(ctx, scoped, true); // after the tasks exist, so each criterion links to its task
    out(`next: plangraph maintain build, then plangraph check`);
  } catch (e) { spErrors(e); }
  return 0;
}

export const commands: CommandMap = {
  'ingest adopt': {
    run: adopt as never, positionals: [0, 0], writes: 'text', guard: 'strict',
    options: { criteria: { type: 'boolean' }, epic: { type: 'string', multiple: true, missing: '--epic needs a tracker key such as ABC-12' }, 'all-open': { type: 'boolean' }, 'include-closed': { type: 'boolean' }, write: { type: 'boolean' }, sys: { type: 'string', missing: '--sys needs a tracker system such as jira or jira:eco' } },
    summary: '(--epic KEY... | --all-open) [--include-closed] [--criteria] [--write]: plan tasks from the fetched tracker issues the plan lacks (points, blockers, owner, sprint; people mapped); a preview unless --write; safe to repeat',
  },
};
