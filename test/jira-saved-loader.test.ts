// One Jira loader: `plangraph ingest source jira --saved FILE` puts a saved result (the Atlassian connector's answer written to a file) through the same adapter and
// mappers as a read with a token. The synthetic acme world is loaded twice, once through the token client over the Jira double and once from a connector-shaped file
// of the same issues: the history rows and the observations are compared, every difference is one a named gap covers, and a saved result that leaves fields out
// never blanks a stored value. No network: the saved run is given a Jira dependency that fails the test when it is asked for a client.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import type { ContextOptions } from '../src/context.ts';
import { readHistory, writeHistoryRows } from '../lib/history/index.ts';
import type { SourceDeps } from '../lib/sources/build.ts';
import { savedJira } from '../lib/sources/jira/saved.ts';
import { newestObservations } from '../lib/status-derive.ts';
import { ACME_ASOF } from './helpers/acme.ts';
import { doubleClient, jiraDouble, SITE } from './sources-jira-double.ts';
import './helpers/account-home.ts';

type O = Record<string, any>;
const made: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jira-saved-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const EMPTY_STDIN = { isTTY: false, read: (): string => '', readLine: (): string => '', readTty: (): string => '' };
const world = jiraDouble().world as O;

/** An issue of the world in the connector's shape: custom fields under fields.customFields by display name, the whole comment, worklog and change history lists, a webUrl. */
function connectorIssue(k: string): O {
  const iss = structuredClone(world.issues[k]) as O, customFields: O = {};
  for (const id of Object.keys(iss.fields)) if (id.startsWith('customfield_')) { customFields[(world.fields as O[]).find((f) => f.id === id)?.name ?? id] = { id, value: iss.fields[id] }; delete iss.fields[id]; }
  iss.fields.customFields = customFields;
  iss.fields.comment = world.comments[k] ?? iss.fields.comment;
  if (world.worklogs[k]) iss.fields.worklog = world.worklogs[k];
  iss.changelog = { histories: world.changelogs[k], total: world.changelogs[k].length };
  iss.webUrl = `${SITE}/browse/${k}`;
  return iss;
}
const connectorFile = (keys: string[] = world.order): O => ({ issues: { nodes: keys.map(connectorIssue) } });

interface Result { code: number; out: string[]; err: string[]; data: O }
interface Rig { ws: string; dir: string; calls: string[]; run(argv: string[]): Promise<Result>; live(kind: string): O[]; put(name: string, value: unknown): string }
/** A workspace graph whose Jira dependency is the token client over the double (`token`), or one that fails when a client is asked for. */
async function rig(token: boolean, config: O = { jira: { tenant: 'acme' } }): Promise<Rig> {
  const ws = tmp(), home = tmp(), cfg = tmp(), dir = path.join(ws, '.plangraph'), calls: string[] = [];
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, PLANGRAPH_CONFIG_DIR: cfg, PLANGRAPH_STRICT_OUT: '1', TZ: 'UTC', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  fs.writeFileSync(path.join(ws, '.plangraphrc'), '{}\n');
  const deps: SourceDeps = {
    jira: async () => { calls.push('jira'); if (!token) throw new Error('a saved load must not ask for a Jira client'); return { client: doubleClient(jiraDouble()), tenant: 'acme', siteUrl: SITE }; },
    proof: () => null, az: () => { throw new Error('no az in this test'); },
  };
  const r: Rig = {
    ws, dir, calls,
    async run(argv) {
      const out: string[] = [], err: string[] = [];
      const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
      const code = await main(argv, { io, env, cwd: ws, makeContext: (c: ContextOptions) => ({ ...makeContext({ stdin: EMPTY_STDIN, ...c, now: () => new Date(ACME_ASOF) }), sourceDeps: deps }) } as never);
      return { code, out, err, data: argv.includes('--json') ? (JSON.parse(out.join('\n')) as { data: O }).data : {} };
    },
    live: (kind) => (readHistory(dir, kind) as O[]).filter((x) => x.gone === undefined).sort((a, b) => (a.id < b.id ? -1 : 1)),
    put(name, value) { fs.writeFileSync(path.join(ws, name), JSON.stringify(value)); return name; },
  };
  const init = await r.run(['setup', 'init']);
  assert.equal(init.code, 0, init.err.join('\n'));
  const f = path.join(dir, 'config.json');
  fs.writeFileSync(f, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...config }, null, 2)}\n`);
  return r;
}
const show = (x: Result): string => `${x.out.join('\n')}\n${x.err.join('\n')}`;
const TOKEN_CONFIG = { jira: { tenant: 'acme' }, sources: { jira: { site_url: SITE, projects: ['ACME', 'WEB'] } } };
/** A row without the fields the writer derives from the content (`h`) and without the given paths. */
const without = (row: O, ...paths: string[]): O => { const c = structuredClone(row); delete c.h; for (const p of paths) { const [a, b] = p.split('.') as [string, string | undefined]; if (b === undefined) delete c[a]; else if (c[a]) delete c[a][b]; } return c; };

test('AC-1: the same issues through the token client and through a saved connector file give the same work items, details, links, sprints, people and observations', async () => {
  const tok = await rig(true, TOKEN_CONFIG), sav = await rig(false);
  const a = await tok.run(['ingest', 'source', 'jira', '--json']);
  assert.equal(a.code, 0, show(a));
  const b = await sav.run(['ingest', 'source', 'jira', '--saved', sav.put('connector.json', connectorFile()), '--json']);
  assert.equal(b.code, 0, show(b));
  assert.deepEqual(sav.calls, [], 'the saved load asked for no client: nothing is contacted');
  assert.deepEqual(b.data.saved, { files: 1, issues: world.order.length, dropped: 0 });

  // tickets: every work item, field for field; the one field that differs is the count of remote links, which the gap `remote_links` names
  assert.equal(sav.live('work_item').length, world.order.length);
  assert.deepEqual(sav.live('work_item').map((r) => without(r, 'counts.remote_links')), tok.live('work_item').map((r) => without(r, 'counts.remote_links')));
  // history: description, every comment, every change history entry, attachments and worklogs
  assert.deepEqual(sav.live('work_item_detail').map((r) => without(r, 'remote_links')), tok.live('work_item_detail').map((r) => without(r, 'remote_links')));
  assert.ok(sav.live('work_item_detail').some((r) => r.changelog.length > 0 && r.comments.length > 0), 'the change history and the comments are there');
  // links: every edge but the `references` edges, which come from remote links
  const edges = (r: Rig): O[] => r.live('edge').filter((e) => e.type !== 'references');
  assert.deepEqual(edges(sav), edges(tok));
  assert.ok(edges(sav).some((e) => e.type === 'blocks') && edges(sav).some((e) => e.type === 'parent_of') && edges(sav).some((e) => e.type === 'in_sprint'));
  assert.deepEqual(sav.live('edge').filter((e) => e.type === 'references'), [], 'a saved result has no remote links');
  // sprints: every sprint an issue is in, with its board and its days; the others are in the board listing only (gap `catalog`)
  const used = new Set(sav.live('edge').filter((e) => e.type === 'in_sprint').map((e) => e.to));
  assert.deepEqual(sav.live('sprint'), tok.live('sprint').filter((s) => used.has(s.id)));
  assert.ok(sav.live('sprint').length >= 10 && sav.live('sprint').every((s) => s.start && s.end && s.board));
  // people
  assert.deepEqual(sav.live('person'), tok.live('person'));
  // what every reader of the tracker sees
  const obs = (r: Rig): O[] => [...newestObservations(r.dir).values()].sort((x, y) => (x.xid < y.xid ? -1 : 1));
  assert.equal(obs(sav).length, world.order.length);
  assert.deepEqual(obs(sav), obs(tok));
  assert.ok(obs(sav).some((o) => o.fields.sprint_name && o.fields.sprint_start && o.fields.assignee && typeof o.fields.story_points === 'number'));

  // AC-2: every difference above is a named gap of the result, in the output and in the --json data
  assert.deepEqual(b.data.gaps.map((g: O) => g.code), ['remote_links', 'fields', 'catalog', 'removed']);
  assert.equal(b.data.gaps[0].count, world.order.length);
  const text = (await sav.run(['ingest', 'source', 'jira', '--saved', 'connector.json'])).out.join('\n').split('\n');
  for (const code of ['remote_links', 'fields', 'catalog', 'removed']) assert.ok(text.some((l) => l.startsWith(`gap ${code}`)), `${code}\n${text.join('\n')}`);
  assert.ok(text.some((l) => /^gap remote_links \(61 issues\): a saved result carries no remote links/.test(l)), text.join('\n'));
  assert.ok(text.some((l) => l.startsWith('jira scope: a saved result, 61 issue(s) of projects ACME, WEB; no request is sent')));
  // the rows a saved result cannot give are absent, never half written
  for (const kind of ['project', 'board', 'release', 'field', 'workflow']) assert.deepEqual(sav.live(kind), [], kind);
  // the gaps are open items of the register too, so `status --open-items` and coverage.md show them
  const items = sav.live('open_item').filter((i) => String(i.subject).startsWith('jira-saved-'));
  assert.deepEqual(items.map((i) => i.subject).sort(), ['catalog', 'fields', 'remote_links', 'removed'].flatMap((c) => [`jira-saved-${c}:ACME`, `jira-saved-${c}:WEB`]).sort());
  assert.ok(items.every((i) => i.class === 'gap' && i.status === 'open'));
});

test('a saved load run twice changes nothing, stores no watermark and marks nothing gone', async () => {
  const sav = await rig(false);
  sav.put('connector.json', connectorFile());
  assert.equal((await sav.run(['ingest', 'source', 'jira', '--saved', 'connector.json'])).code, 0);
  const again = await sav.run(['ingest', 'source', 'jira', '--saved', 'connector.json', '--json']);
  assert.equal(again.code, 0, show(again));
  assert.equal(again.data.unchanged, true);
  assert.deepEqual(again.data.sources[0].written, { added: 0, changed: 0, same: again.data.sources[0].written.same, gone: 0 });
  assert.equal(again.data.sources[0].mode, 'delta', 'a saved result is never a full read');
  assert.equal(fs.existsSync(path.join(sav.dir, 'cache', 'source-watermarks.json')), false, 'the next read with a token starts where it would have');
});

test('a saved result that leaves fields out never blanks a stored value, and a file of part of the issues removes nothing', async () => {
  const tok = await rig(true, TOKEN_CONFIG);
  assert.equal((await tok.run(['ingest', 'source', 'jira'])).code, 0);
  const key = (tok.live('work_item').find((r) => r.sprints.length > 0 && r.assignee && r.labels.length > 0 && tok.live('work_item_detail').find((d) => d.id === r.id)?.changelog.length > 0) as O).key as string;
  const before = { item: tok.live('work_item').find((r) => r.key === key) as O, detail: tok.live('work_item_detail').find((r) => r.key === undefined && r.id === `jira:${key}`) as O, sprints: tok.live('sprint'), count: tok.live('work_item').length };
  // the slim answer of a connector: four fields, one of them new; no change history, no comments, no sprint, no assignee
  const src = world.issues[key].fields as O;
  const slim = { issues: [{ key, webUrl: `${SITE}/browse/${key}`, fields: { summary: 'A new summary', status: src.status, created: src.created, updated: '2026-06-14T12:00:00.000+0000' } }] };
  const r = await tok.run(['ingest', 'source', 'jira', '--saved', tok.put('slim.json', slim), '--json']);
  assert.equal(r.code, 0, show(r));
  assert.deepEqual(tok.calls, ['jira'], 'only the first, token, load asked for a client');
  const item = tok.live('work_item').find((x) => x.key === key) as O, detail = tok.live('work_item_detail').find((x) => x.id === `jira:${key}`) as O;
  assert.equal(item.summary, 'A new summary', 'what the file says is stored');
  assert.equal(item.updated, '2026-06-14T12:00:00.000Z');
  for (const f of ['assignee', 'reporter', 'labels', 'components', 'sprints', 'points', 'links', 'type', 'hierarchy', 'priority', 'custom', 'counts', 'derived', 'workflow', 'x', 'src', 'status_category', 'parent', 'resolved', 'fix_versions']) assert.deepEqual(item[f], before.item[f], f);
  for (const f of ['description', 'comments', 'changelog', 'attachments', 'worklogs', 'remote_links']) assert.deepEqual(detail[f], before.detail[f], f);
  assert.ok(before.detail.changelog.length > 0 && before.item.sprints.length > 0);
  assert.equal(tok.live('work_item').length, before.count, 'no issue the file does not hold was marked gone');
  assert.deepEqual(tok.live('sprint'), before.sprints);
  assert.deepEqual(r.data.gaps.map((g: O) => g.code), ['changelog', 'comments', 'sprint_field', 'remote_links', 'fields', 'catalog', 'removed']);
  assert.match(r.data.gaps.find((g: O) => g.code === 'fields').text, /assignee 1, .*labels 1, .*story points 1/);
});

test('AC-2: the gap list of a saved result names what it cannot say, issue counts included', () => {
  const full = connectorIssue('ACME-5'), noHistory = connectorIssue('ACME-6'), cut = connectorIssue('ACME-7'), bare = { key: 'ACME-900', fields: { summary: 's', status: { name: 'Done' }, assignee: null } };
  delete noHistory.changelog; delete noHistory.fields.comment;
  cut.changelog = { histories: cut.changelog.histories.slice(0, 1), total: 9 }; cut.fields.comment = { comments: [], total: 4 };
  cut.fields.status = { name: 'A status no other issue has' }; delete cut.fields.customFields.Sprint;
  const s = savedJira([{ issues: { nodes: [full, noHistory, cut] } }, { issues: [bare, { key: 'not a key' }, null] }]);
  assert.equal(s.issues, 3); assert.equal(s.dropped, 2);
  assert.deepEqual(s.projects, ['ACME']); assert.equal(s.siteUrl, SITE);
  const by = new Map(s.gaps().map((g) => [g.code, g]));
  assert.deepEqual([...by.keys()], ['incomplete', 'changelog', 'changelog_cut', 'comments', 'comments_cut', 'status_category', 'sprint_field', 'remote_links', 'fields', 'catalog', 'removed']);
  assert.deepEqual([by.get('incomplete')?.count, by.get('changelog')?.count, by.get('changelog_cut')?.count, by.get('comments')?.count, by.get('comments_cut')?.count, by.get('status_category')?.count, by.get('sprint_field')?.count, by.get('remote_links')?.count, by.get('catalog')?.count], [1, 1, 1, 1, 1, 1, 1, 3, 0]);
  assert.match(by.get('incomplete')?.text ?? '', /no history row is written/);
  // gaps of one project only; a result with nothing loadable still says so
  assert.deepEqual(s.gaps('WEB'), []);
  assert.deepEqual(savedJira([[bare]]).gaps().map((g) => [g.code, g.count]), [['incomplete', 1]]);
  assert.throws(() => savedJira([{ nothing: true }]), /no issues found in the input/);
});

test('the saved client sends nothing: it answers the reads of the loader from the file and refuses every other request', async () => {
  const s = savedJira([connectorFile(['ACME-5', 'WEB-3'])]);
  assert.deepEqual(await s.client.verify(), { timeZone: 'UTC' });
  assert.equal(await s.client.count('project = "ACME" AND updated >= "1969-12-31 23:50"'), 1);
  const page = await s.client.request('POST', '/rest/api/3/search/jql', { body: { jql: 'project = "WEB" ORDER BY key ASC' } }) as O;
  assert.deepEqual([page.issues.map((i: O) => i.key), page.isLast], [['WEB-3'], true]);
  assert.equal(page.issues[0].fields.customFields, undefined, 'custom fields are back under their ids, as the mappers read them');
  assert.deepEqual((await s.client.request('GET', '/rest/api/3/project/search') as O).values, [{ key: 'ACME' }, { key: 'WEB' }]);
  assert.ok((await s.client.request('GET', '/rest/api/3/field') as unknown as O[]).some((f) => f.name === 'Sprint' && /^customfield_\d+$/.test(f.id)));
  await assert.rejects(s.client.request('PUT', '/rest/api/3/issue/ACME-5'), /a saved result holds no answer/);
  await assert.rejects(s.client.request('GET', '/rest/api/3/user/search'), /a saved result holds no answer/);
  await assert.rejects(s.client.issue('ACME-5', ['summary']), /a saved result holds no answer/);
});

test('--saved is refused where it cannot apply, before anything is read or written', async () => {
  const sav = await rig(false), none = await rig(false, {});
  sav.put('connector.json', connectorFile(['ACME-5']));
  const usage = async (r: Rig, argv: string[], re: RegExp): Promise<void> => { const x = await r.run(argv); assert.equal(x.code, 2, show(x)); assert.match(show(x), re); assert.equal(fs.existsSync(path.join(r.dir, 'history')), false); };
  await usage(sav, ['ingest', 'source', 'git', '--saved', 'connector.json'], /--saved goes with jira/);
  await usage(sav, ['ingest', 'source', 'jira', '--saved', 'connector.json', '--full'], /--saved is never a full read/);
  await usage(none, ['ingest', 'source', 'jira', '--saved', 'connector.json'], /--saved: set jira\.tenant/);
  const missing = await sav.run(['ingest', 'source', 'jira', '--saved', 'absent.json']);
  assert.equal(missing.code, 2, show(missing)); assert.match(show(missing), /cannot read input file absent\.json/);
  fs.writeFileSync(path.join(sav.ws, 'empty.json'), '{"nothing":true}');
  const empty = await sav.run(['ingest', 'source', 'jira', '--saved', 'empty.json']);
  assert.equal(empty.code, 2, show(empty)); assert.match(show(empty), /--saved: no issues found in the input/);
  // a dry run lists the units of the file and writes nothing
  const dry = await sav.run(['ingest', 'source', 'jira', '--saved', 'connector.json', '--dry-run', '--json']);
  assert.equal(dry.code, 0, show(dry));
  assert.deepEqual(dry.data.planned, [{ source: 'jira', units: ['project:ACME'] }]);
  assert.equal(fs.existsSync(path.join(sav.dir, 'history')), false);
});

// ---- what a saved result may never do to a stored row. One small issue, stored whole first, then loaded again from files that are older, slimmer or cut short.
const U1 = '2026-05-01T10:00:00.000Z', U2 = '2026-05-10T10:00:00.000Z';
const move = (id: string, day: string, from: string, to: string): O => ({ id, created: `2026-04-${day}T09:00:00.000Z`, items: [{ field: 'status', fromString: from, toString: to }] });
const note = (id: string, day: string, text: string): O => ({ id, created: `2026-04-${day}T12:00:00.000Z`, body: text });
const work = (id: string, seconds: number): O => ({ id, started: '2026-04-04T09:00:00.000Z', timeSpentSeconds: seconds });
const HISTORY = [move('1', '02', 'To Do', 'In Progress'), move('2', '05', 'In Progress', 'Done'), move('3', '08', 'Done', 'In Progress')];
const KEYMOVE = { id: '4', created: '2026-04-09T09:00:00.000Z', items: [{ field: 'Key', fromString: 'OLD-7', toString: 'ACME-1' }] };
const status = (name: string, category?: string, id = '3'): O => ({ name, id, ...(category ? { statusCategory: { key: category } } : {}) });
const whole = (): O => ({
  key: 'ACME-1', id: '10001', webUrl: `${SITE}/browse/ACME-1`, changelog: { histories: [...HISTORY, KEYMOVE], total: 4 },
  fields: {
    summary: 'Export the invoices', status: status('In Progress', 'indeterminate'), created: '2026-04-01T09:00:00.000Z', updated: U1, issuetype: { name: 'Task', hierarchyLevel: 0 },
    parent: { key: 'ACME-9', fields: { issuetype: { hierarchyLevel: 1 } } }, comment: { comments: [note('1', '03', 'one'), note('2', '04', 'two')], total: 2 }, worklog: { worklogs: [work('1', 60), work('2', 120)], total: 2 },
    customFields: { Team: { id: 'customfield_1', value: 'Blue' }, Region: { id: 'customfield_2', value: 'North' }, 'Epic Link': { id: 'customfield_3', value: null } },
  },
});
const DONE = { key: 'ACME-2', id: '10002', webUrl: `${SITE}/browse/ACME-2`, fields: { summary: 'A finished one', status: status('Done', 'done', '5'), created: '2026-04-01T09:00:00.000Z', updated: U1 } };
/** The four fields a row needs and nothing else. */
const slimIssue = (over: O = {}): O => ({ key: 'ACME-1', webUrl: `${SITE}/browse/ACME-1`, fields: { summary: 'Export the invoices', status: { name: 'In Progress' }, created: '2026-04-01T09:00:00.000Z', updated: U2, ...over } });
interface Kept { r: Rig; item(): O; detail(): O; load(...issues: O[]): Promise<Result> }
async function stored(...first: O[]): Promise<Kept> {
  const r = await rig(false);
  let n = 0;
  const load = async (...issues: O[]): Promise<Result> => { const x = await r.run(['ingest', 'source', 'jira', '--saved', r.put(`f${n++}.json`, { issues }), '--json']); assert.equal(x.code, 0, show(x)); return x; };
  const one = (kind: string) => (): O => (readHistory(r.dir, kind) as O[]).find((x) => x.id === 'jira:ACME-1') as O;
  await load(...(first.length ? first : [whole(), DONE]));
  return { r, item: one('work_item'), detail: one('work_item_detail'), load };
}
const gapOf = (x: Result, code: string): number | undefined => (x.data.gaps as O[]).find((g) => g.code === code)?.count;
const sameRow = (a: O, b: O): void => assert.deepEqual(without(a), without(b));

test('a saved copy older than the stored row changes nothing (row, detail, links) and is a gap', async () => {
  const k = await stored(), item = k.item(), detail = k.detail(), edges = k.r.live('edge');
  const old = whole();
  Object.assign(old.fields, { updated: '2026-04-20T10:00:00.000Z', summary: 'An old title', parent: { key: 'ACME-8' }, comment: { comments: [], total: 0 } });
  const x = await k.load(old);
  sameRow(k.item(), item); sameRow(k.detail(), detail);
  assert.deepEqual(k.r.live('edge').map((e) => e.id), edges.map((e) => e.id));
  assert.equal(gapOf(x, 'older'), 1);
  assert.ok(k.r.live('open_item').some((i) => i.subject === 'jira-saved-older:ACME'));
});

test('lists cut short are merged into the stored ones by id; derived values and counts stay; each cut list is a gap', async () => {
  const k = await stored(), item = k.item(), detail = k.detail();
  const cut = whole();
  cut.fields.updated = U2;
  cut.changelog = { histories: [KEYMOVE], total: 5 };
  cut.fields.comment = { comments: [{ ...note('2', '04', 'two, edited') }, note('3', '06', 'three')], total: 4 };
  cut.fields.worklog = { worklogs: [work('3', 30)], total: 4 };
  const x = await k.load(cut);
  assert.deepEqual(k.detail().changelog, detail.changelog);
  assert.deepEqual((k.detail().comments as O[]).map((c) => [c.id, c.body.trim()]), [['1', 'one'], ['2', 'two, edited'], ['3', 'three']]);
  assert.deepEqual((k.detail().worklogs as O[]).map((w) => w.id), ['1', '2', '3']);
  assert.deepEqual(k.item().derived, item.derived); assert.equal(item.derived.reopen_count, 1);
  assert.deepEqual(k.item().workflow, item.workflow);
  assert.deepEqual(k.item().counts, { attachments: 0, changes: 5, comments: 4, remote_links: 0, worklogs: 4 });
  assert.deepEqual(['changelog_cut', 'comments_cut', 'worklog_cut'].map((c) => gapOf(x, c)), [1, 1, 1]);
  assert.ok((x.data.gaps as O[]).every((g) => !/are stored$/.test(g.text)), 'no gap says that only the entries of the file are stored');
  // a cut list that completes the stored one gives the derived values again
  const rest = whole();
  Object.assign(rest.fields, { updated: U2, status: status('Done', 'done', '5') });
  rest.changelog = { histories: [move('5', '11', 'In Progress', 'Done')], total: 5 };
  await k.load(rest);
  assert.equal(k.item().derived.time_in_status['In Progress'], item.derived.time_in_status['In Progress'] + 3 * 86400);
  assert.deepEqual(k.item().workflow, { status_id: '5', status_since: '2026-04-11T09:00:00.000Z' });
});

test('custom fields are merged one by one, by field id: the ones the file leaves out stay with their ids', async () => {
  const k = await stored();
  await k.load(slimIssue({ customFields: { Region: { id: 'customfield_2', value: 'South' } } }));
  assert.deepEqual(k.item().custom, { Region: 'South', Team: 'Blue' });
  assert.deepEqual(k.item().src.field_ids, { Region: 'customfield_2', Team: 'customfield_1' });
  assert.equal(k.item().src.native_id, '10001', 'an issue without its numeric id keeps the stored one');
  // a REST answer names no field: the value goes under the name the stored row has for the id; null clears the field
  await k.load(slimIssue({ customfield_1: 'Green', customfield_2: null }));
  assert.deepEqual([k.item().custom, k.item().src.field_ids], [{ Team: 'Green' }, { Team: 'customfield_1' }]);
});

test('a file without a change history keeps status_since, status_id, the former keys and the derived values', async () => {
  const k = await stored(), item = k.item();
  assert.deepEqual([item.workflow, item.x], [{ status_id: '3', status_since: '2026-04-08T09:00:00.000Z' }, { 'jira.former_keys': ['OLD-7'] }]);
  await k.load(slimIssue());
  for (const f of ['workflow', 'x', 'derived', 'counts', 'custom', 'status_category', 'parent', 'epic', 'type', 'hierarchy']) assert.deepEqual(k.item()[f], item[f], f);
  // another status: the stored id and time are those of the old one, so neither is kept and nothing is invented
  await k.load(slimIssue({ status: { name: 'Blocked' } }));
  assert.deepEqual([k.item().status, k.item().workflow], ['Blocked', {}]);
});

test('a new status without its category never keeps the old category: another issue of the file or a stored workflow gives it', async () => {
  const k = await stored();
  await k.load(slimIssue({ status: { name: 'Done' } }), DONE);
  assert.deepEqual([k.item().status, k.item().status_category], ['Done', 'done']);
  const x = await k.load(slimIssue({ status: { name: 'Blocked' } }));
  assert.deepEqual([k.item().status, k.item().status_category], ['Blocked', 'new'], 'the field is required in a row, so an unknown category is stored as not started');
  assert.equal(gapOf(x, 'status_category'), 1);
  const tok = await rig(true, TOKEN_CONFIG);
  assert.equal((await tok.run(['ingest', 'source', 'jira'])).code, 0);
  const row = tok.live('work_item').find((r) => r.status_category === 'new') as O, done = tok.live('work_item').find((r) => r.status_category === 'done') as O;
  const file = { issues: [{ key: row.key, fields: { summary: row.summary, status: { name: done.status }, created: row.created, updated: '2026-06-14T12:00:00.000Z' } }] };
  assert.equal((await tok.run(['ingest', 'source', 'jira', '--saved', tok.put('s.json', file)])).code, 0);
  assert.equal((tok.live('work_item').find((r) => r.key === row.key) as O).status_category, 'done');
});

test('an empty Epic Link with no parent field keeps the stored parent and epic; a parent said to be null clears them', async () => {
  const k = await stored();
  assert.deepEqual([k.item().parent, k.item().epic], ['jira:ACME-9', 'jira:ACME-9']);
  await k.load(slimIssue({ customFields: { 'Epic Link': { id: 'customfield_3', value: null } } }));
  assert.deepEqual([k.item().parent, k.item().epic], ['jira:ACME-9', 'jira:ACME-9']);
  await k.load(slimIssue({ parent: { key: 'ACME-9' } }));
  assert.equal(k.item().epic, 'jira:ACME-9', 'the same parent without its level is still the epic');
  await k.load(slimIssue({ parent: null }));
  assert.deepEqual([k.item().parent, k.item().epic], [undefined, undefined]);
});

test('issues of another site than sources.jira.site_url, or of two sites, are refused and nothing is written', async () => {
  const other = { ...slimIssue(), webUrl: 'https://other.example/browse/ACME-1' };
  const r = await rig(false, TOKEN_CONFIG);
  const wrong = await r.run(['ingest', 'source', 'jira', '--saved', r.put('other.json', { issues: [other] })]);
  assert.equal(wrong.code, 2, show(wrong)); assert.match(show(wrong), /another Jira site than sources\.jira\.site_url/);
  const mixed = await r.run(['ingest', 'source', 'jira', '--saved', r.put('one.json', { issues: [whole()] }), '--saved', 'other.json']);
  assert.equal(mixed.code, 2, show(mixed)); assert.match(show(mixed), /more than one Jira site/);
  assert.equal(fs.existsSync(path.join(r.dir, 'history')), false);
});

test('a partial copy of an issue marked gone brings it back with its stored values, and an older copy leaves it gone', async () => {
  const k = await stored(), item = k.item(), detail = k.detail();
  for (const kind of ['work_item', 'work_item_detail']) writeHistoryRows(k.r.dir, kind, [], { seen: '2026-06-01T00:00:00.000Z', gone: ['jira:ACME-1'] });
  await k.load(slimIssue({ updated: '2026-04-20T10:00:00.000Z' }));
  assert.ok(k.item().gone, 'an older copy says nothing new');
  await k.load(slimIssue());
  assert.equal(k.item().gone, undefined);
  for (const f of ['type', 'custom', 'parent', 'workflow', 'derived', 'counts', 'x']) assert.deepEqual(k.item()[f], item[f], f);
  for (const f of ['comments', 'changelog', 'worklogs']) assert.deepEqual(k.detail()[f], detail[f], f);
});

test('the same issue twice in the input: the newer copy stands and the other one fills what it leaves out, in any order', async () => {
  const full = whole(), slim = slimIssue({ summary: 'A newer title' });
  for (const pair of [[full, slim], [slim, full]]) {
    const k = await stored(...pair);
    assert.deepEqual([k.item().summary, k.item().type, k.item().custom.Team, k.detail().comments.length, k.detail().changelog.length], ['A newer title', 'Task', 'Blue', 2, 4]);
  }
});

test('an old full copy beside a newer slim one never overwrites what was stored between them, in one file or in two, in any order', async () => {
  const mid = whole(), old = whole(), U0 = '2026-04-07T10:00:00.000Z', slim = slimIssue({ summary: 'The newest title', status: status('Done', 'done', '5') });
  Object.assign(mid.fields, { priority: { name: 'High' }, assignee: { displayName: 'Ana Diaz' }, labels: ['kept'], description: 'The stored text' });
  Object.assign(old.fields, { updated: U0, priority: { name: 'Low' }, assignee: { displayName: 'Ben Ito' }, labels: ['old'], description: 'An old text', comment: { comments: [note('1', '03', 'one'), note('9', '03', 'deleted since')], total: 2 }, worklog: { worklogs: [work('9', 5)], total: 1 }, issuelinks: [{ type: { name: 'Blocks' }, outwardIssue: { key: 'ACME-77' } }] });
  old.fields.customFields.Team.value = 'Red';
  old.changelog = { histories: HISTORY.slice(0, 1), total: 1 };
  for (const files of [[[old, slim]], [[slim, old]], [[old], [slim]], [[slim], [old]]]) {
    const k = await stored(mid), item = k.item(), detail = k.detail(), names = files.map((issues, n) => k.r.put(`c${n}.json`, { issues }));
    const x = await k.r.run(['ingest', 'source', 'jira', ...names.flatMap((n) => ['--saved', n]), '--json']);
    assert.equal(x.code, 0, show(x));
    assert.deepEqual([k.item().summary, k.item().status, k.item().updated], ['The newest title', 'Done', U2]);
    for (const f of ['priority', 'assignee', 'labels', 'custom', 'derived', 'counts', 'links', 'x']) assert.deepEqual(k.item()[f], item[f], f);
    for (const f of ['description', 'comments', 'worklogs', 'changelog']) assert.deepEqual(k.detail()[f], detail[f], f);
    assert.deepEqual(k.item().workflow, { status_id: '5' }, 'no history of the file reaches the newer status');
    assert.ok(!k.r.live('edge').some((e) => e.to === 'jira:ACME-77'));
    assert.deepEqual([gapOf(x, 'older'), gapOf(x, 'changelog'), gapOf(x, 'comments')], [1, 1, 1]);
  }
});

test('two copies of an issue that is not stored yet: a slim one without the required fields is completed, and a link the newer copy took out is not written', async () => {
  const old = whole(); old.fields.issuelinks = [{ type: { name: 'Blocks' }, outwardIssue: { key: 'ACME-77' } }];
  const newer = { key: 'ACME-1', fields: { status: status('Done', 'done', '5'), updated: U2, issuelinks: [] } };
  const k = await stored(newer, old);
  assert.deepEqual([k.item().summary, k.item().status, k.item().updated, k.item().links, k.detail().comments.length], ['Export the invoices', 'Done', U2, [], 2]);
  assert.ok(!k.r.live('edge').some((e) => e.to === 'jira:ACME-77'));
  // a newer copy without a summary leaves the stored one, not the one of an old copy beside it
  const k2 = await stored(), before = whole(); Object.assign(before.fields, { updated: '2026-04-07T10:00:00.000Z', summary: 'An old title', status: status('To Do', 'new', '1') });
  await k2.load(before, { key: 'ACME-1', fields: { updated: U2, priority: { name: 'High' } } });
  assert.deepEqual([k2.item().summary, k2.item().status, k2.item().status_category, k2.item().priority, k2.item().workflow.status_since], ['Export the invoices', 'In Progress', 'indeterminate', 'High', '2026-04-08T09:00:00.000Z']);
});
