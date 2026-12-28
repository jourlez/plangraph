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
import { readHistory } from '../lib/history/index.ts';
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
  for (const f of ['assignee', 'reporter', 'labels', 'components', 'sprints', 'points', 'links', 'type', 'hierarchy', 'priority', 'custom', 'counts', 'derived', 'status_category', 'parent', 'resolved', 'fix_versions']) assert.deepEqual(item[f], before.item[f], f);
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
  delete cut.fields.status.statusCategory; delete cut.fields.customFields.Sprint;
  const s = savedJira([{ issues: { nodes: [full, noHistory, cut] } }, { issues: [bare, { key: 'not a key' }, null] }]);
  assert.equal(s.issues, 3); assert.equal(s.dropped, 2);
  assert.deepEqual(s.projects, ['ACME']); assert.equal(s.siteUrl, SITE);
  const by = new Map(s.gaps().map((g) => [g.code, g]));
  assert.deepEqual([...by.keys()], ['incomplete', 'changelog', 'changelog_cut', 'comments', 'comments_cut', 'status_category', 'sprint_field', 'remote_links', 'fields', 'catalog', 'removed']);
  assert.deepEqual([by.get('incomplete')?.count, by.get('changelog')?.count, by.get('changelog_cut')?.count, by.get('comments')?.count, by.get('comments_cut')?.count, by.get('status_category')?.count, by.get('sprint_field')?.count, by.get('remote_links')?.count, by.get('catalog')?.count], [1, 1, 1, 1, 1, 1, 1, 3, 0]);
  assert.match(by.get('incomplete')?.text ?? '', /no history row is written/);
  // what an issue does not say, row field by row field: the stored value of each stays
  assert.deepEqual(s.unsaid('ACME-900'), undefined, 'an issue that cannot be loaded is not offered to the loader');
  const u = s.unsaid('ACME-6');
  assert.ok(u && u.detail.includes('changelog') && u.detail.includes('comments') && u.detail.includes('remote_links') && u.item.includes('derived') && u.item.includes('counts'));
  assert.ok(!s.unsaid('ACME-5')?.detail.includes('changelog') && !s.unsaid('ACME-5')?.item.includes('sprints'));
  assert.ok(s.unsaid('ACME-7')?.item.includes('sprints') && s.unsaid('ACME-7')?.item.includes('status_category'));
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
