// ingest saved --sys jira with a slimmed connector answer (an issue whose `fields` leave some out): a field the file does not carry never blanks the cached value,
// what the file could not say is listed as gaps (output and --json), and the connector shape and the REST shape of the same issues give the same cache rows.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
let BASE = '', n = 0;
const env = () => ({ PATH: process.env.PATH as string, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', SOURCE_DATE_EPOCH: '1795305600', ...GIT });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 170000 });
const put = (root: string, rel: string, value: unknown) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value)); };
const repo = (): string => {
  const d = path.join(BASE, `r-${n++}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  put(d, '.plangraph/tickets.jsonl', JSON.stringify({ key: 'T-1', sp: 1 }) + '\n');
  adoptPlanDir(path.join(d, '.plangraph'));
  return d;
};
type CacheRow = { sys: string; xid: string; fields: Record<string, unknown>; links: Array<{ rel: string; sys: string; xid: string }>; fp: string; seen: string };
const rows = (d: string): CacheRow[] => fs.readFileSync(path.join(d, '.plangraph/cache/jira.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const rowOf = (d: string, key: string): CacheRow => rows(d).find((r) => r.xid === key) as CacheRow;
const saved = (d: string, file: string, ...more: string[]) => run(d, ['ingest', 'saved', '--sys', 'jira', file, '--tenant', 'acme', ...more]);
const SPRINT = 'customfield_10020', POINTS = 'customfield_10016';
const BLOCKS = { type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, outwardIssue: { key: 'ABC-940' } };
const full = { issues: [{ key: 'ABC-931', fields: { summary: 'Export the invoices', status: { name: 'In Progress' }, assignee: { displayName: 'Ana Diaz' }, updated: '2026-11-01T10:00:00.000+0000', resolutiondate: '2026-10-30T09:00:00.000+0000', issuelinks: [BLOCKS] } }] };
const slim = { issues: [{ key: 'ABC-931', fields: { status: { name: 'Done' }, assignee: { displayName: 'Test Person' } } }] };

before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-isg-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

test('a slimmed connector answer never blanks a cached value: the fields it leaves out stay, the ones it carries are stored', () => {
  const d = repo();
  put(d, 'full.json', full); put(d, 'slim.json', slim);
  assert.equal(saved(d, 'full.json').status, 0);
  const r = saved(d, 'slim.json');
  assert.equal(r.status, 0, r.stderr);
  const row = rowOf(d, 'ABC-931');
  assert.deepEqual(row.fields, { assignee: 'Test Person', resolved: '2026-10-30T09:00:00.000+0000', status: 'Done', summary: 'Export the invoices', updated: '2026-11-01T10:00:00.000+0000' });
  assert.deepEqual(row.links, [{ rel: 'x-jira/blocks', sys: 'jira:acme', xid: 'ABC-940' }], 'the link the slim answer does not carry stays');
  // AC-2: what the file did not carry, by name, before the summary line
  const out = r.stdout.split('\n');
  for (const code of ['summary', 'updated', 'resolved', 'links', 'sprint']) assert.ok(out.includes(`gap ${code} (1 issue): the input does not carry it: the cached value stays, and with no cached value it stays empty`), `${code}\n${r.stdout}`);
  assert.ok(out.some((l) => l.startsWith('gap story_points (1 issue): the input names no story point field')));
  assert.ok(out.some((l) => l.startsWith('gap history: change history, comments, parent, issue type and sprint dates are not read into the cache: plangraph ingest source jira --saved FILE')));
  assert.ok(!out.some((l) => l.startsWith('gap status') || l.startsWith('gap assignee')), 'a field the file carries is not a gap');
  assert.ok(out.findIndex((l) => l.startsWith('gap history')) < out.findIndex((l) => l.startsWith('imported 1 observation(s)')));
});

test('the gap list is in the --json data, and a full answer has only the gaps a cache row can never close', () => {
  const d = repo();
  put(d, 'full.json', full); put(d, 'slim.json', slim);
  const a = JSON.parse(run(d, ['ingest', 'saved', '--sys', 'jira', 'full.json', '--tenant', 'acme', '--json']).stdout).data;
  assert.deepEqual(a.gaps.map((g: { code: string; count: number }) => [g.code, g.count]), [['sprint', 1], ['story_points', 1], ['history', 0]]);
  const b = JSON.parse(run(d, ['ingest', 'saved', '--sys', 'jira', 'slim.json', '--tenant', 'acme', '--json']).stdout).data;
  assert.deepEqual(b.gaps.map((g: { code: string; count: number }) => [g.code, g.count]), [['summary', 1], ['updated', 1], ['resolved', 1], ['links', 1], ['sprint', 1], ['story_points', 1], ['history', 0]]);
  assert.deepEqual([b.imported, b.changed, b.cache], [1, 1, 1]);
});

test('a field that is present, even null or an empty list, replaces the cached value; with no cached row nothing is invented', () => {
  const d = repo();
  put(d, 'full.json', full);
  put(d, 'cleared.json', { issues: [{ key: 'ABC-931', fields: { assignee: null, resolutiondate: null, issuelinks: [] } }, { key: 'ABC-932', fields: { status: { name: 'To Do' } } }] });
  assert.equal(saved(d, 'full.json').status, 0);
  const r = saved(d, 'cleared.json');
  assert.equal(r.status, 0, r.stderr);
  const row = rowOf(d, 'ABC-931');
  assert.deepEqual([row.fields.assignee, row.fields.resolved, row.links], ['', '', []], 'said: unassigned, not resolved, no links');
  assert.deepEqual([row.fields.summary, row.fields.status], ['Export the invoices', 'In Progress'], 'not said: kept');
  assert.deepEqual(rowOf(d, 'ABC-932').fields, { assignee: '', resolved: '', status: 'To Do', summary: '', updated: '' }, 'a new issue: only what the file says');
  assert.match(r.stdout, /gap summary \(2 issues\)/);
});

test('repair: a cached row with blanked fields is restored by the next answer that carries them', () => {
  const d = repo();
  put(d, 'full.json', full);
  assert.equal(saved(d, 'full.json').status, 0);
  const f = path.join(d, '.plangraph/cache/jira.jsonl'), blanked = rows(d).map((r) => ({ ...r, fields: { ...r.fields, summary: '', updated: '', resolved: '' } }));
  fs.writeFileSync(f, blanked.map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.equal(saved(d, 'full.json').status, 0);
  assert.deepEqual([rowOf(d, 'ABC-931').fields.summary, rowOf(d, 'ABC-931').fields.updated], ['Export the invoices', '2026-11-01T10:00:00.000+0000']);
});

test('AC-1 for the cache: the answer of a token fetch and the connector answer of the same issues give the same rows', () => {
  const sprint = [{ id: 7, name: 'Sprint 7', state: 'active' }, { id: 6, name: 'Sprint 6', state: 'closed' }];
  const common = (key: string) => ({ summary: `s ${key}`, status: { name: 'In Progress' }, assignee: { displayName: 'Ben Ito' }, updated: '2026-11-01T10:00:00.000+0000', resolutiondate: null, issuelinks: [BLOCKS] });
  const a = repo(), b = repo();
  put(a, 'rest.json', { sprintField: SPRINT, storyPointsField: POINTS, issues: ['ABC-1', 'ABC-2'].map((key) => ({ key, fields: { ...common(key), [SPRINT]: sprint, [POINTS]: 5 } })) });
  put(b, 'connector.json', { issues: { nodes: ['ABC-1', 'ABC-2'].map((key) => ({ key, id: '1', webUrl: `https://acme.example/browse/${key}`, fields: { ...common(key), customFields: { Sprint: { id: SPRINT, value: sprint }, 'Story Points': { id: POINTS, value: 5 } } } })) } });
  assert.equal(saved(a, 'rest.json').status, 0); assert.equal(saved(b, 'connector.json').status, 0);
  assert.deepEqual(rows(b), rows(a));
  assert.deepEqual(rowOf(b, 'ABC-1').fields, { assignee: 'Ben Ito', resolved: '', sprint: '6,7', sprint_name: 'Sprint 7', sprint_state: 'active', status: 'In Progress', story_points: '5', summary: 's ABC-1', updated: '2026-11-01T10:00:00.000+0000' });
});

const one = (over: Record<string, unknown>, key = 'ABC-931') => ({ issues: [{ key, fields: over }] });
const NEWER = '2026-11-20T10:00:00.000+0000', OLDER = '2026-10-01T10:00:00.000+0000';
const custom = { customFields: { Sprint: { id: SPRINT, value: [{ id: 7, name: 'Sprint 7', state: 'active' }] }, 'Story Points': { id: POINTS, value: 5 } } };

test('a copy older than the cached one never replaces it: the row stays as it is, its day included, and the copy is a gap', () => {
  const d = repo();
  put(d, 'new.json', one({ ...full.issues[0]?.fields, updated: NEWER }));
  put(d, 'old.json', one({ ...full.issues[0]?.fields, summary: 'An old title', status: { name: 'To Do' }, updated: OLDER }));
  assert.equal(saved(d, 'new.json').status, 0);
  const f = path.join(d, '.plangraph/cache/jira.jsonl');
  fs.writeFileSync(f, `${JSON.stringify({ ...rowOf(d, 'ABC-931'), seen: '2026-11-21' })}\n`);
  const before = fs.readFileSync(f, 'utf8'), r = saved(d, 'old.json', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
  const data = JSON.parse(r.stdout).data;
  assert.deepEqual([data.imported, data.gaps[0].code, data.gaps[0].count], [0, 'older', 1]);
  // what the held row could not say is filled from the older copy
  fs.writeFileSync(f, `${JSON.stringify({ ...rowOf(d, 'ABC-931'), fields: { ...rowOf(d, 'ABC-931').fields, summary: '' } })}\n`);
  assert.equal(saved(d, 'old.json').status, 0);
  assert.deepEqual([rowOf(d, 'ABC-931').fields.summary, rowOf(d, 'ABC-931').fields.status, rowOf(d, 'ABC-931').seen], ['An old title', 'In Progress', '2026-11-21']);
});

test('the same issue twice, in one file or in two, in any order: nothing one copy carries is blanked by the other', () => {
  const whole = one({ ...full.issues[0]?.fields, ...custom }), part = one({ status: { name: 'Done' }, updated: NEWER }), other = one({ summary: 'x', ...custom }, 'ABC-932');
  const want = { assignee: 'Ana Diaz', resolved: '2026-10-30T09:00:00.000+0000', sprint: '7', sprint_name: 'Sprint 7', sprint_state: 'active', status: 'Done', story_points: '5', summary: 'Export the invoices', updated: NEWER };
  const both = [[whole, part], [part, whole]] as const;
  for (const [a, b] of both) {
    const d = repo(), e = repo();
    put(d, 'both.json', { issues: [...a.issues, ...b.issues, ...other.issues] });
    assert.equal(saved(d, 'both.json').status, 0);
    assert.deepEqual([rowOf(d, 'ABC-931').fields, rowOf(d, 'ABC-931').links.length], [want, 1], 'one file');
    put(e, 'a.json', { issues: [...a.issues, ...other.issues] }); put(e, 'b.json', { issues: [...b.issues, ...other.issues] });
    assert.equal(saved(e, 'a.json', 'b.json').status, 0);
    assert.deepEqual([rowOf(e, 'ABC-931').fields, rowOf(e, 'ABC-931').links.length], [want, 1], 'two files');
  }
});

test('an unassigned issue stays unassigned when an older copy names a person', () => {
  const d = repo();
  put(d, 'a.json', one({ summary: 's', assignee: null, updated: NEWER })); put(d, 'b.json', one({ summary: 's', assignee: { displayName: 'Ana Diaz' }, updated: OLDER }));
  assert.equal(saved(d, 'a.json', 'b.json').status, 0);
  assert.equal(rowOf(d, 'ABC-931').fields.assignee, '');
});

test('the copy held under another alias of the same site counts: an older or slim file never replaces it with less', () => {
  const reg = path.join(BASE, 'home', '.config', 'plangraph', 'jira-sites.json'); fs.mkdirSync(path.dirname(reg), { recursive: true });
  fs.writeFileSync(reg, JSON.stringify({ sites: {}, aliases: Object.fromEntries(['acme', 'acme-two'].map((a) => [a, { base_url: 'https://jira.example.net', auth: { mode: 'site-token' } }])) }));
  try {
    const d = repo();
    put(d, 'full.json', full); put(d, 'slim.json', slim); put(d, 'old.json', one({ summary: 'An old title', updated: OLDER }));
    assert.equal(saved(d, 'full.json').status, 0);
    const second = (file: string) => run(d, ['ingest', 'saved', '--sys', 'jira', file, '--tenant', 'acme-two']);
    assert.equal(second('old.json').status, 0);
    assert.deepEqual(rows(d).map((r) => [r.sys, r.fields.summary]), [['jira:acme', 'Export the invoices']]);
    assert.equal(second('slim.json').status, 0);
    assert.deepEqual(rows(d).map((r) => [r.sys, r.fields.summary, r.fields.status, r.links[0]?.sys]), [['jira:acme-two', 'Export the invoices', 'Done', 'jira:acme-two']]);
  } finally { fs.rmSync(reg); }
});

test('an old full copy beside a newer slim one never overwrites what was cached between them, in one file or in two, in any order', () => {
  const mid = one({ ...full.issues[0]?.fields, ...custom }), slimNew = one({ status: { name: 'Done' }, updated: NEWER });
  const old = one({ ...full.issues[0]?.fields, summary: 'An old title', assignee: { displayName: 'Ben Ito' }, resolutiondate: null, issuelinks: [], updated: OLDER, [POINTS]: 1, customFields: { Sprint: { id: SPRINT, value: [] }, 'Story Points': { id: POINTS, value: 1 } } });
  for (const files of [[[old, slimNew]], [[slimNew, old]], [[old], [slimNew]], [[slimNew], [old]]]) {
    const d = repo(); put(d, 'mid.json', mid);
    assert.equal(saved(d, 'mid.json').status, 0);
    const was = rowOf(d, 'ABC-931'), names = files.map((f, n) => { put(d, `c${n}.json`, { issues: f.flatMap((x) => x.issues) }); return `c${n}.json`; });
    const r = saved(d, names[0] as string, ...names.slice(1), '--json');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(rowOf(d, 'ABC-931').fields, { ...was.fields, status: 'Done', updated: NEWER });
    assert.deepEqual(rowOf(d, 'ABC-931').links, was.links);
    assert.ok(JSON.parse(r.stdout).data.gaps.map((g: { code: string; count: number }) => `${g.code} ${g.count}`).includes('older 1'));
  }
});

test('one field under its id in one copy and under its name in the other: the newer copy stands', () => {
  const d = repo();
  put(d, 'a.json', { sprintField: SPRINT, storyPointsField: POINTS, issues: [...one({ summary: 's', updated: OLDER, ...custom }).issues, ...one({ updated: NEWER, [SPRINT]: [{ id: 8, name: 'Sprint 8', state: 'active' }], [POINTS]: 3 }).issues] });
  assert.equal(saved(d, 'a.json').status, 0);
  assert.deepEqual([rowOf(d, 'ABC-931').fields.sprint_name, rowOf(d, 'ABC-931').fields.story_points, rowOf(d, 'ABC-931').fields.summary], ['Sprint 8', '3', 's']);
});

test('a pull snapshot that holds story points clears the ones it leaves out; one that holds none keeps them', () => {
  const line = (key: string, more: object = {}) => JSON.stringify({ key, summary: 's', status: 'Done', assignee: '', updated: NEWER, resolutiondate: '', issuelinks: [], ...more });
  const meta = JSON.stringify({ schema: 1, meta: { jql: 'project = ABC', fetched_at: '2026-11-21T00:00:00.000Z', mode: 'scoped', complete: true, pull: 'full' } });
  for (const [points, want] of [[{ story_points: 2 }, undefined], [{}, '5']] as const) {
    const d = repo();
    put(d, 'full.json', one({ ...full.issues[0]?.fields, ...custom })); put(d, 'snap.jsonl', `${[meta, line('ABC-931'), line('ABC-932', points)].join('\n')}\n`);
    assert.equal(saved(d, 'full.json').status, 0); assert.equal(saved(d, 'snap.jsonl').status, 0);
    assert.equal(rowOf(d, 'ABC-931').fields.story_points, want);
  }
});
