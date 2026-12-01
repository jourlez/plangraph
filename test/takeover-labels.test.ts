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
  assert.ok(out.includes('coverage_labels: wrote [Spec] (5 plain lines in 2 plans), with Covers, Serves kept from the defaults'), out.join('\n'));
  assert.deepEqual(cfgOf(p.root).requirements?.coverage_labels, ['Covers', 'Serves', 'Spec']);
  assert.ok(out.some((l) => /^trace: ok \(traced 6 link\(s\), 0 unresolved, 0 ambiguous; covered 4 of 4 requirement\(s\)\)$/.test(l)), out.join('\n'));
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
  assert.ok(out.includes('coverage_labels: suggest [Spec] (5 plain lines in 2 plans): add it to requirements.coverage_labels in config.json (a list you set is never changed)'), out.join('\n'));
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
  assert.deepEqual(c.requirements, { id_pattern: '(?:CA|AC)-?\\d+', coverage_labels: ['Covers', 'Serves', 'Spec'] });
  assert.deepEqual(c.docs, { commit: false });
});

test('one prose line that starts with a label word is below the threshold: reported, never written', async () => {
  const p = project('d');
  const plan = path.join(p.root, p.plans[0] as string);
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('Covers the old layout.', 'Spec CA1 wording is ambiguous; ask the owner.'));
  const out = await takeover(p.root);
  assert.ok(out.includes('coverage_labels: not written [Spec] (1 plain line in 1 plan, under the 3 needed; prose can start with the word)'), out.join('\n'));
  assert.equal(cfgOf(p.root).requirements, undefined);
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
