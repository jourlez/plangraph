// company-roadmap: one page for the product areas `docs.areas` names: per area its epics, per epic its tickets by sprint with status, points, owner and title, the
// planned finish and the forecast finish of the epic. Work with no tracker ticket is not in those tables: it is listed under Gaps. Written only when `docs.areas`
// names an area; what it holds that cannot be read is said on the page. Past 300 lines the page is one line per epic with a link to a page per epic (generator company-roadmap-epic).
//   area of an epic: the first area whose `epics` lists the epic id or one of its tracker keys; else the area whose `projects` hold the tracker project of most of
//     the epic's tickets (a tie goes to the area written first); else `No product area`.
//   ticket of a task: its tracked_by xrefs, else its own key when that has the shape of a tracker key. A task with neither is a gap.
//   forecast finish: the percentiles of the epic's last open task in the runs of `forecast` (lib/forecast.ts, seed 1), the same runs `plangraph forecast` prints.
//   no sprint: open work that is not placed has no part in either finish; the line of its epic says how much there is.
//   status: tracker text. One or two plain words print as they are, anything else is fenced with its markdown taken out, and a status that holds a value the policy
//     leaves out (a person's name, a ticket title) is withheld.
//   key: a tracker key or an id that is not made of plain characters is fenced with its markdown taken out, so a key cannot be a link or an image of its own.
//   link: `[KEY](<sources.jira.site_url>/browse/KEY)` only when docs.include lists tracker_links; else the key as text. The address comes from the config, the key
//     has the shape of a tracker key, and the data-class scan reads the data values (scan), so no text from outside can put an address into the page. An area name is the owner's own
//     text: it is checked for an address or a token only, so one that equals a ticket title stops nothing.
import { isClosed } from '../../frozen.ts';
import { forecast } from '../../forecast.ts';
import { isEpicKey } from '../../sizegate.ts';
import { sprintDates, sprintLength } from '../../sprint-now.ts';
import { oneLine } from '../../sanitize.ts';
import { WITHHELD, WITHHELD_CLASS, cmp, fenceStable, short, slugName } from '../fence.ts';
import { classTests, hasD24, knownOf } from '../policy.ts';
import { defineGenerator, docsOpt, mdTable, num, peopleNames, title, who } from './common.ts';
import type { Model, PlanConfig, Ticket } from '../../model.ts';
import type { DataPolicy } from '../policy.ts';
import type { Ctx, Extras, Generator } from '../types.ts';

const NO_EPIC = '(no epic)', NO_AREA = 'No product area', NO_TASKS = 'no tasks', LIMIT = 300, MAX_AREAS = 20, MAX_NOTES = 10;
const KEY = /^[A-Z][A-Z0-9_]{0,23}-\d{1,9}$/;
type Area = { name: string; projects: string[]; epics: string[] };
type Track = { xid: string; jira: boolean };
type Group = { id: string; area: string; tracks: Track[]; items: Ticket[]; gaps: Ticket[] };

const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string' && s !== '') : []);
/** docs.areas as written: `[{ "name": TEXT, "projects": [tracker project keys], "epics": [epic ids or tracker keys] }]`, and a note for each thing in it that is not read as written. A note
 *  names the entry by its number, never by its text. No areas and no notes: the page is off. */
function areasOf(cfg: PlanConfig): { areas: Area[]; notes: string[] } {
  const list = docsOpt(cfg, 'areas'), areas: Area[] = [], notes: string[] = [];
  if (list === undefined || list === null) return { areas, notes };
  if (!Array.isArray(list)) return { areas, notes: ['docs.areas is not a list: no area is read.'] };
  let over = 0;
  for (const [i, a] of list.entries()) {
    const at = `entry ${i + 1}`, text = isObj(a) && typeof a.name === 'string' ? oneLine(a.name, Infinity) : '';
    if (!isObj(a) || text === '') { notes.push(`${at}: left out, it has no name.`); continue; }
    const hidden = hasD24(text) || /\]\(|\/\//.test(text), name = hidden ? `${WITHHELD} (${at})` : short(text, 60);
    if (name === NO_AREA) { notes.push(`${at}: left out, \`${NO_AREA}\` is the heading of the epics in no area.`); continue; }
    if (areas.some((x) => x.name === name)) { notes.push(`${at}: left out, an earlier entry has the same name.`); continue; }
    if (areas.length === MAX_AREAS) { over++; continue; }
    if (hidden) notes.push(`${at}: its name holds a link, a host, an e-mail or a token and is not printed.`);
    for (const k of ['projects', 'epics']) if (a[k] !== undefined && !(Array.isArray(a[k]) && strs(a[k]).length === a[k].length)) notes.push(`${at}: \`${k}\` is not a list of texts; what is not a text is ignored.`);
    areas.push({ name, projects: strs(a.projects), epics: strs(a.epics) });
  }
  if (over > 0) notes.push(`${over} entries after the first ${MAX_AREAS} areas are left out.`);
  return { areas, notes: notes.length > MAX_NOTES ? [...notes.slice(0, MAX_NOTES), `... and ${notes.length - MAX_NOTES} more.`] : notes };
}
/** The https origin of sources.jira.site_url, by the rule of lib/sources/config.ts (no path, user name, port or query); '' when absent or anything else. */
function siteOf(cfg: PlanConfig): string {
  const jira = isObj(cfg.sources) ? cfg.sources.jira : undefined, s = isObj(jira) ? jira.site_url : undefined;
  if (typeof s !== 'string') return '';
  try { const u = new URL(s); return u.protocol === 'https:' && u.username === '' && u.password === '' && u.port === '' && u.pathname === '/' && u.search === '' && u.hash === '' ? u.origin : ''; } catch { return ''; }
}
/** Text from outside without the characters that make a Markdown link, image, code or emphasis. */
const noMarkdown = (s: string): string => s.replace(/[[\]()!`*~\\|]/g, ' ').replace(/\s+/g, ' ').trim();
/** A ticket, epic or tracker key for print. A tracker key, an sp: id and any other key of plain characters print as they are; anything else is text from outside: its markdown goes and it is fenced. */
const keyText = (s: string): string => (KEY.test(s) || (s.length <= 80 && /^[\p{L}\p{N}_/&.:#@'-]+$/u.test(s)) ? s : fenceStable(noMarkdown(oneLine(s, Infinity)), 80));
const projectOf = (key: string): string => key.slice(0, key.lastIndexOf('-'));
const sprintOf = (model: Model, key: string): number | null => { const p = model.sched.get(key); return p && Number.isInteger(p.sprint) ? (p.sprint as number) : null; };
const epicOf = (t: Ticket): string => (typeof t.epic === 'string' && t.epic !== '' ? t.epic : NO_EPIC);

/** Every epic with its area, its tracker keys, its tasks that have a ticket (items) and those that have none (gaps); an open epic row with no task has neither. No policy applies yet: nothing here is printed. */
function groups(model: Model, extras: Extras, cfg: PlanConfig): { areas: string[]; notes: string[]; epics: Group[]; tracksOf: (key: string) => Track[] } {
  const { areas, notes } = areasOf(cfg), by = new Map<string, Track[]>();
  for (const x of extras.trackers ?? []) { const l = by.get(x.id) ?? [], jira = x.sys === 'jira' || x.sys.startsWith('jira:'); const same = l.find((y) => y.xid === x.xid); if (same) same.jira ||= jira; else l.push({ xid: x.xid, jira }); by.set(x.id, l); }
  for (const l of by.values()) l.sort((a, b) => cmp(a.xid, b.xid)); // not the row order: it changes when the index is patched in place
  const tracksOf = (key: string): Track[] => by.get(key) ?? (!key.startsWith('sp:') && KEY.test(key) ? [{ xid: key, jira: true }] : []);
  const epicIds = new Set<string>();
  for (const t of model.tickets.values()) if (typeof t.epic === 'string' && t.epic !== '') epicIds.add(t.epic);
  const found = new Map<string, Group>();
  for (const t of [...model.tickets.values()].sort((a, b) => cmp(a.key, b.key))) {
    if (isEpicKey(t.key) || epicIds.has(t.key)) continue; // an epic row is not work of a sprint: its tasks are
    const id = epicOf(t), g = found.get(id) ?? { id, area: NO_AREA, tracks: id === NO_EPIC ? [] : tracksOf(id), items: [], gaps: [] };
    (tracksOf(t.key).length ? g.items : g.gaps).push(t);
    found.set(id, g);
  }
  for (const t of model.tickets.values()) if (isEpicKey(t.key) && !found.has(t.key) && !isClosed(model, t.key)) found.set(t.key, { id: t.key, area: NO_AREA, tracks: tracksOf(t.key), items: [], gaps: [] });
  for (const g of found.values()) {
    const listed = areas.find((a) => a.epics.includes(g.id) || g.tracks.some((k) => a.epics.includes(k.xid)));
    if (listed) { g.area = listed.name; continue; }
    const votes = new Map<string, number>();
    for (const k of [...g.tracks, ...g.items.flatMap((t) => tracksOf(t.key))]) { const a = areas.find((x) => x.projects.includes(projectOf(k.xid))); if (a) votes.set(a.name, (votes.get(a.name) ?? 0) + 1); }
    let top = 0;
    for (const a of areas) { const v = votes.get(a.name) ?? 0; if (v > top) { top = v; g.area = a.name; } }
  }
  const epics = [...found.values()], used = [...areas.map((a) => a.name), NO_AREA].filter((n) => n !== NO_AREA || epics.some((g) => g.area === NO_AREA));
  return { areas: used, notes, epics, tracksOf };
}
/** About how many lines the full page has: a row per task, six lines per epic, two per area, eight around them. The one-line-per-epic form starts above LIMIT. */
const size = (g: { areas: string[]; epics: Group[] }): number => g.epics.reduce((n, e) => n + e.items.length + e.gaps.length + 6, 0) + 2 * g.areas.length + 8;

type Item = { k: string; tk: Track[]; s: string; done: boolean; sp: number; sprint: number | null; o: string; t: string };
type Epic = { id: string; e: string; area: string; tk: Track[]; t: string; items: Item[]; gaps: Item[]; first: number | null; last: number | null; open: number; /** open work with no sprint: tickets, and tickets and gaps together */ loose: number; looseAll: number };
/** The status of a ticket for print: text from outside, by the rule at the top of this file. */
function statusText(model: Model, policy: DataPolicy, extras: Extras): (raw: string) => string {
  const known = knownOf(model, extras), full = (extras.people ?? []).flatMap((p) => [p.id, p.name ?? '']), parts = full.flatMap((n) => n.split(/\s+/)).filter((w) => w.length >= 3);
  const tests = classTests(policy, known), named = classTests(policy, { names: [...(known.names ?? []), ...full, ...parts].map((n) => n.toLowerCase()) }), seen = new Map<string, string>();
  const print = (raw: string): string => {
    const all = oneLine(raw, Infinity), t = noMarkdown(all);
    if (hasD24(all) || hasD24(t)) return WITHHELD;
    if ([all, t].some((x) => tests.some(([, hit]) => hit(x)) || named.some(([, hit]) => hit(x.toLowerCase())))) return WITHHELD_CLASS;
    return t.length <= 30 && /^[\p{L}\p{N}_/&.'-]+(?: [\p{L}\p{N}_/&.'-]+)?$/u.test(t) && t === all ? t : fenceStable(t, 30);
  };
  return (raw) => { let s = seen.get(raw); if (s === undefined) { s = print(raw); seen.set(raw, s); } return s; };
}
function facts(model: Model, policy: DataPolicy, c: Ctx) {
  const g = groups(model, c.extras, c.cfg), names = peopleNames(c.extras), len = sprintLength(c.cfg), ends: Record<string, string> = {}, say = statusText(model, policy, c.extras);
  const item = (t: Ticket): Item => {
    const p = model.sched.get(t.key), done = isClosed(model, t.key), st = typeof t.jira_status === 'string' && t.jira_status !== '' ? t.jira_status : t.impl_status;
    return { k: keyText(t.key), tk: g.tracksOf(t.key).map((x) => ({ xid: keyText(x.xid), jira: x.jira })), s: done ? 'done' : st ? say(st) : 'todo', done, sp: num(t.sp), sprint: sprintOf(model, t.key), o: who(p?.owner ?? t.owner ?? '', policy, names), t: title(t, policy) };
  };
  const bySprint = (a: Item, b: Item): number => (a.sprint === null ? (b.sprint === null ? 0 : 1) : b.sprint === null ? -1 : a.sprint - b.sprint) || cmp(a.tk[0]?.xid ?? a.k, b.tk[0]?.xid ?? b.k);
  const epics: Epic[] = g.epics.map((e) => {
    const items = e.items.map(item).sort(bySprint), placed = items.filter((i) => i.sprint !== null).map((i) => i.sprint as number), open = items.filter((i) => !i.done);
    const last = open.filter((i) => i.sprint !== null).map((i) => i.sprint as number), row = model.tickets.get(e.id), gaps = e.gaps.map(item).sort((a, b) => cmp(a.k, b.k)), loose = open.length - last.length;
    return { id: e.id, e: e.id === NO_EPIC ? NO_EPIC : keyText(e.id), area: e.area, tk: e.tracks.map((x) => ({ xid: keyText(x.xid), jira: x.jira })), t: row ? title(row, policy) : '', items, gaps,
      first: placed.length ? Math.min(...placed) : null, last: last.length ? Math.max(...last) : null, open: open.length, loose, looseAll: loose + gaps.filter((i) => !i.done && i.sprint === null).length };
  }).sort((a, b) => (a.first === null ? (b.first === null ? 0 : 1) : b.first === null ? -1 : a.first - b.first) || cmp(a.id, b.id));
  for (const n of new Set(epics.flatMap((e) => (e.last === null ? [] : [e.last])))) { const d = sprintDates(model.sprints ?? [], n, len); if (d) ends[String(n)] = d.end; }
  return { areas: g.areas, notes: g.notes, epics, ends, base: policy.include.has('tracker_links') ? siteOf(c.cfg) : '', big: size(g) > LIMIT };
}
type D = ReturnType<typeof facts>;

const link = (k: Track, base: string): string => (base !== '' && k.jira && KEY.test(k.xid) ? `[${k.xid}](${base}/browse/${k.xid})` : k.xid);
const links = (tk: readonly Track[], base: string): string => tk.map((k) => link(k, base)).join(', ');
const sprint = (n: number | null): string => (n === null ? 'unscheduled' : `S${n}`);
const empty = (e: Epic): boolean => e.items.length === 0 && e.gaps.length === 0;
const noSprint = (n: number, what: string): string => `${n} open ${what}${n === 1 ? '' : 's'}`;
/** What a finish leaves out: the open work of the epic with no sprint. */
const without = (n: number, what: string): string => (n === 0 ? '' : `, without ${noSprint(n, what)} that ${n === 1 ? 'has' : 'have'} no sprint`);
const planned = (e: Epic, ends: Record<string, string>): string => (empty(e) ? `${NO_TASKS} yet` : e.items.length === 0 ? 'no ticket yet' : e.open === 0 ? 'done' : e.last === null ? `unscheduled (${noSprint(e.loose, 'ticket')} ${e.loose === 1 ? 'has' : 'have'} no sprint)`
  : `S${e.last}${ends[String(e.last)] ? ` (ends ${ends[String(e.last)]})` : ''}${without(e.loose, 'ticket')}`);
const pts = (xs: readonly Item[]): number => xs.reduce((a, i) => a + i.sp, 0);
const itemTable = (e: Epic, base: string): string[] => mdTable(['Sprint', 'Ticket', 'Status', 'Points', 'Owner', 'Title'], e.items.map((i) => [sprint(i.sprint), links(i.tk, base), i.s, i.sp, i.o, i.t]));
const counts = (e: Epic): string => `${e.items.length} tickets, ${e.items.filter((i) => i.done).length} done, ${pts(e.items)} points`;

/** The forecast finish of the plan and of each epic. One run of `forecast` with the epic of every placed task as its group; computed when the page is rendered, never for a check. */
function finishes(model: Model, c: Ctx, d: D): { head: string; of: (e: Epic) => string } {
  const of = (placed: (e: Epic) => string) => (e: Epic): string => (empty(e) ? `${NO_TASKS} yet` : e.open === 0 && e.gaps.length === 0 ? 'done' : placed(e)), loose = d.epics.reduce((n, e) => n + e.looseAll, 0);
  const none = (why: string) => ({ head: `Forecast finish: none (${why}). \`plangraph forecast\` says what is missing.`, of: of(() => 'no forecast') });
  const group = new Map<string, string>(), epicIds = new Set<string>();
  for (const t of model.tickets.values()) if (typeof t.epic === 'string' && t.epic !== '') epicIds.add(t.epic);
  for (const k of model.sched.keys()) { const t = model.tickets.get(k); if (t && !isEpicKey(k) && !epicIds.has(k)) group.set(k, epicOf(t)); }
  let r: ReturnType<typeof forecast>;
  try { r = forecast({ history: c.extras.forecast?.history ?? [], actuals: c.extras.forecast?.actuals ?? [], model, config: model.config, seed: 1, groups: group }); } catch { return none('the forecast could not be computed'); }
  if (r.state === 'REFUSED') return none(short(r.reasons[0] ?? 'refused', 160));
  const at = (v: number | undefined): string => (v === undefined ? '?' : Number.isFinite(v) ? `S${v}` : `after S${r.lastDone + 60}`), by = r.groups ?? {};
  const pc = (p: Record<string, number>): string => `P50 ${at(p.P50)}, P80 ${at(p.P80)}`;
  return { head: `Forecast finish [${r.state}, ${r.n} finished sprints, model-conditional, not a prediction]: the whole plan ${pc(r.percentiles)}. It is the run of \`plangraph forecast\` and counts every placed open task, with or without a ticket.${loose ? ` ${noSprint(loose, 'task')} ${loose === 1 ? 'has' : 'have'} no sprint and ${loose === 1 ? 'is' : 'are'} not in it.` : ''}`,
    of: of((e) => (Object.hasOwn(by, e.id) ? `${pc(by[e.id] as Record<string, number>)}${without(e.looseAll, 'task')}` : 'nothing open is placed')) };
}

function lead(d: D): string {
  const items = d.epics.flatMap((e) => e.items), gaps = d.epics.reduce((n, e) => n + e.gaps.length, 0), bare = d.epics.filter((e) => e.id !== NO_EPIC && e.tk.length === 0).length, idle = d.epics.filter(empty).length;
  return `Product areas: ${d.areas.filter((a) => a !== NO_AREA).length}. Epics: ${d.epics.length}. Tickets: ${items.length}, ${items.filter((i) => i.done).length} done. Gaps: ${gaps} tasks and ${bare} epics have no ticket${idle ? `, ${idle} epics have no tasks` : ''}; they are listed under Gaps and are not in the tables. Facts from the plan graph and the tracker statuses of the last fetch.`;
}
/** The lead of the page, with what docs.areas holds that is not read as written. */
const top = (d: D): string[] => [lead(d), '', ...(d.notes.length ? ['Problems in `docs.areas` of `config.json`:', '', ...d.notes.map((n) => `- ${n}`), ''] : [])];
const epicHead = (e: Epic, base: string): string => `### ${e.e}${e.tk.length ? ` (${links(e.tk, base)})` : ''}${e.t ? ` ${e.t}` : ''}`;
function gapLines(d: D, epics: readonly Epic[], withArea: boolean): string[] {
  const rows: Array<Array<string | number>> = [];
  let idle = 0, bare = 0;
  for (const e of epics) {
    const noTicket = e.id !== NO_EPIC && e.tk.length === 0, what = [...(noTicket ? ['the epic itself'] : []), ...(empty(e) ? [NO_TASKS] : [])];
    if (what.length) rows.push([...(withArea ? [e.area] : []), e.e, `(${what.join(', ')})`, '', e.t]);
    if (empty(e)) idle++;
    if (noTicket || e.gaps.length) bare++;
    for (const i of e.gaps) rows.push([...(withArea ? [e.area] : []), e.e, i.k, i.sp, i.t]);
  }
  if (rows.length === 0) return ['## Gaps: work with no ticket', '', 'None: every epic and every task has a ticket.'];
  return ['## Gaps: work with no ticket', '', `${rows.length} rows, ${pts(epics.flatMap((e) => e.gaps))} points.${bare ? ' This work is in the plan and has no tracker ticket, so it is not shown as planned above. Create the ticket and link it (a `**Ticket:** KEY` line in the plan, or `plangraph record link plan TASK --track KEY`).' : ''}${idle ? ` An epic marked \`${NO_TASKS}\` has nothing planned under it.` : ''}`, '',
    ...mdTable([...(withArea ? ['Area'] : []), 'Epic', 'Task', 'Points', 'Title'], rows)];
}
function full(d: D, fin: ReturnType<typeof finishes>): string[] {
  const out = [...top(d), fin.head, ''];
  for (const a of d.areas) {
    out.push(`## ${a}`, '');
    for (const e of d.epics.filter((x) => x.area === a)) {
      out.push(epicHead(e, d.base), '', `${counts(e)}. Planned finish: ${planned(e, d.ends)}. Forecast finish: ${fin.of(e)}.${e.gaps.length ? ` Gaps: ${e.gaps.length} tasks with no ticket.` : ''}`, '');
      if (e.items.length) out.push(...itemTable(e, d.base), '');
    }
  }
  return [...out, ...gapLines(d, d.epics, true)];
}
function summary(d: D, fin: ReturnType<typeof finishes>): string[] {
  const out = [...top(d), fin.head, '', 'One line per epic; each epic has a page with its tickets and its gaps.', ''];
  for (const a of d.areas) {
    out.push(`## ${a}`, '', ...mdTable(['Epic', 'Ticket', 'Sprints', 'Tickets', 'Done', 'Points', 'Planned finish', 'Forecast finish', 'Gaps', 'Page'], d.epics.filter((x) => x.area === a).map((e) => [
      e.e, links(e.tk, d.base) || 'none', e.first === null ? '' : `S${e.first} to S${Math.max(e.first, ...e.items.map((i) => i.sprint ?? 0))}`, e.items.length, e.items.filter((i) => i.done).length, pts(e.items), planned(e, d.ends),
      fin.of(e), e.gaps.length, `[tickets](company-roadmap/${slugName(e.id)}.md)`])), '');
  }
  const gaps = d.epics.reduce((n, e) => n + e.gaps.length, 0);
  return [...out, '## Gaps: work with no ticket', '', gaps === 0 ? 'Every task has a ticket.' : `${gaps} tasks, ${pts(d.epics.flatMap((e) => e.gaps))} points, are in the plan and have no tracker ticket: the Gaps column counts them per epic and each epic page lists them. An epic with \`none\` in the Ticket column has no ticket itself.`, ...(d.epics.some(empty) ? ['', `An epic whose planned finish is \`${NO_TASKS} yet\` has nothing planned under it.`] : [])];
}
// the area names are not here: areasOf checked them for an address or a token, and one may equal a ticket title or a name
const scan = (d: D): string[] => [...d.epics.flatMap((e) => [e.e, e.t, ...e.tk.map((k) => k.xid), ...[...e.items, ...e.gaps].flatMap((i) => [i.k, i.s, i.o, i.t, ...i.tk.map((k) => k.xid)])])].filter((s) => s !== '');
const enabled = (cfg: PlanConfig): boolean => { const { areas, notes } = areasOf(cfg); return areas.length + notes.length > 0; };
/** The rows a forecast reads, in an order of their own: the row order of the index changes when it is patched in place. */
const unordered = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort(cmp);

export const companyRoadmap: Generator = {
  id: 'company-roadmap', title: () => '# Company roadmap', v: 1, out: () => 'company-roadmap.md', enabled,
  // the fingerprint covers the printed facts and everything the forecast reads (finished sprints, measured tickets, placements, sizes, closed state, links, config), so a check never runs the forecast
  inputs: (model, c) => [JSON.stringify(facts(model, c.policy, c)), JSON.stringify([c.extras.forecast ?? null, unordered([...model.sched]), unordered([...model.tickets.values()].map((t) => [t.key, t.sp ?? null, isClosed(model, t.key)])), unordered(model.edges.map((e) => [e.consumer, e.producer, e.kind ?? null, e.lag ?? null])), model.config])],
  render: (model, policy, c) => { const d = facts(model, policy, c), fin = finishes(model, c, d); return (d.big ? summary(d, fin) : full(d, fin)).join('\n'); },
  scanText: (model, policy, c) => scan(facts(model, policy, c)).join('\n'),
};

export const companyRoadmapEpic = defineGenerator({
  id: 'company-roadmap-epic', title: () => '# Company roadmap by epic', v: 1, out: (_cfg, key) => `company-roadmap/${key ?? 'x'}.md`, enabled,
  keys: (model, extras, cfg) => { const g = groups(model, extras, cfg ?? model.config); return size(g) > LIMIT ? g.epics.map((e) => slugName(e.id)).sort(cmp) : []; },
  data: (model, policy, c) => { const d = facts(model, policy, c); return { ...d, epics: d.epics.filter((e) => slugName(e.id) === c.key) }; },
  view: (d) => {
    const e = d.epics[0];
    if (!e) return ['Unknown: epic'];
    return [`Epic ${e.e}${e.tk.length ? ` (${links(e.tk, d.base)})` : ''}, area ${e.area}: ${counts(e)}. Planned finish: ${planned(e, d.ends)}. The forecast finish is on the company roadmap page.`, '', ...(e.items.length ? [...itemTable(e, d.base), ''] : []), ...gapLines(d, [e], false)];
  },
  scan,
});
