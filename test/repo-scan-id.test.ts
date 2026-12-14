// `plangraph ingest repos --id NAME`: a clone in a differently named directory keeps the repository id its row already has. Same harness as repo-scan-command.test.ts.
// (original header) `plangraph ingest repos [--check]` end to end on throwaway git repositories: rows written, only git spawned, determinism across paths,
// --check drift, rename keeps hand-written fields, branch merge order. Not covered: GitHub linking and `touches` (0.5.0).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { readPlanFile } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
let BASE = '', n = 0, PATHVAR = process.env.PATH as string;
const env = () => ({ PATH: PATHVAR, HOME: path.join(BASE, 'home'), CLAUDE_PLUGIN_DATA: path.join(BASE, 'data'), LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_DIR: '', SOURCE_DATE_EPOCH: '1795305600', ...GIT });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', timeout: 60000 });
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: env(), stdio: 'ignore' });
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
/** A plan repository (initialised) holding the .plangraph directory. */
const plan = (): string => { const d = path.join(BASE, `plan-${n++}`); fs.mkdirSync(d); git(d, 'init', '-q'); assert.equal(run(d, ['setup', 'init']).status, 0); return d; };
/** A committed repository `name` under a fresh parent directory. */
const repo = (name: string, files: Record<string, string>, parent = path.join(BASE, `p-${n++}`)): string => {
  const d = path.join(parent, name); fs.mkdirSync(d, { recursive: true }); git(d, 'init', '-q');
  for (const [k, v] of Object.entries(files)) put(d, k, v);
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'c'); return d;
};
const rows = (p: string) => readPlanFile(path.join(p, '.plangraph'), 'repos.jsonl');
const PKG = '{"name":"web","scripts":{"build":"tsc","test":"node --test"},"dependencies":{"react":"1"}}';

before(() => { BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-reposcan-'))); for (const d of ['home', 'data']) fs.mkdirSync(path.join(BASE, d)); });
after(() => { if (BASE) fs.rmSync(BASE, { recursive: true, force: true }); });


const ids = (p: string) => rows(p).trim().split('\n').map((l) => JSON.parse(l).id as string).sort();

test('--id names the repository, so a renamed clone updates its row instead of adding a second one', () => {
  const p = plan(), a = repo('web', { 'package.json': PKG }), b = repo('web-2', { 'package.json': PKG });
  assert.equal(run(p, ['ingest', 'repos', a]).status, 0);
  assert.deepEqual(ids(p), ['repo:web']);
  const s = run(p, ['ingest', 'repos', b, '--id', 'web']);
  assert.equal(s.status, 0, s.stderr);
  assert.deepEqual(ids(p), ['repo:web']);
  assert.match(s.stdout, /repo:web/);
});

test('without --id the directory name is the id (a renamed clone is a new repository)', () => {
  const p = plan(), a = repo('web', { 'package.json': PKG }), b = repo('web-2', { 'package.json': PKG });
  run(p, ['ingest', 'repos', a]); run(p, ['ingest', 'repos', b]);
  assert.deepEqual(ids(p), ['repo:web', 'repo:web-2']);
});

test('--id with --all is refused (one name cannot name several repositories) and an empty or unusable name is refused', () => {
  const p = plan(), parent = path.join(BASE, `p-${n++}`); repo('a', { 'package.json': PKG }, parent); repo('b', { 'package.json': PKG }, parent);
  const r = run(p, ['ingest', 'repos', parent, '--all', '--id', 'x']);
  assert.equal(r.status, 2); assert.match(r.stderr, /--id names one repository/);
  const e = run(p, ['ingest', 'repos', path.join(parent, 'a'), '--id', '!!!']);
  assert.equal(e.status, 2); assert.match(e.stderr, /--id gives no usable repository id/);
  assert.equal(rows(p).trim(), '');
});
