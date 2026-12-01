// The change-impact report (2.4.0): `check --stale --impact` and docs/plangraph/impact.md. Requirements change as a project evolves; the report
// lists each changed criterion with the tickets that satisfy it (to review), grouped by plan epic with the tracker key that tracks them, removed
// criteria apart, and the downstream tickets (consumers, up to 3 levels) that may need adjusting. Read-only, exit 0, nothing written to a
// tracker, nothing new stored. On the four project styles of test/helpers/styles.ts, a tracker-key plan, and unit cases of lib/impact.ts.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run } from './helpers/cli-fixture.ts';
import { styleProject, writeStyleConfig } from './helpers/styles.ts';
import type { Style } from './helpers/styles.ts';
import { changeImpact } from '../lib/impact.ts';
import { refsUpdate, reqTextDep } from '../lib/stale.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const lines = (r: { out: string[] }): string[] => r.out.flatMap((l) => l.split('\n'));

async function stamped(style: Style, editPlan?: (t: string) => string) {
  const p = styleProject(style);
  if (editPlan) { const f = path.join(p.root, p.plans[0] as string); fs.writeFileSync(f, editPlan(fs.readFileSync(f, 'utf8'))); }
  const ok = async (argv: string[]): Promise<string[]> => { const r = await run(p.root, argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${[...r.out, ...r.err].join('\n')}`); return lines(r); };
  await ok(['setup', 'init']);
  writeStyleConfig(p.root, style === 'a' ? { requirements: { coverage_labels: ['Spec'] } } : p.config);
  if (p.specs.length) await ok(['ingest', 'requirements', ...p.specs]);
  for (const pl of p.plans) await ok(['ingest', 'plan', pl, '--ledger', 'none']);
  await ok(['maintain', 'build']);
  if (p.specs.length) await ok(['ingest', 'trace']);
  for (const argv of [['maintain', 'build'], ['record', 'fingerprints'], ['maintain', 'build']]) await ok(argv);
  const reword = async (from: string, to: string, prune = false): Promise<void> => {
    const f = path.join(p.root, p.specs[0] as string), t = fs.readFileSync(f, 'utf8'); assert.ok(t.includes(from), from);
    fs.writeFileSync(f, t.replace(from, to));
    await ok(['ingest', 'requirements', p.specs[0] as string, ...(prune ? ['--prune'] : [])]); await ok(['maintain', 'build']);
  };
  return { p, ok, reword };
}

const REWORD: Record<'a' | 'b' | 'c', [string, string, string]> = {
  a: ['CA2', 'Un cobro fallido se reintenta una vez al día siguiente.', 'Un cobro fallido se reintenta dos veces.'],
  b: ['AC-2', 'An export names its date range.', 'An export names its date range and time zone.'],
  c: ['FR-2.1', 'A removed gadget leaves an audit row.', 'A removed gadget leaves an audit row with its owner.'],
};
for (const style of ['a', 'b', 'c'] as const) {
  test(`style ${style}: a reworded criterion lists the tickets that satisfy it by epic, exit 0, in text, JSON and impact.md`, async () => {
    const w = await stamped(style), [ref, from, to] = REWORD[style];
    await w.reword(from, to);
    const r = await run(w.p.root, ['check', '--stale', '--impact']);
    assert.equal(r.code, 0);
    const out = lines(r);
    assert.ok(out.some((l) => /^impact: 1 changed requirement\(s\), 0 removed, 1 ticket\(s\) to review, \d+ downstream/.test(l)), out.join('\n'));
    assert.ok(out.some((l) => l.startsWith(`changed requirement ${ref} (R-`) && l.endsWith(to)), out.join('\n'));
    assert.ok(out.some((l) => /^ {2}epic sp:/.test(l)), out.join('\n'));
    assert.ok(!out.some((l) => /warning|violation/i.test(l)), 'a changed requirement is normal work, never a warning');
    const plain = lines(await run(w.p.root, ['check', '--stale']));
    const env = JSON.parse((await run(w.p.root, ['check', '--stale', '--impact', '--json'])).out.join('\n')) as { exit: number; data: { lines: string[]; impact: { counts: Record<string, number>; changed: { ref: string; tickets: string[] }[] } } };
    assert.equal(env.exit, 0);
    assert.deepEqual(env.data.lines.slice(0, plain.length), plain, 'the lines of check --stale come first, unchanged');
    assert.equal(env.data.impact.counts.changed, 1);
    assert.equal(env.data.impact.changed[0]?.ref, ref);
    await w.ok(['docs', 'build']);
    const md = fs.readFileSync(path.join(w.p.root, 'docs/plangraph/impact.md'), 'utf8');
    assert.match(md, /^1 changed requirement\(s\), 0 removed, 1 ticket\(s\) to review/m);
    assert.match(md, /## Tickets to review, by epic\n\n### sp:/);
    assert.match(md, new RegExp(`git diff -- ${w.p.specs[0]}`));
    await w.ok(['record', 'fingerprints']);
    assert.ok(lines(await run(w.p.root, ['check', '--stale', '--impact'])).includes('impact: no requirement changed since the tickets were last stamped (record fingerprints): nothing to review'));
  });
}

test('style d (no criteria): empty state in text and in impact.md', async () => {
  const w = await stamped('d');
  assert.ok(lines(await run(w.p.root, ['check', '--stale', '--impact'])).includes('impact: no requirement changed since the tickets were last stamped (record fingerprints): nothing to review'));
  await w.ok(['docs', 'build']);
  assert.match(fs.readFileSync(path.join(w.p.root, 'docs/plangraph/impact.md'), 'utf8'), /^No requirement changed since the tickets that satisfy it were last stamped/m);
});

test('tracker keys, downstream consumers and a removed criterion', async () => {
  const w = await stamped('b', (t) => t.replace('### Task 2: Date range\n\n', '### Task 2: Date range\n\n**Ticket:** EXP-12\n\n**Interfaces:**\n- Consumes: Task 1\n\n').replace('**Covers:** AC-1, AC-3', '**Ticket:** EXP-11\n\n**Covers:** AC-1, AC-3'));
  await w.reword('A report exports to CSV.', 'A report exports to CSV with a header row.');
  await w.reword('| AC-3 | An empty report exports a header row only. |\n', '', true);
  const out = lines(await run(w.p.root, ['check', '--stale', '--impact']));
  assert.ok(out.includes('impact: 1 changed requirement(s), 1 removed, 1 ticket(s) to review, 1 downstream (may need adjusting)'), out.join('\n'));
  assert.ok(out.some((l) => l === '  epic sp:2026-10-05-export: sp:2026-10-05-export/1 [EXP-11]'), out.join('\n'));
  assert.ok(out.some((l) => l.startsWith('removed requirement AC-3 (R-')), out.join('\n'));
  assert.ok(out.includes('  sp:2026-10-05-export/2 [EXP-12] via sp:2026-10-05-export/1 (level 1)'), out.join('\n'));
  await w.ok(['docs', 'build']);
  const md = fs.readFileSync(path.join(w.p.root, 'docs/plangraph/impact.md'), 'utf8');
  assert.match(md, /\| sp:2026-10-05-export\/1 \| EXP-11 \| /);
  assert.match(md, /## Removed requirements/);
  assert.match(md, /\| sp:2026-10-05-export\/2 \| EXP-12 \| sp:2026-10-05-export \| sp:2026-10-05-export\/1 \| 1 \|/);
});

test('--impact goes with check --stale only: refused elsewhere with the usage exit', async () => {
  const w = await stamped('d');
  for (const argv of [['check', '--impact'], ['status', '--impact'], ['flow', 'status', '--impact']]) assert.equal((await run(w.p.root, argv)).code, 2, argv.join(' '));
});

// ---- lib/impact.ts directly ----
type Row = Record<string, unknown>;
const NO_IO = { readPlanText: () => null, listFiles: () => ({}) };
function store(n: number) {
  const requirements: Row[] = [], links: Row[] = [], refs: Row[] = [];
  for (let i = 0; i < n; i++) {
    requirements.push({ id: `R-${i}`, ref: `AC-${i}`, text: `t${i}`, source: `docs/specs/s${i % 7}.md#x` });
    links.push({ from: `T-${i}`, rel: 'satisfies', to: `R-${i}`, to_type: 'requirement' }, { from: `T-${(i + 1) % n}`, rel: 'satisfies', to: `R-${i}`, to_type: 'requirement' });
    refs.push({ key: `T-${i}`, plans: [], files: {} });
  }
  const model = { tickets: new Map(refs.map((r) => [r.key as string, {}])), prods: new Map<string, string[]>() };
  const stampedRefs = refsUpdate(model, refs as never, { ...NO_IO, reqTexts: reqTextDep(requirements, links) }, {}, null).rows as Row[];
  return { requirements, links, refs: stampedRefs };
}
const input = (s: ReturnType<typeof store>, extra: Partial<Parameters<typeof changeImpact>[0]> = {}) => ({ refs: s.refs, requirements: s.requirements, links: s.links, xrefs: [], epicOf: () => undefined, consumers: () => [], ...extra });

test('no change: an empty report; an epic-less plan; cross-cutting rules left out; downstream capped and bounded by depth', () => {
  const s = store(10);
  assert.deepEqual(changeImpact(input(s)).tickets, []);
  for (const r of s.requirements.slice(0, 3)) r.text = `${r.text} changed`;
  (s.requirements[2] as Row).scope = 'cross-cutting';
  const chain = (k: string): string[] => { const i = Number(k.slice(2)); return i < 9 ? [`T-${i + 1}`] : []; };
  const r = changeImpact(input(s, { consumers: chain }));
  assert.deepEqual(r.changed.map((c) => c.ref), ['AC-0', 'AC-1'], 'AC-2 is a cross-cutting rule');
  assert.deepEqual(r.tickets.map((t) => [t.key, t.epic, t.criteria]), [['T-0', undefined, ['R-0']], ['T-1', undefined, ['R-0', 'R-1']], ['T-2', undefined, ['R-1']]]);
  assert.deepEqual(r.downstream.map((d) => [d.key, d.depth]), [['T-3', 1], ['T-4', 2], ['T-5', 3]], 'three levels, impacted tickets never downstream');
});

test('thousands of changed criteria: complete counts, every ticket once', () => {
  const s = store(3000);
  for (const r of s.requirements) r.text = `${r.text}!`;
  const r = changeImpact(input(s));
  assert.equal(r.changed.length, 3000);
  assert.equal(r.tickets.length, 3000);
});

// ---- the views, bounded ----
import { impactLines } from '../src/commands/impact-io.ts';
import { impact as impactDoc } from '../lib/docs/generators/impact.ts';
import { policyFromList } from '../lib/docs/policy.ts';
import type { ChangeImpact } from '../lib/impact.ts';

function big(): ChangeImpact {
  const keys = Array.from({ length: 700 }, (_, i) => `T-${String(i).padStart(3, '0')}`);
  const changed = Array.from({ length: 320 }, (_, i) => ({ id: `R-${i}`, ref: `AC-${i}`, spec: 'docs/specs/s.md', text: `text ${i}`, tickets: keys.slice(0, 12) }));
  return {
    changed, removed: Array.from({ length: 25 }, (_, i) => ({ id: `R-x${i}`, tickets: ['T-000'] })),
    tickets: keys.map((key, i) => ({ key, criteria: ['R-0'], ...(i % 2 ? { epic: 'E1' } : {}), ...(i === 3 ? { tracked: ['ABC-1'] } : {}), ...(i === 5 ? { idsNotKept: true as const } : {}) })),
    downstream: Array.from({ length: 30 }, (_, i) => ({ key: `D-${i}`, via: 'T-000', depth: 1 + (i % 3) })), downstreamMore: 7, depth: 3,
  };
}
test('impactLines: every list is bounded with +N more; -v lifts the bounds; the JSON object keeps complete counts', () => {
  const facts = (k: string) => (k === 'T-003' ? { status: 'In Progress', owner: 'Ana', sprint: 2 } : {});
  const r = impactLines(big(), facts, false), text = [...r.head, ...r.block, ...r.tail].join('\n');
  assert.match(r.head[0] ?? '', /^impact: 320 changed requirement\(s\), 25 removed, 700 ticket\(s\) to review, 37 downstream/);
  for (const re of [/\+300 more changed requirement\(s\)/, /\+5 more removed requirement\(s\)/, /\+2 more ticket\(s\)/, /\+17 more downstream ticket\(s\)/, /criteria changed \(ids not kept/, /T-003 \[ABC-1\] In Progress S2 Ana/, /epic \(no epic\): /]) assert.match(text, re);
  const v = impactLines(big(), facts, true);
  assert.ok(!v.block.some((l) => /\+\d+ more changed/.test(l)), '-v shows every changed requirement up to 500');
  const d = r.data as { counts: Record<string, number>; changed: unknown[]; tickets: { key: string; status?: string }[] };
  assert.deepEqual(d.counts, { changed: 320, removed: 25, tickets: 700, downstream: 37 });
  assert.equal(d.tickets.find((t) => t.key === 'T-003')?.status, 'In Progress');
  const none = impactLines({ changed: [], removed: [], tickets: [], downstream: [], downstreamMore: 0, depth: 3 }, () => ({}), false);
  assert.deepEqual([none.head.length, none.block, none.tail], [1, [], []]);
});

test('impact.md: bounded tables, removed and downstream sections, pseudonymous owners, one sentence when nothing changed', () => {
  const model = { tickets: new Map([['T-000', { key: 'T-000', impl_status: 'doing' }]]), sched: new Map([['T-000', { owner: 'Ana', sprint: 1 }]]) } as never;
  const ctx = (impact?: ChangeImpact) => ({ extras: impact ? { impact } : {}, cfg: {}, policy: policyFromList([]) }) as never;
  const md = impactDoc.render(model, policyFromList([]), ctx(big()));
  for (const re of [/^320 changed requirement\(s\), 25 removed, 700 ticket\(s\) to review, 37 downstream/m, /\.\.\. 20 more changed requirements/, /\.\.\. \d+ more tickets in this epic/, /## Removed requirements/, /## Downstream \(may need adjusting\)/, /\| T-000 \| {2}\| doing \| S1 \| p-[0-9a-f]{8} \|/, /changed \(ids not kept\)/, /git diff -- docs\/specs\/s\.md/]) assert.match(md, re);
  assert.doesNotMatch(md, /\bAna\b/, 'names stay pseudonyms unless docs.include lists names');
  assert.match(impactDoc.render(model, policyFromList([]), ctx()), /^No requirement changed since/);
});
