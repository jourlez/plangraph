// Ticket identity: a renamed plan document or a renumbered task keeps the ticket's schedule, links, evidence and fingerprints. record rename
// rewrites every stored key in one transaction; ingest plan refuses a probable rename and takes --was / --renumber.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git, made, run, tmp } from './helpers/cli-fixture.ts';
import { readTree } from './helpers/plan-dir.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { findRenamedPlan } from '../lib/integrations/superpowers.ts';
import { rekey, RekeyError } from '../lib/store2/rekey.ts';
import { readFingerprints } from '../lib/store2/fingerprints.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const A = 'docs/plans/2026-11-20-widget.md', B = 'docs/plans/2026-11-21-widget-renamed.md';
const EA = 'sp:2026-11-20-widget', EB = 'sp:2026-11-21-widget-renamed';
const doc = (titles: string[]): string => ['# Widget Implementation Plan', '', '**Goal:** g', '', ...titles.flatMap((t, i) => [`### Task ${i + 1}: ${t}`, '', '**Files:**', `- Create: \`src/a${i + 1}.ts\``, '', '**Interfaces:**', i ? `- Consumes: Task ${i}.` : '- Consumes: nothing.', `- Produces: \`Sym${i + 1}\``, ''])].join('\n');
const T6 = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'];
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;

/** A repository with a six-task plan ingested (owner ana, sprint 2): the epic plus six tickets, six schedule rows, five edges. */
async function spWorld(): Promise<{ d: string; dir: string }> {
  const d = tmp(); git(d, 'init', '-q'); git(d, 'checkout', '-q', '-b', 'main');
  fs.mkdirSync(path.join(d, 'docs/plans'), { recursive: true });
  fs.writeFileSync(path.join(d, A), doc(T6));
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'plan');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  const r = await run(d, ['ingest', 'plan', A, '--ledger', 'none', '--owner', 'ana', '--sprint', '2']);
  assert.equal(r.code, 0, out(r));
  return { d, dir: path.join(d, '.plangraph') };
}
const keys = (dir: string): string[] => readStoreAt(dir).readKind('ticket').map((t) => String(t.key)).sort();

test('a renamed document does not double the plan: ingest refuses and names --was', async () => {
  const { d, dir } = await spWorld();
  git(d, 'mv', A, B);
  const r = await run(d, ['ingest', 'plan', B, '--ledger', 'none']);
  assert.equal(r.code, 2, out(r));
  assert.match(out(r), /6 of 6 task titles match sp:2026-11-20-widget, whose plan file is gone/);
  assert.match(out(r), /--was/);
  assert.equal(keys(dir).length, 7);
});

test('--was keeps schedule, links, refs and the old key resolves', async () => {
  const { d, dir } = await spWorld();
  git(d, 'mv', A, B);
  const r = await run(d, ['ingest', 'plan', B, '--ledger', 'none', '--was', A]);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /renamed sp:2026-11-20-widget -> sp:2026-11-21-widget-renamed: 7 tickets keep their schedule, links and evidence/);
  const s = readStoreAt(dir);
  assert.equal(keys(dir).length, 7);
  assert.ok(keys(dir).every((k) => k.startsWith(EB)));
  assert.deepEqual(s.readKind('schedule').map((x) => [String(x.key).startsWith(`${EB}/`), x.owner, x.sprint]), Array(6).fill([true, 'ana', 2]));
  assert.equal(s.readKind('edge').length, 5);
  assert.ok(s.readKind('edge').every((e) => String(e.consumer).startsWith(EB) && String(e.producer).startsWith(EB)));
  assert.ok(!JSON.stringify(s.readKind('ref')).includes(A), 'plans[].plan names the new path only');
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  const t = await run(d, ['ticket', `${EA}/3`]);
  assert.match(out(t), new RegExp(`${EB}/3`));
});

test('no file outside cache/ still names an old key after a rename, except the alias', async () => {
  const { d, dir } = await spWorld();
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  assert.equal((await run(d, ['flow', 'claim', `${EA}/1`, '--by', 'ana'])).code, 0); // an event that names the key (task 2 is blocked by task 1, so task 1 is claimed)
  const before = readTree(dir);
  assert.ok(Object.values(before).some((t) => t.includes(`"${EA}/2"`)));
  const r = await run(d, ['record', 'rename', EA, EB]);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /^renamed sp:2026-11-20-widget -> sp:2026-11-21-widget-renamed: 7 tickets, \d+ node files, 6 schedule rows, 1 events$/m);
  const tree = readTree(dir), current = (tree['schedules/CURRENT'] ?? '').trim();
  for (const [rel, text] of Object.entries(tree)) {
    if (rel.startsWith('cache/') || (rel.startsWith('schedules/v') && rel !== `schedules/${current}.jsonl`)) continue;
    for (const line of text.split('\n')) if (line.includes(`"${EA}`) && !line.includes('"sys":"alias"')) assert.fail(`${rel} still names the old key: ${line.slice(0, 120)}`);
  }
});

test('--renumber inserts a task mid-plan and the old task keeps its schedule on its new number', async () => {
  const { d, dir } = await spWorld();
  fs.writeFileSync(path.join(d, A), doc(['T1', 'T2', 'Inserted', 'T3', 'T4', 'T5', 'T6']));
  fs.writeFileSync(path.join(d, 'renumber.json'), JSON.stringify({ 3: '4', 4: '5', 5: '6', 6: '7' }));
  const r = await run(d, ['ingest', 'plan', A, '--ledger', 'none', '--renumber', 'renumber.json']);
  assert.equal(r.code, 0, out(r));
  const s = readStoreAt(dir), by = new Map(s.readKind('ticket').map((t) => [String(t.key), t]));
  assert.equal(keys(dir).length, 8);
  assert.equal(by.get(`${EA}/3`)?.summary, 'Inserted');
  assert.equal(by.get(`${EA}/4`)?.summary, 'T3');
  const sched = new Map(s.readKind('schedule').map((x) => [String(x.key), x]));
  assert.equal(sched.get(`${EA}/4`)?.owner, 'ana');
  assert.equal(sched.has(`${EA}/3`), false, 'the new task is unscheduled');
  assert.equal(sched.get(`${EA}/7`)?.sprint, 2);
});

test('--renumber applied a second time is refused: the new numbers already exist, and nothing moves', async () => {
  const { d, dir } = await spWorld();
  fs.writeFileSync(path.join(d, A), doc(['T1', 'T2', 'Inserted', 'T3', 'T4', 'T5', 'T6']));
  fs.writeFileSync(path.join(d, 'renumber.json'), JSON.stringify({ 3: '4', 4: '5', 5: '6', 6: '7' }));
  assert.equal((await run(d, ['ingest', 'plan', A, '--ledger', 'none', '--renumber', 'renumber.json'])).code, 0);
  const before = readTree(dir);
  const again = await run(d, ['ingest', 'plan', A, '--ledger', 'none', '--renumber', 'renumber.json']);
  assert.equal(again.code, 2, out(again));
  assert.match(out(again), /already exists/);
  assert.deepEqual(readTree(dir), before);
});

test('record rename refuses an existing target, an unknown source and a bad shape; --dry-run writes nothing', async () => {
  const { d, dir } = await spWorld();
  const before = readTree(dir);
  assert.equal((await run(d, ['record', 'rename', `${EA}/1`, `${EA}/2`])).code, 2);
  assert.equal((await run(d, ['record', 'rename', `${EA}/99`, `${EA}/98`])).code, 2);
  assert.equal((await run(d, ['record', 'rename', EA, `${EB}/1`])).code, 2); // a plan key renames to a plan key
  const dry = await run(d, ['record', 'rename', `${EA}/1`, `${EA}/9`, '--dry-run']);
  assert.equal(dry.code, 0, out(dry));
  assert.match(out(dry), /^would rename sp:2026-11-20-widget\/1 -> sp:2026-11-20-widget\/9: 1 ticket,/m);
  assert.deepEqual(readTree(dir), before);
});

test('renaming a producer rewrites the edges of the tickets that need it', async () => {
  const { d, dir } = await spWorld();
  assert.equal((await run(d, ['record', 'rename', `${EA}/1`, `${EA}/9`])).code, 0);
  const edges = readStoreAt(dir).readKind('edge');
  assert.ok(edges.some((e) => e.consumer === `${EA}/2` && e.producer === `${EA}/9`));
  assert.ok(!edges.some((e) => e.producer === `${EA}/1`));
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  assert.match(out(await run(d, ['ticket', `${EA}/1`])), new RegExp(`${EA}/9`)); // the alias resolves
});

test('rekey: a chain (3 to 4, 4 to 5) is one simultaneous map; a clash and a duplicate value are refused', async () => {
  const { dir } = await spWorld();
  rekey(dir, new Map([[`${EA}/3`, `${EA}/4`], [`${EA}/4`, `${EA}/5`], [`${EA}/5`, `${EA}/3`]]));
  const s = readStoreAt(dir), by = new Map(s.readKind('ticket').map((t) => [String(t.key), t.summary]));
  assert.deepEqual([by.get(`${EA}/4`), by.get(`${EA}/5`), by.get(`${EA}/3`)], ['T3', 'T4', 'T5']);
  assert.throws(() => rekey(dir, new Map([[`${EA}/1`, `${EA}/2`]])), (e: unknown) => e instanceof RekeyError && e.code === 'EXISTS');
  assert.throws(() => rekey(dir, new Map([[`${EA}/1`, 'sp:x/1'], [`${EA}/2`, 'sp:x/1']])), (e: unknown) => e instanceof RekeyError && e.code === 'DUPLICATE');
  assert.throws(() => rekey(dir, new Map([['sp:nope/1', 'sp:nope/2']])), (e: unknown) => e instanceof RekeyError && e.code === 'UNKNOWN');
});

test('findRenamedPlan: the 80 percent rule, the 3-task floor, a copy that still exists, and a stored epic', () => {
  const tickets = ['A', 'B', 'C', 'D', 'E'].map((t, i) => ({ key: `sp:old/${i + 1}`, summary: t }));
  const plan = (titles: string[], slug = 'new') => ({ slug, tasks: titles.map((title) => ({ title })) });
  assert.deepEqual(findRenamedPlan(plan(['a', 'B ', 'C', 'D', 'X']), tickets, () => true), { epic: 'sp:old', matched: 4, total: 5 }); // case and spaces ignored, 4 of 5 is 80 percent
  assert.equal(findRenamedPlan(plan(['a', 'B', 'C', 'X', 'Y']), tickets, () => true), null); // 3 of 5
  assert.equal(findRenamedPlan(plan(['A', 'B']), tickets, () => true), null); // fewer than 3 tasks
  assert.equal(findRenamedPlan(plan(['A', 'B', 'C']), tickets, () => false), null); // the old plan file still exists: a copy
  assert.equal(findRenamedPlan(plan(['A', 'B', 'C'], 'old'), tickets, () => true), null); // same slug: a re-ingest
  assert.equal(findRenamedPlan(plan(['A', 'B', 'C']), [...tickets, { key: 'sp:new', summary: 'n' }], () => true), null); // the new epic is already stored
});

test('a rename carries the fingerprint rows: no row keyed by an old key, and only the producer digests go stale', async () => {
  const { d, dir } = await spWorld();
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  assert.equal((await run(d, ['record', 'fingerprints'])).code, 0);
  assert.ok([...readFingerprints(dir).keys()].some((k) => k.includes(EA)), 'the world has stamps keyed by the plan');
  assert.equal((await run(d, ['record', 'rename', EA, EB])).code, 0);
  assert.deepEqual([...readFingerprints(dir).keys()].filter((k) => k.includes(EA)), []);
  assert.ok([...readFingerprints(dir).keys()].some((k) => k.includes(EB)));
  // The producer digests of lib/stale.ts hash the producer KEYS (`key:digest`), so a renamed producer changes the digest of every ticket that needs it:
  // those tickets read `producer_changed` until `record fingerprints` re-stamps them. The plan, files and links stamps of every ticket survive.
  const after = out(await run(d, ['check', '--stale']));
  assert.match(after, /\{"producer_changed":\d+\}/);
  assert.doesNotMatch(after, /"(plan|files|jira|links|rules|reqs|full)"/);
});
