// ingest saved --sys jira after ingest jira pull: the snapshot knows no sprint and no story points, so it must not erase the ones ingest fetch
// wrote; the same issue stays one observation; a tenant that differs from the cache is said, not silently doubled.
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
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const repo = (): string => {
  const d = path.join(BASE, `r-${n++}`); fs.mkdirSync(d); execFileSync('git', ['init', '-q'], { cwd: d, env: env() });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  put(d, '.plangraph/tickets.jsonl', JSON.stringify({ key: 'T-1', sp: 1 }) + '\n');
  adoptPlanDir(path.join(d, '.plangraph'));
  return d;
};
const rows = (d: string): Array<{ sys: string; xid: string; fields: Record<string, unknown> }> =>
  fs.readFileSync(path.join(d, '.plangraph/cache/jira.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const SPRINT = 'customfield_10020', POINTS = 'customfield_10016';
const issue = (key: string, status: string, extra: Record<string, unknown> = {}) => ({ key, fields: { summary: `s ${key}`, status: { name: status }, updated: '2026-11-01T10:00:00.000+0000', issuelinks: [], ...extra } });
// what `ingest fetch` stores: sprint and story points read through the custom fields it found
const fetched = (d: string, alias: string) => {
  put(d, 'fetched.json', JSON.stringify({ sprintField: SPRINT, storyPointsField: POINTS, issues: [
    issue('ABC-1', 'Done', { [SPRINT]: [{ id: 1, name: 'S1', state: 'closed' }], [POINTS]: 5 }),
    issue('ABC-2', 'To Do', { [SPRINT]: [{ id: 2, name: 'S2', state: 'active' }] }),
  ] }));
  assert.equal(run(d, ['ingest', 'saved', '--sys', 'jira', 'fetched.json', '--tenant', alias]).status, 0);
};
// what `ingest jira pull --out` writes: no sprint, no story points
const snapshot = (d: string) => {
  const meta = { jql: 'project = ABC', fetched_at: '2026-11-05T00:00:00.000Z', mode: 'scoped', complete: true, pull: 'full' };
  const row = (key: string, status: string) => ({ key, summary: `s ${key}`, status, assignee: '', updated: '2026-11-03T10:00:00.000+0000', resolutiondate: '', issuelinks: [] });
  put(d, 'snap.jsonl', [JSON.stringify({ schema: 1, meta }), JSON.stringify(row('ABC-1', 'Done')), JSON.stringify(row('ABC-2', 'In Progress')), JSON.stringify(row('ABC-3', 'To Do'))].join('\n') + '\n');
};

before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-ism-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

test('a pull snapshot read by ingest saved keeps the sprint and story points ingest fetch stored', () => {
  const d = repo(); fetched(d, 'alpha'); snapshot(d);
  const r = run(d, ['ingest', 'saved', '--sys', 'jira', 'snap.jsonl', '--tenant', 'alpha']);
  assert.equal(r.status, 0, r.stderr);
  const by = Object.fromEntries(rows(d).map((x) => [x.xid, x.fields]));
  assert.equal(rows(d).length, 3, 'one observation per issue');
  assert.equal(by['ABC-1']?.sprint_name, 'S1'); assert.equal(by['ABC-1']?.story_points, '5'); assert.equal(by['ABC-1']?.sprint, '1');
  assert.equal(by['ABC-2']?.sprint_name, 'S2');
  assert.equal(by['ABC-2']?.status, 'In Progress', 'what the snapshot knows is updated');
  assert.equal(by['ABC-3']?.sprint_name, undefined, 'a new issue has nothing to keep');
});

test('a snapshot that carries sprints replaces them; one that carries none for an issue clears it', () => {
  const d = repo(); fetched(d, 'alpha');
  const meta = { jql: 'project = ABC', fetched_at: '2026-11-05T00:00:00.000Z', mode: 'scoped', complete: true, pull: 'full' };
  const row = (key: string, sprint: unknown[]) => ({ key, summary: 's', status: 'Done', assignee: '', updated: '2026-11-03T10:00:00.000+0000', resolutiondate: '', issuelinks: [], sprint });
  put(d, 'snap.jsonl', [JSON.stringify({ schema: 1, meta }), JSON.stringify(row('ABC-1', [{ id: 7, name: 'S7', state: 'active' }])), JSON.stringify(row('ABC-2', []))].join('\n') + '\n');
  assert.equal(run(d, ['ingest', 'saved', '--sys', 'jira', 'snap.jsonl', '--tenant', 'alpha']).status, 0);
  const by = Object.fromEntries(rows(d).map((x) => [x.xid, x.fields]));
  assert.equal(by['ABC-1']?.sprint_name, 'S7'); assert.equal(by['ABC-1']?.story_points, '5', 'points are still unknown to this snapshot');
  assert.equal(by['ABC-2']?.sprint_name, undefined);
});

test('the same issues under another tenant label are said, with the command that merges them', () => {
  const d = repo(); fetched(d, 'alpha'); snapshot(d);
  const r = run(d, ['ingest', 'saved', '--sys', 'jira', 'snap.jsonl', '--tenant', 'beta', '--allow-duplicate']);
  assert.equal(r.status, 0, r.stderr);
  const text = r.stdout + r.stderr;
  assert.match(text, /2 of 3 issue\(s\) are already in the cache under jira:alpha/);
  assert.match(text, /--tenant alpha/);
});

test('without --tenant the config tenant names the label; a cache under another alias is said', () => {
  const d = repo(); fetched(d, 'alpha'); snapshot(d);
  const cfg = path.join(d, '.plangraph/config.json'), c = JSON.parse(fs.readFileSync(cfg, 'utf8')); c.jira = { tenant: 'beta' }; fs.writeFileSync(cfg, JSON.stringify(c));
  const r = run(d, ['ingest', 'saved', '--sys', 'jira', 'snap.jsonl']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /already in the cache under jira:alpha/);
});

// two aliases the registry points at one Jira site: their copies of an issue are one issue
const registry = (aliases: Record<string, string>) => {
  const f = path.join(BASE, 'home', '.config', 'plangraph', 'jira-sites.json'); fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ sites: {}, aliases: Object.fromEntries(Object.entries(aliases).map(([k, h]) => [k, { base_url: `https://${h}`, auth: { mode: 'site-token' } }])) }));
};
const sysCount = (d: string) => rows(d).reduce<Record<string, number>>((m, r) => { m[r.sys] = (m[r.sys] ?? 0) + 1; return m; }, {});

test('the same site under two aliases: the import replaces the old label\'s copies, so no issue is held twice, and the leftover is dropped by name', () => {
  registry({ alpha: 'jira.example.net', beta: 'JIRA.example.net' });
  const d = repo(); fetched(d, 'alpha'); snapshot(d);
  const r = run(d, ['ingest', 'saved', '--sys', 'jira', 'snap.jsonl', '--tenant', 'beta', '--allow-duplicate']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /2 issue\(s\) were held under jira:alpha, an alias of the same Jira site as jira:beta: this import replaced those copies, so the cache holds each once/);
  assert.deepEqual(sysCount(d), { 'jira:beta': 3 });
  // leftover rows of the old label that the import did not name stay until dropped
  const e = repo(); fetched(e, 'alpha');
  put(e, 'one.jsonl', [JSON.stringify({ schema: 1, meta: { jql: 'project = ABC', fetched_at: '2026-11-05T00:00:00.000Z', mode: 'scoped', complete: true, pull: 'full' } }), JSON.stringify({ key: 'ABC-1', summary: 's', status: 'Done', assignee: '', updated: '2026-11-03T10:00:00.000+0000', resolutiondate: '', issuelinks: [] })].join('\n') + '\n');
  const r2 = run(e, ['ingest', 'saved', '--sys', 'jira', 'one.jsonl', '--tenant', 'beta']);
  assert.match(r2.stdout, /the other 1 of jira:alpha stay until you run: plangraph ingest drop --sys jira:alpha/);
  assert.deepEqual(sysCount(e), { 'jira:alpha': 1, 'jira:beta': 1 });
  const dr = run(e, ['ingest', 'drop', '--sys', 'jira:alpha']);
  assert.equal(dr.status, 0, dr.stderr); assert.match(dr.stdout, /dropped 1 row\(s\) of jira:alpha/);
  assert.deepEqual(sysCount(e), { 'jira:beta': 1 });
  assert.match(run(e, ['ingest', 'drop', '--sys', 'jira:alpha']).stdout, /nothing to drop/);
});

test('aliases of different sites keep both copies (two sites can share a key); ingest drop refuses the alias in force and a bad label', () => {
  registry({ alpha: 'one.example.net', beta: 'two.example.net' });
  const d = repo(); fetched(d, 'alpha'); snapshot(d);
  const r = run(d, ['ingest', 'saved', '--sys', 'jira', 'snap.jsonl', '--tenant', 'beta', '--allow-duplicate']);
  assert.match(r.stdout, /2 of 3 issue\(s\) are already in the cache under jira:alpha/);
  assert.deepEqual(sysCount(d), { 'jira:alpha': 2, 'jira:beta': 3 });
  const cfg = path.join(d, '.plangraph/config.json'), c = JSON.parse(fs.readFileSync(cfg, 'utf8')); c.jira = { tenant: 'beta' }; fs.writeFileSync(cfg, JSON.stringify(c));
  const refused = run(d, ['ingest', 'drop', '--sys', 'jira:beta']);
  assert.equal(refused.status, 4, refused.stderr); assert.match(refused.stderr, /jira\.tenant names, the one in force/);
  for (const bad of ['beta', 'github:o/r', 'jira:../x']) assert.equal(run(d, ['ingest', 'drop', '--sys', bad]).status, 2, bad);
  assert.deepEqual(sysCount(d), { 'jira:alpha': 2, 'jira:beta': 3 });
});
