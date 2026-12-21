// lib/tracker-changes.ts: what to push to the tracker, as a list of changes. Pure: no I/O, no clock, no network. The plan's tasks and the tracker's issues
// (the fetched observations) go in; a list of creates, updates, transitions and deletes comes out, in a fixed order (epics first), each with the values
// the tracker holds now (`before`), so the preview can show both sides and a revert can restore them. Status is never pushed by a diff: it moves only
// through a transition that a person named, the violators list of `check --links`, or a reopening that stands over a Done tracker status.
import crypto from 'node:crypto';

export type PushField = 'sprint' | 'assignee' | 'points' | 'parent' | 'title';
export const PUSH_FIELDS: readonly PushField[] = ['sprint', 'assignee', 'points', 'parent', 'title'];
/** What is pushed when config tracker.push is absent: the title is opt-in, since it renames existing issues. */
export const DEFAULT_PUSH: readonly PushField[] = ['sprint', 'assignee', 'points', 'parent'];
export const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,23}-\d{1,9}$/;

export type Change = { op: 'create' | 'update' | 'transition' | 'delete'; task: string; key?: string; fields: Record<string, unknown>; before?: Record<string, unknown> };

/** One plan task or epic. `linked` is the tracker key its link names (one task is one issue), null when it has none. */
export interface PlanTicket { key: string; summary: string; epic: string | null; sp: number | null; owner: string | null; sprint: number | null; isEpic: boolean; linked: string | null }
/** What the tracker says now about one issue (the newest observation). `parent`, `sprint` or `points` undefined: the observation does not carry it, so it is never diffed (null means the tracker says there is none). */
export interface TrackerIssueState { key: string; summary: string; status: string; assignee: string; points: number | null | undefined; sprint: number | null | undefined; parent?: string | null; updated: string }
export interface PlanSide { tickets: readonly PlanTicket[]; /** tasks whose reopening stands over the tracker's last change */ reopened: ReadonlySet<string>; /** tasks whose verified-built proof stands over the tracker's last change */ verified?: ReadonlySet<string> }
interface Named { close: readonly string[]; setStatus: { keys: readonly string[]; to: string } | null; violators: readonly string[]; closeViolators: boolean; /** with closeViolators: first set the points of each open extra issue to 0, so closing it does not count work the kept issue already carries as delivered twice */ zeroExtraPoints?: boolean; /** extra issue key -> the plan task it belongs to (for the change log) */ extraTask?: ReadonlyMap<string, string>; deleteKeys: readonly string[]; allowDelete: boolean }
export interface DiffCfg {
  push: readonly PushField[]; project: string; issueType: string; epicType: string;
  /** text put before the name of an epic the writer creates (the tracker's epics all start with it), `''` for none */ epicPrefix?: string;
  /** closed tracker statuses (lib/frozen.ts closedStatuses): a task with a standing reopening and one of these is moved back */
  closed: ReadonlySet<string>; closeTo: string; reopenTo: string;
  named: Named;
}
export class ChangeError extends Error { constructor(message: string) { super(message); this.name = 'ChangeError'; } }

/** The label that marks one plan task on its issue, so a search finds it again after a lost response. */
export const taskLabel = (task: string): string => `plangraph-id-${crypto.createHash('sha256').update(task).digest('hex').slice(0, 12)}`;
export const CREATED_LABEL = 'plangraph-created';

const norm = (s: string | null | undefined): string => String(s ?? '').trim().toLowerCase();
const byTask = (a: Change, b: Change): number => (a.task < b.task ? -1 : a.task > b.task ? 1 : 0);

/** The change set. @throws ChangeError for a delete without `allowDelete`, a named key that is not an issue key, or a status name that is empty. */
export function diffToTracker(plan: PlanSide, tracker: ReadonlyMap<string, TrackerIssueState>, cfg: DiffCfg): Change[] {
  const n = cfg.named;
  for (const k of [...n.close, ...(n.setStatus?.keys ?? []), ...n.deleteKeys]) if (!ISSUE_KEY.test(k)) throw new ChangeError(`${k.slice(0, 40)} is not a tracker issue key`);
  if (n.setStatus !== null && n.setStatus.to.trim() === '') throw new ChangeError('--set-status needs --to NAME');
  if (n.deleteKeys.length && !n.allowDelete) throw new ChangeError('a delete needs --allow-delete: it cannot be reverted');
  const push = new Set(cfg.push);
  const tickets = [...plan.tickets].sort((a, b) => (a.key < b.key ? -1 : 1));
  const byKey = new Map(tickets.map((t) => [t.key, t]));
  const linkedOf = (t: PlanTicket): string | null => t.linked;
  const parentOf = (t: PlanTicket): string | null => { if (t.epic === null || t.isEpic) return null; const e = byKey.get(t.epic); return e === undefined ? null : linkedOf(e) ?? e.key; };

  const creates: Change[] = [], updates: Change[] = [], transitions: Change[] = [], deletes: Change[] = [];
  for (const t of tickets) {
    if (t.linked === null) {
      const fields: Record<string, unknown> = { summary: t.isEpic ? `${cfg.epicPrefix ?? ''}${t.summary}` : t.summary, issuetype: t.isEpic ? cfg.epicType : cfg.issueType };
      if (push.has('sprint') && t.sprint !== null && !t.isEpic) fields.sprint = t.sprint; // an epic is not work of a sprint
      if (push.has('assignee') && !t.isEpic && t.owner !== null && t.owner !== '') fields.assignee = t.owner; // an epic has no assignee to push
      if (push.has('points') && t.sp !== null && !t.isEpic) fields.points = t.sp; // an epic carries no points
      const parent = push.has('parent') ? parentOf(t) : null;
      if (parent !== null) fields.parent = parent;
      creates.push({ op: 'create', task: t.key, fields });
      continue;
    }
    const cur = tracker.get(t.linked);
    if (cur !== undefined) {
      const fields: Record<string, unknown> = {}, before: Record<string, unknown> = {};
      if (push.has('sprint') && !t.isEpic && t.sprint !== null && cur.sprint !== undefined && cur.sprint !== t.sprint) { fields.sprint = t.sprint; before.sprint = cur.sprint; }
      if (push.has('assignee') && !t.isEpic && t.owner !== null && t.owner !== '' && norm(cur.assignee) !== norm(t.owner)) { fields.assignee = t.owner; before.assignee = cur.assignee; }
      if (push.has('points') && t.sp !== null && cur.points !== undefined && cur.points !== t.sp) { fields.points = t.sp; before.points = cur.points; }
      if (push.has('title') && !t.isEpic && t.summary.trim() !== '' && cur.summary.trim() !== '' && cur.summary.trim() !== t.summary.trim()) { fields.summary = t.summary.trim(); before.summary = cur.summary; } // the plan title renames the issue
      const parent = push.has('parent') && cur.parent !== undefined ? parentOf(t) : null;
      if (parent !== null && cur.parent !== parent && ISSUE_KEY.test(parent)) { fields.parent = parent; before.parent = cur.parent; }
      if (Object.keys(fields).length) updates.push({ op: 'update', task: t.key, key: t.linked, fields, before: { ...before, updated: cur.updated } });
      if (plan.verified?.has(t.key) && cur.status !== '' && !cfg.closed.has(cur.status)) transitions.push({ op: 'transition', task: t.key, key: t.linked, fields: { status: cfg.closeTo }, before: { status: cur.status, updated: cur.updated } });
      if (plan.reopened.has(t.key) && cur.status !== '' && cfg.closed.has(cur.status)) transitions.push({ op: 'transition', task: t.key, key: t.linked, fields: { status: cfg.reopenTo }, before: { status: cur.status, updated: cur.updated } });
    }
  }
  const taskOf = new Map(tickets.flatMap((t) => (t.linked === null ? [] : [[t.linked, t.key] as const])));
  const seen = new Set(transitions.map((c) => c.key));
  const trans = (key: string, to: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    const cur = tracker.get(key);
    if (cur !== undefined && norm(cur.status) === norm(to)) return; // already there
    transitions.push({ op: 'transition', task: taskOf.get(key) ?? '', key, fields: { status: to }, before: { status: cur?.status ?? '', updated: cur?.updated ?? '' } });
  };
  for (const k of n.close) trans(k, cfg.closeTo);
  if (n.closeViolators && n.zeroExtraPoints) {
    if (!push.has('points')) throw new ChangeError('--zero-extra-points needs points in config tracker.push');
    for (const k of [...new Set(n.violators)].sort()) {
      const cur = tracker.get(k);
      if (cur === undefined || cur.points === undefined || cur.points === null || cur.points === 0 || cfg.closed.has(cur.status)) continue; // a closed extra is history: its points are left alone
      updates.push({ op: 'update', task: n.extraTask?.get(k) ?? taskOf.get(k) ?? '', key: k, fields: { points: 0 }, before: { points: cur.points, updated: cur.updated } });
    }
  }
  if (n.closeViolators) for (const k of n.violators) trans(k, cfg.closeTo);
  if (n.setStatus) for (const k of n.setStatus.keys) trans(k, n.setStatus.to);
  const dseen = new Set<string>();
  for (const k of n.deleteKeys) { if (dseen.has(k)) continue; dseen.add(k); deletes.push({ op: 'delete', task: taskOf.get(k) ?? '', key: k, fields: {}, before: { summary: tracker.get(k)?.summary ?? '', status: tracker.get(k)?.status ?? '' } }); }
  // epics before their tasks, so a task's parent exists when the task is created
  const epicFirst = (a: Change, b: Change): number => Number(byKey.get(b.task)?.isEpic ?? false) - Number(byKey.get(a.task)?.isEpic ?? false) || byTask(a, b);
  return [...creates.sort(epicFirst), ...updates.sort(byTask), ...transitions.sort((a, b) => ((a.key ?? '') < (b.key ?? '') ? -1 : 1)), ...deletes.sort((a, b) => ((a.key ?? '') < (b.key ?? '') ? -1 : 1))];
}

/** The id of a change set: it covers every change and the wire payload each one will send, so any difference at all is a different id. */
export function changeSetId(changes: readonly Change[], payloads: readonly unknown[]): string {
  const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canon(x)])) : v);
  return crypto.createHash('sha256').update(JSON.stringify(canon({ changes, payloads }))).digest('hex').slice(0, 16);
}

/** One line per change for the preview: `op task key field: before to after`. */
export function describeChange(c: Change): string {
  const fields = Object.entries(c.fields).map(([k, v]) => `${k} ${c.before && k in c.before ? `${String(c.before[k] ?? 'none')} to ` : ''}${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(', ');
  const tail = c.op === 'delete' ? 'cannot be reverted' : fields;
  return `${c.op} ${c.task || 'no plan task'} ${c.key ?? 'new'} ${tail}`.trim();
}
