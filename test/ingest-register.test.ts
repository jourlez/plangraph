// Decision register reader: parseRegister / mergeRegisters / resolveRegisterRefs (pure) and `plangraph ingest registers` (command).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseRegister, mergeRegisters, statusOf, resolveRegisterRefs } from '../lib/ingest/register.ts';
import { commands } from '../src/commands/ingest.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { openStore } from '../lib/planstore.ts';

const ES = ['| ID | Área | Decisión pendiente | Estado | Responsable |', '|----|------|--------------------|--------|-------------|',
  '| TES-01 | Módulo | Definir el cierre mensual | RESUELTO | Ana Prueba |', '| TES-02 | Módulo | Definir la moneda del reporte, ver gadget-rules:CA2 | PARCIAL | |',
  '| LEG-03 | Legal | Revisar el plazo legal | OPEN-LEGAL | Legal |', '| LEG-04 | Legal | Aplicar la reforma | APLICADO | |'].join('\n');
const EN = ['| Id | Question | Status | Owner |', '| --- | --- | --- | --- |', '| ABC-1 | Pick the retention period | RESOLVED | Sam Example |', '| ABC-2 | Confirm the vendor | OPEN-OWNER | Sam Example |',
  '| ABC-3 | Apply the patch | APPLIED | |', '| ABC-4 | Review limits | PARTIAL | |', '| ABC-5 | Open item | Open | |'].join('\n');

test('status words in both languages, accents, punctuation, OPEN-* variants and spaced phrases', () => {
  for (const w of ['RESOLVED', 'APPLIED', 'Resuelto', 'APLICADO', 'cerrado', '**RESOLVED** (see K3)', 'Done', 'RESOLVED.', '[RESOLVED]', 'Resuelto—', 'Resuelto\u2013', '`APPLIED`', '_Aplicado_!', '/RESOLVED/']) assert.equal(statusOf(w), 'done', w);
  for (const w of ['PARTIAL', 'OPEN', 'OPEN-OWNER', 'OPEN-LEGAL', 'ABIERTO-LEGAL', 'parcial', 'Pendiente', 'EN CURSO', 'En curso', 'IN PROGRESS', 'IN-PROGRESS', 'Open (owner)', 'Blocked']) assert.equal(statusOf(w), 'open', w);
  // an open word anywhere keeps the item open: a close is never inferred over it
  for (const w of ['APLICADO (OPEN-LEGAL)', 'RESOLVED (pending legal review)', 'Resuelto, parcial', 'APPLIED - partial', 'RESUELTO (pendiente de firma)', 'CLOSED / blocked']) assert.equal(statusOf(w), 'open', w);
  for (const w of ['MAYBE', '', 'RESOLVEDISH', '??']) assert.equal(statusOf(w), null, w);
});

test('Spanish rows: ids, statuses with the original word, owner, area', () => {
  const r = parseRegister(ES, 'docs/decisiones-pendientes.md');
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.items.map((i) => [i.ref, i.status, i.status_text, i.area, i.owner ?? null]), [
    ['TES-01', 'done', 'RESUELTO', 'TES', 'Ana Prueba'], ['TES-02', 'open', 'PARCIAL', 'TES', null], ['LEG-03', 'open', 'OPEN-LEGAL', 'LEG', 'Legal'], ['LEG-04', 'done', 'APLICADO', 'LEG', null]]);
  assert.equal(r.items[0]?.text, 'Definir el cierre mensual');
});
test('English rows', () => {
  const r = parseRegister(EN, 'docs/open-items.md');
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.items.map((i) => [i.ref, i.status, i.status_text]), [['ABC-1', 'done', 'RESOLVED'], ['ABC-2', 'open', 'OPEN-OWNER'], ['ABC-3', 'done', 'APPLIED'], ['ABC-4', 'open', 'PARTIAL'], ['ABC-5', 'open', 'Open']]);
});
test('rows with other first cells, prose and fenced tables are not register rows; a table with no register row is one UNREADABLE_ROW', () => {
  const t = ['| Nota | x |', '|---|---|', '| Ver K12 | y |', '', 'TES-09 | in prose | OPEN', '', '```', '| TES-08 | fenced | OPEN |', '```'].join('\n');
  const r = parseRegister(t, 'a.md');
  assert.deepEqual(r.items, []);
  assert.deepEqual(r.problems, [{ code: 'UNREADABLE_ROW', file: 'a.md', line: 1, detail: 'table without register rows' }]);
  assert.deepEqual(parseRegister('just text\nTES-09 | in prose | OPEN\n', 'a.md'), { items: [], problems: [] });
});
test('a table without outer pipes is read when an alignment row shows it is a table', () => {
  const t = ['Id | Text | Status', '---|---|---', 'TES-01 | Definir | RESOLVED', 'TES-02 | Otro | OPEN-LEGAL', '', 'ABC-1 | prose line | OPEN'].join('\n');
  const r = parseRegister(t, 'a.md');
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.items.map((i) => [i.ref, i.status, i.line]), [['TES-01', 'done', 3], ['TES-02', 'open', 4]]);
  const bad = parseRegister(['Id | Text', '---|---', 'x | y'].join('\n'), 'a.md');
  assert.deepEqual(bad.problems.map((p) => p.code), ['UNREADABLE_ROW']);
});
test('no status header: only a cell that is a status word alone is the status', () => {
  const r = parseRegister(['| Id | Text | Who |', '|---|---|---|', '| TES-05 | Decidido el canal de pago | Ana |', '| TES-06 | x | RESOLVED |', '| TES-07 | y | EN CURSO |'].join('\n'), 'a.md');
  assert.deepEqual(r.items.map((i) => [i.ref, i.status, i.status_text]), [['TES-05', 'open', ''], ['TES-06', 'done', 'RESOLVED'], ['TES-07', 'open', 'EN CURSO']]);
  assert.deepEqual(r.problems.map((p) => `${p.code} ${p.ref}`), ['UNKNOWN_STATUS TES-05']);
  const withHeader = parseRegister(['| Id | Text | Estado |', '|---|---|---|', '| TES-05 | Decidido el canal | APLICADO (OPEN-LEGAL) |'].join('\n'), 'a.md');
  assert.deepEqual([withHeader.items[0]?.status, withHeader.items[0]?.status_text], ['open', 'APLICADO (OPEN-LEGAL)']);
});
test('long punctuation runs and many lines stay linear', () => {
  const run = '(((' + '<'.repeat(8000) + '))),,,'.repeat(10) + '.'.repeat(8000), t0 = Date.now();
  const rows = Array.from({ length: 300 }, (_, i) => `| ABC-${i + 1} | ${run} gadget-rules:CA1 ${'*_`'.repeat(2000)} | OPEN |`);
  const r = parseRegister(['| Id | Text | Status |', '|---|---|---|', ...rows].join('\n'), 'a.md');
  assert.ok(r.items.length + r.problems.length > 0);
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
});

test('problems: UNREADABLE_ROW and UNKNOWN_STATUS; the item is kept open, never closed on a guess', () => {
  const t = ['| Id | Text | Status |', '|---|---|---|', '| TES-01 | alpha | MAYBE |', '| TES-02 |', '| tes-03 | lower | OPEN |', '| TES-04b | near | OPEN |', '| TES-05 | no status words | -- |'].join('\n');
  const r = parseRegister(t, 'a.md');
  assert.deepEqual(r.problems.map((p) => `${p.code} ${p.ref}`).sort(), ['UNKNOWN_STATUS TES-01', 'UNKNOWN_STATUS TES-05', 'UNREADABLE_ROW TES-02', 'UNREADABLE_ROW TES-04b', 'UNREADABLE_ROW tes-03']);
  assert.deepEqual(r.items.map((i) => [i.ref, i.status]), [['TES-01', 'open'], ['TES-05', 'open']]);
});
test('a table without a status header uses a status word found in the row', () => {
  const r = parseRegister(['| Id | Text | |', '|---|---|---|', '| ABC-1 | something | RESOLVED |'].join('\n'), 'a.md');
  assert.deepEqual(r.items.map((i) => [i.status, i.status_text]), [['done', 'RESOLVED']]);
});
test('a pipe inside a cell, escaped, stays in the text', () => {
  const r = parseRegister(['| Id | Text | Status |', '|---|---|---|', '| ABC-1 | a \\| b | OPEN |'].join('\n'), 'a.md');
  assert.equal(r.items[0]?.text, 'a | b');
});

// ---- merge ----
const item = (ref: string, file: string, text = 't', status: 'open' | 'done' = 'open') => ({ ref, area: 'ABC', text, status, status_text: status === 'open' ? 'OPEN' : 'RESOLVED', file, line: 1, refs: [] });
test('merged copy and parts: the part wins and the merged copy is reported once', () => {
  const m = mergeRegisters([{ file: 'docs/all.md', items: [item('ABC-1', 'docs/all.md', 'old'), item('ABC-2', 'docs/all.md'), item('ABC-3', 'docs/all.md')] }, { file: 'docs/p1.md', items: [item('ABC-1', 'docs/p1.md', 'new', 'done'), item('ABC-2', 'docs/p1.md')] }]);
  assert.deepEqual(m.items.map((i) => [i.ref, i.file, i.text]), [['ABC-1', 'docs/p1.md', 'new'], ['ABC-2', 'docs/p1.md', 't'], ['ABC-3', 'docs/all.md', 't']]);
  assert.deepEqual(m.problems, [{ code: 'DUPLICATE_SOURCE', file: 'docs/all.md', detail: '2 id(s) also in parts' }]);
});
test('same id with different content in two parts, or twice in one file, is AMBIGUOUS_ID and makes no item; identical rows are one item', () => {
  const m = mergeRegisters([{ file: 'a.md', items: [item('ABC-1', 'a.md', 'x'), item('ABC-2', 'a.md'), item('ABC-2', 'a.md', 'other'), item('ABC-3', 'a.md')] }, { file: 'b.md', items: [item('ABC-1', 'b.md', 'y'), item('ABC-3', 'b.md'), item('ABC-7', 'b.md')] }]);
  assert.deepEqual(m.items.map((i) => i.ref), ['ABC-3', 'ABC-7']);
  assert.deepEqual(m.problems.map((p) => `${p.code} ${p.ref} ${p.detail}`), ['AMBIGUOUS_ID ABC-1 in several documents', 'AMBIGUOUS_ID ABC-2 twice in one document']);
});

test('area-letter ids with a kind letter (R-Q1, CT-Q10, P-C3) are register ids; one-letter ids with only digits are not', () => {
  const r = parseRegister('| id | status | text |\n|---|---|---|\n| R-Q1 | OPEN | uno |\n| CT-Q10 | RESOLVED | dos |\n| P-C3 | PENDIENTE | tres |\n| T-1 | OPEN | no es id |\n| ABC-QXY9 | OPEN | no |\n', 'docs/r.md');
  assert.deepEqual(r.items.map((i) => [i.ref, i.area, i.status]), [['R-Q1', 'R', 'open'], ['CT-Q10', 'CT', 'done'], ['P-C3', 'P', 'open']]);
  assert.deepEqual(r.problems.map((p) => `${p.code} ${p.ref}`), ['UNREADABLE_ROW ABC-QXY9'], 'a near id (three kind letters) is reported, never dropped silently; T-1 is no id and no near id');
});
test('an annex row (same id, no status cell, other table) never contradicts the register row that has a status', () => {
  const doc = '| id | source | text | status |\n|---|---|---|---|\n| FIN-15 | a.md:1 | Pregunta | RESOLVED - APPLIED |\n\n## Annex\n\n| id | file:line | suggested wording |\n|---|---|---|\n| FIN-15 | a.md:1 | «texto nuevo» |\n';
  const r = parseRegister(doc, 'docs/f.md');
  assert.equal(r.items.length, 2);
  const m = mergeRegisters([{ file: 'docs/f.md', items: r.items }]);
  assert.deepEqual(m.items.map((i) => [i.ref, i.status, i.text]), [['FIN-15', 'done', 'Pregunta']]);
  assert.deepEqual(m.problems, []);
  const two = mergeRegisters([{ file: 'a.md', items: [item('ABC-1', 'a.md', 'x'), item('ABC-1', 'a.md', 'y')] }]);
  assert.equal(two.problems[0]?.code, 'AMBIGUOUS_ID', 'two rows that both have a status and differ still disagree');
});
test('a merged copy made of numbered prose (no ids) makes no second set: only the parts give items', () => {
  const tj = parseRegister('# Todo junto\n\n1. **Quién licita** [K22]\n2. Otra cosa\n\n| Bucket | Items |\n|---|---|\n| **1. Decidir** | 21 |\n', 'docs/TODO-JUNTO.md');
  const part = parseRegister('| id | status | text |\n|---|---|---|\n| TES-01 | OPEN | uno |\n', 'docs/tes.md');
  assert.equal(tj.items.length, 0);
  const m = mergeRegisters([{ file: 'docs/TODO-JUNTO.md', items: tj.items }, { file: 'docs/tes.md', items: part.items }]);
  assert.deepEqual(m.items.map((i) => i.ref), ['TES-01']);
  assert.deepEqual(m.problems, []);
});

// ---- refs ----
const REQS = [{ id: 'r1', ref: 'CA1', source: 'docs/specs/gadget-rules.md#acceptance-criteria' }, { id: 'r2', ref: 'CA2', source: 'docs/specs/gadget-rules.md#acceptance-criteria' }, { id: 'r3', ref: 'CA2', source: 'docs/specs/other.md#acceptance-criteria' }, { id: 'r4', ref: 'PIX-CA1', source: 'docs/specs/other.md#acceptance-criteria' }];
test('qualified refs and prefixed refs resolve like trace; a bare ref after a weak stem word, and the rest, is reported, never linked', () => {
  const p = parseRegister(['| Id | Text | Status |', '|---|---|---|',
    '| ABC-1 | see gadget-rules:CA2 and other CA2 | OPEN |', '| ABC-2 | docs/specs/gadget-rules.md:CA1, PIX-CA1 | OPEN |', '| ABC-3 | gadget-rules:CA99 and ZZZ-CA4 | OPEN |', '| ABC-4 | bare CA1 and ABC-1 and unknown-stem CA2 | OPEN |', '| ABC-5 | per gadget-rules CA1 | OPEN |'].join('\n'), 'a.md');
  const r = resolveRegisterRefs(p.items, REQS);
  assert.deepEqual(r.links.map((l) => `${l.from}>${l.to}`).sort(), ['ABC-1>r2', 'ABC-2>r1', 'ABC-2>r4', 'ABC-5>r1']);
  assert.deepEqual(r.problems.map((x) => `${x.code} ${x.ref} ${x.detail}`).sort(), ['UNRESOLVED_REF ABC-1 other CA2', 'UNRESOLVED_REF ABC-3 ZZZ-CA4', 'UNRESOLVED_REF ABC-3 gadget-rules:CA99']);
});
test('a common word that happens to be a spec stem never links a bare ref', () => {
  const reqs = [{ id: 'p1', ref: 'CA1', source: 'docs/specs/plan.md#x' }, { id: 'p2', ref: 'CA1', source: 'docs/specs/data-model.md#x' }];
  const r = resolveRegisterRefs(parseRegister(['| Id | Text | Status |', '|---|---|---|', '| ABC-1 | the plan CA1 and data-model CA1 | OPEN |'].join('\n'), 'a.md').items, reqs);
  assert.deepEqual(r.links, [{ from: 'ABC-1', to: 'p2' }]); // data-model: 10 characters with a hyphen
  assert.deepEqual(r.problems.map((x) => `${x.code} ${x.detail}`), ['UNRESOLVED_REF plan CA1']);
});
test('a ref found in two specs of one stem is ambiguous', () => {
  const dup = [...REQS, { id: 'r5', ref: 'CA1', source: 'docs/other/gadget-rules.md#x' }];
  const r = resolveRegisterRefs(parseRegister(['| Id | Text | Status |', '|---|---|---|', '| ABC-1 | gadget-rules:CA1 | OPEN |'].join('\n'), 'a.md').items, dup);
  assert.deepEqual([r.links, r.problems.map((x) => x.code)], [[], ['AMBIGUOUS_REF']]);
});

// ---- command ----
const bases: string[] = [];
after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });
const run = (ctx: never, positionals: string[], values: object = {}) => (commands.ingest as { run: (c: never, a: never) => unknown }).run(ctx, { values, positionals } as never);
async function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-register-'))); bases.push(root);
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir); adoptPlanDir(dir);
  const out: string[] = [], clock = { at: '2026-11-29T00:00:00Z' };
  const ctx = { root, cwd: root, dir, flags: {}, env: {}, config: () => ({}), now: () => new Date(clock.at), io: { out: (s: string) => out.push(s), err: () => {}, raw: (s: string) => out.push(s), outBlock: (l: string[]) => out.push(...l) } } as never;
  const put = (rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  put('docs/specs/gadget-rules.md', '# Gadget Rules\n\n## Acceptance criteria\n\n- CA1: The gadget logs.\n- CA2: The gadget stops.\n');
  assert.equal(await run(ctx, ['requirements', 'docs/specs/gadget-rules.md']), 0);
  put('docs/decisiones-pendientes.md', ES);
  const store = () => openStore({ dir, root });
  out.length = 0;
  return { ctx, clock, dir, root, out, put, store, items: () => store().readKind('openitem', { defaults: false }), links: () => store().readKind('link', { defaults: false }) as Array<Record<string, unknown>> };
}
test('registers writes open items in the open-items shape, closes done ones once and links affects with why register', async () => {
  const f = await fixture();
  assert.equal(await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md']), 0);
  assert.match(f.out[0] as string, /^ingested 4 register item\(s\) from 1 document\(s\) \(created 4, changed 0, same 0; 2 closed, 2 open\); 1 affects link\(s\)$/);
  const by = Object.fromEntries(f.items().map((r) => [r.key, r]));
  assert.deepEqual([by['TES-01']?.kind, by['TES-01']?.status, by['TES-01']?.closed_at, by['TES-01']?.status_text], ['register', 'done', '2026-11-29', 'RESUELTO']);
  assert.deepEqual([by['TES-02']?.status, by['TES-02']?.status_text, by['TES-02']?.owner, by['TES-02']?.area], ['open', 'PARCIAL', 'unassigned', 'TES']);
  assert.equal(by['LEG-03']?.status_text, 'OPEN-LEGAL');
  const reqs = openStore({ dir: f.dir, root: f.root }).readKind('requirement', { defaults: false });
  const ca2 = reqs.find((r) => r.ref === 'CA2')?.id;
  assert.deepEqual(f.links().filter((l) => l.rel === 'affects'), [{ from: 'TES-02|register', from_type: 'openitem', rel: 'affects', to: ca2, to_type: 'requirement', attrs: { why: 'register' } }]);
  // second run: nothing changes, the close date stays
  f.out.length = 0;
  f.clock.at = '2026-12-30T00:00:00Z';
  assert.equal(await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md']), 0);
  assert.match(f.out[0] as string, /created 0, changed 0, same 4/);
  assert.equal(f.items().find((r) => r.key === 'TES-01')?.closed_at, '2026-11-29');
});
test('a changed status closes and reopens; a dropped ref loses its link; open-items keeps the items', async () => {
  const f = await fixture();
  await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md']);
  f.put('docs/decisiones-pendientes.md', ES.replace('RESUELTO', 'PARCIAL').replace('PARCIAL | |\n', 'RESUELTO | |\n').replace(', ver gadget-rules:CA2', ''));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md']), 0);
  const by = Object.fromEntries(f.items().map((r) => [r.key, r]));
  assert.deepEqual([by['TES-01']?.status, by['TES-01']?.closed_at], ['open', undefined]);
  assert.equal(by['TES-02']?.status, 'done');
  assert.deepEqual(f.links().filter((l) => l.rel === 'affects'), []);
  const OI = await import('../lib/openitems.ts');
  const text = openStore({ dir: f.dir, root: f.root }).readText('openitem', { bare: true }) ?? '';
  const kept = OI.reconcileItems(OI.parseItems(text) as never, []);
  assert.equal(kept.filter((i: { kind: string }) => i.kind === 'register').length, 4);
});
test('a merged copy, an ambiguous id and an unresolved ref are reported fenced; the node is not made for the ambiguous id', async () => {
  const f = await fixture();
  f.put('docs/part.md', ['| Id | Text | Status |', '|---|---|---|', '| TES-01 | Definir el cierre mensual | RESUELTO |'].join('\n'));
  f.put('docs/part2.md', ['| Id | Text | Status |', '|---|---|---|', '| ABC-9 | one | OPEN |', '| ABC-9 | two | OPEN |', '| ABC-8 | gadget-rules:CA77 | OPEN |'].join('\n'));
  assert.equal(await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md', 'docs/part.md', 'docs/part2.md']), 0);
  const text = f.out.join('\n');
  assert.match(text, /DUPLICATE_SOURCE decisiones-pendientes\.md 1 id\(s\) also in parts/);
  assert.match(text, /AMBIGUOUS_ID part2\.md ABC-9 twice in one document/);
  assert.match(text, /UNRESOLVED_REF part2\.md ABC-8 gadget-rules:CA77/);
  assert.ok(/^<untrusted /m.test(text), 'problem lines are fenced');
  assert.ok(!f.items().some((r) => r.key === 'ABC-9'));
  assert.equal(f.items().find((r) => r.key === 'TES-01')?.doc, 'docs/part.md');
});
test('an id that is also a ticket key is ambiguous and is not written', async () => {
  const f = await fixture();
  f.store().addRows('ticket', [{ key: 'TES-02', summary: 's', epic: '', sp: 1 }]);
  await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md']);
  assert.ok(f.out.join('\n').includes('AMBIGUOUS_ID decisiones-pendientes.md:5 TES-02') || /AMBIGUOUS_ID decisiones-pendientes\.md TES-02 also a ticket key/.test(f.out.join('\n')), f.out.join('\n'));
  assert.ok(!f.items().some((r) => r.key === 'TES-02'));
});
test('problem lines are budgeted: at most 10 per type without -v', async () => {
  const f = await fixture();
  f.put('docs/many.md', ['| Id | Text | Status |', '|---|---|---|', ...Array.from({ length: 30 }, (_, i) => `| ABC-${i + 1} | t | ??? |`)].join('\n'));
  await run(f.ctx, ['registers', 'docs/many.md']);
  assert.equal(f.out.filter((l) => l.startsWith('UNKNOWN_STATUS')).length, 10);
  assert.ok(f.out.some((l) => l === '... 20 more UNKNOWN_STATUS (-v prints all)'));
  f.out.length = 0;
  await run(f.ctx, ['registers', 'docs/many.md'], { verbose: true });
  assert.equal(f.out.filter((l) => l.startsWith('UNKNOWN_STATUS')).length, 30);
});
test('usage errors: no file, --prune, a file outside the repository', async () => {
  const f = await fixture();
  for (const [pos, vals] of [[['registers'], {}], [['registers', 'docs/decisiones-pendientes.md'], { prune: true }], [['registers', '../outside.md'], {}], [['registers', 'docs/missing.md'], {}]] as const) {
    await assert.rejects(async () => run(f.ctx, [...pos], vals), (e: { code?: string }) => e.code === 'USAGE');
  }
});

test('two registers in separate runs: a different document with the same id never overwrites the stored row; a part replaces a stored merged copy; a merged copy never replaces a stored part', async () => {
  const f = await fixture();
  await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md']);
  f.put('docs/other.md', ['| Id | Text | Status |', '|---|---|---|', '| TES-01 | Otro texto distinto | OPEN |', '| ABC-1 | nuevo | OPEN |'].join('\n'));
  f.out.length = 0;
  await run(f.ctx, ['registers', 'docs/other.md']);
  assert.match(f.out.join('\n'), /AMBIGUOUS_ID other\.md TES-01 also in docs\/decisiones-pendientes\.md; stored row kept/);
  const tes = f.items().find((r) => r.key === 'TES-01');
  assert.deepEqual([tes?.doc, tes?.status, tes?.text], ['docs/decisiones-pendientes.md', 'done', 'Definir el cierre mensual']);
  assert.ok(f.items().some((r) => r.key === 'ABC-1'));
  // a part (subset of the stored document) replaces the stored copy
  f.put('docs/part.md', ['| Id | Text | Status |', '|---|---|---|', '| TES-01 | Definir el cierre mensual (parte) | RESUELTO |'].join('\n'));
  await run(f.ctx, ['registers', 'docs/part.md']);
  assert.equal(f.items().find((r) => r.key === 'TES-01')?.doc, 'docs/part.md');
  // the merged copy run again: it is reported once and does not take the item back
  f.out.length = 0;
  await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md']);
  assert.match(f.out.join('\n'), /DUPLICATE_SOURCE decisiones-pendientes\.md 1 id\(s\) also in stored parts/);
  assert.equal(f.items().find((r) => r.key === 'TES-01')?.doc, 'docs/part.md');
  // a stored document that is gone: the item follows the new file
  fs.rmSync(path.join(f.root, 'docs/part.md'));
  await run(f.ctx, ['registers', 'docs/other.md']);
  assert.equal(f.items().find((r) => r.key === 'TES-01')?.doc, 'docs/other.md');
});
test('a changed run keeps closed_by, close_note and extra fields, and an owner a person set; a reopened item loses its close fields', async () => {
  const f = await fixture();
  await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md']);
  const rows = f.items();
  f.store().addRows('openitem', [
    { ...(rows.find((r) => r.key === 'TES-01') as object), closed_by: 'zed', close_note: 'checked', tag: 'keep' },
    { ...(rows.find((r) => r.key === 'LEG-03') as object), owner: 'Pat Person', owner_src: undefined },
  ] as never);
  f.put('docs/decisiones-pendientes.md', ES.replace('Definir el cierre mensual', 'Definir el cierre del mes').replace('| OPEN-LEGAL | Legal |', '| OPEN-LEGAL | Otro Dueno |'));
  await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md']);
  const by = Object.fromEntries(f.items().map((r) => [r.key, r]));
  assert.deepEqual([by['TES-01']?.text, by['TES-01']?.closed_by, by['TES-01']?.close_note, by['TES-01']?.tag, by['TES-01']?.closed_at], ['Definir el cierre del mes', 'zed', 'checked', 'keep', '2026-11-29']);
  assert.equal(by['LEG-03']?.owner, 'Pat Person');
  // the register's own owner follows the register
  f.put('docs/decisiones-pendientes.md', ES.replace('| RESUELTO | Ana Prueba |', '| RESUELTO | Bea Prueba |'));
  await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md']);
  assert.equal(f.items().find((r) => r.key === 'TES-01')?.owner, 'Bea Prueba');
  // reopen
  f.put('docs/decisiones-pendientes.md', ES.replace('RESUELTO', 'PARCIAL'));
  await run(f.ctx, ['registers', 'docs/decisiones-pendientes.md']);
  const re = f.items().find((r) => r.key === 'TES-01');
  assert.deepEqual([re?.status, re?.closed_at, re?.closed_by, re?.close_note, re?.tag], ['open', undefined, undefined, undefined, 'keep']);
});
