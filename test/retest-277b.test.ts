// 2.7.7 retest: a wrong --tenant is refused, a complete snapshot stays complete, JSON lines are a Jira input, repo scan --all says where it looked.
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
const issue = (key: string) => ({ key, fields: { summary: `s ${key}`, status: { name: 'To Do' }, updated: '2026-11-01T10:00:00.000+0000', issuelinks: [] } });
const jsonl = (d: string, f: string) => put(d, f, [issue('ABC-1'), issue('ABC-2')].map((i) => JSON.stringify(i)).join('\n') + '\n');

before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-277b-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

test('ingest saved under a different, unrelated alias is refused unless --allow-duplicate', () => {
  const d = repo(); jsonl(d, 'a.jsonl');
  assert.equal(run(d, ['ingest', 'saved', '--sys', 'jira', 'a.jsonl', '--tenant', 'alpha']).status, 0);
  const r = run(d, ['ingest', 'saved', '--sys', 'jira', 'a.jsonl', '--tenant', 'beta']);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stderr, /--tenant alpha/); assert.match(r.stderr, /ingest drop/); assert.match(r.stderr, /--allow-duplicate/);
  assert.equal(fs.readFileSync(path.join(d, '.plangraph/cache/jira.jsonl'), 'utf8').split('\n').filter(Boolean).length, 2, 'nothing written');
  assert.equal(run(d, ['ingest', 'saved', '--sys', 'jira', 'a.jsonl', '--tenant', 'beta', '--allow-duplicate']).status, 0);
});

test('a complete snapshot imported stays complete; JSON lines of issues are accepted', () => {
  const d = repo();
  const meta = { jql: 'project = ABC', fetched_at: '2026-11-05T00:00:00.000Z', mode: 'scoped', complete: true, pull: 'full' };
  const row = (key: string) => ({ key, summary: `s ${key}`, status: 'To Do', assignee: '', updated: '2026-11-03T10:00:00.000+0000', resolutiondate: '', issuelinks: [] });
  put(d, 'snap.jsonl', [JSON.stringify({ schema: 1, meta }), JSON.stringify(row('ABC-1'))].join('\n') + '\n');
  const r = run(d, ['ingest', 'jira', 'import', 'snap.jsonl', '--out', 'out.jsonl']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /issues, complete/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, 'out.jsonl'), 'utf8').split('\n')[0] as string).meta.complete, true);
  jsonl(d, 'raw.jsonl');
  const q = run(d, ['ingest', 'jira', 'import', 'raw.jsonl', '--out', 'out2.jsonl']);
  assert.equal(q.status, 0, q.stderr); assert.match(q.stdout, /imported 2 issue/); assert.match(q.stdout, /partial/);
});

test('repo scan --all with no repository says where it looked and to pass the parent folder', () => {
  const d = repo(); fs.mkdirSync(path.join(d, 'empty'));
  const r = run(d, ['ingest', 'repos', '--all', 'empty']);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /directly under empty/); assert.match(r.stderr, /pass PATH of the parent folder/);
});

// 2.7.8: a label written with --allow-duplicate under a name that is not alias-shaped (`--tenant WRONG`) can be dropped again; a path-like label is still refused.
test('ingest drop removes a duplicate label written under a non-alias --tenant name', () => {
  const d = repo(); jsonl(d, 'a.jsonl');
  assert.equal(run(d, ['ingest', 'saved', '--sys', 'jira', 'a.jsonl', '--tenant', 'alpha']).status, 0);
  assert.equal(run(d, ['ingest', 'saved', '--sys', 'jira', 'a.jsonl', '--tenant', 'WRONG', '--allow-duplicate']).status, 0);
  const cache = path.join(d, '.plangraph/cache/jira.jsonl');
  assert.equal(fs.readFileSync(cache, 'utf8').split('\n').filter(Boolean).length, 4);
  const dry = run(d, ['ingest', 'drop', '--sys', 'jira:WRONG', '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr); assert.match(dry.stdout, /would drop 2 row\(s\) of jira:WRONG/);
  assert.equal(fs.readFileSync(cache, 'utf8').split('\n').filter(Boolean).length, 4, 'a dry run writes nothing');
  const r = run(d, ['ingest', 'drop', '--sys', 'jira:WRONG']);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /dropped 2 row\(s\) of jira:WRONG/);
  assert.equal(fs.readFileSync(cache, 'utf8').split('\n').filter(Boolean).length, 2);
  assert.equal(run(d, ['ingest', 'drop', '--sys', 'jira:../x']).status, 2);
});

// 2.7.8: refreshing issues a complete snapshot already holds keeps it complete (the set did not change); a new key makes it partial.
test('importing existing issues into a complete snapshot keeps it complete; a new issue makes it partial', () => {
  const d = repo();
  const meta = { jql: 'project = ABC', fetched_at: '2026-11-05T00:00:00.000Z', mode: 'scoped', complete: true, pull: 'full' };
  const row = (key: string) => ({ key, summary: `s ${key}`, status: 'To Do', assignee: '', updated: '2026-11-03T10:00:00.000+0000', resolutiondate: '', issuelinks: [] });
  put(d, 'snap.jsonl', [JSON.stringify({ schema: 1, meta }), JSON.stringify(row('ABC-1'))].join('\n') + '\n');
  assert.equal(run(d, ['ingest', 'jira', 'import', 'snap.jsonl', '--out', 'out.jsonl']).status, 0);
  put(d, 'one.jsonl', JSON.stringify(issue('ABC-1')) + '\n');
  const same = run(d, ['ingest', 'jira', 'import', 'one.jsonl', '--out', 'out.jsonl']);
  assert.equal(same.status, 0, same.stderr); assert.match(same.stdout, /snapshot now 1 issues, complete/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, 'out.jsonl'), 'utf8').split('\n')[0] as string).meta.complete, true);
  jsonl(d, 'two.jsonl');
  const grown = run(d, ['ingest', 'jira', 'import', 'two.jsonl', '--out', 'out.jsonl']);
  assert.equal(grown.status, 0, grown.stderr); assert.match(grown.stdout, /snapshot now 2 issues, partial/);
});
