// Cross-cutting rules in the views (2.4.0): `RULE-<n>` nodes keep the state name `orphan` in `flow status` and rtm.md (2.3 compatibility), but
// the text says what they are, `--json` marks them with `crossCutting: true`, the `status` summary leaves them out of its orphan count, and
// `status --verdicts` and the verdict table of rtm.md do not count them as criteria. On the four project styles of test/helpers/styles.ts.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run } from './helpers/cli-fixture.ts';
import { styleProject, writeStyleConfig } from './helpers/styles.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const lines = (r: { out: string[] }): string[] => r.out.flatMap((l) => l.split('\n'));
const RULES = '# Working rules\n\n- Every public text is reviewed by a second person.\n- No secret is written to a log.\n';

for (const style of ['a', 'b', 'c', 'd'] as const) {
  test(`style ${style}: rules are marked, not counted as orphans or criteria, and keep their rows`, async () => {
    const p = styleProject(style);
    fs.writeFileSync(path.join(p.root, 'AGENTS.md'), RULES);
    const ok = async (argv: string[]): Promise<ReturnType<typeof lines>> => { const r = await run(p.root, argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${[...r.out, ...r.err].join('\n')}`); return lines(r); };
    await ok(['setup', 'init']);
    writeStyleConfig(p.root, style === 'a' ? { requirements: { coverage_labels: ['Covers', 'Serves', 'Spec'] } } : p.config);
    if (p.specs.length) await ok(['ingest', 'requirements', ...p.specs]);
    for (const pl of p.plans) await ok(['ingest', 'plan', pl, '--ledger', 'none']);
    await ok(['ingest', 'rules', 'AGENTS.md']);
    await ok(['maintain', 'build']);
    if (p.specs.length) await ok(['ingest', 'trace']);
    await ok(['maintain', 'build']);

    const text = await ok(['flow', 'status', '-v']);
    const ruleLines = text.filter((l) => l.includes('cross-cutting rule') && !l.startsWith('requirements: '));
    assert.equal(ruleLines.length, 2, text.join('\n'));
    for (const l of ruleLines) assert.match(l, /<\/untrusted> orphan \(cross-cutting rule, not linked to tasks\)$/);
    const env = JSON.parse((await run(p.root, ['flow', 'status', '--json'])).out.join('\n')) as { data: { requirements: { id: string; status: string; crossCutting?: boolean }[]; counts: Record<string, number>; crossCutting?: number } };
    const rows = env.data.requirements, rules = rows.filter((r) => r.crossCutting === true);
    assert.equal(rules.length, 2);
    assert.ok(rules.every((r) => r.status === 'orphan'), 'the state name stays orphan');
    assert.equal(env.data.crossCutting, 2);
    assert.equal(Object.values(env.data.counts).reduce((a, b) => a + b, 0), rows.length, 'counts keeps every row (its 2.3 meaning)');
    assert.ok(rows.filter((r) => r.crossCutting !== true).every((r) => !('crossCutting' in r)), 'the field is absent on criteria');

    const summary = (await ok(['status'])).find((l) => l.startsWith('requirements: ')) ?? '';
    assert.match(summary, /; cross-cutting rules 2$/, summary);
    const criteriaOrphans = rows.filter((r) => r.crossCutting !== true && r.status === 'orphan').length;
    if (criteriaOrphans) assert.match(summary, new RegExp(`orphan ${criteriaOrphans}\\b`), summary);
    else assert.doesNotMatch(summary, /orphan/, summary);
    const st = JSON.parse((await run(p.root, ['status', '--json'])).out.join('\n')) as { data: { requirements: { crossCutting?: number; byState: Record<string, number> } } };
    assert.equal(st.data.requirements.crossCutting, 2, 'status --json counts the rules apart');
    assert.equal(st.data.requirements.byState.orphan, criteriaOrphans + 2, 'byState keeps counting them (its 2.3 meaning)');

    await ok(['docs', 'build']);
    const md = fs.readFileSync(path.join(p.root, 'docs/plangraph/rtm.md'), 'utf8');
    assert.equal(md.split('\n').filter((l) => l.startsWith('| R-') && l.includes('| orphan (cross-cutting rule, not linked to tasks) |')).length, 2, md);
    assert.equal(md.split('\n').filter((l) => /^\| R-[0-9a-f]+ \|/.test(l)).length, rows.length, 'rtm.md keeps one row per requirement');
  });
}

test('status --verdicts and the rtm.md verdict table do not count a rule as a criterion', async () => {
  const p = styleProject('b');
  fs.writeFileSync(path.join(p.root, 'AGENTS.md'), RULES);
  for (const argv of [['setup', 'init'], ['ingest', 'requirements', ...p.specs], ['ingest', 'rules', 'AGENTS.md'], ['maintain', 'build']]) assert.equal((await run(p.root, argv)).code, 0, argv.join(' '));
  const env = JSON.parse((await run(p.root, ['flow', 'status', '--json'])).out.join('\n')) as { data: { requirements: { id: string; crossCutting?: boolean }[] } };
  const crit = env.data.requirements.find((r) => r.crossCutting !== true)?.id as string, rule = env.data.requirements.find((r) => r.crossCutting === true)?.id as string;
  for (const [id, by] of [[crit, 'rev-a'], [rule, 'rev-b']] as const) assert.equal((await run(p.root, ['record', 'verdict', id, 'missing', '--by', by])).code, 0, id);
  assert.equal((await run(p.root, ['maintain', 'build'])).code, 0);
  const v = JSON.parse((await run(p.root, ['status', '--verdicts', '--json'])).out.join('\n')) as { data: { specs: Record<string, { criteria: number }> | { spec: string; criteria: number }[] } };
  const total = Object.values(v.data.specs).reduce((a, s) => a + (s as { criteria: number }).criteria, 0);
  assert.equal(total, 3, JSON.stringify(v.data.specs));
  assert.equal((await run(p.root, ['docs', 'build'])).code, 0);
  const md = fs.readFileSync(path.join(p.root, 'docs/plangraph/rtm.md'), 'utf8'), at = md.indexOf('## Verdicts per spec');
  assert.ok(at > 0, md);
  const table = md.slice(at).split('\n').filter((l) => /^\| [^-|][^|]* \| \d+ \|/.test(l));
  assert.deepEqual(table.map((l) => l.split('|')[2]?.trim()), ['3'], table.join('\n'));
});
