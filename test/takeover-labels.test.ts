// `setup takeover` and `requirements.coverage_labels` (2.4.0): a zero-config takeover of plans that write the plain label forms (`Spec CA1,
// CA2.`, `Spec: CA4`) writes the default list once, so the trace step reads them; a list the owner set is never changed (a one-line
// suggestion instead); fewer than 3 plain lines (a prose line such as `Spec CA1 wording is ambiguous`) write nothing; an invalid config.json
// is never written; a second run writes nothing. On the four project styles of test/helpers/styles.ts, through the real command line.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run } from './helpers/cli-fixture.ts';
import { styleProject } from './helpers/styles.ts';
import type { Style } from './helpers/styles.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const lines = (r: { out: string[] }): string[] => r.out.flatMap((l) => l.split('\n'));
const cfgFile = (root: string): string => path.join(root, '.plangraph', 'config.json');
const cfgOf = (root: string): { requirements?: { coverage_labels?: string[]; id_pattern?: string } } => JSON.parse(fs.readFileSync(cfgFile(root), 'utf8'));
/** A project of one style with `.plangraph/config.json` written before the takeover (the takeover's `setup init` keeps it). */
function project(style: Style, config?: object | string): ReturnType<typeof styleProject> {
  const p = styleProject(style);
  const c = config ?? (Object.keys(p.config).length ? p.config : undefined);
  if (c !== undefined) { fs.mkdirSync(path.join(p.root, '.plangraph')); fs.writeFileSync(cfgFile(p.root), typeof c === 'string' ? c : `${JSON.stringify(c, null, 2)}\n`); }
  return p;
}
const takeover = async (root: string, extra: string[] = []): Promise<string[]> => { const r = await run(root, ['setup', 'takeover', '--no-fetch', ...extra]); assert.equal(r.code, 0, [...r.out, ...r.err].join('\n')); return lines(r); };

test('style a (plain `Spec` lines, no config): the default list is written once and the trace reads the plain lines', async () => {
  const p = project('a');
  const out = await takeover(p.root);
  assert.ok(out.includes('coverage_labels: wrote [Spec] (plain lines Spec 4 in 2 plan(s)); plain forms are now read ONLY for: Spec'), out.join('\n'));
  assert.deepEqual(cfgOf(p.root).requirements?.coverage_labels, ['Spec'], 'only the word the plans use: the list replaces the defaults');
  assert.ok(out.some((l) => /^trace: ok \(traced 5 link\(s\), 0 unresolved, 0 ambiguous; covered 4 of 4 requirement\(s\)\)$/.test(l)), out.join('\n'));
  // the prose line `Spec CA1 wording is ambiguous; ask the owner.` of task 3 is neither counted nor read: task 3 satisfies CA4 only
  const env = JSON.parse((await run(p.root, ['flow', 'status', '--json'])).out.join('\n')) as { data: { requirements: { tasks: { key: string }[] }[] } };
  assert.equal(env.data.requirements.filter((r) => r.tasks.some((t) => t.key === 'sp:2026-10-01-pagos/3')).length, 1, 'task 3 links CA4 only');
  const before = fs.readFileSync(cfgFile(p.root), 'utf8');
  const again = await takeover(p.root, ['--from', 'plans']);
  assert.ok(!again.some((l) => l.startsWith('coverage_labels:')), again.join('\n'));
  assert.equal(fs.readFileSync(cfgFile(p.root), 'utf8'), before, 'a second run writes nothing');
});

for (const style of ['b', 'c', 'd'] as const) {
  test(`style ${style} (no plain label lines): nothing is written or printed about coverage labels`, async () => {
    const p = project(style);
    const before = fs.existsSync(cfgFile(p.root)) ? cfgOf(p.root).requirements : undefined;
    const out = await takeover(p.root);
    assert.ok(!out.some((l) => l.startsWith('coverage_labels:')), out.join('\n'));
    assert.deepEqual(cfgOf(p.root).requirements, before);
  });
}

test('a list the owner set is never changed: a missing word is suggested in one line', async () => {
  const p = project('a', { requirements: { coverage_labels: ['Covers'] } });
  const out = await takeover(p.root);
  assert.ok(out.includes('coverage_labels: suggest [Spec] (plain lines Spec 4 in 2 plan(s)): add it to requirements.coverage_labels in config.json (a list you set is never changed)'), out.join('\n'));
  assert.deepEqual(cfgOf(p.root).requirements?.coverage_labels, ['Covers']);
  const empty = project('a', { requirements: { coverage_labels: [] } });
  const o2 = await takeover(empty.root);
  assert.ok(o2.some((l) => l.startsWith('coverage_labels: suggest [Spec] ')), o2.join('\n'));
  assert.deepEqual(cfgOf(empty.root).requirements?.coverage_labels, []);
});

test('the other requirements keys are kept when the list is written', async () => {
  const p = project('a', { requirements: { id_pattern: '(?:CA|AC)-?\\d+' }, docs: { commit: false } });
  const out = await takeover(p.root);
  assert.ok(out.some((l) => l.startsWith('coverage_labels: wrote [Spec] ')), out.join('\n'));
  const c = cfgOf(p.root) as { requirements?: Record<string, unknown>; docs?: unknown };
  assert.deepEqual(c.requirements, { id_pattern: '(?:CA|AC)-?\\d+', coverage_labels: ['Spec'] });
  assert.deepEqual(c.docs, { commit: false });
});

/** Style b (bold `**Covers:**` lines, `AC-n` criteria) with the plan's task lines rewritten. */
async function styleB(edit: (plan: string) => string, config?: object): Promise<{ p: ReturnType<typeof project>; out: string[] }> {
  const p = project('b', config);
  const plan = path.join(p.root, p.plans[0] as string);
  fs.writeFileSync(plan, edit(fs.readFileSync(plan, 'utf8')));
  return { p, out: await takeover(p.root) };
}
const say = (out: string[]): string | undefined => out.find((l) => l.startsWith('coverage_labels:'));

test('a prose line that starts with a label word is not a plain label line: nothing counted, printed or written', async () => {
  const { p, out } = await styleB((t) => t.replace('- [ ] **Step 1: Write rows**', 'Covers AC-1 wording is ambiguous; ask the owner.\n\nCovers AC-1, AC-2 are covered by task 3.\n\nSpec AC-3 wording too.\n\n- [ ] **Step 1: Write rows**'));
  assert.equal(say(out), undefined, out.join('\n'));
  assert.equal(cfgOf(p.root).requirements, undefined);
});

test('numbers, story tokens, browser names and indented code are not label lines (only a stored criterion counts)', async () => {
  const { p, out } = await styleB((t) => t.replace('- [ ] **Step 1: Write rows**', 'Serves 2.5 million requests a day.\n\nServes H1 and H2 headings.\n\nServes IE11 users.\n\n    Spec: AC-1\n    Spec: AC-2\n    Spec: AC-3\n\n- [ ] **Step 1: Write rows**'));
  assert.equal(say(out), undefined, out.join('\n'));
  assert.equal(cfgOf(p.root).requirements, undefined);
});

test('ids that are not stored criteria are not counted, though they have the shape of one', async () => {
  const { out } = await styleB((t) => t.replace('- [ ] **Step 1: Write rows**', 'Serves AC-7.\n\nServes: AC-8\n\nServes AC-9, AC-10.\n\n- [ ] **Step 1: Write rows**'));
  assert.equal(say(out), undefined, out.join('\n'));
});

test('a project without criteria counts nothing, whatever its plans say', async () => {
  const p = project('d');
  const plan = path.join(p.root, p.plans[0] as string);
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('Covers the old layout.', 'Covers CA1.\n\nCovers CA2.\n\nCovers: CA3'));
  assert.equal(say(await takeover(p.root)), undefined);
  assert.equal(cfgOf(p.root).requirements, undefined);
});

test('two plain lines of a word are under the threshold: reported per word, never written', async () => {
  const { p, out } = await styleB((t) => t.replace('- [ ] **Step 1: Write rows**', 'Serves AC-1.\n\nServes: AC-2\n\nSpec AC-3.\n\n- [ ] **Step 1: Write rows**'));
  assert.equal(say(out), 'coverage_labels: not written (plain lines Serves 2 in 1 plan(s), Spec 1 in 1 plan(s): under the 3 needed per word; check they are coverage, then add the list yourself)', out.join('\n'));
  assert.equal(cfgOf(p.root).requirements, undefined);
});

test('a Covers-only project: the list is [Covers], so prose Spec and Serves lines stay prose (repro: covered 2 of 3, not 3 of 3)', async () => {
  const { p, out } = await styleB((t) => t.replace('**Covers:** AC-1, AC-3', 'Covers: AC-1\n\nSpec AC-3 wording is ambiguous; ask the owner.\n\nServes AC-3 in a future sprint; nothing to do now.').replace('**Covers:** AC-2', 'Covers AC-2.\n\nCovers: AC-1'));
  assert.equal(say(out), 'coverage_labels: wrote [Covers] (plain lines Covers 3 in 1 plan(s)); plain forms are now read ONLY for: Covers', out.join('\n'));
  assert.deepEqual(cfgOf(p.root).requirements?.coverage_labels, ['Covers']);
  assert.ok(out.some((l) => /^trace: ok \(traced 3 link\(s\), 0 unresolved, 0 ambiguous; covered 2 of 3 requirement\(s\)\)$/.test(l)), out.join('\n'));
});

test('a default word whose bold form the plans use stays in the list, so its bold lines keep working', async () => {
  const { out } = await styleB((t) => t.replace('**Covers:** AC-2', 'Spec AC-2.\n\nSpec: AC-2\n\nSpec AC-2 (again).'));
  assert.equal(say(out), 'coverage_labels: wrote [Covers, Spec] (plain lines Spec 3 in 1 plan(s); Covers for its 1 bold line(s)); plain forms are now read ONLY for: Covers, Spec', out.join('\n'));
  assert.ok(out.some((l) => /^trace: ok \(traced 3 link\(s\), 0 unresolved, 0 ambiguous; covered 3 of 3 requirement\(s\)\)$/.test(l)), out.join('\n'));
});

test('story tokens and section numbers may come before the first criterion id (`Serves H2, AC-1.`)', async () => {
  const { out } = await styleB((t) => t.replace('- [ ] **Step 1: Write rows**', 'Serves H2, AC-1. Rows first.\n\nServes 6.12, AC-2: the range\n\nServes H3, H4, AC-3.\n\n- [ ] **Step 1: Write rows**'));
  assert.equal(say(out), 'coverage_labels: wrote [Covers, Serves] (plain lines Serves 3 in 1 plan(s); Covers for its 2 bold line(s)); plain forms are now read ONLY for: Covers, Serves', out.join('\n'));
});

test('a longer word is not the label word, and a line a configured label already reads is not counted again', async () => {
  const { out } = await styleB((t) => t.replace('- [ ] **Step 1: Write rows**', 'Specs AC-1.\n\nSpecs: AC-2\n\nCovered AC-3.\n\nCoversAC-1.\n\nCoversAC-2.\n\nCoversAC-3: x\n\n- [ ] **Step 1: Write rows**'));
  assert.equal(say(out), undefined, out.join('\n'));
  const q = await styleB((t) => t.replace('- [ ] **Step 1: Write rows**', 'Spec AC-1: AC-2\n\nSpec AC-1: AC-3\n\nSpec AC-1: AC-2\n\n- [ ] **Step 1: Write rows**'), { requirements: { coverage_labels: ['Covers', 'Spec AC-1'] } });
  assert.equal(say(q.out), undefined, 'the owner label `Spec AC-1` reads these lines; they are not plain Spec lines');
});

test('a requirements value that is not an object is reported as it is, and nothing is written', async () => {
  const p = project('a', { requirements: 'see the wiki' });
  const out = await takeover(p.root);
  assert.ok(out.includes('coverage_labels: suggest [Spec] (plain lines Spec 4 in 2 plan(s)): requirements in config.json is a string, not an object, so nothing was written'), out.join('\n'));
  assert.equal((cfgOf(p.root) as { requirements?: unknown }).requirements, 'see the wiki');
});

test('an invalid config.json is never written', async () => {
  const p = project('a');
  await takeover(p.root);
  const bad = '{ "requirements": ';
  fs.writeFileSync(cfgFile(p.root), bad);
  const r = await run(p.root, ['setup', 'takeover', '--no-fetch', '--from', 'plans']);
  assert.ok(lines(r).includes('coverage_labels: not checked (config.json: BAD_JSON)'), [...r.out, ...r.err].join('\n'));
  assert.equal(fs.readFileSync(cfgFile(p.root), 'utf8'), bad);
});
