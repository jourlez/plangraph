// lib/graph/viz-model.ts: the plan as one plain JSON model for `plangraph graph --html`. Pure: a loaded Model, the ready set and the epic names
// in, data out; no I/O, no clock. Every list is sorted (tasks by key, links by consumer then producer, people and epics by name), so the
// same plan always gives the same bytes. All text here is untrusted data: the HTML writer escapes it, this module only shortens it.
import { capOf, ownNumber } from '../model.ts';
import type { Model, Ticket } from '../model.ts';
import type { ReadySet } from '../ready.ts';

/** Status codes of VizTask.st, in the order the legend lists them: done, progress, ready, blocked, waiting. */

interface VizPerson { name: string; cap: number; min: number }
interface VizEpic { id: string; name: string }
/** One task: key, title, epic index (-1 none), points, owner index (-1 none), sprint (null none), status code 0..4 (done, progress, ready, blocked, waiting). */
interface VizTask { k: string; t: string; e: number; p: number; o: number; s: number | null; st: number }
export interface VizModel {
  v: 1;
  people: VizPerson[];
  epics: VizEpic[];
  sprints: number[];
  tasks: VizTask[];
  /** [consumer index, producer index]: the consumer needs the producer. Tasks of the plan only. */
  links: Array<[number, number]>;
  /** the planned window from config: first and last sprint, null when the plan names none */
  window: [number | null, number | null];
}

const TITLE_MAX = 160;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const short = (v: unknown, n: number): string => { const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim() : ''; return s.length > n ? `${s.slice(0, n - 1)}\u2026` : s; };
const points = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

export function buildVizModel(model: Model, ready: ReadySet, epicRows: ReadonlyArray<{ id: unknown; name: unknown }>): VizModel {
  const done = new Set(ready.done), blocked = new Set([...ready.blocked.map((b) => b.key), ...ready.verdict]), isReady = new Set(ready.ready);
  const keys = [...model.tickets.keys()].sort(cmp);
  const owners = new Set<string>();
  for (const k of keys) { const o = model.sched.get(k)?.owner ?? model.tickets.get(k)?.owner; if (typeof o === 'string' && o !== '') owners.add(o); }
  for (const m of [model.config.caps, model.config.min_per_sprint]) if (m !== null && typeof m === 'object') for (const n of Object.keys(m)) if (n !== 'default') owners.add(n);
  const people = [...owners].sort(cmp).map((name) => ({ name: short(name, 60), cap: capOf(model.config, name), min: ownNumber(model.config.min_per_sprint, name, 0) }));
  const personIdx = new Map([...owners].sort(cmp).map((n, i) => [n, i]));
  const epicName = new Map(epicRows.map((r) => [String(r.id), short(r.name, 100)]));
  const epicIds = new Set<string>();
  for (const k of keys) { const e = model.tickets.get(k)?.epic; if (typeof e === 'string' && e !== '') epicIds.add(e); }
  const epicList = [...epicIds].sort(cmp), epicIdx = new Map(epicList.map((e, i) => [e, i]));
  const index = new Map(keys.map((k, i) => [k, i]));
  const sprints = new Set<number>();
  const tasks: VizTask[] = keys.map((k) => {
    const t = model.tickets.get(k) as Ticket, pl = model.sched.get(k); // k comes from the map's own keys
    const owner = typeof pl?.owner === 'string' && pl.owner !== '' ? pl.owner : typeof t.owner === 'string' && t.owner !== '' ? t.owner : null;
    const ps = pl?.sprint, sprint = typeof ps === 'number' && Number.isInteger(ps) ? ps : typeof t.sprint === 'number' && Number.isInteger(t.sprint) ? t.sprint : null;
    if (sprint !== null) sprints.add(sprint);
    const st = done.has(k) ? 0 : blocked.has(k) ? 3 : t.impl_status === 'in_progress' || /progress|review|testing/i.test(String(t.jira_status ?? '')) ? 1 : isReady.has(k) ? 2 : 4;
    return { k: short(k, 60), t: short(t.summary, TITLE_MAX), e: epicIdx.get(String(t.epic ?? '')) ?? -1, p: points(t.sp), o: owner === null ? -1 : (personIdx.get(owner) ?? -1), s: sprint, st };
  });
  const links: Array<[number, number]> = [];
  for (const [consumer, producers] of [...model.prods.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    const c = index.get(consumer); if (c === undefined) continue;
    for (const p of producers) { const pi = index.get(p); if (pi !== undefined && pi !== c) links.push([c, pi]); }
  }
  links.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const int = (v: unknown): number | null => (Number.isInteger(v) ? v as number : null);
  return { v: 1, people, epics: epicList.map((id) => ({ id: short(id, 60), name: epicName.get(id) ?? '' })), sprints: [...sprints].sort((a, b) => a - b), tasks, links, window: [int(model.config.first_sprint), int(model.config.end_sprint)] };
}
