// company-roadmap: the page per product area (docs.areas), its gaps, its links, its forecast finish, the 300-line form, and the refresh after a tracker change.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildModel } from '../lib/model.ts';
import { buildDocs, checkDocs, listDocs } from '../lib/docs/registry.ts';
import { exportDoc } from '../lib/docs/export.ts';
import { forecast } from '../lib/forecast.ts';
import { memfs } from './helpers/docsfs.ts';
import { openStore } from '../lib/planstore.ts';
import { makeWorld } from './helpers/world.ts';
import type { Extras } from '../lib/docs/types.ts';
import type { HistoryRecord } from '../lib/forecast.ts';
import type { PlanConfig, Ticket } from '../lib/model.ts';

const AREAS = [{ name: 'Area One', projects: ['ABC'] }, { name: 'Area Two', projects: ['HLP'] }, { name: 'Area Three', epics: ['sp:ops'] }];
const SITE = 'https://tracker.example.com';
const cfgOf = (docs: Record<string, unknown> = {}, more: Record<string, unknown> = {}): PlanConfig => ({ closed_statuses: ['Done'], caps: { default: 100 }, docs: { areas: AREAS, ...docs }, ...more });
const TICKETS: Ticket[] = [
  { key: 'sp:pay', summary: 'Payments', epic: '' }, { key: 'sp:help', summary: 'Help centre', epic: '' }, { key: 'sp:misc', summary: 'Other work', epic: '' }, { key: 'sp:ops', summary: 'Operations', epic: '' },
  { key: 'sp:pay/1', summary: 'Take a card payment', epic: 'sp:pay', sp: 3, jira_status: 'Done' },
  { key: 'sp:pay/2', summary: 'Refund a card payment', epic: 'sp:pay', sp: 5, jira_status: 'In Review' },
  { key: 'sp:pay/3', summary: 'Export the payments', epic: 'sp:pay', sp: 2 },
  { key: 'sp:help/1', summary: 'Show the order status', epic: 'sp:help', sp: 1, jira_status: 'To Do' },
  { key: 'sp:misc/1', summary: 'Rotate the keys', epic: 'sp:misc', sp: 1 },
  { key: 'sp:ops/1', summary: 'Print the labels', epic: 'sp:ops', sp: 2 },
];
const SCHEDULE = [['sp:pay/1', 'ana', 1], ['sp:pay/2', 'ben', 2], ['sp:pay/3', 'ben', 2], ['sp:help/1', 'ana', 3], ['sp:misc/1', 'ana', 2], ['sp:ops/1', 'ben', 4]] as const;
const mk = (cfg: PlanConfig = cfgOf(), over: Record<string, Partial<Ticket>> = {}) => buildModel({
  tickets: TICKETS.map((t) => ({ ...t, ...(over[t.key] ?? {}) })), config: cfg, edges: [{ consumer: 'sp:pay/2', producer: 'sp:pay/1' }],
  schedule: SCHEDULE.map(([key, owner, sprint]) => ({ key, owner, sprint })), sprints: [{ n: 1, state: 'closed', start: '2026-01-05', end: '2026-01-18' }, { n: 2, state: 'active', start: '2026-01-19', end: '2026-02-01' }],
});
const TRACKERS = [{ id: 'sp:pay', sys: 'jira', xid: 'ABC-100' }, { id: 'sp:pay/1', sys: 'jira', xid: 'ABC-1' }, { id: 'sp:pay/2', sys: 'jira:acme', xid: 'ABC-2' }, { id: 'sp:help/1', sys: 'jira', xid: 'HLP-4' }, { id: 'sp:misc/1', sys: 'jira', xid: 'ZZZ-9' }, { id: 'sp:ops/1', sys: 'jira', xid: 'ABC-7' }];
const HISTORY: HistoryRecord[] = [40, 38, 42, 40, 39, 41].map((done, i) => ({ sprint: i - 5, planned: 40, done, added: 0, carried: 0 }));
const extras = (more: Partial<Extras> = {}): Extras => ({ trackers: TRACKERS, people: [{ id: 'ana', name: 'Ana Lopez' }, { id: 'ben', name: 'Ben Cole' }], ...more });
const P = 'docs/plangraph/company-roadmap.md';
const page = (cfg: PlanConfig = cfgOf(), ex: Extras = extras(), model = mk(cfg)): string => { const f = memfs(), r = buildDocs(model, cfg, f, ex); assert.deepEqual(r.violations, []); return f.files.get(P) as string; };
const section = (text: string, head: string): string => { const at = text.indexOf(`\n${head}\n`); assert.ok(at >= 0, `no section ${head}`); const rest = text.slice(at + 1), end = rest.indexOf('\n## ', 1); return end < 0 ? rest : rest.slice(0, end); };

test('without docs.areas there is no company roadmap; with it the page has one section per area the config names', () => {
  const bare = { closed_statuses: ['Done'] };
  assert.ok(!listDocs(mk(bare), bare, extras()).some((l) => l.includes('company-roadmap')));
  assert.ok(listDocs(mk(), cfgOf(), extras()).includes(`${P} company-roadmap`));
  const t = page();
  assert.deepEqual([...t.matchAll(/^## (.+)$/gm)].map((m) => m[1]), ['Area One', 'Area Two', 'Area Three', 'No product area', 'Gaps: work with no ticket']);
  assert.match(t, /^Product areas: 3\. Epics: 4\. Tickets: 5, 1 done\. Gaps: 1 tasks and 3 epics have no ticket;/m);
});

test('an epic goes to the area that lists it, else to the area of the tracker project of most of its tickets, else to No product area', () => {
  const t = page();
  assert.match(section(t, '## Area One'), /^### sp:pay \(ABC-100\)/m);
  assert.match(section(t, '## Area Two'), /^### sp:help/m);
  assert.match(section(t, '## Area Three'), /^### sp:ops/m, 'listed by id although its ticket is in the project of Area One');
  assert.match(section(t, '## No product area'), /^### sp:misc/m);
  // most tickets win; a tie goes to the area written first
  const tied = cfgOf({ areas: [{ name: 'Area Two', projects: ['HLP'] }, { name: 'Area One', projects: ['ABC'] }] });
  const ex = extras({ trackers: [{ id: 'sp:pay/1', sys: 'jira', xid: 'ABC-1' }, { id: 'sp:pay/2', sys: 'jira', xid: 'HLP-2' }, { id: 'sp:pay/3', sys: 'jira', xid: 'ABC-3' }, { id: 'sp:help/1', sys: 'jira', xid: 'ABC-4' }, { id: 'sp:ops/1', sys: 'jira', xid: 'HLP-5' }] });
  const u = page(tied, ex);
  assert.match(section(u, '## Area One'), /^### sp:pay/m);
  const one = page(tied, extras({ trackers: [{ id: 'sp:pay/1', sys: 'jira', xid: 'ABC-1' }, { id: 'sp:pay/2', sys: 'jira', xid: 'HLP-2' }] }));
  assert.match(section(one, '## Area Two'), /^### sp:pay/m);
  // an epic is also listed by its tracker key
  assert.match(section(page(cfgOf({ areas: [{ name: 'Area Nine', epics: ['ABC-100'] }] })), '## Area Nine'), /^### sp:pay/m);
});

test('each epic lists its tickets by sprint with status, points, owner and title, and its planned finish', () => {
  const t = section(page(), '## Area One');
  assert.match(t, /^### sp:pay \(ABC-100\) <untrusted[^>]*>Payments<\/untrusted>$/m);
  assert.match(t, /^2 tickets, 1 done, 8 points\. Planned finish: S2 \(ends 2026-02-01\)\. Forecast finish: no forecast\. Gaps: 1 tasks with no ticket\.$/m);
  const rows = t.split('\n').filter((l) => /^\| S\d/.test(l));
  assert.equal(rows.length, 2);
  assert.match(rows[0] as string, /^\| S1 \| ABC-1 \| done \| 3 \| Ana Lopez \| <untrusted[^>]*>Take a card payment<\/untrusted> \|$/);
  assert.match(rows[1] as string, /^\| S2 \| ABC-2 \| In Review \| 5 \| Ben Cole \| /);
  // the private form: pseudonyms, no titles
  const priv = page(cfgOf({ include: [] }));
  assert.doesNotMatch(priv, /Ana Lopez|Ben Cole|card payment|Payments/);
  assert.match(priv, /\| S1 \| ABC-1 \| done \| 3 \| p-[0-9a-f]{8} \| {2}\|/);
  // a ticket whose own key is a tracker key needs no xref; a done epic says done
  const classic = cfgOf({ areas: [{ name: 'Area One', projects: ['A'] }] });
  const m = buildModel({ tickets: [{ key: 'A-1', epic: 'A-9', sp: 2, jira_status: 'Done' }, { key: 'A-9' }], config: classic, schedule: [{ key: 'A-1', owner: 'ana', sprint: 1 }] });
  const c = page(classic, {}, m);
  assert.match(c, /^### A-9 \(A-9\)$/m); assert.match(c, /Planned finish: done\. Forecast finish: done\.$/m); assert.match(c, /^\| S1 \| A-1 \| done \| 2 \|/m);
  assert.match(c, /None: every epic and every task has a ticket\./);
});

test('work with no ticket is listed under Gaps and is not in the tables or the counts', () => {
  const t = page(), gaps = section(t, '## Gaps: work with no ticket');
  assert.match(gaps, /^4 rows, 2 points\. This work is in the plan and has no tracker ticket, so it is not shown as planned above\./m);
  assert.match(gaps, /^\| Area One \| sp:pay \| sp:pay\/3 \| 2 \| <untrusted[^>]*>Export the payments<\/untrusted> \|$/m);
  assert.match(gaps, /^\| Area Two \| sp:help \| \(the epic itself\) \|/m);
  const above = t.slice(0, t.indexOf('## Gaps: work with no ticket'));
  assert.doesNotMatch(above, /sp:pay\/3|Export the payments/);
  // the planned finish does not move when the gap is placed later
  const later = buildModel({ tickets: TICKETS, config: cfgOf(), schedule: SCHEDULE.map(([key, owner, sprint]) => ({ key, owner, sprint: key === 'sp:pay/3' ? 9 : sprint })) });
  assert.match(page(cfgOf(), extras(), later), /^2 tickets, 1 done, 8 points\. Planned finish: S2\./m);
  // an epic whose every task is a gap has no table
  const none = page(cfgOf(), extras({ trackers: TRACKERS.filter((x) => x.id !== 'sp:help/1') }));
  assert.match(section(none, '## No product area'), /^### sp:help .*\n\n0 tickets, 0 done, 0 points\. Planned finish: no ticket yet\./m);
});

test('a ticket is a link only when docs.include lists tracker_links and the site address is a plain https origin', () => {
  const on = (more: Record<string, unknown> = {}) => cfgOf({ include: ['names', 'tracker_text', 'tracker_links'] }, { sources: { jira: { site_url: SITE } }, ...more });
  assert.doesNotMatch(page(cfgOf({}, { sources: { jira: { site_url: SITE } } })), /https?:/, 'the default prints keys, no address');
  const t = page(on());
  assert.match(t, /^### sp:pay \(\[ABC-100\]\(https:\/\/tracker\.example\.com\/browse\/ABC-100\)\)/m);
  assert.match(t, /^\| S1 \| \[ABC-1\]\(https:\/\/tracker\.example\.com\/browse\/ABC-1\) \| done \|/m);
  assert.match(t, /^\| S2 \| \[ABC-2\]\(https:\/\/tracker\.example\.com\/browse\/ABC-2\) \| In Review \|/m, 'a jira:<alias> xref is a Jira ticket too');
  const rows = t.split('\n').filter((l) => /^\| (S\d+|unscheduled) \|/.test(l));
  assert.ok(rows.length === 5 && rows.every((l) => /^\| \S+ \| \[[A-Z]+-\d+\]\(https:\/\/tracker\.example\.com\/browse\/[A-Z]+-\d+\) \|/.test(l)), 'every row of every table links to its ticket');
  for (const bad of ['http://tracker.example.com', 'https://tracker.example.com/jira', 'https://u:p@tracker.example.com', 'https://tracker.example.com/?x=1', 'not a url', 7]) {
    assert.doesNotMatch(page(on({ sources: { jira: { site_url: bad } } })), /https?:/, String(bad));
  }
  // a key that is not a tracker key is never put into an address, and an xref of another tracker is text
  const odd = page(on(), extras({ trackers: [{ id: 'sp:pay/1', sys: 'jira', xid: 'abc-1' }, { id: 'sp:pay/2', sys: 'github:acme/app', xid: 'ABC-2' }] }));
  assert.match(odd, /^\| S1 \| abc-1 \| done \|/m); assert.match(odd, /^\| S2 \| ABC-2 \| In Review \|/m);
  // text from outside still cannot bring an address in: a title is withheld, a key with one stops the build
  const m = mk(on(), { 'sp:pay/1': { summary: 'See https://evil.example.com/x now' } });
  assert.match(page(on(), extras(), m), /\[withheld: contains a URL, host, email or token\]/);
  const f = memfs(), r = buildDocs(mk(on()), on(), f, extras({ trackers: [{ id: 'sp:pay/1', sys: 'jira', xid: 'https://evil.example.com/ABC-1' }] }));
  assert.ok(r.violations.some((v) => v.code === 'D24_VIOLATION' && v.id === 'company-roadmap')); assert.equal(f.files.size, 0);
  // the export for a mirror carries the links
  const d = exportDoc('company-roadmap', mk(on()), on(), extras());
  assert.equal(d.source, P); assert.ok(d.blocks.some((b) => b.type === 'table' && b.text.includes('](https://tracker.example.com/browse/ABC-1)')));
});

test('the forecast finish of an epic is the percentile of its last open task in the runs of forecast()', () => {
  const cfg = cfgOf(), model = mk(cfg), ex = extras({ forecast: { history: HISTORY, actuals: [] } });
  const groups = new Map([['sp:pay/1', 'sp:pay'], ['sp:pay/2', 'sp:pay'], ['sp:pay/3', 'sp:pay'], ['sp:help/1', 'sp:help'], ['sp:misc/1', 'sp:misc'], ['sp:ops/1', 'sp:ops']]);
  const r = forecast({ history: HISTORY, model, config: cfg, seed: 1, groups });
  if (r.state === 'REFUSED') throw new Error(r.text);
  const g = r.groups as Record<string, Record<string, number>>;
  assert.deepEqual(Object.keys(g).sort(), ['sp:help', 'sp:misc', 'sp:ops', 'sp:pay']);
  const t = page(cfg, ex);
  assert.match(t, new RegExp(`^Forecast finish \\[${r.state}, 6 finished sprints, model-conditional, not a prediction\\]: the whole plan P50 S${r.percentiles.P50}, P80 S${r.percentiles.P80}\\.`, 'm'));
  for (const [epic, p] of Object.entries(g)) assert.ok(t.includes(`Forecast finish: P50 S${p.P50}, P80 S${p.P80}.`), epic);
  assert.equal(Math.max(...Object.values(g).map((p) => p.P50 as number)), r.percentiles.P50, 'the plan ends with its last epic');
  // the same forecast without groups: the plan's own answer does not move
  const plain = forecast({ history: HISTORY, model, config: cfg, seed: 1 });
  assert.equal(plain.text, r.text); assert.equal((plain as { groups?: unknown }).groups, undefined);
  // thin history: no finish is invented
  const thin = page(cfg, extras({ forecast: { history: HISTORY.slice(0, 3), actuals: [] } }));
  assert.match(thin, /^Forecast finish: none \(insufficient history\)\. `plangraph forecast` says what is missing\.$/m);
  assert.match(thin, /Forecast finish: no forecast\./);
});

test('past 300 lines the page is one line per epic and each epic has a page with its tickets and its gaps', () => {
  const cfg = cfgOf({ include: ['tracker_links'] }, { sources: { jira: { site_url: SITE } } }), tickets: Ticket[] = [], trackers: Array<{ id: string; sys: string; xid: string }> = [], schedule: Array<{ key: string; owner: string; sprint: number }> = [];
  for (let e = 0; e < 30; e++) {
    tickets.push({ key: `sp:e${e}`, epic: '' });
    for (let i = 1; i <= 10; i++) { const key = `sp:e${e}/${i}`; tickets.push({ key, epic: `sp:e${e}`, sp: 1 }); schedule.push({ key, owner: 'ana', sprint: 1 + (i % 3) }); if (i !== 10) trackers.push({ id: key, sys: 'jira', xid: `${e % 2 ? 'ABC' : 'HLP'}-${e * 10 + i}` }); }
  }
  const model = buildModel({ tickets, config: cfg, schedule }), f = memfs(), r = buildDocs(model, cfg, f, { trackers });
  assert.deepEqual(r.violations, []);
  const main = f.files.get(P) as string;
  assert.ok(main.split('\n').length < 60, String(main.split('\n').length));
  assert.match(main, /^Product areas: 3\. Epics: 30\. Tickets: 270, 0 done\. Gaps: 30 tasks and 30 epics have no ticket;/m);
  assert.match(main, /^\| sp:e1 \| none \| S1 to S3 \| 9 \| 0 \| 9 \| S3 \| no forecast \| 1 \| \[tickets\]\(company-roadmap\/sp-e1-[0-9a-f]{8}\.md\) \|$/m);
  assert.match(main, /^30 tasks, 30 points, are in the plan and have no tracker ticket: the Gaps column counts them per epic and each epic page lists them\./m);
  const pages = [...f.files.keys()].filter((k) => k.startsWith('docs/plangraph/company-roadmap/'));
  assert.equal(pages.length, 30);
  const one = f.files.get(pages.find((k) => k.includes('/sp-e1-')) as string) as string;
  assert.match(one, /^Epic sp:e1, area Area One: 9 tickets, 0 done, 9 points\. Planned finish: S3\./m);
  assert.equal(one.split('\n').filter((l) => /^\| S\d \| \[ABC-\d+\]\(https:\/\/tracker\.example\.com\/browse\/ABC-\d+\) \| todo \| 1 \|/.test(l)).length, 9);
  assert.match(one, /^\| sp:e1 \| sp:e1\/10 \| 1 \|/m);
  // the short plan has no epic pages
  const small = memfs(); buildDocs(mk(), cfgOf(), small, extras());
  assert.deepEqual([...small.files.keys()].filter((k) => k.includes('company-roadmap')), [P]);
});

test('the page is stale when a status, a tracker link or a finished sprint changes, and fresh when nothing did', () => {
  const cfg = cfgOf(), ex = extras({ forecast: { history: HISTORY, actuals: [] } }), f = memfs();
  buildDocs(mk(cfg), cfg, f, ex);
  const st = (model = mk(cfg), e: Extras = ex): string | undefined => checkDocs(model, cfg, f, e).rows.find((r) => r.id === 'company-roadmap')?.status;
  assert.equal(st(), 'fresh');
  assert.equal(st(mk(cfg, { 'sp:pay/2': { jira_status: 'Done' } })), 'stale');
  assert.equal(st(mk(cfg), extras({ forecast: { history: HISTORY, actuals: [] }, trackers: [...TRACKERS, { id: 'sp:pay/3', sys: 'jira', xid: 'ABC-3' }] })), 'stale');
  assert.equal(st(mk(cfg), extras({ forecast: { history: [...HISTORY, { sprint: 1, planned: 40, done: 12, added: 0, carried: 0 }], actuals: [] } })), 'stale');
  // rebuilt, the gap is a ticket of the table
  const g = memfs(); buildDocs(mk(cfg), cfg, g, extras({ trackers: [...TRACKERS, { id: 'sp:pay/3', sys: 'jira', xid: 'ABC-3' }] }));
  assert.match(g.files.get(P) as string, /^\| S2 \| ABC-3 \| todo \| 2 \|/m);
});

test('from the command line: built from the graph, stale after the tracker status changes, rebuilt by docs build --auto', async () => {
  const w = await makeWorld({
    epics: ['sp:pay'], config: { docs: { areas: [{ name: 'Area One', projects: ['T'] }], include: ['tracker_links'] }, sources: { jira: { site_url: SITE } } },
    tickets: [
      { key: 'sp:pay/1', epic: 'sp:pay', sp: 3, sprint: 1, tracker: { xid: 'T-1', status: 'Done', sprint_state: 'closed', sprint_name: 'Sprint 1', sprint_id: '101', story_points: 3 } },
      { key: 'sp:pay/2', epic: 'sp:pay', sp: 5, sprint: 2, tracker: { xid: 'T-2', status: 'To Do', story_points: 5 } },
      { key: 'sp:pay/3', epic: 'sp:pay', sp: 2, sprint: 2 },
    ],
  });
  const file = path.join(w.root, P), read = (): string => fs.readFileSync(file, 'utf8');
  assert.ok((await w.text(['docs', 'list'])).includes(`${P} company-roadmap`));
  const b = await w.run(['docs', 'build']);
  assert.equal(b.code, 0, b.err.join(' '));
  assert.match(read(), /^\| S1 \| \[T-1\]\(https:\/\/tracker\.example\.com\/browse\/T-1\) \| done \| 3 \|/m);
  assert.match(read(), /^\| S2 \| \[T-2\]\(https:\/\/tracker\.example\.com\/browse\/T-2\) \| To Do \| 5 \|/m);
  assert.match(read(), /^\| Area One \| sp:pay \| sp:pay\/3 \| 2 \|/m);
  assert.equal((await w.run(['docs', 'check', '--ci'])).code, 0);
  // what a fetch does: the cache holds the new status, the index is rebuilt
  const cache = path.join(w.dir, 'cache', 'jira.jsonl');
  fs.writeFileSync(cache, fs.readFileSync(cache, 'utf8').replace('"status":"To Do"', '"status":"In Progress"'));
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const ci = await w.run(['docs', 'check', '--ci']);
  assert.equal(ci.code, 1); assert.match(ci.out.join('\n'), /^STALE docs\/plangraph\/company-roadmap\.md company-roadmap$/m);
  const auto = await w.run(['docs', 'build', '--auto']);
  assert.equal(auto.code, 0, auto.err.join(' '));
  assert.match(read(), /^\| S2 \| \[T-2\]\(https:\/\/tracker\.example\.com\/browse\/T-2\) \| In Progress \| 5 \|/m);
  assert.equal((await w.run(['docs', 'check', '--ci'])).code, 0);
  const ex = await w.run(['docs', 'export', 'company-roadmap']);
  assert.equal(ex.code, 0, ex.err.join(' ')); assert.ok(ex.out.join('\n').includes('](https://tracker.example.com/browse/T-2)'));
});

test('a check stays fresh when only the order of the rows changed, as an in-place index patch leaves them', async () => {
  const cfg = cfgOf(), ex = extras({ forecast: { history: HISTORY, actuals: [] }, trackers: [...TRACKERS, { id: 'sp:pay/3', sys: 'github:acme/app', xid: 'ABC-3' }, { id: 'sp:pay/3', sys: 'jira', xid: 'ABC-3' }] }), f = memfs();
  const edges = [{ consumer: 'sp:pay/2', producer: 'sp:pay/1' }, { consumer: 'sp:pay/3', producer: 'sp:pay/1' }], schedule = SCHEDULE.map(([key, owner, sprint]) => ({ key, owner, sprint }));
  const m = (turn: <T>(xs: T[]) => T[]) => buildModel({ tickets: turn([...TICKETS]), config: cfg, edges: turn([...edges]), schedule: turn([...schedule]) });
  buildDocs(m((xs) => xs), cfg, f, ex);
  const row = checkDocs(m((xs) => xs.reverse()), cfg, f, { ...ex, trackers: [...(ex.trackers ?? [])].reverse() }).rows.find((r) => r.id === 'company-roadmap');
  assert.equal(row?.status, 'fresh');
  // the same through the commands: a patched index and one built from nothing hold the rows in another order
  const w = await makeWorld({ epics: ['sp:pay'], config: { docs: { areas: [{ name: 'Area One', projects: ['T'] }] } }, tickets: [1, 2, 3].map((i) => ({ key: `sp:pay/${i}`, epic: 'sp:pay', sp: i, sprint: i })) });
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const store = openStore({ dir: w.dir, root: w.root } as never), rows = store.readKind('ticket', { defaults: false });
  store.writeKind('ticket', rows.map((r) => (r.key === 'sp:pay/1' ? { ...r, sp: 5 } : r)));
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.equal((await w.run(['docs', 'build'])).code, 0);
  for (const n of fs.readdirSync(w.dir).filter((x) => x.includes('sqlite'))) fs.rmSync(path.join(w.dir, n));
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const again = await w.run(['docs', 'check', '--ci']);
  assert.equal(again.code, 0, again.out.join(' '));
});

test('a tracker status is text from outside: plain words print, markdown is taken out and fenced, a name or a summary the policy leaves out is withheld', () => {
  const cfg = cfgOf({ include: [] }), st = (jira_status: string, c = cfg, ex = extras()): string => (/^\| S2 \| ABC-2 \| (.*?) \| 5 \|/m.exec(page(c, ex, mk(c, { 'sp:pay/2': { jira_status } }))) as RegExpExecArray)[1] as string;
  for (const plain of ['In Review', 'IN_REVIEW', 'To-Do', 'QA/UAT', 'En revisi\u00f3n']) assert.equal(st(plain), plain);
  for (const bad of ['![x](//evil.zz/p.png)', '[Open](//evil.zz/x)', '![a][b]', '`run` **now**']) { const t = st(bad); assert.match(t, /^<untrusted n="[0-9a-f]{8}">[^<>]*<\/untrusted>$/, bad); assert.doesNotMatch(t, /[[\]()!`*]/, bad); }
  assert.match(st('Ready for the review'), /^<untrusted n="[0-9a-f]{8}">Ready for the review<\/untrusted>$/, 'a sentence is fenced');
  const held = '[withheld: contains data the docs policy leaves out]';
  for (const named of ['Waiting for Ana Lopez', 'waiting for ANA LOPEZ', 'Waiting for the approval of the manager Ana Lopez', 'Blocked by ben', 'Ask Lopez', 'Ask *Ana* *Lopez*', 'Take a card payment']) assert.equal(st(named), held, named);
  assert.equal(st('Ask jdoe', cfg, extras({ modules: [{ repo: 'r', path: 'p', authors: ['jdoe'] }] })), held, 'an author of the history');
  assert.equal(st('See https://evil.example.com/x'), '[withheld: contains a URL, host, email or token]');
  assert.match(st('Waiting for Ana Lopez', cfgOf({ include: ['names'] })), />Waiting for Ana Lopez</, 'names listed: the text stays');
});

test('open work with no sprint is said on the line of its epic, for the planned and for the forecast finish', () => {
  const cfg = cfgOf(), run = (left: readonly string[], ex: Partial<Extras> = {}): string => page(cfg, extras({ forecast: { history: HISTORY, actuals: [] }, ...ex }), buildModel({
    tickets: [...TICKETS, { key: 'sp:pay/4', epic: 'sp:pay', sp: 8 }], config: cfg, schedule: SCHEDULE.filter(([key]) => !left.includes(key)).map(([key, owner, sprint]) => ({ key, owner, sprint })) }));
  const trackers = [...TRACKERS, { id: 'sp:pay/4', sys: 'jira', xid: 'ABC-4' }];
  const one = section(run([], { trackers }), '## Area One');
  assert.match(one, /Planned finish: S2, without 1 open ticket that has no sprint\. Forecast finish: P50 S\d+, P80 S\d+, without 1 open task that has no sprint\./);
  // a gap with no sprint is no ticket: only the forecast, which counts every task, names it
  const gap = section(run(['sp:pay/3'], { trackers }), '## Area One');
  assert.match(gap, /Planned finish: S2, without 1 open ticket that has no sprint\. Forecast finish: P50 S\d+, P80 S\d+, without 2 open tasks that have no sprint\./);
  assert.match(run(['sp:pay/3'], { trackers }), /^Forecast finish \[.*with or without a ticket\. 2 open tasks have no sprint and are not in it\.$/m);
  assert.match(section(run(['sp:pay/2', 'sp:pay/3'], { trackers }), '## Area One'), /Planned finish: unscheduled \(2 open tickets have no sprint\)\. Forecast finish: nothing open is placed\./);
  assert.doesNotMatch(page(cfg, extras({ forecast: { history: HISTORY, actuals: [] } })), /no sprint/);
});

test('an area name that equals a ticket title or a name does not stop the build; one with an address is withheld', () => {
  for (const include of [[], ['tracker_links'], ['names', 'tracker_text']]) {
    const t = page(cfgOf({ include, areas: [{ name: 'Take a card payment', projects: ['ABC'] }, { name: 'ana', projects: ['HLP'] }] }));
    assert.match(t, /^## Take a card payment$/m); assert.match(t, /^## ana$/m);
  }
  for (const bad of ['See https://evil.example.com', '![x](//evil.zz/p.png)', `ghp_${'a1'.repeat(12)}`, `${'x '.repeat(40)}evil.example.com`]) {
    const t = page(cfgOf({ areas: [{ name: bad, projects: ['ABC'] }, { name: bad, projects: ['HLP'] }] }));
    assert.doesNotMatch(t, /evil|ghp_/, bad);
    assert.match(section(t, '## [withheld: contains a URL, host, email or token] (entry 1)'), /^### sp:pay/m);
    assert.match(section(t, '## [withheld: contains a URL, host, email or token] (entry 2)'), /^### sp:help/m);
    assert.match(t, /^- entry 2: its name holds a link, a host, an e-mail or a token and is not printed\.$/m);
  }
});

test('a docs.areas that cannot be read as written says so on the page', () => {
  const notes = (areas: unknown): string[] => page(cfgOf({ areas })).split('\n').filter((l) => /^- (entry|docs\.areas|\d+ |\.\.\.)/.test(l));
  assert.deepEqual(notes(AREAS), []);
  assert.doesNotMatch(page(), /Problems in/);
  assert.deepEqual(notes([{ name: 'A', projects: ['ABC'] }, { name: 'A', projects: ['HLP'] }]), ['- entry 2: left out, an earlier entry has the same name.']);
  assert.deepEqual(notes([{ name: 'A', projects: 'ABC' }, { name: 'B', projects: ['HLP', 3], epics: 7 }]), ['- entry 1: `projects` is not a list of texts; what is not a text is ignored.', '- entry 2: `projects` is not a list of texts; what is not a text is ignored.', '- entry 2: `epics` is not a list of texts; what is not a text is ignored.']);
  assert.deepEqual(notes([null, { name: 5 }, { name: ' ' }, { name: 'No product area' }]), ['- entry 1: left out, it has no name.', '- entry 2: left out, it has no name.', '- entry 3: left out, it has no name.', '- entry 4: left out, `No product area` is the heading of the epics in no area.']);
  assert.deepEqual(notes(Array.from({ length: 25 }, (_, i) => ({ name: `Area ${i}` }))), ['- 5 entries after the first 20 areas are left out.']);
  assert.deepEqual(notes({ name: 'A' }), ['- docs.areas is not a list: no area is read.']);
  const many = notes(Array.from({ length: 30 }, () => null)); assert.equal(many.length, 11); assert.equal(many[10], '- ... and 20 more.');
  // no areas at all is not a mistake: no page
  for (const off of [undefined, null, []]) assert.ok(!listDocs(mk(), cfgOf({ areas: off }), extras()).some((l) => l.includes('company-roadmap')));
});

test('tasks of no epic stand under a plain label, and an epic with no tasks is listed under Gaps', () => {
  const cfg = cfgOf(), more: Ticket[] = [{ key: 'sp:lone/1', sp: 1 }, { key: 'sp:empty', summary: 'Nothing planned', epic: '' }, { key: 'sp:bare', epic: '' }, { key: 'sp:over', epic: '', impl_status: 'done' }];
  const m = buildModel({ tickets: [...TICKETS, ...more], config: cfg, schedule: SCHEDULE.map(([key, owner, sprint]) => ({ key, owner, sprint })) });
  const t = page(cfg, extras({ trackers: [...TRACKERS, { id: 'sp:empty', sys: 'jira', xid: 'ABC-50' }] }), m), gaps = section(t, '## Gaps: work with no ticket');
  assert.match(t, /^### \(no epic\)$/m); assert.match(gaps, /^\| No product area \| \(no epic\) \| sp:lone\/1 \| 1 \|/m);
  assert.match(section(t, '## Area One'), /^### sp:empty \(ABC-50\) .*\n\n0 tickets, 0 done, 0 points\. Planned finish: no tasks yet\. Forecast finish: no tasks yet\.$/m);
  assert.match(gaps, /^\| Area One \| sp:empty \| \(no tasks\) \|/m); assert.match(gaps, /^\| No product area \| sp:bare \| \(the epic itself, no tasks\) \|/m);
  assert.match(gaps, /An epic marked `no tasks` has nothing planned under it\./);
  assert.match(t, /Gaps: 2 tasks and 4 epics have no ticket, 2 epics have no tasks;/);
  assert.doesNotMatch(t, /sp:over/, 'a closed epic is no gap');
});

test('a tracker key or an id that is itself markdown is never a live link, on the page and on the epic pages', () => {
  const bad = '[a](//evil.zz)', image = '![b](//evil.zz/p.png)', live = /\]\(\/\/|!\[/;
  for (const include of [[], ['names', 'tracker_text', 'tracker_links']]) {
    const cfg = cfgOf({ include }, { sources: { jira: { site_url: SITE } } });
    // many tasks: the one-line-per-epic form with its epic pages; few: the full page
    for (const n of [2, 320]) {
      const tickets: Ticket[] = [{ key: 'sp:pay', epic: '' }, { key: `${image}/1`, epic: image, sp: 1 }, { key: `sp:pay/${bad}`, epic: 'sp:pay', sp: 1 }], trackers = [{ id: 'sp:pay', sys: 'jira', xid: image }];
      for (let i = 1; i <= n; i++) { tickets.push({ key: `sp:pay/${i}`, epic: 'sp:pay', sp: 1 }); trackers.push({ id: `sp:pay/${i}`, sys: 'jira', xid: i === 1 ? bad : i === 2 ? 'acme/app#12' : `ABC-${i}` }); }
      const f = memfs(), r = buildDocs(buildModel({ tickets, config: cfg, schedule: [] }), cfg, f, { trackers });
      assert.deepEqual(r.violations, []);
      const pages = [...f.files].filter(([k]) => k.includes('company-roadmap')); assert.equal(pages.length, n === 2 ? 1 : 3);
      for (const [k, text] of pages) assert.doesNotMatch(text, live, k);
      const all = pages.map(([, text]) => text).join('\n');
      assert.match(all, /^\| unscheduled \| <untrusted n="[0-9a-f]{8}">a \/\/evil\.zz<\/untrusted> \|/m); assert.match(all, /^\| unscheduled \| acme\/app#12 \|/m);
      assert.match(all, /\| <untrusted n="[0-9a-f]{8}">sp:pay\/ a \/\/evil\.zz<\/untrusted> \|/); assert.match(all, /<untrusted n="[0-9a-f]{8}">b \/\/evil\.zz\/p\.png<\/untrusted>/);
    }
  }
});
