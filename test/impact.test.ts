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
  test(`style ${style}: a reworded criterion lists the tickets that satisfy it by epic, exit 1, in text, JSON and impact.md`, async () => {
    const w = await stamped(style), [ref, from, to] = REWORD[style];
    await w.reword(from, to);
    const r = await run(w.p.root, ['check', '--stale', '--impact']);
    assert.equal(r.code, 1, 'a ticket needs review: a negative answer for CI (2.7.1)');
    const out = lines(r);
    assert.ok(out.some((l) => /^impact: 1 changed requirement\(s\), 1 ticket\(s\) to review, \d+ downstream \(may need adjusting\)$/.test(l)), out.join('\n'));
    const fence = out.indexOf(out.find((l) => l.startsWith('<untrusted src="stale-impact"')) as string), close = out.indexOf('</untrusted>', fence);
    const at = out.findIndex((l) => l.startsWith(`changed requirement ${ref} (R-`) && l.endsWith(to));
    assert.ok(fence >= 0 && fence < at && at < close, `the requirement text sits inside the fence:\n${out.join('\n')}`);
    assert.ok(out.some((l) => /^the old text: git diff [0-9a-f]{7,} -- /.test(l)), 'the hint names the commit of the stamp');
    assert.ok(out.some((l) => /^ {2}epic sp:/.test(l)), out.join('\n'));
    assert.ok(!out.some((l) => /warning|violation/i.test(l)), 'a changed requirement is normal work, never a warning');
    const plain = lines(await run(w.p.root, ['check', '--stale']));
    const env = JSON.parse((await run(w.p.root, ['check', '--stale', '--impact', '--json'])).out.join('\n')) as { exit: number; data: { lines: string[]; impact: { counts: Record<string, number>; changed: { ref: string; tickets: string[] }[] } } };
    assert.equal(env.exit, 1);
    assert.deepEqual(env.data.lines.slice(0, plain.length), plain, 'the lines of check --stale come first, unchanged');
    assert.equal(env.data.impact.counts.changed, 1);
    assert.equal(env.data.impact.changed[0]?.ref, ref);
    await w.ok(['docs', 'build']);
    const md = fs.readFileSync(path.join(w.p.root, 'docs/plangraph/impact.md'), 'utf8');
    assert.match(md, /^1 changed requirement\(s\), 1 ticket\(s\) to review/m);
    assert.match(md, new RegExp(`### ${ref.replace('.', '\\.')}\n\n<untrusted src="requirement:R-[0-9a-f]+" n="[0-9a-f]+" len="\\d+">\n${to.replace('.', '\\.')}\n</untrusted>`), 'the requirement text is fenced');
    assert.match(md, /## Tickets to review, by epic\n\n### sp:/);
    assert.match(md, new RegExp(`git diff [0-9a-f]{7,} -- ${w.p.specs[0]}`));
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
  assert.ok(out.includes('impact: 1 changed requirement(s), 1 ticket(s) to review, 1 downstream (may need adjusting); also 1 removed'), out.join('\n'));
  assert.ok(out.some((l) => l === '  epic sp:2026-10-05-export: sp:2026-10-05-export/1 [EXP-11] "CSV writer" ready'), out.join('\n'));
  assert.ok(out.some((l) => l.startsWith('removed requirement AC-3 (R-')), out.join('\n'));
  assert.ok(out.includes('  sp:2026-10-05-export/2 [EXP-12] "Date range" blocked via sp:2026-10-05-export/1 (level 1)'), out.join('\n'));
  await w.ok(['docs', 'build']);
  const md = fs.readFileSync(path.join(w.p.root, 'docs/plangraph/impact.md'), 'utf8');
  assert.match(md, /\| sp:2026-10-05-export\/1 \| EXP-11 \| /);
  assert.match(md, /## Removed requirements/);
  assert.match(md, /\| sp:2026-10-05-export\/2 \| EXP-12 \| sp:2026-10-05-export \| sp:2026-10-05-export\/1 \| 1 \|/);
});

test('a plan change is not a changed requirement: newly linked and no longer linked are their own sections', async () => {
  const w = await stamped('b');
  const plan = path.join(w.p.root, w.p.plans[0] as string);
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('**Covers:** AC-1, AC-3', '**Covers:** AC-1').replace('**Covers:** AC-2', '**Covers:** AC-2, AC-3'));
  for (const argv of [['ingest', 'plan', w.p.plans[0] as string, '--ledger', 'none'], ['maintain', 'build'], ['ingest', 'trace'], ['maintain', 'build']]) await w.ok(argv);
  const out = lines(await run(w.p.root, ['check', '--stale', '--impact']));
  assert.ok(out.includes('impact: 0 changed requirement(s), 2 ticket(s) to review, 0 downstream (may need adjusting); also 1 newly linked, 1 no longer linked'), out.join('\n'));
  assert.ok(out.some((l) => l.startsWith('newly linked AC-3 (R-')), out.join('\n'));
  assert.ok(out.some((l) => l.startsWith('no longer linked AC-3 (R-')), out.join('\n'));
  assert.ok(!out.some((l) => l.startsWith('changed requirement ') || l.startsWith('the old text:')), out.join('\n'));
  await w.ok(['docs', 'build']);
  const md = fs.readFileSync(path.join(w.p.root, 'docs/plangraph/impact.md'), 'utf8');
  assert.match(md, /^0 changed requirement\(s\), 2 ticket\(s\) to review, 0 downstream ticket\(s\) that may need adjusting \(up to 3 levels\); also 1 newly linked, 1 no longer linked\./m);
  assert.match(md, /## Newly linked/);
  assert.match(md, /## No longer linked/);
  assert.doesNotMatch(md, /## Changed requirements/);
});

test('a store stamped before 2.4.0 (no fp_reqs anywhere): the report says to stamp first, not that nothing changed', async () => {
  const w = await stamped('b');
  const { openStore } = await import('../lib/planstore.ts');
  const st = openStore({ dir: path.join(w.p.root, '.plangraph'), root: w.p.root });
  st.writeKind('ref', (st.readKind('ref', { defaults: false }) as Row[]).map((r) => { const { fp_reqs: _x, ...rest } = r; return rest; }));
  await w.ok(['maintain', 'build']);
  await w.reword('An export names its date range.', 'An export names its date range and time zone.');
  const r0 = await run(w.p.root, ['check', '--stale', '--impact']), out = lines(r0);
  assert.equal(r0.code, 1, 'no stamp: the question cannot be answered (2.7.2)');
  assert.ok(out.includes('impact: no ticket has a criteria stamp yet, so changed requirements cannot be told apart: run plangraph record fingerprints --reqs first (it stamps the requirement baseline only; audit freshness is unchanged)'), out.join('\n'));
  const env = JSON.parse((await run(w.p.root, ['check', '--stale', '--impact', '--json'])).out.join('\n')) as { data: { impact: { stamped: boolean } } };
  assert.equal(env.data.impact.stamped, false);
  await w.ok(['docs', 'build']);
  assert.match(fs.readFileSync(path.join(w.p.root, 'docs/plangraph/impact.md'), 'utf8'), /^No ticket has a criteria stamp yet/m);
});

test('tasks titled like the fixed headings and sentences of impact.md never stop docs build', async () => {
  const titles = ['Downstream', 'Changed requirements', 'Impact', 'Removed', 'Newly linked', 'No longer linked', 'Tickets to review, by epic', 'After the review', 'Requirement text now', 'Removed requirements', 'Downstream (may need adjusting)', 'A changed requirement is normal work', 'plangraph changes nothing in a tracker'];
  const w = await stamped('b', (t) => `${t}\n${titles.map((x, i) => `### Task ${i + 3}: ${x}\n\n**Interfaces:**\n- Consumes: Task 1\n\n- [ ] **Step 1: Do**\n`).join('\n')}`);
  await w.reword('A report exports to CSV.', 'A report exports to CSV with a header row.');
  const r = await run(w.p.root, ['docs', 'build']);
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  const md = fs.readFileSync(path.join(w.p.root, 'docs/plangraph/impact.md'), 'utf8');
  assert.match(md, /## Downstream \(may need adjusting\)/);
});

test('lowercase, Title and UPPER titles equal to the category words of impact.md never stop docs build; a violation names a document line', async () => {
  const words = ['no longer linked', 'newly linked', 'compare the specs', 'removed requirements', 'criteria changed (ids not kept)', 'downstream (may need adjusting)', 'changed requirement', 'tickets to review'];
  const titles = words.flatMap((w) => [w, w.replace(/\b\w/g, (c) => c.toUpperCase()), w.toUpperCase()]);
  const w = await stamped('b', (t) => `${t}\n${titles.map((x, i) => `### Task ${i + 3}: ${x}\n\n**Interfaces:**\n- Consumes: Task 1\n\n- [ ] **Step 1: Do**\n`).join('\n')}`);
  const plan = path.join(w.p.root, w.p.plans[0] as string);
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('**Covers:** AC-1, AC-3', '**Covers:** AC-1').replace('**Covers:** AC-2', '**Covers:** AC-2, AC-3'));
  for (const argv of [['ingest', 'plan', w.p.plans[0] as string, '--ledger', 'none'], ['maintain', 'build'], ['ingest', 'trace'], ['maintain', 'build']]) await w.ok(argv);
  await w.reword('A report exports to CSV.', 'A report exports to CSV with a header row.');
  const r = await run(w.p.root, ['docs', 'build']);
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  assert.match(fs.readFileSync(path.join(w.p.root, 'docs/plangraph/impact.md'), 'utf8'), /no longer linked AC-3/);
});

test('a data-class violation in impact.md names the document line that holds it', async () => {
  const { buildDocs } = await import('../lib/docs/registry.ts');
  const st = store(3);
  for (const q of st.requirements) q.text = `${q.text} changed`;
  const xrefs = [{ type: 'ticket', id: 'T-0', xid: 'Secret summary text' }]; // a tracker key equal to a ticket summary: data the scan must catch
  const tickets = new Map([['T-0', { key: 'T-0', summary: 'Secret summary text' }], ['T-1', { key: 'T-1' }], ['T-2', { key: 'T-2' }]]);
  const model = { tickets, cons: new Map(), sched: new Map(), edges: [], prods: new Map(), config: {}, findings: [], evidence: [], learnings: [], refs: [] } as never;
  const files = new Map<string, string>(), fsx = { read: (p: string) => files.get(p) as string, write: (p: string, t: string) => { files.set(p, t); }, exists: (p: string) => files.has(p), mkdirp: () => {} };
  const res = buildDocs(model, { docs: { include: [] } } as never, fsx, { impactRows: { refs: st.refs, requirements: st.requirements, links: st.links, xrefs } } as never, { generators: [impactDoc] });
  const v = res.violations.find((x) => x.id === 'impact');
  assert.ok(v, JSON.stringify(res.violations));
  const body = impactDoc.render(model, policyFromList([]), { extras: { impactRows: { refs: st.refs, requirements: st.requirements, links: st.links, xrefs } }, cfg: {}, policy: policyFromList([]) } as never).split('\n');
  assert.ok((body[v.line - 1] ?? '').includes('Secret summary text'), `line ${v.line} of the document: ${body[v.line - 1]}`);
});

test('downstream follows the model: an ignored link kind is left out of the CLI and of impact.md alike', async () => {
  const w = await stamped('b', (t) => t.replace('### Task 2: Date range\n\n', '### Task 2: Date range\n\n**Interfaces:**\n- Consumes: Task 1\n\n'));
  await w.reword('A report exports to CSV.', 'A report exports to CSV with a header row.');
  assert.ok(lines(await run(w.p.root, ['check', '--stale', '--impact'])).some((l) => l.startsWith('impact: 1 changed requirement(s), 1 ticket(s) to review, 1 downstream')));
  writeStyleConfig(w.p.root, { ignore_link_kinds: ['sp_needs'] });
  await w.ok(['maintain', 'build']);
  assert.ok(lines(await run(w.p.root, ['check', '--stale', '--impact'])).some((l) => l.startsWith('impact: 1 changed requirement(s), 1 ticket(s) to review, 0 downstream')));
  await w.ok(['docs', 'build']);
  assert.doesNotMatch(fs.readFileSync(path.join(w.p.root, 'docs/plangraph/impact.md'), 'utf8'), /## Downstream/);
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
  assert.deepEqual(r.tickets.map((t) => [t.key, t.epic, t.changed]), [['T-0', undefined, ['R-0']], ['T-1', undefined, ['R-0', 'R-1']], ['T-2', undefined, ['R-1']]]);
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
    stamped: true, added: [], unlinked: [],
    tickets: keys.map((key, i) => ({ key, changed: ['R-0'], added: [], unlinked: [], removed: [], ...(i % 2 ? { epic: 'E1' } : {}), ...(i === 3 ? { tracked: ['ABC-1'] } : {}), ...(i === 5 ? { idsNotKept: true as const, specs: ['docs/specs/s.md'] } : {}), at: 'abc1234' })),
    downstream: Array.from({ length: 30 }, (_, i) => ({ key: `D-${i}`, via: 'T-000', depth: 1 + (i % 3) })), downstreamMore: 7, depth: 3,
  };
}
test('impactLines: every list is bounded with +N more; -v lifts the bounds; the JSON object keeps complete counts', () => {
  const facts = (k: string) => (k === 'T-003' ? { title: 'Export rows', status: 'In Progress', owner: 'Ana', sprint: 2 } : {});
  const r = impactLines(big(), facts, false), text = [...r.head, ...r.block, ...r.tail].join('\n');
  assert.match(r.head[0] ?? '', /^impact: 320 changed requirement\(s\), 700 ticket\(s\) to review, 37 downstream \(may need adjusting\); also 25 removed, criteria changed \(ids not kept\) on 1 ticket\(s\)$/);
  for (const re of [/criteria changed \(ids not kept\), 1 ticket\(s\): compare docs\/specs\/s\.md/, /\+300 more changed requirement/, /\+5 more removed requirement/, /\+2 more ticket\(s\)/, /\+17 more downstream ticket\(s\)/, /T-003 \[ABC-1\] "Export rows" In Progress S2 Ana/, /epic \(no epic\): /, /git diff abc1234 -- docs\/specs\/s\.md/]) assert.match(text, re);
  const v = impactLines(big(), facts, true);
  assert.ok(!v.block.some((l) => /\+\d+ more changed/.test(l)), '-v shows every changed requirement up to 500');
  const d = r.data as { counts: Record<string, number>; changed: unknown[]; tickets: { key: string; status?: string }[] };
  assert.deepEqual(d.counts, { changed: 320, added: 0, unlinked: 0, removed: 25, tickets: 700, doneInvalidated: 0, idsNotKept: 1, downstream: 37 });
  assert.equal(d.tickets.find((t) => t.key === 'T-003')?.status, 'In Progress');
  const none = impactLines({ stamped: true, changed: [], added: [], unlinked: [], removed: [], tickets: [], downstream: [], downstreamMore: 0, depth: 3 }, () => ({}), false);
  assert.deepEqual([none.head.length, none.block, none.tail], [1, [], []]);
});

test('impact.md: bounded tables, removed and downstream sections, pseudonymous owners, one sentence when nothing changed', () => {
  const st = store(700);
  for (const r of st.requirements.slice(0, 320)) r.text = `${r.text} changed`;
  for (const r of st.requirements.slice(320, 345)) r.status = 'dropped';
  const tickets = new Map(st.refs.map((r, i) => [r.key as string, { key: r.key as string, impl_status: 'doing', ...(i % 2 ? { epic: 'E1' } : {}) }]));
  const cons = new Map<string, string[]>([['T-0', Array.from({ length: 30 }, (_, i) => `D-${i}`)]]);
  const model = { tickets, cons, sched: new Map([['T-0', { owner: 'Ana', sprint: 1 }]]) } as never;
  const ctx = (rows?: object) => ({ extras: rows ? { impactRows: rows } : {}, cfg: {}, policy: policyFromList([]) }) as never;
  const md = impactDoc.render(model, policyFromList([]), ctx({ refs: st.refs, requirements: st.requirements, links: st.links, xrefs: [{ type: 'ticket', id: 'T-1', xid: 'ABC-1' }] }));
  for (const re of [/^320 changed requirement\(s\), 346 ticket\(s\) to review, 30 downstream ticket\(s\) that may need adjusting \(up to 3 levels\); also 25 removed\./m, /\.\.\. 20 more\n/, /## Removed requirements/, /## Downstream \(may need adjusting\)/, /\| T-0 \| {2}\| doing \| S1 \| p-[0-9a-f]{8} \| changed AC-0 \|/, /\| T-1 \| ABC-1 \| doing \|/, /<untrusted src="requirement:R-0" n="[0-9a-f]+" len="\d+">\nt0 changed\n<\/untrusted>/]) assert.match(md, re);
  assert.doesNotMatch(md, /\bAna\b/, 'names stay pseudonyms unless docs.include lists names');
  assert.match(impactDoc.render(model, policyFromList([]), ctx()), /^No requirement changed since/);
  const unstamped = st.refs.map((r) => { const { fp_reqs: _x, ...rest } = r; return rest; });
  assert.match(impactDoc.render(model, policyFromList([]), ctx({ refs: unstamped, requirements: st.requirements, links: st.links, xrefs: [] })), /^No ticket has a criteria stamp yet/);
});

test('only aggregate stamps changed: the specs they satisfy are named and the git diff hint is printed', () => {
  const r = impactLines({ stamped: true, changed: [], added: [], unlinked: [], removed: [], tickets: [{ key: 'T-1', changed: [], added: [], unlinked: [], removed: [], idsNotKept: true, specs: ['docs/specs/a.md', 'docs/specs/b.md'], at: 'abc1234' }], downstream: [], downstreamMore: 0, depth: 3 }, () => ({}), false);
  const text = [...r.head, ...r.block, ...r.tail].join('\n');
  assert.match(text, /criteria changed \(ids not kept\), 1 ticket\(s\): compare docs\/specs\/a\.md docs\/specs\/b\.md/);
  assert.match(text, /the old text: git diff abc1234 -- docs\/specs\/a\.md docs\/specs\/b\.md/);
});

test('impact.md for aggregate stamps: the specs of the satisfied criteria are named, and `the specs` when none are left', () => {
  const st = store(2);
  const refs = [{ key: 'T-0', plans: [], files: {}, fp_reqs: { '*': 'stale', n: 300 }, audited_at: 'abc1234' }, { key: 'T-9', plans: [], files: {}, fp_reqs: { '*': 'stale', n: 300 } }];
  const model = { tickets: new Map([['T-0', { key: 'T-0', epic: 'E' }], ['T-9', { key: 'T-9' }]]), cons: new Map(), sched: new Map() } as never;
  const md = impactDoc.render(model, policyFromList([]), { extras: { impactRows: { refs, requirements: st.requirements, links: st.links, xrefs: [] } }, cfg: {}, policy: policyFromList([]) } as never);
  assert.match(md, /^0 changed requirement\(s\), 2 ticket\(s\) to review, .*criteria changed \(ids not kept\) on 2 ticket\(s\)\./m);
  assert.match(md, /\| T-0 \| {2}\| todo \| {2}\| {2}\| criteria changed \(ids not kept\): compare docs\/specs\/s0\.md docs\/specs\/s1\.md \|/);
  assert.match(md, /\| T-9 \| {2}\| todo \| {2}\| {2}\| criteria changed \(ids not kept\): compare the specs \|/);
  assert.match(md, /git diff abc1234 -- docs\/specs\/s0\.md docs\/specs\/s1\.md/);
});
