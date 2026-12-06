// 2.7.1: a finished `setup takeover` says so and refreshes the identity questions, `--redo` runs again; the label setting is printed by
// `ingest trace` and `check` with a hint when many criteria are named in plans but not linked; `check --stale` says ID_SCHEME_CHANGED;
// takeover prunes the older ref-less requirement nodes of a re-ingested document and no total counts a dropped node.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run, tmp, git, made } from './helpers/cli-fixture.ts';
import { styleProject } from './helpers/styles.ts';
import { readNodeKind, updateNodes } from '../lib/ingest/write.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const text = (r: { out: string[] }): string => r.out.join('\n');
const ctxOf = (d: string) => ({ root: d, dir: path.join(d, '.plangraph'), env: {}, now: () => new Date('2026-11-29T00:00:00Z') }) as never;
/** Ref-less requirement nodes of the older scheme, sourced from the cache copy of a document (what a 2.3 takeover stored). */
const seedOld = (d: string, stem: string, n: number): string[] => {
  const ids = Array.from({ length: n }, (_, i) => `R-${String(i + 1).padStart(6, '0')}`.replace('R-0', 'R-a'));
  updateNodes(ctxOf(d), (t) => { for (const [i, id] of ids.entries()) t.write('requirement', { id, type: 'requirement', status: 'proposed', text: `old ${i}`, source: `.plangraph/cache/reqs/${stem}.md#L${i}` } as never); });
  return ids;
};

test('item 1: a finished takeover prints the all-done line first, refreshes the identity questions, and --redo runs every step', async () => {
  const p = styleProject('a'), d = p.root;
  fs.writeFileSync(path.join(d, 'f.txt'), 'x'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'more');
  const first = await run(d, ['setup', 'takeover', '--no-fetch']);
  assert.equal(first.code, 0, text(first) + first.err.join('\n'));
  assert.ok(!text(first).startsWith('takeover: all steps done'));
  const q1 = text(first).split('\n').filter((l) => l.startsWith('identity:'));
  assert.ok(q1.length > 0, `the git author is an identity question\n${text(first)}`);
  // the owner records the person the question asked for
  const who = /^identity:person:([a-z]+): add person \S+ \(([^,)]+).*? with (git:[0-9a-f]+)/.exec(q1[0] as string);
  assert.ok(who, q1[0]);
  const rec = await run(d, ['record', 'link', 'person', who[3] as string, who[1] as string, '--name', who[2] as string]);
  assert.equal(rec.code, 0, text(rec) + rec.err.join('\n'));
  const again = await run(d, ['setup', 'takeover', '--no-fetch']);
  assert.equal(again.code, 0, text(again) + again.err.join('\n'));
  assert.match(text(again).split('\n')[0] as string, /^takeover: all steps done at \d{4}-\d\d-\d\dT[\d:]+Z; use --from STEP or --redo to run again$/);
  assert.ok(!text(again).includes(`identity:person:${who[1]}:`), `the recorded person is no longer asked about\n${text(again)}`);
  const redo = await run(d, ['setup', 'takeover', '--no-fetch', '--redo']);
  assert.equal(redo.code, 0, text(redo) + redo.err.join('\n'));
  assert.ok(!text(redo).includes('all steps done'));
  assert.equal(redo.err.filter((l) => /^step \d+ of 18: /.test(l)).length, 17, 'every step but the report runs');
  assert.equal((await run(d, ['setup', 'takeover', '--no-fetch', '--redo', '--from', 'docs'])).code, 2, '--redo with --from is a usage error');
});

test('item 3: takeover prunes the older ref-less nodes of a re-ingested document, states the count, and counts no dropped node', async () => {
  const p = styleProject('a'), d = p.root;
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  const ids = seedOld(d, 'pagos-recurrentes', 3);
  const out = text(await run(d, ['setup', 'takeover', '--no-fetch']));
  assert.match(out, /^docs: ok \(pruned 3 old-scheme requirement node\(s\)\)$/m);
  assert.match(out, /covered 4 of 4 requirement\(s\)/);
  assert.doesNotMatch(out, /requirements without tasks/);
  for (const n of readNodeKind(ctxOf(d), 'requirement').filter((x) => ids.includes(x.id))) assert.equal(n.status, 'dropped');
  const map = text(await run(d, ['status']));
  assert.match(map, /^requirements: 4 \(proposed 4\)[^\n]*; dropped 3$/m, map);
  assert.equal(text(await run(d, ['ingest', 'trace'])).split('\n')[0], 'traced 5 link(s), 0 unresolved, 0 ambiguous; covered 4 of 4 requirement(s)');
});

test('item 3: without prune the older nodes stay live and are counted; a dropped node is in no total', async () => {
  const p = styleProject('a'), d = p.root;
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  assert.equal((await run(d, ['ingest', 'requirements', 'docs/specs/pagos-recurrentes.md'])).code, 0);
  seedOld(d, 'pagos-recurrentes', 2); // the doubled state an older build left
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  assert.match(text(await run(d, ['status'])), /^requirements: 6 \(proposed 6\)/m);
  assert.equal((await run(d, ['ingest', 'requirements', 'docs/specs/pagos-recurrentes.md', '--prune'])).code, 0);
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  const s = text(await run(d, ['status']));
  assert.match(s, /^requirements: 4 \(proposed 4\)[^\n]*; dropped 2$/m, s);
});

test('item 2: check --stale prints one ID_SCHEME_CHANGED line for the older nodes beside criteria of the same document', async () => {
  const p = styleProject('a'), d = p.root;
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  assert.equal((await run(d, ['check', '--stale'])).code, 0);
  assert.equal((await run(d, ['ingest', 'requirements', 'docs/specs/pagos-recurrentes.md'])).code, 0);
  seedOld(d, 'pagos-recurrentes', 2); // an older build's nodes, found beside the criteria this build stored
  const r = await run(d, ['check', '--stale']);
  assert.equal(text(r).split('\n').filter((l) => l.startsWith('ID_SCHEME_CHANGED')).length, 1, text(r));
  assert.match(text(r), /^ID_SCHEME_CHANGED: 2 older requirement node\(s\) \(ids R-<6hex>, no refs\) beside criteria of the same documents: run ingest requirements DOC --prune, then ingest trace$/m);
  assert.equal((await run(d, ['ingest', 'requirements', 'docs/specs/pagos-recurrentes.md', '--prune'])).code, 0);
  assert.doesNotMatch(text(await run(d, ['check', '--stale'])), /ID_SCHEME_CHANGED/);
});

/** 30 criteria, 25 of them named on plain `Spec` lines of one plan task (the default labels read only the bold forms). */
function manyOrphans(): string {
  const d = tmp();
  git(d, 'init', '-q'); git(d, 'checkout', '-q', '-b', 'main');
  fs.mkdirSync(path.join(d, 'docs/specs'), { recursive: true }); fs.mkdirSync(path.join(d, 'docs/superpowers/plans'), { recursive: true });
  const crit = Array.from({ length: 30 }, (_, i) => `- CA${i + 1}: Criterion number ${i + 1} holds.`).join('\n');
  fs.writeFileSync(path.join(d, 'docs/specs/big.md'), `# Big\n\n## Acceptance criteria\n\n${crit}\n`);
  const lines = Array.from({ length: 25 }, (_, i) => `Spec CA${i + 1}. Part ${i + 1}.`).join('\n\n');
  fs.writeFileSync(path.join(d, 'docs/superpowers/plans/2026-10-01-big.md'), `# Big Plan\n\n**Goal:** big.\n\n**Spec:** docs/specs/big.md\n\n---\n\n### Task 1: All\n\n${lines}\n\n- [ ] **Step 1: Do**\n`);
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'docs');
  return d;
}
test('item 2: trace and check print the label setting; many named-but-unlinked criteria add a hint naming requirements.coverage_labels', async () => {
  const d = manyOrphans();
  for (const a of [['setup', 'init'], ['ingest', 'requirements', 'docs/specs/big.md'], ['ingest', 'plan', 'docs/superpowers/plans/2026-10-01-big.md']]) assert.equal((await run(d, a)).code, 0, a.join(' '));
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  const t = text(await run(d, ['ingest', 'trace']));
  assert.match(t, /^coverage labels: default \(bold form only: Spec coverage, Covers, Serves, Spec\)$/m);
  assert.match(t, /^hint: 25 of 30 criteria are named in plan text but not linked: .*requirements\.coverage_labels/m, t);
  assert.match(text(await run(d, ['check'])), /^coverage labels: default \(bold form only/m);
  assert.match(text(await run(d, ['check'])), /^hint: 30 of 30 criteria have no task: .*requirements\.coverage_labels/m);
  // the owner sets the list: it is printed as set, the criteria are linked, no hint
  const cfg = path.join(d, '.plangraph', 'config.json'), c = JSON.parse(fs.readFileSync(cfg, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(cfg, JSON.stringify({ ...c, requirements: { coverage_labels: ['Spec'] } }));
  const t2 = text(await run(d, ['ingest', 'trace']));
  assert.match(t2, /^coverage labels: Spec$/m);
  assert.doesNotMatch(t2, /^hint:/m);
  assert.equal((await run(d, ['maintain', 'build'])).code, 0); // the config change made the index stale: check refuses it like status
  assert.match(text(await run(d, ['check'])), /^coverage labels: Spec$/m);
});

test('item 2: a few orphans (under 20, or 10% or less) print the setting and no hint', async () => {
  const p = styleProject('b'), d = p.root;
  for (const a of [['setup', 'init'], ['ingest', 'requirements', ...p.specs], ['ingest', 'plan', ...p.plans]]) assert.equal((await run(d, a)).code, 0, a.join(' '));
  const t = text(await run(d, ['ingest', 'trace']));
  assert.match(t, /^coverage labels: default/m);
  assert.doesNotMatch(t, /^hint:/m);
});
