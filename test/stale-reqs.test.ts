// Suspect links (2.4.0): `record fingerprints` stamps each ticket with `fp_reqs`, a digest per criterion it satisfies of the criterion's
// normalised text; `check --stale` then lists the tickets whose criteria were reworded, added, removed or dropped, with reason `reqs` and the
// changed ids. A ticket stamped before 2.4.0 (no `fp_reqs`) is never flagged for reqs and gets the stamp on the next `record fingerprints`.
// Whitespace-only edits and reordered rows are not changes. On the four project styles of test/helpers/styles.ts, plus unit tests of lib/stale.ts.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run } from './helpers/cli-fixture.ts';
import { styleProject, writeStyleConfig } from './helpers/styles.ts';
import type { Style } from './helpers/styles.ts';
import { openStore } from '../lib/planstore.ts';
import { computeStale, formatStale, refsUpdate, reqTextDep } from '../lib/stale.ts';
import type { StaleDeps } from '../lib/stale.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const lines = (r: { out: string[] }): string[] => r.out.flatMap((l) => l.split('\n'));
type Row = Record<string, unknown>;

async function traced(style: Style) {
  const p = styleProject(style);
  const ok = async (argv: string[]): Promise<string[]> => { const r = await run(p.root, argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${[...r.out, ...r.err].join('\n')}`); return lines(r); };
  await ok(['setup', 'init']);
  writeStyleConfig(p.root, style === 'a' ? { requirements: { coverage_labels: ['Covers', 'Serves', 'Spec'] } } : p.config);
  if (p.specs.length) await ok(['ingest', 'requirements', ...p.specs]);
  for (const pl of p.plans) await ok(['ingest', 'plan', pl, '--ledger', 'none']);
  await ok(['maintain', 'build']);
  if (p.specs.length) await ok(['ingest', 'trace']);
  await ok(['maintain', 'build']);
  const store = () => openStore({ dir: path.join(p.root, '.plangraph'), root: p.root });
  const stale = async (): Promise<{ head: string; rows: string[] }> => { const out = await ok(['check', '--stale', '--list']); return { head: out.find((l) => l.startsWith('stale vs ')) ?? '', rows: out.filter((l) => /^sp:\S+: /.test(l)) }; };
  const edit = async (from: string, to: string, prune = false): Promise<void> => {
    const f = path.join(p.root, p.specs[0] as string), t = fs.readFileSync(f, 'utf8'); assert.ok(t.includes(from), from);
    fs.writeFileSync(f, t.replace(from, to));
    await ok(['ingest', 'requirements', p.specs[0] as string, ...(prune ? ['--prune'] : [])]);
    await ok(['maintain', 'build']);
  };
  const satisfiers = (ref: string): string[] => {
    const id = (store().readKind('requirement', { defaults: false }) as Row[]).find((r) => r.ref === ref)?.id;
    return (store().readKind('link', { defaults: false }) as Row[]).filter((l) => l.rel === 'satisfies' && l.to === id).map((l) => String(l.from)).sort();
  };
  const idOf = (ref: string): string => String((store().readKind('requirement', { defaults: false }) as Row[]).find((r) => r.ref === ref)?.id);
  return { p, ok, store, stale, edit, satisfiers, idOf };
}

const CASES: Record<'a' | 'b' | 'c', { ref: string; from: string; reworded: string; spaced: string; swapA: string; swapB: string; drop: string }> = {
  a: { ref: 'CA2', from: 'Un cobro fallido se reintenta una vez al día siguiente.', reworded: 'Un cobro fallido se reintenta dos veces.', spaced: 'Un cobro  fallido se reintenta una vez\tal día siguiente.  ', swapA: '- CA3: El cliente recibe un aviso antes de cada cobro.\n', swapB: '- CA4: El cliente puede cancelar desde su perfil.\n', drop: '- CA4: El cliente puede cancelar desde su perfil.\n' },
  b: { ref: 'AC-2', from: 'An export names its date range.', reworded: 'An export names its date range and time zone.', spaced: 'An export  names its   date range.', swapA: '| AC-1 | A report exports to CSV. |\n', swapB: '| AC-2 | An export names its date range. |\n', drop: '| AC-3 | An empty report exports a header row only. |\n' },
  c: { ref: 'FR-2.1', from: 'A removed gadget leaves an audit row.', reworded: 'A removed gadget leaves an audit row with its owner.', spaced: 'A removed gadget\tleaves an audit row.', swapA: '- FR-1.1. Gadgets are listed by name.\n', swapB: '- FR-1.2. A gadget can be renamed.\n', drop: '- FR-1.1. Gadgets are listed by name.\n' },
};

for (const style of ['a', 'b', 'c'] as const) {
  test(`style ${style}: a reworded criterion flags exactly the tickets that satisfy it; whitespace and order do not; a dropped one does; record fingerprints clears`, async () => {
    const c = CASES[style], w = await traced(style);
    await w.ok(['record', 'fingerprints']);
    const refs = w.store().readKind('ref', { defaults: false }) as Row[];
    const linked = new Set((w.store().readKind('link', { defaults: false }) as Row[]).filter((l) => l.rel === 'satisfies').map((l) => String(l.from)));
    assert.ok(linked.size > 0);
    for (const r of refs) assert.equal(Object.keys(r.fp_reqs as object).length > 0, linked.has(String(r.key)), `fp_reqs on every ticket, empty when it satisfies nothing: ${String(r.key)}`);
    assert.match((await w.stale()).head, /: 0 of \d+ need re-audit/);

    await w.edit(c.from, c.spaced); // whitespace only: normalises equal
    assert.match((await w.stale()).head, /: 0 of \d+ need re-audit/, 'whitespace-only edit');
    await w.edit(c.spaced, c.from);
    const spec = path.join(w.p.root, w.p.specs[0] as string), text = fs.readFileSync(spec, 'utf8');
    fs.writeFileSync(spec, text.replace(c.swapA + c.swapB, c.swapB + c.swapA)); // two rows swapped: same ids, same texts
    assert.notEqual(fs.readFileSync(spec, 'utf8'), text);
    await w.ok(['ingest', 'requirements', w.p.specs[0] as string]); await w.ok(['maintain', 'build']);
    assert.match((await w.stale()).head, /: 0 of \d+ need re-audit/, 'reordered rows');

    await w.edit(c.from, c.reworded);
    const s = await w.stale(), want = w.satisfiers(c.ref);
    assert.ok(want.length > 0);
    assert.deepEqual(s.rows.map((l) => l.slice(0, l.indexOf(': '))).sort(), want, s.rows.join('\n'));
    for (const l of s.rows) assert.ok(l.endsWith(`criteria ${c.ref} (${w.idOf(c.ref)})`), l); // the ref first, the node id in parentheses
    assert.match(s.head, /"reqs":\d+/);

    await w.ok(['record', 'fingerprints']);
    assert.match((await w.stale()).head, /: 0 of \d+ need re-audit/, 'record fingerprints clears the flag');

    const dropRef = /(CA\d+|AC-\d+|FR-[\d.]+\d)/.exec(c.drop)?.[1] as string, dropped = w.satisfiers(dropRef), dropId = w.idOf(dropRef);
    await w.edit(c.drop, '', true);
    const d = await w.stale();
    assert.deepEqual(d.rows.map((l) => l.slice(0, l.indexOf(': '))).sort(), dropped, d.rows.join('\n'));
    for (const l of d.rows) assert.ok(l.includes(`${dropRef} (${dropId})`), `the ref of a dropped criterion comes from its node: ${l}`);
  });
}

test('style d (no criteria): no ticket gets fp_reqs (no new field, no churn) and nothing is stale for reqs', async () => {
  const w = await traced('d');
  await w.ok(['record', 'fingerprints']);
  assert.ok((w.store().readKind('ref', { defaults: false }) as Row[]).every((r) => r.fp_reqs === undefined));
  assert.match((await w.stale()).head, /: 0 of \d+ need re-audit/);
});

test('a ticket stamped before 2.4.0 (no fp_reqs) is not flagged; the next record fingerprints stamps it and nothing else', async () => {
  const w = await traced('b');
  await w.ok(['record', 'fingerprints']);
  const st = w.store(), rows = st.readKind('ref', { defaults: false }) as Row[];
  const old = rows.map((r) => { const { fp_reqs: _drop, ...rest } = r; return rest; });
  openStore({ dir: path.join(w.p.root, '.plangraph'), root: w.p.root, now: () => new Date('2026-11-22T00:00:00Z') }).writeKind('ref', old); // the clock of the commands under test: a row of a later wall-clock day would outrank every stamp they write
  await w.ok(['maintain', 'build']);
  await w.edit(CASES.b.from, CASES.b.reworded);
  assert.match((await w.stale()).head, /: 0 of \d+ need re-audit/, 'no flood after an upgrade');
  const out = await w.ok(['record', 'fingerprints']);
  assert.ok(out.some((l) => /^refs\.jsonl updated for 0 tickets .*, criteria stamp added to \d+ more;/.test(l)), out.join('\n'));
  const now = w.store().readKind('ref', { defaults: false }) as Row[];
  for (const r of now) {
    const before = old.find((o) => o.key === r.key) as Row, { fp_reqs, ...rest } = r;
    assert.deepEqual(rest, before, 'only the stamp was added');
    assert.equal(Object.keys(fp_reqs as object).length > 0, w.satisfiers('AC-1').includes(String(r.key)) || w.satisfiers('AC-2').includes(String(r.key)));
  }
});

test('docs report counts the tickets stale for reqs, like check --stale', async () => {
  const w = await traced('b');
  await w.ok(['record', 'fingerprints']);
  await w.edit(CASES.b.from, CASES.b.reworded);
  await w.ok(['docs', 'report']);
  const md = fs.readFileSync(path.join(w.p.root, '.plangraph', 'report.md'), 'utf8');
  assert.match(md, new RegExp(`${w.satisfiers('AC-2').length} tickets have inputs that changed since their last audit`), md);
});

test('record fingerprints on a ticket that satisfies 200 criteria writes the aggregate stamp and exits 0 (an 8 KiB node line)', async () => {
  const w = await traced('b');
  const rows = Array.from({ length: 200 }, (_, i) => `| AC-${i + 1} | Criterion number ${i + 1} of the export. |`).join('\n');
  fs.writeFileSync(path.join(w.p.root, w.p.specs[0] as string), `# Export reports\n\n## Acceptance criteria\n\n| Id | Criterion |\n|----|-----------|\n${rows}\n`);
  const plan = path.join(w.p.root, w.p.plans[0] as string);
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('**Covers:** AC-1, AC-3', '**Covers:** AC-1-200'));
  for (const argv of [['ingest', 'requirements', w.p.specs[0] as string], ['ingest', 'plan', w.p.plans[0] as string, '--ledger', 'none'], ['maintain', 'build'], ['ingest', 'trace'], ['maintain', 'build'], ['record', 'fingerprints']]) await w.ok(argv);
  const big = (w.store().readKind('ref', { defaults: false }) as Row[]).find((r) => r.key === 'sp:2026-10-05-export/1');
  assert.deepEqual(Object.keys(big?.fp_reqs as object).sort(), ['*', 'n']);
  await w.ok(['maintain', 'build']);
  assert.match((await w.stale()).head, /: 0 of \d+ need re-audit/);
});

// ---- lib/stale.ts directly ----
const NO_IO: StaleDeps = { readPlanText: () => null, listFiles: () => ({}) };
const MODEL = { tickets: new Map([['T-1', {}], ['T-2', {}]]), prods: new Map<string, string[]>() };

test('the text digest: NFC and whitespace runs are not a change, letter case is; linear on a hostile text', () => {
  let text = 'A\u0301 b c';
  const deps = (): StaleDeps => ({ ...NO_IO, reqTexts: (k) => (k === 'T-1' ? [{ id: 'R-1', text }] : []) });
  const rows = refsUpdate(MODEL, [{ key: 'T-1', plans: [], files: {} }], deps(), {}, ['T-1']).rows;
  text = ' \u00c1  b\t\n c ';
  assert.equal(computeStale(MODEL, rows as never, deps()).stale.length, 0, 'NFC and whitespace');
  text = '\u00e1 b c';
  assert.equal(computeStale(MODEL, rows as never, deps()).stale.length, 1, 'letter case');
  text = ` ${'\t \n'.repeat(20000)}x`;
  const t0 = performance.now(); computeStale(MODEL, rows as never, deps());
  assert.ok(performance.now() - t0 < 1000);
});

test('reqTextDep: satisfies links of any why to live requirements, sorted by id; dropped and unknown ids left out', () => {
  const dep = reqTextDep([{ id: 'R-2', text: 'two' }, { id: 'R-1', text: 'one' }, { id: 'R-3', text: 'gone', status: 'dropped' }],
    [{ from: 'T-1', rel: 'satisfies', to: 'R-2', to_type: 'requirement', attrs: { why: 'plan' } }, { from: 'T-1', rel: 'satisfies', to: 'R-1', to_type: 'requirement' }, { from: 'T-1', rel: 'satisfies', to: 'R-3', to_type: 'requirement' }, { from: 'T-1', rel: 'satisfies', to: 'R-9', to_type: 'requirement' }, { from: 'T-1', rel: 'affects', to: 'R-1', to_type: 'requirement' }]);
  assert.deepEqual(dep('T-1'), [{ id: 'R-1', text: 'one' }, { id: 'R-2', text: 'two' }]);
  assert.deepEqual(dep('T-2'), []);
});

test('computeStale and formatStale: reason reqs with the changed ids, bounded; the JSON entry only gains `reqs` (and `reqsMore` past 20)', () => {
  const texts = new Map<string, string>(Array.from({ length: 25 }, (_, i) => [`R-${String(i).padStart(2, '0')}`, `text ${i}`]));
  const deps = (): StaleDeps => ({ ...NO_IO, reqTexts: (k) => (k === 'T-1' ? [...texts].map(([id, text]) => ({ id, text })) : []) });
  const stamped = refsUpdate(MODEL, [{ key: 'T-1', plans: [], files: {} }, { key: 'T-2', plans: [], files: {} }], deps(), {}, ['T-1', 'T-2']).rows;
  assert.equal(Object.keys(stamped[0]?.fp_reqs as object).length, 25);
  assert.deepEqual(stamped[1]?.fp_reqs, {}, 'a ticket that satisfies nothing is stamped empty');
  assert.equal(computeStale(MODEL, stamped as never, deps()).stale.length, 0);
  for (const [id, t] of texts) texts.set(id, `${t} changed`);
  const res = computeStale(MODEL, stamped as never, deps());
  assert.deepEqual(res.stale.map((s) => [s.key, s.reasons]), [['T-1', ['reqs']]]);
  assert.equal(res.stale[0]?.reqs?.length, 20, 'at most 20 ids per entry');
  const json = JSON.parse(formatStale(res, { json: true })) as { stale: Row[] };
  assert.deepEqual(Object.keys(json.stale[0] as Row).sort(), ['key', 'reasons', 'reqs', 'reqsMore', 'via']);
  assert.match(formatStale(res, { list: true }), /^T-1: reqs criteria R-00, R-01, /m);
  // reqs not checked (no reqTexts): never a reason, and the stamp is kept by a re-stamp
  assert.equal(computeStale(MODEL, stamped as never, NO_IO).stale.length, 0);
  assert.deepEqual(refsUpdate(MODEL, stamped as never, NO_IO, {}, ['T-1']).rows[0]?.fp_reqs, stamped[0]?.fp_reqs);
  // every criterion gone: the stamp names them all, and a re-stamp removes the field
  const none: StaleDeps = { ...NO_IO, reqTexts: () => [] };
  assert.deepEqual(computeStale(MODEL, stamped as never, none).stale.map((s) => s.reasons), [['reqs']]);
  assert.deepEqual(refsUpdate(MODEL, stamped as never, none, {}, ['T-1']).rows[0]?.fp_reqs, {});
});

test('a criterion added to a ticket stamped while it satisfied nothing is flagged; a row stamped before 2.4.0 is not', () => {
  let links: Array<{ id: string; text: string; ref?: string }> = [];
  const deps = (): StaleDeps => ({ ...NO_IO, reqTexts: () => links });
  const rows = refsUpdate(MODEL, [{ key: 'T-1', plans: [], files: {} }], deps(), {}, ['T-1']).rows;
  assert.deepEqual(rows[0]?.fp_reqs, {});
  links = [{ id: 'R-1', text: 'one', ref: 'AC-1' }];
  const res = computeStale(MODEL, rows as never, deps());
  assert.deepEqual(res.stale.map((x) => [x.key, x.reasons, x.reqs, x.reqRefs]), [['T-1', ['reqs'], ['R-1'], { 'R-1': 'AC-1' }]]);
  assert.match(formatStale(res, { list: true }), /^T-1: reqs criteria AC-1 \(R-1\)$/m);
  const old = rows.map((r) => { const { fp_reqs: _drop, ...rest } = r; return rest; }); // as 2.3.4 wrote it: no fp_reqs at all
  assert.equal(computeStale(MODEL, old as never, deps()).stale.length, 0, 'no flood after an upgrade');
  const up = refsUpdate(MODEL, old as never, deps(), {}, null);
  assert.deepEqual([up.updated, up.stamped], [[], ['T-1']]);
  assert.equal(Object.keys(up.rows[0]?.fp_reqs as object).length, 1);
});

test('a Gherkin step (acceptance line) change is flagged; a criterion without acceptance lines keeps the digest of its text', () => {
  let acc = ['Given a report', 'When it is exported'];
  const deps = (a: string[] | undefined): StaleDeps => ({ ...NO_IO, reqTexts: () => [{ id: 'R-1', text: 'Export', ...(a ? { acceptance: a } : {}) }] });
  const rows = refsUpdate(MODEL, [{ key: 'T-1', plans: [], files: {} }], deps(acc), {}, ['T-1']).rows;
  acc = ['Given  a report', 'When it is\texported'];
  assert.equal(computeStale(MODEL, rows as never, deps(acc)).stale.length, 0, 'whitespace in a step');
  acc = ['Given a report', 'When it is exported twice'];
  assert.deepEqual(computeStale(MODEL, rows as never, deps(acc)).stale.map((x) => x.reasons), [['reqs']]);
  const plain = refsUpdate(MODEL, [{ key: 'T-1', plans: [], files: {} }], deps(undefined), {}, ['T-1']).rows;
  const empty = refsUpdate(MODEL, [{ key: 'T-1', plans: [], files: {} }], deps([]), {}, ['T-1']).rows;
  assert.deepEqual(plain[0]?.fp_reqs, empty[0]?.fp_reqs, 'no acceptance lines: the text alone');
});

for (const n of [300, 5000]) {
  test(`${n} criteria on one ticket: the stamp is one aggregate object that fits a node line, still flags a change, ids not kept`, () => {
    const texts = Array.from({ length: n }, (_, i) => ({ id: `R-${String(i).padStart(12, '0')}`, text: `t${i}` }));
    const deps = (): StaleDeps => ({ ...NO_IO, reqTexts: () => texts });
    const rows = refsUpdate(MODEL, [{ key: 'T-1', plans: [], files: {} }], deps(), {}, ['T-1']).rows;
    const fp = rows[0]?.fp_reqs as Record<string, unknown>;
    assert.deepEqual(Object.keys(fp).sort(), ['*', 'n']);
    assert.equal(fp.n, n);
    assert.ok(JSON.stringify(rows[0]).length < 8 * 1024, 'the whole ref row fits one 8 KiB line');
    assert.equal(computeStale(MODEL, rows as never, deps()).stale.length, 0);
    (texts[n - 1] as { text: string }).text = 'changed';
    const res = computeStale(MODEL, rows as never, deps());
    assert.deepEqual(res.stale[0]?.reqs, ['*']);
    assert.match(formatStale(res, { list: true }), /^T-1: reqs criteria changed \(ids not kept\)$/m);
  });
}

test('more than 20 changed criteria print `+N more`, in text and JSON; invisible characters are not a change', () => {
  const texts = Array.from({ length: 25 }, (_, i) => ({ id: `R-${String(i).padStart(2, '0')}`, text: `text ${i}` }));
  const deps = (): StaleDeps => ({ ...NO_IO, reqTexts: () => texts });
  const rows = refsUpdate(MODEL, [{ key: 'T-1', plans: [], files: {} }], deps(), {}, ['T-1']).rows;
  for (const t of texts) t.text = `${t.text.replace(' ', '\u200B \u2060')}\uFEFF`;
  assert.equal(computeStale(MODEL, rows as never, deps()).stale.length, 0, 'zero-width characters only');
  for (const t of texts) t.text = `${t.text} changed`;
  const res = computeStale(MODEL, rows as never, deps());
  assert.equal(res.stale[0]?.reqsMore, 5);
  assert.match(formatStale(res, { list: true }), /R-19 \+5 more$/m);
  assert.equal((JSON.parse(formatStale(res, { json: true })) as { stale: { reqsMore: number }[] }).stale[0]?.reqsMore, 5);
});

test('a ticket stale only for reqs does not make its consumers stale; a ticket whose files changed still does', () => {
  const chain = { tickets: new Map([['T-1', {}], ['T-2', {}], ['T-3', {}]]), prods: new Map<string, string[]>([['T-2', ['T-1']], ['T-3', ['T-2']]]) };
  let text = 'one', blob = 'b1';
  const deps = (): StaleDeps => ({ readPlanText: () => null, listFiles: () => ({ 'a.ts': blob }), reqTexts: (k) => (k === 'T-1' ? [{ id: 'R-1', text, ref: 'AC-1' }] : []) });
  const rows = refsUpdate(chain, ['T-1', 'T-2', 'T-3'].map((key) => ({ key, plans: [], files: key === 'T-1' ? { 'a.ts': 1 } : {} })), deps(), {}, null).rows;
  assert.equal(computeStale(chain, rows as never, deps()).stale.length, 0);
  text = 'one, reworded';
  assert.deepEqual(computeStale(chain, rows as never, deps()).stale.map((x) => [x.key, x.reasons]), [['T-1', ['reqs']]], 'the consumers T-2 and T-3 stay clean');
  assert.equal(computeStale(chain, rows as never, deps()).clean, 2);
  blob = 'b2';
  assert.deepEqual(computeStale(chain, rows as never, deps()).stale.map((x) => [x.key, x.reasons, x.via]), [['T-1', ['files', 'reqs'], null], ['T-2', ['producer_changed'], 'T-1'], ['T-3', ['producer_changed'], 'T-2']]);
});
