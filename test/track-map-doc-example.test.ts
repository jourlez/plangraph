// The id patterns the documentation shows must be accepted by the command that documents them (a safe pattern is the only kind it takes).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..');
const BRAIN = path.join(ROOT, 'bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', NODE_DISABLE_COMPILE_CACHE: '1', CLAUDE_PLUGIN_DATA: path.join(cwd, '.data') } });
function repo() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-trackdoc-'))); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  fs.writeFileSync(path.join(d, 'keys.json'), '{}');
  return d;
}

test('the example in the usage line of --track-map is accepted', () => {
  const d = repo();
  const usage = run(d, ['record', 'link', 'plan', '--track-map', 'keys.json']);
  assert.equal(usage.status, 2);
  const example = /for example (\S+)\)/.exec(usage.stderr)?.[1];
  assert.ok(example, usage.stderr);
  const r = run(d, ['record', 'link', 'plan', '--track-map', 'keys.json', '--id-pattern', example]);
  assert.equal(r.status, 0, `${example}: ${r.stderr}`);
});

test('the example in the README is accepted', () => {
  const d = repo();
  const m = /--id-pattern '([^']+)'/.exec(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'));
  assert.ok(m);
  const r = run(d, ['record', 'link', 'plan', '--track-map', 'keys.json', '--id-pattern', m[1] as string]);
  assert.equal(r.status, 0, `${m[1]}: ${r.stderr}`);
});

test('a refused pattern says what to write instead', () => {
  const d = repo();
  const r = run(d, ['record', 'link', 'plan', '--track-map', 'keys.json', '--id-pattern', '^T:(.+)#(\\d+)$']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /\[\^#\]\+/);
});
