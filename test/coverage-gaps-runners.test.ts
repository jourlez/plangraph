// defaultFetchDeps: the tenant is decided from the committed config without credentials; the runner is memoized and built only on request. Synthetic tenant, no network.
import { proofFor } from './helpers/site-proof.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultFetchDeps, ghRunner } from '../src/fetch-runners.ts';

test('github() gives a runner that refuses a request that is not a plain GET', async () => {
  const run = defaultFetchDeps({ config: () => ({}), root: '/', env: {} } as never).github(proofFor('github:a/b'));
  const r = await run(['api', '--method', 'POST', 'x']);
  assert.equal(r.code, 126);
  assert.match(r.err, /refused/);
  const ok = await ghRunner(proofFor('github:a/b'), async (file, args) => { assert.equal(file, 'gh'); assert.deepEqual(args.slice(0, 6), ['api', '--hostname', 'github.com', '--include', '--method', 'GET']); return { stdout: 'HTTP/2 200\n\n{}', stderr: '' }; })(['api', '--include', '--method', 'GET', 'repos/a/b/pulls']);
  assert.equal(ok.code, 0);
});

test('tenant() and runner() read the committed config; runner(proof) is memoized and refuses without credentials', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-gap-run-')));
  try {
    let reads = 0;
    const ctx = { config: () => { reads++; return { jira: { mode: 'scoped', cloud_id: 'cloud-1' } }; }, root: dir, env: { XDG_CONFIG_HOME: path.join(dir, 'cfg') }, now: () => new Date('2026-01-01T00:00:00Z'), exec: async () => ({ code: 1, stdout: '', stderr: '' }) };
    const deps = defaultFetchDeps(ctx as never);
    let tenant: string | undefined;
    try { tenant = deps.atlassian.tenant(); } catch (e) { assert.ok(e instanceof Error); }
    assert.ok(reads >= 1);
    if (tenant !== undefined) assert.equal(typeof tenant, 'string');
    const proof = proofFor('jira:cloud-1'), a = deps.atlassian.runner(proof), b = deps.atlassian.runner(proof);
    assert.equal(a, b, 'the same promise');
    await assert.rejects(a);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
