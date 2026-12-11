// roadmap: tickets by sprint with status, points, owner and title; a sprint heading carries its dates when the sprint rows give them. Past 300 lines the document is one
// line per epic and sprint with a link to a page per epic (generator roadmap-epic). Owners are display names (a pseudonym when docs.include leaves names out);
// titles are tracker text and print fenced when docs.include lists tracker_text.
import { cmp, idText, slugName } from '../fence.ts';
import { sprintDates, sprintLength } from '../../sprint-now.ts';
import { defineGenerator, mdTable, num, peopleNames, sorted, statusOf, title, who } from './common.ts';
import type { Model } from '../../model.ts';
import type { DataPolicy } from '../policy.ts';
import type { Ctx } from '../types.ts';

type Row = { k: string; s: string; sp: number; e: string; ek: string; sprint: number | null; o: string; t: string };
const NO_EPIC = '(no epic)', LIMIT = 300;
const epicOf = (t: { epic?: string | null }): string => (typeof t.epic === 'string' && t.epic !== '' ? t.epic : NO_EPIC);
const sprintOf = (model: Model, key: string): number | null => { const p = model.sched.get(key); return p && Number.isInteger(p.sprint) ? (p.sprint as number) : null; };
/** The line count of the full document: one row per ticket, five lines per sprint section, two of preamble. The summary form starts above LIMIT. */
const fullLines = (tickets: number, sprints: number): number => tickets + 5 * sprints + 2;
const sprintCount = (model: Model): number => new Set([...model.tickets.keys()].map((k) => sprintOf(model, k))).size;

function data(model: Model, policy: DataPolicy, c: Ctx) {
  const names = peopleNames(c.extras);
  const rows: Row[] = sorted(model.tickets.values(), (t) => t.key).map((t) => {
    const p = model.sched.get(t.key);
    return { k: idText(t.key), s: statusOf(t, model), sp: num(t.sp), e: t.epic ? idText(t.epic) : '', ek: epicOf(t), sprint: sprintOf(model, t.key), o: who(p?.owner ?? t.owner ?? '', policy, names), t: title(t, policy) };
  });
  const dates: Record<string, string> = {}, len = sprintLength(c.cfg);
  for (const n of new Set(rows.map((r) => r.sprint))) { if (n === null) continue; const d = sprintDates(model.sprints ?? [], n, len); if (d) dates[String(n)] = `${d.start} to ${d.end}`; }
  return { rows, dates };
}
type D = ReturnType<typeof data>;
const head = (sp: number | null, dates: Record<string, string>): string => `## ${sp === null ? 'Unscheduled' : `Sprint ${sp}${dates[String(sp)] ? ` (${dates[String(sp)]})` : ''}`}`;
const bySprint = (rows: readonly Row[]): Array<number | null> => [...new Set(rows.map((r) => r.sprint))].sort((a, b) => (a === null ? 1 : b === null ? -1 : a - b));

function full({ rows, dates }: D, lead: string): string[] {
  const out = [lead, ''];
  for (const sp of bySprint(rows)) {
    const rs = rows.filter((r) => r.sprint === sp);
    out.push(head(sp, dates), '', `${rs.length} tickets, ${rs.reduce((a, r) => a + r.sp, 0)} points.`, '');
    out.push(...mdTable(['Ticket', 'Status', 'Points', 'Epic', 'Owner', 'Title'], rs.map((r) => [r.k, r.s, r.sp, r.e, r.o, r.t])), '');
  }
  return out.slice(0, -1);
}
function summary({ rows, dates }: D): string[] {
  const out = [`Tickets: ${rows.length}. One line per epic and sprint; each epic has a page with its tickets. Facts from the plan graph.`, ''];
  for (const sp of bySprint(rows)) {
    const rs = rows.filter((r) => r.sprint === sp), by = new Map<string, Row[]>();
    for (const r of rs) by.set(r.ek, [...(by.get(r.ek) ?? []), r]);
    out.push(head(sp, dates), '', `${rs.length} tickets, ${rs.reduce((a, r) => a + r.sp, 0)} points, ${rs.filter((r) => r.s === 'done').length} done.`, '');
    out.push(...mdTable(['Epic', 'Tickets', 'Points', 'Done', 'Page'], [...by].sort((a, b) => cmp(a[0], b[0])).map(([ek, xs]) => [idText(ek), xs.length, xs.reduce((a, r) => a + r.sp, 0), xs.filter((r) => r.s === 'done').length, `[all tickets](roadmap/${slugName(ek)}.md)`])), '');
  }
  return out.slice(0, -1);
}

export const roadmap = defineGenerator({
  id: 'roadmap', title: () => '# Roadmap', v: 2, out: () => 'roadmap.md', data,
  view: (d) => (fullLines(d.rows.length, bySprint(d.rows).length) > LIMIT ? summary(d) : full(d, `Tickets: ${d.rows.length}. Facts from the plan graph; ${Object.keys(d.dates).length ? 'sprint dates from the sprint rows' : 'no dates'}.`)),
});

export const roadmapEpic = defineGenerator({
  id: 'roadmap-epic', title: () => '# Roadmap by epic', v: 1, out: (_cfg, key) => `roadmap/${key ?? 'x'}.md`,
  keys: (model) => (fullLines(model.tickets.size, sprintCount(model)) > LIMIT ? [...new Set([...model.tickets.values()].map((t) => slugName(epicOf(t))))].sort(cmp) : []),
  data: (model, policy, c) => { const d = data(model, policy, c); return { rows: d.rows.filter((r) => slugName(r.ek) === c.key), dates: d.dates }; },
  view: (d) => (d.rows.length ? full(d, `Epic ${idText((d.rows[0] as Row).ek)}: ${d.rows.length} tickets. Facts from the plan graph.`) : ['Unknown: epic']),
});
