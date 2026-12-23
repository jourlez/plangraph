// plangraph record tracker sync [--preview | --apply --preview-id ID [--limit N] | --revert LOG | --map-users]: push the plan's differences to the tracker.
// The change set (lib/tracker-changes.ts) is built from the plan and the fetched tracker cache; `--preview` (the default) prints every change with its before
// and after and sends nothing; `--apply` applies exactly the change set the preview id covers. The gates are code, not prompts: no write credential
// (PLANGRAPH_TRACKER_WRITE_TOKEN, separate from the read token), or an absent or empty config.json `tracker.authorize`, refuses every write whatever
// the flags (lib/jira/write.ts refuses again inside the writer). Reads (a re-read before an update, a search by label, a user search) use the read-only client.
import fs from 'node:fs';
import path from 'node:path';
import { changeSetId, ChangeError, CREATED_LABEL, DEFAULT_PUSH, describeChange, diffToTracker, ISSUE_KEY, PUSH_FIELDS, taskLabel } from '../../lib/tracker-changes.ts';
import type { Change, PlanTicket, PushField, TrackerIssueState } from '../../lib/tracker-changes.ts';
import { parseAuthorize } from '../../lib/tracker.ts';
import type { Authorize, JiraWriter, JiraClient } from '../../lib/tracker.ts';
import { closedStatuses } from '../../lib/frozen.ts';
import { writeAtomicSafe } from '../../lib/fsafe.ts';
import { readCapped } from '../../lib/jsonl.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { PlangraphError } from '../errors.ts';
import { newestObs, newestPerTicket, sprintNo, sysName } from './tracker-obs.ts';
import { historySprintRows, pointsOf } from '../../lib/status-derive.ts';
import { pickJiraFields } from '../../lib/fetch/jira.ts';
import { currentSprint } from '../../lib/graph/sprint.ts';
import { readHistory } from '../../lib/history/shards.ts';
import { resolve } from '../../lib/identity.ts';
import { identityMapOf } from './shared.ts';
import { reopenedAt, reopenStands, trackerStatuses, verifiedAt } from './done-source.ts';
import { linkOpts, linkReport } from './check-links.ts';
import { spTrack } from './integrations.ts';
import { fenceBlock, jiraErrors, needBrain, usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import type { Trust } from '../jira-tenant.ts';

type Rec = Record<string, unknown>;
type Json = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const refused = (m: string): PlangraphError => new PlangraphError('REFUSED', m);
const BATCH = 10;
const LOG_DIR = 'cache/tracker-writes', USERS_FILE = 'cache/tracker-users.json';

// ---------------------------------------------------------------- configuration
interface TrackerCfg { push: PushField[]; project: string; issueType: string; epicType: string; epicPrefix: string; closeTo: string; reopenTo: string; sprintField: string | undefined; pointsField: string | undefined; /** fields a create must carry because the project requires them (a custom select, say), sent as given */ createFields: Record<string, unknown>; authorize: Authorize | null }
const CUSTOM = /^customfield_\d{1,9}$/;
const scalar = (v: unknown): boolean => (typeof v === 'string' && v !== '') || Number.isFinite(v) || typeof v === 'boolean';
/** A constant a create may carry: a simple value, or one `{id}` or `{value}` (a select). */
const constant = (v: unknown): boolean => { if (v === null || typeof v !== 'object') return scalar(v); const e = Object.entries(v); return !Array.isArray(v) && e.length === 1 && ['id', 'value'].includes(e[0]?.[0] as string) && scalar(e[0]?.[1]); };
/** config.json `tracker`: push (default sprint, assignee, points, parent), project, issue_type, epic_type, close_to, reopen_to, fields {sprint, points}, authorize. */
function trackerCfg(ctx: Ctx): TrackerCfg {
  // the site's own field list, when `ingest source jira` read it: config still wins
  let found: { sprint?: string; points?: string } = {};
  try { found = pickJiraFields(readHistory(ctx.dir, 'field').map((r) => ({ id: String(r.id).replace(/^jira:/, ''), name: r.name, schema: r.schema }))); } catch { /* no history tier */ }
  const all = ctx.config() as unknown as Rec, t = (all.tracker !== null && typeof all.tracker === 'object' ? all.tracker : {}) as Rec;
  const fetchJira = (all.fetch !== null && typeof all.fetch === 'object' ? ((all.fetch as Rec).jira ?? {}) : {}) as Rec;
  let push: PushField[] = [...DEFAULT_PUSH];
  if (t.push !== undefined) {
    if (!Array.isArray(t.push) || t.push.some((x) => !(PUSH_FIELDS as readonly unknown[]).includes(x))) throw usage(`config tracker.push must list some of ${PUSH_FIELDS.join(', ')} (status is never pushed by a diff)`);
    push = [...new Set(t.push as PushField[])];
  }
  const fields = (t.fields !== null && typeof t.fields === 'object' ? t.fields : {}) as Rec;
  const field = (v: unknown, fallback: unknown, name: string): string | undefined => { const x = str(v) || str(fallback); if (x === '') return undefined; if (!CUSTOM.test(x)) throw usage(`config tracker.fields.${name} must be a custom field id such as customfield_10020`); return x; };
  const cf = t.create_fields === undefined ? {} : t.create_fields;
  if (cf === null || typeof cf !== 'object' || Array.isArray(cf) || Object.entries(cf).some(([k, v]) => !CUSTOM.test(k) || !constant(v)) || JSON.stringify(cf).length > 2000) throw usage('config tracker.create_fields must be an object of custom field ids (customfield_10045) to a simple value, {"id": ...} or {"value": ...}, such as {"customfield_10045": {"id": "10020"}}');
  const project = str(t.project);
  if (project !== '' && !/^[A-Z][A-Z0-9_]{0,23}$/.test(project)) throw usage('config tracker.project must be a project key such as ABC');
  const sprintField = field(fields.sprint, fetchJira.sprint_field, 'sprint') ?? found.sprint, pointsField = field(fields.points, fetchJira.story_points_field, 'points') ?? found.points;
  const taken = Object.keys(cf).find((k) => k === sprintField || k === pointsField);
  if (taken !== undefined) throw usage(`config tracker.create_fields cannot set ${taken}: it is the sprint or story point field, which comes from the plan`);
  return { push, project, issueType: str(t.issue_type) || 'Task', epicType: str(t.epic_type) || 'Epic', epicPrefix: typeof t.epic_prefix === 'string' ? t.epic_prefix.slice(0, 40) : '', closeTo: str(t.close_to) || 'Done', reopenTo: str(t.reopen_to) || 'To Do',
    sprintField, pointsField, createFields: cf as Record<string, unknown>, authorize: parseAuthorize(t.authorize) };
}

// ---------------------------------------------------------------- plan and tracker sides
function planTickets(ctx: Ctx): PlanTicket[] {
  const linked = new Map<string, string>();
  for (const x of ctx.db().all('SELECT "type", "id", sys, xid FROM xref ORDER BY "id", sys, xid') as Rec[]) if (x.type === 'ticket' && sysName(String(x.sys)) === 'jira' && !linked.has(String(x.id))) linked.set(String(x.id), String(x.xid));
  return (ctx.db().all(`SELECT t."key" AS "key", t.summary AS summary, t.epic AS epic, t.sp AS sp, COALESCE(NULLIF(s.owner, ''), t.owner) AS owner, COALESCE(s.sprint, t.sprint) AS sprint FROM ticket t LEFT JOIN schedule s ON s."key" = t."key" AND s.version = 'current' ORDER BY t."key"`) as Rec[]).filter((r) => String(r.key).startsWith('sp:')).map((r) => {
    const key = String(r.key);
    return { key, summary: str(r.summary), epic: str(r.epic) || null, sp: typeof r.sp === 'number' ? r.sp : null, owner: str(r.owner) || null, sprint: typeof r.sprint === 'number' ? r.sprint : null, isEpic: !key.includes('/'), linked: linked.get(key) ?? null };
  });
}
function trackerStates(ctx: Ctx): { states: Map<string, TrackerIssueState>; sprintIds: Map<number, number> } {
  const states = new Map<string, TrackerIssueState>(), sprintIds = new Map<number, number>();
  const observed = newestObs(ctx), numberOf = sprintNo(ctx), people = identityMapOf(ctx);
  for (const o of observed.values()) { // plan sprint number -> tracker sprint id, from what the tracker already told us; never guessed
    if (sysName(o.sys) !== 'jira') continue;
    const n = numberOf(o.fields), ids = str(o.fields.sprint).split(',').map(Number).filter(Number.isSafeInteger), last = ids[ids.length - 1];
    if (n !== null && last !== undefined) sprintIds.set(n, last);
  }
  for (const sp of historySprintRows(ctx.dir)) { // a sprint no fetched issue sits in yet (a future one) is still a tracker sprint with an id
    const n = numberOf({ sprint_name: sp.name, sprint_start: sp.start, sprint_end: sp.end });
    if (n !== null && !sprintIds.has(n)) sprintIds.set(n, Number(sp.id));
  }
  for (const o of newestPerTicket(observed)) {
    if (sysName(o.sys) !== 'jira') continue;
    const f = o.fields, pts = pointsOf(f.story_points), ids = str(f.sprint).split(',').map(Number).filter(Number.isSafeInteger);
    const sp = f.sprint === undefined ? undefined : ids.length ? numberOf(f) : null; // not carried: unknown, never diffed
    states.set(o.xid, { key: o.xid, summary: str(f.summary) || str(f.title), status: str(f.status), assignee: ((who) => (who === '' ? '' : resolve(people, `${o.sys}:${who}`, who) ?? who))(str(f.assignee)), ...(f.parent !== undefined ? { parent: str(f.parent) || null } : {}), points: pts ?? undefined, sprint: sp, updated: str(f.updated) });
  }
  return { states, sprintIds };
}

// ---------------------------------------------------------------- the user map (assignee ids)
const readUsers = (ctx: Ctx): Record<string, string> => {
  try { const j = JSON.parse(readCapped(path.join(ctx.dir, USERS_FILE), 1 << 20)) as unknown; if (j !== null && typeof j === 'object' && !Array.isArray(j)) return Object.fromEntries(Object.entries(j as Rec).filter(([, v]) => typeof v === 'string' && v !== '').map(([k, v]) => [k.toLowerCase(), v as string])); } catch { /* none yet */ }
  return {};
};
/** The graph directory's .gitignore must ignore cache/ before a log or the user map is written there. */
function ensureIgnored(ctx: Ctx): void {
  const gi = path.join(ctx.dir, '.gitignore');
  let old = ''; try { old = readCapped(gi, 1 << 20); } catch { /* none */ }
  if (old.split(/\r?\n/).some((l) => ['cache/', '/cache/', 'cache'].includes(l.trim()))) return;
  writeAtomicSafe(gi, `${old}${old === '' || old.endsWith('\n') ? '' : '\n'}cache/\n`, { root: ctx.root });
}

// ---------------------------------------------------------------- wire payloads
interface Wire { cfg: TrackerCfg; users: Record<string, string>; sprintIds: Map<number, number>; dc: boolean }
/** The fields of one change as the tracker takes them. @throws ChangeError for an unmapped assignee or sprint and a missing custom field id (never guessed). */
function wireFields(c: Change, w: Wire): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(c.fields)) {
    if (k === 'summary') out.summary = v;
    else if (k === 'issuetype') out.issuetype = { name: v };
    else if (k === 'assignee') {
      const id = w.users[String(v).toLowerCase()];
      if (id === undefined) throw new ChangeError(`the assignee ${oneLine(String(v), 60)} has no tracker id: run plangraph record tracker sync --map-users (a read-only user search; a name is never guessed)`);
      out.assignee = w.dc ? { name: id } : { accountId: id };
    } else if (k === 'points') { if (w.cfg.pointsField === undefined) throw new ChangeError('story points are pushed but config tracker.fields.points (or fetch.jira.story_points_field) is not set'); out[w.cfg.pointsField] = v; }
    else if (k === 'sprint') {
      if (w.cfg.sprintField === undefined) throw new ChangeError('the sprint is pushed but config tracker.fields.sprint (or fetch.jira.sprint_field) is not set');
      const id = w.sprintIds.get(Number(v));
      if (id === undefined) throw new ChangeError(`plan sprint ${String(v)} has no tracker sprint id (no fetched issue is in it): it is never guessed`);
      out[w.cfg.sprintField] = id;
    } else if (k === 'parent') out.parent = ISSUE_KEY.test(String(v)) ? { key: v } : { ref: v };
    else if (k === 'status') out.status = v;
  }
  if (c.op === 'create') { Object.assign(out, w.cfg.createFields); out.labels = [CREATED_LABEL, taskLabel(c.task)]; }
  return out;
}

// ---------------------------------------------------------------- the change set
interface Built { changes: Change[]; payloads: Json[]; id: string; project: string; cfg: TrackerCfg; wire: Wire; notes: string[] }
type Values = { preview?: boolean; apply?: boolean; 'preview-id'?: string; limit?: number; revert?: string; 'map-users'?: boolean; close?: boolean; 'set-status'?: boolean; to?: string; delete?: boolean; 'allow-delete'?: boolean; 'close-violators'?: boolean; 'zero-extra-points'?: boolean; 'delete-violators'?: boolean };

function build(ctx: Ctx, v: Values, keys: readonly string[]): Built {
  const cfg = trackerCfg(ctx), links = linkReport(ctx), opts = linkOpts(ctx);
  const tickets = planTickets(ctx), { states, sprintIds } = trackerStates(ctx);
  const reopened = new Set<string>();
  const updated = new Map<string, string>(); trackerStatuses(ctx, { updated });
  for (const [task, at] of reopenedAt(ctx)) if (reopenStands(at, updated.get(task))) reopened.add(task);
  const verified = new Set<string>();
  for (const [task, at] of verifiedAt(ctx)) if (reopenStands(at, updated.get(task))) verified.add(task);
  const named = { close: v.close ? keys : [], setStatus: v['set-status'] ? { keys, to: str(v.to) } : null, violators: links.violators.flatMap((x) => x.extra), closeViolators: v['close-violators'] === true, zeroExtraPoints: v['zero-extra-points'] === true, extraTask: new Map(links.violators.flatMap((x) => x.extra.map((e) => [e, x.task] as const))),
    deleteKeys: [...(v.delete ? keys : []), ...(v['delete-violators'] ? links.violators.flatMap((x) => x.extra) : [])], allowDelete: v['allow-delete'] === true };
  const changes = diffToTracker({ tickets, reopened, verified }, states, { push: cfg.push, project: cfg.project, issueType: cfg.issueType, epicType: cfg.epicType, epicPrefix: cfg.epicPrefix, closed: closedStatuses(ctx.config()), closeTo: cfg.closeTo, reopenTo: cfg.reopenTo, named });
  const creating = new Set(changes.filter((c) => c.op === 'create').map((c) => c.task));
  if (creating.size) {
    if (cfg.project === '') throw usage('config tracker.project (a project key such as ABC) is needed to create issues');
    const open = links.orphans.filter((o) => o.score >= opts.minScore), maybe = links.suggested.filter((s) => creating.has(s.task));
    if (open.length || maybe.length) throw refused(`not creating while check --links has unresolved matches (a create could duplicate an issue): ${[...open.map((o) => `${o.key} resembles ${o.nearest}`), ...maybe.map((s) => `${s.task} matches ${s.key}`)].slice(0, 10).map((x) => oneLine(x, 80)).join('; ')}; link them with record link plan --from-links, or list the key under links.ignore`);
  }
  const notes: string[] = [];
  const wire: Wire = { cfg, users: readUsers(ctx), sprintIds, dc: str(((ctx.config() as unknown as Rec).jira as Rec | undefined)?.auth && (((ctx.config() as unknown as Rec).jira as Rec).auth as Rec).mode) === 'datacenter' };
  // a plan sprint the tracker has no id for (no fetched issue is in it) is left out of the change and said so: it is never guessed
  const kept: Change[] = [];
  for (const c of changes) {
    if (c.fields.sprint !== undefined && !wire.sprintIds.has(Number(c.fields.sprint))) {
      notes.push(`sprint ${String(c.fields.sprint)} of ${c.task} left out: no fetched tracker issue is in that sprint, so its id is unknown`);
      const { sprint: _s, ...rest } = c.fields; const { sprint: _b, ...before } = c.before ?? {};
      if (c.op === 'update' && Object.keys(rest).length === 0) continue;
      kept.push({ ...c, fields: rest, ...(c.before ? { before } : {}) }); continue;
    }
    kept.push(c);
  }
  const payloads = kept.map((c) => wireFields(c, wire));
  return { changes: kept, payloads, id: changeSetId(kept, payloads), project: cfg.project, cfg, wire, notes };
}

/** The owner's grant, checked in code before anything is sent. */
function authorized(changes: readonly Change[], cfg: TrackerCfg): string | null {
  const a = cfg.authorize;
  if (a === null) return 'config.json tracker.authorize is absent or empty: every write is refused (list operations, projects and max_changes, docs/JIRA.md)';
  for (const c of changes) {
    if (!a.operations.includes(c.op)) return `${c.op} is not in tracker.authorize operations`;
    const project = c.key !== undefined ? c.key.split('-')[0] as string : cfg.project;
    if (!a.projects.includes(project)) return `project ${oneLine(project, 30)} is not in tracker.authorize projects`;
  }
  if (changes.length > a.maxChanges) return `${changes.length} changes exceed tracker.authorize max_changes ${a.maxChanges}`;
  return null;
}

// ---------------------------------------------------------------- the log
interface LogRow { at: string; preview: string; op: string; task: string; key: string; result: 'applied' | 'linked' | 'skipped'; reason?: string; previous?: Json }
const logDir = (ctx: Ctx): string => path.join(ctx.dir, LOG_DIR);
function appended(ctx: Ctx, file: string, row: LogRow): void {
  fs.mkdirSync(logDir(ctx), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}
function readLog(file: string): LogRow[] {
  let text = ''; try { text = readCapped(file, 16 << 20); } catch { return []; }
  const out: LogRow[] = [];
  for (const l of text.split('\n')) { if (l.trim() === '') continue; try { const r = JSON.parse(l) as LogRow; if (r && typeof r.op === 'string') out.push(r); } catch { /* a torn last line */ } }
  return out;
}
const appliedBefore = (ctx: Ctx, preview: string): Set<string> => {
  const done = new Set<string>(); let files: string[] = [];
  try { files = fs.readdirSync(logDir(ctx)).filter((f) => f.endsWith(`-${preview}.jsonl`)); } catch { /* none */ }
  for (const f of files) for (const r of readLog(path.join(logDir(ctx), f))) if (r.result === 'applied' || r.result === 'linked') done.add(`${r.op}\0${r.task}\0${r.key}`);
  return done;
};

// ---------------------------------------------------------------- reading the tracker before a write
const isoMs = (s: unknown): number => Date.parse(String(s ?? ''));
interface Seen { summary: string; updated: string; status: string; assignee: string | null; points: number | null; sprint: number | null; parent: string | null }
async function reread(read: JiraClient, key: string, cfg: TrackerCfg): Promise<Seen> {
  const fields = ['summary', 'status', 'assignee', 'updated', 'parent', ...(cfg.pointsField ? [cfg.pointsField] : []), ...(cfg.sprintField ? [cfg.sprintField] : [])];
  const j = (await read.issue(key, fields)) as unknown as { fields?: Json };
  const f = j.fields ?? {};
  const a = f.assignee as Json | null | undefined, sp = cfg.sprintField ? f[cfg.sprintField] : undefined, pt = cfg.pointsField ? f[cfg.pointsField] : undefined;
  const now = Array.isArray(sp) ? currentSprint((sp as Json[]).filter((s) => Number.isSafeInteger(Number(s?.id))).map((s) => ({ id: Number(s.id), name: s.name, state: s.state, start: s.startDate }))) : undefined;
  return { summary: str(f.summary), updated: str(f.updated), status: str((f.status as Json | undefined)?.name), assignee: a ? str(a.accountId) || str(a.name) || null : null, points: typeof pt === 'number' ? pt : null, sprint: now?.id ?? null, parent: str((f.parent as Json | undefined)?.key) || null };
}
/** True when the issue already holds every value of the change. */
function holds(s: Seen, payload: Json, cfg: TrackerCfg): boolean {
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'assignee') { const id = str((v as Json).accountId) || str((v as Json).name); if (s.assignee !== id) return false; }
    else if (k === cfg.pointsField) { if (s.points !== v) return false; }
    else if (k === cfg.sprintField) { if (s.sprint !== v) return false; }
    else if (k === 'parent') { if (s.parent !== str((v as Json).key)) return false; }
    else if (k === 'status') { if (s.status.toLowerCase() !== String(v).toLowerCase()) return false; }
    else if (k === 'summary') { if (s.summary !== String(v)) return false; }
  }
  return true;
}
/** The previous values, shaped as the fields a revert sends back. */
function previousOf(s: Seen, payload: Json, cfg: TrackerCfg, dc: boolean): Json {
  const out: Json = {};
  for (const k of Object.keys(payload)) {
    if (k === 'assignee') out.assignee = s.assignee === null ? null : dc ? { name: s.assignee } : { accountId: s.assignee };
    else if (cfg.pointsField && k === cfg.pointsField) out[k] = s.points;
    else if (cfg.sprintField && k === cfg.sprintField) out[k] = s.sprint;
    else if (k === 'parent') out.parent = s.parent === null ? null : { key: s.parent };
    else if (k === 'summary') out.summary = s.summary;
  }
  return out;
}

// ---------------------------------------------------------------- the command
async function session(ctx: Ctx, cfg: TrackerCfg, needWrite: boolean): Promise<{ read: JiraClient; write: JiraWriter | null; trust: Trust }> {
  const T = await import('../jira-tenant.ts');
  const tracker = ctx.tracker();
  if (!tracker.readClient || !tracker.writer) throw refused('this tracker cannot be written to');
  try {
    const trust = T.resolveTenant(ctx.config().jira as never, ctx.root, ctx.env).trust;
    const write = needWrite ? await tracker.writer(trust, cfg.authorize) : null; // the write credential first: without it nothing else is attempted
    return { read: await tracker.readClient(trust), write, trust };
  } catch (e) {
    if (e instanceof Error && e.name === 'JiraError' && ['no_credentials', 'not_trusted', 'not_authorized', 'bad_config'].includes((e as Error & { code: string }).code)) throw refused(e.message);
    return jiraErrors(e);
  }
}

function preview(ctx: Ctx, b: Built): number {
  const lines = b.changes.map((c) => oneLine(describeChange(c), 260));
  ctx.io.out(`tracker sync preview: ${b.changes.length} change(s) (${['create', 'update', 'transition', 'delete'].map((o) => `${b.changes.filter((c) => c.op === o).length} ${o}`).join(', ')}); nothing is sent`);
  const constants = b.changes.some((c) => c.op === 'create') ? Object.entries(b.cfg.createFields) : [];
  lines.push(...constants.map(([k, val]) => oneLine(`every create also sends ${k} ${JSON.stringify(val)}`, 260)));
  if (lines.length) ctx.io.outBlock(fenceBlock('tracker', lines));
  for (const n of b.notes) ctx.io.out(oneLine(n, 200));
  if (b.changes.some((c) => c.op === 'delete')) ctx.io.out('a delete cannot be reverted; use a tracker account without the delete permission unless you mean it');
  const bad = authorized(b.changes, b.cfg);
  ctx.io.data?.({ changes: b.changes, previewId: bad === null ? b.id : null });
  if (b.changes.length === 0) { ctx.io.out('the plan and the tracker agree on every pushed field: nothing to send'); return 0; }
  if (bad !== null) { ctx.io.out(`refused: ${bad}`); return 1; }
  ctx.io.out(`preview id: ${b.id}`);
  ctx.io.out(`to send exactly these: plangraph record tracker sync --apply --preview-id ${b.id} [--limit 1]`);
  return 0;
}

async function apply(ctx: Ctx, v: Values, b: Built): Promise<number> {
  const bad = authorized(b.changes, b.cfg);
  if (bad !== null) throw refused(bad);
  const red = await (await import('./check-conformance.ts')).conformanceBlocking(ctx); // the plan must satisfy its own rules before the tracker is changed to match it
  if (red.length) throw refused(`the conformance gate is red (${red.map((r) => `${r.rule} ${r.violations}`).join(', ')}): fix it (plangraph check --conformance lists each violation), or set config conformance.block_apply to false`);
  const { read, write } = await session(ctx, b.cfg, true);
  const w = write as JiraWriter;
  ensureIgnored(ctx);
  const day = ctx.now().toISOString().slice(0, 10), file = path.join(logDir(ctx), `${day}-${b.id}.jsonl`);
  const at = (): string => ctx.now().toISOString();
  const done = appliedBefore(ctx, b.id), keyOfTask = new Map(planTickets(ctx).flatMap((t) => (t.linked === null ? [] : [[t.key, t.linked] as const])));
  const pending = b.changes.map((c, i) => ({ c, p: b.payloads[i] as Json })).filter(({ c }) => !done.has(`${c.op}\0${c.task}\0${c.key ?? keyOfTask.get(c.task) ?? ''}`));
  const todo = v.limit !== undefined ? pending.slice(0, v.limit) : pending;
  if (pending.length < b.changes.length) ctx.io.out(`${b.changes.length - pending.length} change(s) of this preview were already applied: skipped`);
  if (todo.some(({ c }) => c.op === 'create')) { // the field set is checked against the create metadata before the first write
    for (const type of new Set(todo.filter(({ c }) => c.op === 'create').map(({ c }) => String(c.fields.issuetype)))) {
      const ok = await w.createFields(b.project, type);
      const payloads = todo.filter(({ c }) => c.op === 'create' && c.fields.issuetype === type).map(({ p }) => p);
      const used = new Set(payloads.flatMap((p) => Object.keys(p)));
      const missing = [...used].filter((k) => !ok.has(k));
      if (missing.length) throw refused(`the project does not accept these fields on a ${oneLine(type, 40)}: ${missing.join(', ')} (create metadata); nothing was sent`);
      // the writer adds the project, and the tracker itself sets the reporter
      const uncovered = [...ok.required].filter(([id]) => id !== 'project' && id !== 'reporter' && payloads.some((p) => !(id in p)));
      if (uncovered.length) throw refused(`a ${oneLine(type, 40)} create requires ${uncovered.map(([id, name]) => `${oneLine(id, 40)} (${oneLine(name, 60)})`).join(', ')} and not every create here carries it (create metadata); a custom field with one constant value goes in config tracker.create_fields; nothing was sent`);
    }
  }
  const created = new Map<string, string>();
  let applied = 0, skipped = 0, batch = 0;
  const log = (row: Omit<LogRow, 'at' | 'preview'>): void => appended(ctx, file, { at: at(), preview: b.id, ...row });
  const resolveParent = (p: Json): Json => {
    const par = p.parent as Json | undefined;
    if (par && typeof par.ref === 'string') { const k = created.get(par.ref) ?? keyOfTask.get(par.ref); if (k === undefined) throw new Error(`the parent ${oneLine(par.ref, 60)} has no tracker issue yet`); return { ...p, parent: { key: k } }; }
    return p;
  };
  try {
    for (const { c, p } of todo) {
      if (applied % BATCH === 0 && applied > 0 && applied !== batch) { batch = applied; ctx.io.out(`batch of ${BATCH} done (${applied} so far)`); }
      const key = c.key ?? '';
      if (c.op === 'create') {
        const label = taskLabel(c.task), find = async (): Promise<string | null> => {
          const page = await read.search({ jql: `labels = "${label}" AND project = ${b.project}`, fields: ['summary'], pageSize: 2 });
          const hit = page.issues[0] as { key?: unknown } | undefined;
          return hit && typeof hit.key === 'string' && ISSUE_KEY.test(hit.key) ? hit.key : null;
        };
        const found = await find();
        const made = found ?? (await w.create(b.project, resolveParent(p), { findExisting: find })).key;
        created.set(c.task, made);
        await spTrack(ctx, c.task, made, undefined, undefined);
        log({ op: 'create', task: c.task, key: made, result: found !== null ? 'linked' : 'applied' });
        ctx.io.out(found !== null ? `found ${made} by its label for ${oneLine(c.task, 80)}: linked, nothing created` : `created ${made} for ${oneLine(c.task, 80)}`);
        applied++; continue;
      }
      const seen = await reread(read, key, b.cfg);
      const before = isoMs(c.before?.updated), changed = Number.isFinite(before) ? isoMs(seen.updated) !== before : false;
      if (c.op !== 'delete' && holds(seen, p, b.cfg)) { log({ op: c.op, task: c.task, key, result: 'skipped', reason: 'already holds the values' }); ctx.io.out(`${key} already holds the values: skipped`); skipped++; continue; }
      if (changed || (c.op === 'update' && !Number.isFinite(before))) { // an update needs the time the preview saw; a named transition or delete of an issue the cache never held has none to compare
        log({ op: c.op, task: c.task, key, result: 'skipped', reason: 'changed since the preview' });
        ctx.io.out(`${key} was changed in the tracker after the preview (or the cache holds no time for it): skipped, run the preview again`); skipped++; continue;
      }
      if (c.op === 'update') { const prev = previousOf(seen, p, b.cfg, b.wire.dc); await w.update(key, p); log({ op: 'update', task: c.task, key, result: 'applied', previous: prev }); ctx.io.out(`updated ${key}`); }
      else if (c.op === 'transition') { await w.transition(key, String(c.fields.status)); log({ op: 'transition', task: c.task, key, result: 'applied', previous: { status: seen.status } }); ctx.io.out(`moved ${key} from ${oneLine(seen.status, 40)} to ${oneLine(String(c.fields.status), 40)}`); }
      else { await w.remove(key); log({ op: 'delete', task: c.task, key, result: 'applied', previous: { summary: oneLine(String(c.before?.summary ?? ''), 120) } }); ctx.io.out(`deleted ${key} (cannot be reverted)`); }
      applied++;
    }
  } catch (e) {
    ctx.io.out(`stopped at the first error after ${applied} applied: ${oneLine(String((e as Error).message ?? e), 240)}`);
    ctx.io.out(`log: ${path.relative(ctx.root, file)}; run the preview again before a rerun, which applies only what is missing`);
    return 1;
  }
  const left = pending.length - todo.length;
  ctx.io.out(`applied ${applied}, skipped ${skipped}${left > 0 ? `, ${left} left (rerun with the same preview id)` : ''}; log: ${path.relative(ctx.root, file)}`);
  ctx.io.out('the links are written: run `plangraph maintain build` before the next command');
  ctx.io.out(`to restore the previous values: plangraph record tracker sync --revert ${path.relative(ctx.dir, file)}`);
  return 0;
}

async function revert(ctx: Ctx, v: Values): Promise<number> {
  const cfg = trackerCfg(ctx);
  const file = path.resolve(ctx.dir, String(v.revert));
  if (path.dirname(file) !== path.resolve(logDir(ctx)) || !file.endsWith('.jsonl')) throw usage(`--revert needs a log under ${LOG_DIR}/`);
  const rows = readLog(file).filter((r) => r.result === 'applied');
  if (!rows.length) { ctx.io.out('the log holds no applied change: nothing to restore'); return 0; }
  const todo = rows.filter((r) => r.op === 'update' || r.op === 'transition').reverse();
  const bad = authorized(todo.map((r) => ({ op: r.op as Change['op'], task: r.task, key: r.key, fields: {} })), cfg);
  if (bad !== null) throw refused(bad);
  const { write } = await session(ctx, cfg, true), w = write as JiraWriter;
  let n = 0;
  try {
    for (const r of todo) {
      if (r.op === 'update') await w.update(r.key, r.previous ?? {}); else await w.transition(r.key, String(r.previous?.status ?? ''));
      ctx.io.out(`restored ${r.key}`); n++;
    }
  } catch (e) { ctx.io.out(`stopped at the first error after ${n} restored: ${oneLine(String((e as Error).message ?? e), 240)}`); return 1; }
  for (const r of rows) if (r.op === 'create') ctx.io.out(`${r.key} was created by this run and is not removed: close it in the tracker if it is wrong`);
  for (const r of rows) if (r.op === 'delete') ctx.io.out(`${r.key} was deleted by this run: a delete cannot be reverted`);
  ctx.io.out(`restored ${n} issue(s)`);
  return 0;
}

async function mapUsers(ctx: Ctx): Promise<number> {
  const cfg = trackerCfg(ctx), users = readUsers(ctx), owners = [...new Set(planTickets(ctx).map((t) => t.owner).filter((o): o is string => o !== null))].filter((o) => users[o.toLowerCase()] === undefined).sort();
  if (!owners.length) { ctx.io.out('every plan owner already has a tracker id'); return 0; }
  const { read } = await session(ctx, cfg, false), dc = read.mode === 'datacenter';
  const unmapped: string[] = []; let added = 0;
  // the names a person goes by in the tracker: the owner's own name, and every assignee display name the identity map resolves to that owner
  const map = identityMapOf(ctx), names = new Map<string, Set<string>>();
  for (const ob of newestObs(ctx).values()) { const who = str(ob.fields.assignee); if (who === '' || sysName(ob.sys) !== 'jira') continue; const p = resolve(map, `${ob.sys}:${who}`, who); if (p !== null) (names.get(p.toLowerCase()) ?? names.set(p.toLowerCase(), new Set()).get(p.toLowerCase()) as Set<string>).add(who); }
  for (const o of owners) {
    let id = '';
    for (const name of [o, ...(names.get(o.toLowerCase()) ?? [])]) {
      const found = await read.request('GET', `${dc ? '/rest/api/2' : '/rest/api/3'}/user/search`, { query: dc ? { username: name } : { query: name } }) as unknown;
      const exact = (Array.isArray(found) ? found : []).filter((u: Json) => str(u.displayName).toLowerCase() === name.toLowerCase() && u.active !== false);
      id = exact.length === 1 ? str((exact[0] as Json).accountId) || str((exact[0] as Json).name) : '';
      if (id !== '') break;
    }
    if (id === '') { unmapped.push(o); continue; }
    users[o.toLowerCase()] = id; added++;
  }
  if (added) { ensureIgnored(ctx); fs.mkdirSync(path.join(ctx.dir, 'cache'), { recursive: true }); writeAtomicSafe(path.join(ctx.dir, USERS_FILE), `${JSON.stringify(users, null, 2)}\n`, { root: ctx.root, mode: 0o600 }); }
  ctx.io.out(`mapped ${added} owner(s) to a tracker user (the owner's name, or a name the identity map gives that owner, that matches one active user exactly)`);
  if (unmapped.length) ctx.io.out(`not mapped, never guessed: ${unmapped.map((o) => oneLine(o, 60)).join(', ')}; add them to ${USERS_FILE} by hand`);
  return 0;
}

async function run(ctx: Ctx, args: Args<Values>): Promise<number> {
  needBrain(ctx);
  const v = args.values, keys = args.positionals;
  const modes = [v.preview, v.apply, v.revert !== undefined, v['map-users']].filter(Boolean).length;
  if (modes > 1) throw usage('give one of --preview, --apply, --revert LOG or --map-users');
  if (v.revert !== undefined) { if (keys.length) throw usage('--revert takes only a log'); return revert(ctx, v); }
  if (v['map-users']) return mapUsers(ctx);
  const named = [v.close, v['set-status'], v.delete].filter(Boolean).length;
  if (named > 1) throw usage('give one of --close, --set-status or --delete with the keys');
  if (named === 1 && keys.length === 0) throw usage('--close, --set-status and --delete need one or more tracker keys');
  if (named === 0 && keys.length) throw usage('keys go with --close, --set-status or --delete');
  if (v['set-status'] && !v.to) throw usage('--set-status needs --to NAME');
  if (v.to && !v['set-status']) throw usage('--to goes with --set-status');
  if (v['zero-extra-points'] && !v['close-violators']) throw usage('--zero-extra-points goes with --close-violators');
  if (v['allow-delete'] && !(v.delete || v['delete-violators'])) throw usage('--allow-delete goes with --delete or --delete-violators');
  if (v.limit !== undefined && !v.apply) throw usage('--limit goes with --apply');
  if (v['preview-id'] !== undefined && !v.apply) throw usage('--preview-id goes with --apply');
  let b: Built;
  try { b = build(ctx, v, keys); } catch (e) { if (e instanceof ChangeError) throw refused(e.message); throw e; }
  if (!v.apply) return preview(ctx, b);
  if (!v['preview-id']) throw usage('--apply needs --preview-id ID from the preview: an agent cannot apply what the owner did not see');
  if (v['preview-id'] !== b.id) throw refused(`the change set is not the one the preview showed (preview ${oneLine(v['preview-id'], 20)}, now ${b.id}): run the preview again and read it`);
  return apply(ctx, v, b);
}

export const commands: CommandMap = {
  'record tracker sync': {
    run: run as never, positionals: [0, 200], writes: 'text', guard: 'strict',
    options: {
      preview: { type: 'boolean' }, apply: { type: 'boolean' }, 'preview-id': { type: 'string', missing: '--preview-id needs the id the preview printed' }, limit: { type: 'integer', min: 1, max: 100000 },
      revert: { type: 'string', missing: '--revert needs a log file under cache/tracker-writes/' }, 'map-users': { type: 'boolean' },
      close: { type: 'boolean' }, 'set-status': { type: 'boolean' }, to: { type: 'string', missing: '--to needs a status name' }, delete: { type: 'boolean' }, 'allow-delete': { type: 'boolean' }, 'close-violators': { type: 'boolean' }, 'zero-extra-points': { type: 'boolean' }, 'delete-violators': { type: 'boolean' },
    },
    summary: 'push the plan to the tracker: --preview (default) prints creates (epic first), updates of tracker.push fields, transitions and deletes with before and after and a preview id, sending nothing; --apply --preview-id ID [--limit N] sends exactly that change set (batches of ten, stops on the first error, a search by label before every create, a re-read before every update); --revert LOG restores the logged values; --map-users maps plan owners to tracker users; --close|--set-status --to NAME|--delete KEY... name keys, --close-violators and --delete-violators use check --links (--zero-extra-points with --close-violators first sets the points of each open extra issue to 0, kept in the revert log); needs PLANGRAPH_TRACKER_WRITE_TOKEN and config tracker.authorize',
  },
};
