// Referential integrity of the graph files (docs/FORMAT.md section 6). integrity() returns what parseGraphFile cannot see: a link or xref
// that names no node, one external id on two nodes, a half-dated sprints file, and one work item placed twice. Field shapes, unknown
// relations and duplicate keys are parse errors (exit 2), never returned here. A directory with no graph file has no violation.
import { readStoreAt } from '../planstore.ts';
import { readGraphFiles, EXT_TYPE_RE } from './files.ts';
import type { GraphFiles } from './files.ts';
import { loadModel, buildModel } from '../model.ts';
import type { ModelRecords, PlanConfig, ScheduleRow, Ticket } from '../model.ts';
import { carriedOver } from '../sprint-now.ts';
import { isClosed } from '../frozen.ts';
import type { OpenItem } from '../openitems.ts';
import { oneLine } from '../sanitize.ts';
import { suggestExtends } from '../integrations/superpowers.ts';

type IntegrityCode = 'LINK_MISSING_NODE' | 'XREF_MISSING_NODE' | 'XREF_DUPLICATE' | 'UNDATED_SPRINT' | 'DOUBLE_PLACED_WORK' | 'OPEN_IN_CLOSED_SPRINT' | 'OWNER_UNKNOWN' | 'NEEDS_DROPPED' | 'EXTENDS_SUGGESTED';
export interface IntegrityViolation { code: IntegrityCode; file: string; line: number | null; detail: string; warning: boolean }

const s = (x: unknown, n = 80): string => oneLine(String(x), n);
const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = (x: unknown): x is string => typeof x === 'string' && x !== '';

/** The nodes the v1 files and the node files imply, as `type\0id` keys (the same sources as the g_nodes view, plus the open-item register). */
function nodeSet(files: GraphFiles, v1: ModelRecords, items: readonly OpenItem[]): Set<string> {
  const nodes = new Set<string>(), add = (type: string, id: unknown) => { if (text(id)) nodes.add(`${type}\0${id}`); };
  for (const t of v1.tickets ?? []) { add('ticket', t.key); add('epic', t.epic); }
  for (const r of (v1.refs ?? []) as Array<Record<string, unknown>>) if (r.state === 'dropped') add('ticket', r.key); // a tombstone is still a node: its links and xrefs are not missing nodes
  for (const r of v1.schedule ?? []) { add('person', r.owner); if (Number.isInteger(r.sprint)) add('sprint', `S${r.sprint}`); }
  for (const p of files.people) add('person', p.id);
  for (const sp of files.sprints) add('sprint', `S${sp.n}`);
  for (const e of files.epics) add('epic', e.id);
  for (const r of files.requirements ?? []) add('requirement', r.id);
  for (const d of files.decisions ?? []) add('decision', d.id);
  for (const t of files.teams ?? []) add('team', t.id);
  for (const r of files.repos) {
    add('repo', r.id);
    for (const p of Array.isArray(r.paths) ? r.paths : []) if (isObj(p) && text(p.sub)) add('repo', `${r.id}#${p.sub}`);
  }
  for (const r of (v1.refs ?? []) as Array<Record<string, unknown>>) {
    for (const p of Array.isArray(r.plans) ? r.plans : []) if (isObj(p) && text(p.plan)) { add('plan', p.plan); if (text(p.task)) add('plantask', `${p.plan}#${p.task}`); }
    if (text(r.key) && r.key.startsWith('sp:') && !r.key.includes('/') && isObj(r.files)) for (const d of Object.keys(r.files)) add('doc', d);
  }
  for (const i of items) add('openitem', `${i.key}|${i.kind}`);
  return nodes;
}

/** Violations of the graph files against each other and the v1 data; `items` is the open-item register (any status). */
export function integrity(files: GraphFiles, v1: ModelRecords, items: readonly OpenItem[]): IntegrityViolation[] {
  const out: IntegrityViolation[] = [], nodes = nodeSet(files, v1, items);
  const put = (code: IntegrityCode, file: string, detail: string, warning = false) => out.push({ code, file, line: null, detail, warning });
  const known = (type: string, id: string): boolean => EXT_TYPE_RE.test(type) || nodes.has(`${type}\0${id}`); // an extension type is opaque: never missing
  const fix = (type: string, id: string): string => (type === 'ticket' ? `; if the task is gone for good: plangraph record drop ${s(id, 120)} --reason TEXT (keeps this row, --undo reverses it); if it left its plan by mistake, put it back and run plangraph ingest plan` : '');
  for (const l of files.links) for (const [id, type] of [[l.from, l.from_type], [l.to, l.to_type]] as const) if (!known(type, id)) put('LINK_MISSING_NODE', 'links.jsonl', `${s(type, 40)} ${s(id)} is not a node (link ${s(l.from)} ${s(l.rel, 40)} ${s(l.to)})${fix(type, id)}`);
  const byXid = new Map<string, Set<string>>();
  for (const x of files.xrefs) {
    if (!known(x.type, x.id)) put('XREF_MISSING_NODE', 'xrefs.jsonl', `${s(x.type, 40)} ${s(x.id)} is not a node (xref ${s(x.sys, 60)} ${s(x.xid)})${fix(x.type, x.id)}`);
    const k = `${x.type}\0${x.sys}\0${x.xid}`;
    (byXid.get(k) ?? byXid.set(k, new Set()).get(k) as Set<string>).add(x.id);
  }
  for (const [k, ids] of byXid) if (ids.size > 1) { const [type, sys, xid] = k.split('\0') as [string, string, string]; put('XREF_DUPLICATE', 'xrefs.jsonl', `${s(sys, 60)} ${s(xid)} is on ${ids.size} ${s(type, 40)} nodes (${[...ids].sort().map((i) => s(i, 60)).join(', ')}); keep one row, then run plangraph maintain build`); }
  const dated = files.sprints.filter((x) => text(x.start) && text(x.end)).length;
  if (dated > 0 && dated < files.sprints.length) put('UNDATED_SPRINT', 'sprints.jsonl', `${files.sprints.length - dated} of ${files.sprints.length} sprints have no start and end date; give every sprint both, or none`, true);
  const placed = new Set((v1.schedule ?? []).filter((r) => (r.version ?? 'current') === 'current' && Number.isInteger(r.sprint)).map((r) => r.key));
  for (const x of files.xrefs) if (x.type === 'ticket' && x.id.startsWith('sp:') && x.sys.split(':')[0] === 'jira' && placed.has(x.id) && placed.has(x.xid)) put('DOUBLE_PLACED_WORK', 'xrefs.jsonl', `${s(x.id)} and ${s(x.xid)} are one work item and both are placed, so capacity counts it twice; keep one of the two placed (\`record link plan --track\` records the link, it does not unplace either)`, true);
  // an owner that is no person (D7): g_nodes makes a person of any owner string, so the schedule can name someone the plan has no node for.
  // Only when the plan has person nodes at all: without any, there is nothing to compare with (`check -v` says so, see checkBody).
  if (files.people.length) {
    const known = new Set(files.people.flatMap((p) => [p.id, ...(typeof p.name === 'string' && p.name !== '' ? [p.name] : [])])), count = new Map<string, number>();
    for (const r of v1.schedule ?? []) if ((r.version ?? 'current') === 'current' && typeof r.owner === 'string' && r.owner !== '' && !known.has(r.owner)) count.set(r.owner, (count.get(r.owner) ?? 0) + 1);
    for (const [o, n] of [...count].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) put('OWNER_UNKNOWN', '', `${s(o, 60)} (${n} tickets): no person node; add it with plangraph record link person REF ${s(o, 60)} --name NAME (REF is the tracker or git name), or correct the owner; to add every such owner at once run plangraph record link person --from-owners`);
  }
  // an open ticket placed in a closed sprint: the plan says the sprint is over and the ticket is not done (verify calls it SPRINT_CLOSED; this is the line `check` prints)
  const co = carriedOver(buildModel({ tickets: (v1.tickets ?? []) as Ticket[], schedule: v1.schedule ?? [], config: v1.config ?? {}, sprints: files.sprints }));
  if (co.keys.length) {
    const n = co.keys.length, one = co.keys.find((k) => !(k.startsWith('sp:') && !k.includes('/'))) ?? co.keys[0] as string; // a task, not an epic: `try` moves tasks
    put('OPEN_IN_CLOSED_SPRINT', '', `${n} open ticket${n === 1 ? '' : 's'} (${co.sp} SP) ${n === 1 ? 'is' : 'are'} placed in closed sprint${co.sprints.length === 1 ? '' : 's'} ${co.sprints.map((x) => `S${x}`).join(', ')}; first: ${co.keys.slice(0, 5).map((k) => s(k, 120)).join(' ')}; next: \`plangraph try ${s(one, 120)} --find\` lists the sprints it can move to and \`plangraph record repair ${s(one, 120)} --sprint N\` applies one (\`--dry-run\` previews); to re-plan them all, set first_sprint in config.json to the next open sprint and run plangraph-solve-run (the plan skill)`);
  }
  // a live ticket that needs a dropped one: the edge stays in the plan text, the producer no longer blocks; one note per pair (Task 29)
  const gone = new Map<string, { at: string; reason: string }>();
  for (const r of (v1.refs ?? []) as Array<Record<string, unknown>>) if (r.state === 'dropped' && typeof r.key === 'string') gone.set(r.key, { at: String(r.dropped_at ?? ''), reason: String(r.dropped_reason ?? '') });
  if (gone.size) {
    const live = new Set((v1.tickets ?? []).map((t) => t.key));
    const pairs = [...new Set((v1.edges ?? []).filter((e) => gone.has(e.producer) && live.has(e.consumer)).map((e) => `${e.consumer}\0${e.producer}`))].sort();
    // a scheduled task that is still open and needs a dropped one is an error: the order that link states is enforced on nothing. Finished or unscheduled, it is a note.
    const placed = new Set((v1.schedule ?? []).filter((r) => (r.version ?? 'current') === 'current').map((r) => r.key)), model = buildModel({ tickets: (v1.tickets ?? []) as Ticket[], schedule: v1.schedule ?? [], config: v1.config ?? {} });
    const failing = (c: string): boolean => placed.has(c) && !isClosed(model, c);
    pairs.sort((a, b) => Number(failing((b.split('\0') as [string, string])[0])) - Number(failing((a.split('\0') as [string, string])[0])) || (a < b ? -1 : a > b ? 1 : 0));
    for (const p of pairs.slice(0, 20)) { const [c, q] = p.split('\0') as [string, string], g = gone.get(q) as { at: string; reason: string }; put('NEEDS_DROPPED', '', `${s(c, 120)} -> ${s(q, 120)} (dropped ${s(g.at, 20)}: ${s(g.reason, 80)})${failing(c) ? `: ${s(c, 120)} is scheduled and waits for work that is out of the plan; point the link at the live task or remove it (plangraph record link needs ${s(c, 120)} ${s(q, 120)} --remove)` : ''}`, !failing(c)); }
    if (pairs.length > 20) put('NEEDS_DROPPED', '', `... ${pairs.length - 20} more`, !pairs.slice(20).some((p) => failing((p.split('\0') as [string, string])[0])));
  }
  // two plans list one file and nothing orders them: a suggestion only, never written (the owner adds an **Extends:** line)
  const sug = suggestExtends((v1.refs ?? []) as Array<{ key: string; files?: Record<string, unknown> | null }>, v1.edges ?? []);
  for (const x of sug.slice(0, 20)) put('EXTENDS_SUGGESTED', '', `${s(x.a, 120)} and ${s(x.b, 120)} both list ${s(x.file, 120)}; if one builds on the other, add "**Extends:** <key>" to the later task`, true);
  if (sug.length > 20) put('EXTENDS_SUGGESTED', '', `... ${sug.length - 20} more`, true);
  return out;
}

/** `error: CODE file: detail` or `warning: CODE file: detail`, the line build and check print. */
export const renderViolation = (v: IntegrityViolation): string => (v.file === '' ? `${v.warning ? 'warning' : 'error'}: ${v.code} ${v.detail}` : `${v.warning ? 'warning' : 'error'}: ${v.code} ${v.file}${v.line === null ? '' : `:${v.line}`}: ${v.detail}`);

/** Reads the graph files and the v1 files of a graph directory and checks them (a directory with no graph file gives none). A bad graph file throws
 * as parseGraphFile does (a data error, exit 2). */
export function integrityOf(dir: string, config: PlanConfig, items: readonly OpenItem[]): { files: GraphFiles; violations: IntegrityViolation[] } {
  const files = readGraphFiles(dir);
  if (!files.people.length && !files.sprints.length && !files.epics.length && !files.repos.length && !files.capacity.length && !files.links.length && !files.xrefs.length && !readStoreAt(dir).readKind('ref', { defaults: false }).some((r) => (r as { state?: unknown }).state === 'dropped')) return { files, violations: [] };
  const m = loadModel(dir, { config });
  return { files, violations: integrity(files, { tickets: [...m.tickets.values()], schedule: readStoreAt(dir).readValidated('schedule') as ScheduleRow[], refs: m.refs, edges: m.edges, config }, items) };
}
