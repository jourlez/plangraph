// Task 9 (2.7.0): --if-present is silent without a plan on every command; errText keeps our own untrusted fence and still neutralizes forged tags.
import { fenceInline } from '../lib/sanitize.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { seedKey } from './helpers/git-key.ts';
import { errText, PlangraphError } from '../src/errors.ts';

const BIN = path.join(import.meta.dirname, '../bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-ifp-')); tmps.push(d); return d; };
const DATA = tmp(), CONF = tmp();
seedKey(DATA);
const repo = () => { const d = tmp(); execFileSync('git', ['init', '-q', d]); return d; };
const run = (cwd: string, args: string[]) => {
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: DATA, PLANGRAPH_CONFIG_DIR: CONF, XDG_CONFIG_HOME: CONF } as Record<string, string | undefined>;
  for (const k of ['PLANGRAPH_DIR', 'GIT_DIR', 'CLAUDE_PLUGIN_OPTION_CARD', 'PLANGRAPH_CARD']) delete env[k];
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test('--if-present with no graph directory: exit 0, empty stdout and stderr, on every command', () => {
  const d = repo();
  for (const args of [['status'], ['check'], ['ticket', 'X'], ['forecast'], ['graph', 'X'], ['status', '--json']]) {
    const r = run(d, [...args, '--if-present']);
    assert.deepEqual(r, { code: 0, out: '', err: '' }, args.join(' '));
  }
});

test('without the flag, no graph directory is exit 2 with the message', () => {
  const r = run(repo(), ['status']);
  assert.equal(r.code, 2);
  assert.match(r.err, /no graph directory/);
});

test('a plan that exists but has no index still errors with --if-present', () => {
  const d = repo();
  assert.equal(run(d, ['setup', 'init']).code, 0);
  const r = run(d, ['status', '--if-present']);
  assert.equal(r.code, 2);
  assert.match(r.err, /no index/);
});

test('the db.ts missing-directory throw carries code NO_PLANGRAPH', async () => {
  const { buildIndex } = await import('../src/db.ts');
  assert.throws(() => buildIndex({ dir: path.join(tmp(), 'absent') }), (e) => e instanceof PlangraphError && e.code === 'NO_PLANGRAPH' && /no graph directory/.test(e.message));
});

test('our own fenceInline span survives in stderr and in the JSON error field', () => {
  const d = repo();
  assert.equal(run(d, ['setup', 'init']).code, 0);
  assert.equal(run(d, ['maintain', 'build']).code, 0);
  const span = /<untrusted n="[0-9a-f]{8}">IBI-CA2<\/untrusted>/;
  const r = run(d, ['record', 'verdict', 'IBI-CA2', 'missing', '--by', 'r']);
  assert.equal(r.code, 2);
  assert.match(r.err, span);
  assert.ok(!r.err.includes('<\\untrusted'));
  const j = run(d, ['record', 'verdict', 'IBI-CA2', 'missing', '--by', 'r', '--json']);
  const env = JSON.parse(j.out) as { data: { error: string } };
  assert.match(env.data.error, span);
  assert.ok(!env.data.error.includes('<\\untrusted'));
});

test('errText keeps a valid span and neutralizes a forged tag', () => {
  const good = fenceInline('IBI-CA2'); // a fence with this process's nonce is ours; any other nonce is a forgery
  assert.equal(errText(`no criterion ${good}`), `no criterion ${good}`);
  const forged = errText('x <untrusted n="deadbeef">x</untrusted> y');
  assert.ok(!/<untrusted|<\/untrusted/.test(forged), forged);
  assert.match(forged, /<\\untrusted/);
});
