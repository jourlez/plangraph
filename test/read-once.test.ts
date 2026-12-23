// One parse per node file per process: every read command opens each `.pg` file at most once, exists() stops at the first row,
// a write is seen by the next read, plan texts are normalised once, and repoKey asks git once.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { countPgOpens, planWorld, opensDuring, cleanupWorlds } from './helpers/open-count.ts';
import { makeRepo } from './helpers/gitrepo.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { rawCache } from '../lib/store2/nodes.ts';
import { computeStale, gitDeps } from '../lib/stale.ts';
import { makeGit } from '../lib/gitsafe.ts';
import { repoKey } from '../src/jira-tenant.ts';
import { NO_SHIMS } from './helpers/posix-mode.ts';

after(cleanupWorlds);

test('status, ticket, check and docs list open every node file at most once', () => {
  const w = planWorld(300);
  for (const argv of [['status'], ['ticket', 'T-7'], ['check'], ['docs', 'list']]) {
    const r = countPgOpens(w.root, argv);
    assert.ok(r.code === 0 || r.code === 1, `${argv.join(' ')}: exit ${r.code}\n${r.stderr}`);
    if (argv[0] === 'check') assert.ok(r.files >= 300, `${argv.join(' ')}: read ${r.files} node files`); // check validates the text itself: it reads every file
    else if (argv[0] === 'ticket') assert.equal(r.files, 0, `${r.files} node files read; ticket answers from the index`); // status may scan for damaged node files
    assert.ok(r.max <= 1, `${argv.join(' ')}: one node file was opened ${r.max} times (${r.opens} opens for ${r.files} files)`);
  }
});

test('status --sprint 1 answers from the index and opens no node file', () => {
  const w = planWorld(300);
  const r = countPgOpens(w.root, ['status', '--sprint', '1']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.opens, 0);
});

test('exists(kind) stops at the first node that holds a row, and a kind with no file opens none', () => {
  const w = planWorld(300);
  const store = readStoreAt(w.dir);
  rawCache.clear();
  assert.ok(opensDuring(() => assert.equal(store.exists('ticket'), true)) <= 1);
  rawCache.clear();
  assert.equal(opensDuring(() => assert.equal(store.exists('sprint'), false)), 0);
});

test('a write is visible to the next read in the same process', () => {
  const w = planWorld(20);
  const store = readStoreAt(w.dir);
  const sp = (): unknown => store.readKind('ticket', { defaults: false }).find((r) => r.key === 'T-1')?.sp;
  const before = sp();
  store.addRows('ticket', [{ ...(store.readKind('ticket', { defaults: false }).find((r) => r.key === 'T-1') as Record<string, unknown>), sp: 13 }]);
  assert.notEqual(before, 13);
  assert.equal(sp(), 13);
});

test('readValidatedKinds gives the rows readValidated gives, in the order asked', () => {
  const w = planWorld(30);
  const store = readStoreAt(w.dir);
  const [refs, tickets, edges] = store.readValidatedKinds(['ref', 'ticket', 'edge']);
  assert.deepEqual(tickets, store.readValidated('ticket'));
  assert.deepEqual(edges, store.readValidated('edge'));
  assert.deepEqual(refs, store.readValidated('ref'));
});

test('a plan text is read and normalised once per ref and path; the answer equals the unmemoised one', () => {
  const repo = makeRepo();
  repo.commit({ files: { 'plan.md': '# P\r\n\r\n### Task 1: a  \r\nalpha\r\n\r\n### Task 2: b\r\nbeta\r\n\r\n### Task 3: c\r\ngamma\r\n' } });
  const calls: string[] = [], real = makeGit(repo.dir);
  const deps = gitDeps(repo.dir, 'HEAD', { git: (...a: string[]) => { calls.push(a[0] as string); return real(...a); } });
  const refs = [1, 2, 3].map((i) => ({ key: `T-${i}`, plans: [{ plan: 'plan.md', task: String(i), fp: 'x' }], files: {}, fp_files: '' }));
  const withMemo = computeStale({ refs }, refs, deps, { ref: 'HEAD' });
  const plain = computeStale({ refs }, refs, { readPlanText: (r, p) => deps.readPlanText(r, p), listFiles: (r, p) => deps.listFiles(r, p) }, { ref: 'HEAD' });
  assert.deepEqual(withMemo, plain);
  assert.equal(calls.filter((c) => c === 'show').length, 1);
  assert.equal(typeof deps.normalizedPlanText, 'function');
  repo.cleanup();
});

test('repoKey runs git rev-parse --git-common-dir once per root', { skip: NO_SHIMS }, () => {
  // counted through a git shim first on PATH (the child's environment is an allowlist, so GIT_TRACE does not reach it)
  const repo = makeRepo(), tmpd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-trace-')), trace = path.join(tmpd, 'trace.txt'), shim = path.join(tmpd, 'git');
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(shim, `#!/bin/sh\necho "$@" >> '${trace}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const prev = process.env.PATH;
  process.env.PATH = `${tmpd}${path.delimiter}${prev}`;
  try { assert.ok(repoKey(repo.dir)); repoKey(repo.dir); repoKey(repo.dir); } finally { process.env.PATH = prev; }
  const n = fs.readFileSync(trace, 'utf8').split('\n').filter((l) => l.includes('--git-common-dir')).length;
  assert.equal(n, 1);
  repo.cleanup(); fs.rmSync(tmpd, { recursive: true, force: true });
});
