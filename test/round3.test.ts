// Field report round 3 (4.4.0). Synthetic data only; real runs of bin/plangraph in temp workspaces.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { readPlanFile, writePlanFile } from './helpers/plan-dir.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const env = (d: string) => ({ ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', CLAUDE_PLUGIN_DATA: path.join(d, '.data') });
const run = (d: string, ...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: d, env: env(d), encoding: 'utf8' });
const git = (d: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: d, env: env(d) });
const put = (d: string, f: string, text: string) => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), text); };
const rows = (d: string, f: string) => readPlanFile(path.join(d, '.plangraph'), f).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const tmp = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-r3-'))); tmps.push(d); return d; };
function clone(dir: string, name: string): void { fs.mkdirSync(dir, { recursive: true }); git(dir, 'init', '-q'); git(dir, 'remote', 'add', 'origin', `https://example.test/acme/${name}.git`); put(dir, `${name}.txt`, name); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'first'); }
function workspace(): string {
  const d = tmp(); git(d, 'init', '-q'); put(d, '.gitignore', 'group/\nold/\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'root');
  clone(path.join(d, 'group', 'api'), 'api'); clone(path.join(d, 'old', 'attic'), 'attic');
  assert.equal(run(d, 'setup', 'init').status, 0);
  return d;
}

test('S1: right after a census, check reports nothing stale, with clones and an excluded folder', () => {
  const d = workspace();
  assert.equal(run(d, 'setup', 'takeover', '--no-fetch', '--exclude', 'old').status, 0);
  assert.equal(run(d, 'ingest', 'census').status, 0);
  const c = run(d, 'check');
  assert.doesNotMatch(c.stdout, /CENSUS_STALE/, c.stdout);
  put(d, 'group/api/new.txt', 'x');
  assert.match(run(d, 'check').stdout, /CENSUS_STALE 1 new and 0 removed/, 'a new file in a clone is still seen');
});

test('S2: a repository row recorded for the graph directory is removed by the next scan', () => {
  const d = workspace();
  git(path.join(d, '.plangraph'), 'init', '-q'); // workspace mode: the graph directory is a private repository
  writePlanFile(path.join(d, '.plangraph'), 'repos.jsonl', `${JSON.stringify({ id: 'repo:plangraph', name: 'plangraph' })}\n`);
  assert.equal(run(d, 'setup', 'takeover', '--no-fetch').status, 0);
  const ids = rows(d, 'repos.jsonl').map((x) => x.id);
  assert.ok(!ids.includes('repo:plangraph'), ids.join());
  assert.ok(ids.includes('repo:api'));
});

test('S3: a plan whose tasks are linked to tracker issues is not widened by saved plans either', () => {
  const d = workspace();
  const plan = (title: string) => `# ${title} Plan\n\n**Goal:** g\n\n---\n\n### Task 1: ${title}\n\n- [ ] **Step 1: x**\n`;
  put(d, 'docs/now.md', plan('Now')); put(d, 'docs/superpowers/plans/2026-01-01-old.md', plan('Old'));
  assert.equal(run(d, 'ingest', 'plan', 'docs/now.md').status, 0);
  assert.equal(run(d, 'record', 'link', 'plan', 'sp:now/1', '--track', 'PRJ-1').status, 0);
  const before = rows(d, 'tickets.jsonl').length;
  const r = run(d, 'setup', 'takeover', '--no-fetch');
  assert.equal(rows(d, 'tickets.jsonl').length, before, r.stdout);
  assert.match(r.stdout, /plans: skipped/);
});

test('S4: record tracker sync finds the sprint and story point fields in the history tier when config names none', () => {
  const d = workspace(), p = path.join(d, '.plangraph');
  const field = (id: string, name: string, custom: string) => ({ v: 1, kind: 'field', id: `jira:${id}`, src: { system: 'jira' }, name, type: 'number', custom: true, schema: { type: 'number', custom } });
  writeHistoryRows(p, 'field', [field('customfield_10020', 'Sprint', 'com.pyxis.greenhopper.jira:gh-sprint'), field('customfield_10016', 'Story point estimate', 'com.pyxis.greenhopper.jira:jsw-story-points')] as never, { seen: '2026-12-01T00:00:00.000Z' });
  const cfg = JSON.parse(fs.readFileSync(path.join(p, 'config.json'), 'utf8'));
  put(d, '.plangraph/config.json', JSON.stringify({ ...cfg, jira: { tenant: 'eco' }, tracker: { project: 'PRJ', push: ['points', 'sprint'] } }));
  put(d, 'docs/now.md', '# Now Plan\n\n**Goal:** g\n\n---\n\n### Task 1: a\n\n**Points:** 2\n\n- [ ] **Step 1: x**\n');
  assert.equal(run(d, 'ingest', 'plan', 'docs/now.md', '--owner', 'ana', '--sprint', '1').status, 0);
  assert.equal(run(d, 'maintain', 'build').status, 0);
  const r = run(d, 'record', 'tracker', 'sync', '--preview');
  assert.doesNotMatch(r.stdout + r.stderr, /tracker\.fields\.(sprint|points).*is not set/, r.stdout + r.stderr);
});
