// ingest saved --sys jira without a tenant: the one alias already in cache/jira.jsonl is used and announced; several aliases or none exit 2 with the exact command; a cache file as input names the expected format.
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
const JIRA = JSON.stringify({ issues: [{ key: 'ABC-1', fields: { summary: 'S', status: { name: 'Done' } } }] });
const cacheOf = (d: string) => fs.readFileSync(path.join(d, '.plangraph/cache/jira.jsonl'), 'utf8');
const seed = (d: string, alias: string) => {
  put(d, 'i.json', JIRA);
  assert.equal(run(d, ['ingest', 'saved', '--sys', 'jira', 'i.json', '--tenant', alias, '--allow-duplicate']).status, 0);
};

before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-ist-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });

test('one cached jira alias is used and announced', () => {
  const d = repo(); seed(d, 'eco');
  put(d, 'j.json', JSON.stringify({ issues: [{ key: 'ABC-2', fields: { summary: 'T', status: { name: 'Done' } } }] }));
  const r = run(d, ['ingest', 'saved', '--sys', 'jira', 'j.json']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /tenant eco \(from cache\/jira\.jsonl\)/);
  assert.match(cacheOf(d), /"xid":"ABC-2"/);
  assert.doesNotMatch(cacheOf(d), /jira:undefined|"sys":"jira:"/);
});

test('several cached aliases exit 2 and are listed', () => {
  const d = repo(); seed(d, 'eco'); seed(d, 'other');
  const r = run(d, ['ingest', 'saved', '--sys', 'jira', 'i.json']);
  assert.equal(r.status, 2);
  assert.match(r.stdout + r.stderr, /eco/); assert.match(r.stdout + r.stderr, /other/);
  assert.match(r.stdout + r.stderr, /--tenant ALIAS/);
});

test('no cached alias and no config tenant prints the exact command', () => {
  const d = repo(); put(d, 'i.json', JIRA);
  const r = run(d, ['ingest', 'saved', '--sys', 'jira', 'i.json']);
  assert.equal(r.status, 2);
  assert.ok((r.stdout + r.stderr).includes('plangraph ingest saved --sys jira FILE --tenant ALIAS (or set jira.tenant in config.json)'));
});

test('the fetch cache as input is refused: it already is what ingest saved writes', () => {
  const d = repo(); seed(d, 'eco');
  const r = run(d, ['ingest', 'saved', '--sys', 'jira', '.plangraph/cache/jira.jsonl']);
  assert.equal(r.status, 2);
  assert.ok((r.stdout + r.stderr).includes('is the fetch cache (one observation per line): it already is what ingest saved writes'));
});
