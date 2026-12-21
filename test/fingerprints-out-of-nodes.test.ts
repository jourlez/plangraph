// Volatile audit stamps live in runs/fingerprints/, never in ticket nodes. record fingerprints changes no node, two branches that both run
// it merge clean, check --stale answers the same before and after the stamps are rewritten, a node that still holds a stamp is a data error
// that check names, and maintain compact --dropped removes tombstones whose source is in the cache.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, made, run, tmp } from './helpers/cli-fixture.ts';
import { genPlan } from './fixtures/gen.ts';
import { readTree, writePlanDir } from './helpers/plan-dir.ts';
import { openStore, readStoreAt } from '../lib/planstore.ts';
import { compactFingerprints, readFingerprints } from '../lib/store2/fingerprints.ts';
import { storeProblems } from '../lib/store2/check.ts';
import { nodePath } from '../lib/store2/layout.ts';
import { loadRaw } from '../lib/store2/nodes.ts';
import { formatPg } from '../lib/store2/pg.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const PLAN = (a = 'alpha', b = 'beta', c = 'gamma'): string => ['# P', '', '### Task 1: a', a, '', '### Task 2: b', b, '', '### Task 3: c', c, ''].join('\n');
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;
const nodes = (dir: string, prefix = 'nodes/ticket/'): Record<string, string> => Object.fromEntries(Object.entries(readTree(dir)).filter(([k]) => k.startsWith(prefix)));
const commit = (d: string, msg: string): void => { git(d, 'add', '-A'); git(d, 'commit', '-qm', msg); };

/** A repository with tickets T-1..T-3 that each have a plan task, stamped by record fingerprints. */
async function stampedWorld(): Promise<{ d: string; dir: string }> {
  const d = tmp(); git(d, 'init', '-q'); git(d, 'checkout', '-q', '-b', 'main');
  fs.mkdirSync(path.join(d, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(d, 'docs/plan.md'), PLAN()); commit(d, 'plan');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  const dir = path.join(d, '.plangraph');
  writePlanDir(dir, genPlan({ n: 3, people: 1, seed: 2, density: 0, cap: 100 }));
  openStore({ dir, root: d, now: () => new Date('2026-11-22T00:00:00Z') }).writeKind('ref', [1, 2, 3].map((i) => ({ key: `T-${i}`, plans: [{ plan: 'docs/plan.md', task: String(i) }], files: {}, fp_files: '', jira_updated: '', audited_at: '' })));
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  assert.equal((await run(d, ['record', 'fingerprints'])).code, 0);
  commit(d, 'stamp');
  return { d, dir };
}

test('record fingerprints writes runs/fingerprints and no ticket node', async () => {
  const { d, dir } = await stampedWorld();
  const before = nodes(dir);
  assert.ok(Object.values(before).every((t) => !/^(audited_at|fp_files|fp_prods|fp_reqs|jira_updated|rules|jira_status) /m.test(t)), 'no volatile line in a ticket node');
  assert.ok(Object.values(before).every((t) => !t.includes('"fp":')), 'no plans[].fp in a ticket node');
  fs.writeFileSync(path.join(d, 'docs/plan.md'), PLAN('alpha changed')); commit(d, 'edit');
  assert.equal((await run(d, ['record', 'fingerprints'])).code, 0);
  assert.deepEqual(nodes(dir), before);
  const files = Object.keys(readTree(dir)).filter((k) => k.startsWith('runs/fingerprints/'));
  assert.equal(new Set(files.map((f) => path.basename(f))).size, 1, 'one file name per branch (one file per month: the fixture plan was written in another month than the real clock)');
  assert.match(files[0] as string, /^runs\/fingerprints\/\d{4}-\d{2}\/[0-9a-f]{8}\.jsonl$/);
  const lines = (readTree(dir)[files[0] as string] as string).split('\n').filter(Boolean);
  assert.deepEqual([...lines].sort(), lines, 'sorted by raw text');
  for (const l of lines) assert.match(l, /^\{"at":"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z"/);
  const ref = readStoreAt(dir).readKind('ref', { defaults: false }).find((r) => r.key === 'T-1') as { audited_at?: string; plans: Array<{ fp?: string }> };
  assert.ok(ref.audited_at && ref.plans[0]?.fp, 'the row still reads with its stamps');
});

test('format 6: a jira_status written on a ticket is dropped, not a node line and not a fingerprint row (the status is derived, never stored)', async () => {
  const { dir } = await stampedWorld();
  const s = readStoreAt(dir);
  s.writeKind('ticket', s.readKind('ticket', { defaults: false }).map((t) => (t.key === 'T-2' ? { ...t, jira_status: 'Done' } : t)));
  assert.ok(Object.values(nodes(dir)).every((t) => !/^jira_status /m.test(t)));
  assert.equal(s.readKind('ticket', { defaults: false }).find((t) => t.key === 'T-2')?.jira_status, undefined);
  assert.equal(readFingerprints(dir).get('ticket\0T-2')?.jira_status, undefined);
});

test('check --stale answers the same before and after record fingerprints rewrites the stamps', async () => {
  const { d } = await stampedWorld();
  const same = await run(d, ['check', '--stale']);
  assert.equal((await run(d, ['record', 'fingerprints'])).code, 0); // an unchanged plan: the same stamps again
  assert.equal(out(await run(d, ['check', '--stale'])), out(same));
  fs.writeFileSync(path.join(d, 'docs/plan.md'), PLAN('alpha 2', 'beta 2', 'gamma 2')); commit(d, 'edit all three');
  const a = await run(d, ['check', '--stale']);
  assert.match(out(a), /3 of 3 need re-audit/);
  assert.equal((await run(d, ['maintain', 'compact', '--ci'])).code, 0); // collapses the fingerprint files: same winners
  assert.equal(out(await run(d, ['check', '--stale'])), out(a));
});

test('two branches that both run record fingerprints merge without a conflict', async () => {
  const { d, dir } = await stampedWorld();
  git(d, 'checkout', '-q', '-b', 'a');
  fs.writeFileSync(path.join(d, 'docs/plan.md'), PLAN('alpha a')); commit(d, 'plan a');
  assert.equal((await run(d, ['record', 'fingerprints'])).code, 0); commit(d, 'stamp a');
  git(d, 'checkout', '-q', 'main'); git(d, 'checkout', '-q', '-b', 'b');
  fs.writeFileSync(path.join(d, 'docs/plan.md'), PLAN('alpha', 'beta b')); commit(d, 'plan b');
  assert.equal((await run(d, ['record', 'fingerprints'])).code, 0); commit(d, 'stamp b');
  git(d, 'checkout', '-q', 'a');
  assert.doesNotThrow(() => git(d, 'merge', '-q', '--no-edit', 'b'));
  assert.ok(Object.keys(readTree(dir)).filter((k) => k.startsWith('runs/fingerprints/')).length >= 3);
  const at = new Map(readStoreAt(dir).readKind('ref', { defaults: false }).map((r) => [r.key, r.audited_at]));
  assert.equal(new Set([at.get('T-1'), at.get('T-2'), at.get('T-3')]).size, 3, 'each ticket keeps the stamp of the branch that audited it');
});

test('a node that still holds a stamp is a data error that check names, and the stamp is not read', async () => {
  const { dir } = await stampedWorld();
  const row = readFingerprints(dir).get('ref\0T-1');
  assert.ok(row && row.audited_at);
  const file = nodePath(dir, 'ticket', 'T-1'), raw = loadRaw(dir, file);
  assert.ok('node' in raw);
  fs.writeFileSync(file, formatPg({ ...raw.node, audited_at: 'stray' }));
  const bad = storeProblems(dir).filter((p) => !p.warning);
  assert.ok(bad.some((p) => p.code === 'BAD_SCHEMA' && p.path.includes('nodes/ticket/') && /audited_at is a volatile stamp/.test(p.fix)), JSON.stringify(bad));
  const refs = readStoreAt(dir).readKind('ref', { defaults: false });
  assert.equal((refs.find((r) => r.key === 'T-1') as { audited_at: string }).audited_at, row.audited_at);
});

test('compactFingerprints keeps the winning row of each pair in one file and drops gone and orphan rows', async () => {
  const { d, dir } = await stampedWorld();
  fs.writeFileSync(path.join(d, 'docs/plan.md'), PLAN('alpha z')); commit(d, 'edit');
  assert.equal((await run(d, ['record', 'fingerprints'])).code, 0);
  const winners = readFingerprints(dir);
  const r = compactFingerprints(dir, new Set(['T-1', 'T-2'])); // T-3 is no longer a node
  assert.equal(r.files, 1); assert.equal(r.rows, 2); // a ref row for each of T-1 and T-2 (format 6 keeps no ticket row: the status is derived)
  const after = readFingerprints(dir);
  assert.deepEqual([...after.keys()].sort(), ['ref\0T-1', 'ref\0T-2']);
  assert.equal(after.get('ref\0T-1')?.audited_at, winners.get('ref\0T-1')?.audited_at);
  const files = Object.keys(readTree(dir)).filter((k) => k.startsWith('runs/fingerprints/'));
  assert.equal(files.length, 1, files.join(","));
});

test('maintain compact --dropped removes dropped requirements whose source is in the cache, keeps linked ones, and check stays clean', async () => {
  const { d, dir } = await stampedWorld();
  const s = readStoreAt(dir);
  s.writeKind('requirement', [
    { id: 'R-aaaaaa', status: 'dropped', source: '.plangraph/cache/reqs/a.md#a', text: 'x' },
    { id: 'R-bbbbbb', status: 'dropped', source: '.plangraph/cache/reqs/b.md#b', text: 'y' },
    { id: 'R-cccccc', status: 'dropped', source: 'docs/spec.md#c', text: 'z' },
    { id: 'R-dddddd', status: 'proposed', source: '.plangraph/cache/reqs/d.md#d', text: 'w' },
  ]);
  s.addRows('link', [{ from: 'T-1', from_type: 'ticket', rel: 'satisfies', to: 'R-bbbbbb', to_type: 'requirement' }]);
  const r = await run(d, ['maintain', 'compact', '--dropped']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /removed 1 dropped requirement whose source is under \.plangraph\/cache\/ \(kept 1 that a link still names\)/);
  assert.deepEqual(s.readKind('requirement', { defaults: false }).map((x) => x.id).sort(), ['R-bbbbbb', 'R-cccccc', 'R-dddddd']);
  assert.deepEqual(storeProblems(dir).filter((p) => !p.warning), []);
});
