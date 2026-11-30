// `ingest errata`: one finding per errata row, heuristic candidates that are never resolved, STALE_REF, idempotence, pruning, bounds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readNodeKind, updateNodes } from '../lib/ingest/write.ts';
import { checkStore } from '../lib/store2/check.ts';
import * as E from '../lib/ingest/errata.ts';
import { readDecisionFormat } from '../lib/ingest/formats.ts';
const { CONFLICT_RE } = E;
/** These tests use K and D decision ids: a project shape, set through decisions.id_pattern. */
const KD = readDecisionFormat({ decisions: { id_pattern: '[KD]\\d+' } }).fmt;
const parseErrata = (t: string, p: string, r: Parameters<typeof E.parseErrata>[2] = [], d: Parameters<typeof E.parseErrata>[3] = [], o: Parameters<typeof E.parseErrata>[4] = {}) => E.parseErrata(t, p, r, d, { decisionFormat: KD, ...o });
import { fixture } from './helpers/doc-readers.ts';

const ERRATA = `# Fe de erratas

| ID | Línea de la especificación | Corrección |
|---|---|---|
| E1 | widget-rules.md:5 | CA1 dice "sobre el límite"; debe decir "igual o sobre el límite" (también CA2) |
| E2 | gadget-rules.md línea 7 | The receipt text of CA2 is wrong |
| E3 | widget-rules.md:9 | CA77 no existe en la versión vigente |
| E4 | widget-rules.md | Sin criterio nombrado |
| E5 | gadget-rules.md:3 | CA1 de widget-rules debe decir otra cosa |
| E1 | widget-rules.md:6 | Fila repetida |

Notas:

- CA1 de widget-rules contradice la decisión K1 sobre el límite.
- The weight in gadget-rules CA2 does not match the label.
- CA1 of gadget-rules contradicts K1 as written.
- CA2 de widget-rules fue corregido en la versión 3.
- CA2 de widget-rules no contradice K1.
- CA1 de widget-rules contradice K1 (estado: resuelto).
- widget-rules CA1 of gadget-rules does not match the label.
- Una línea con errata pero sin ningún id.
- CA55 contradicts the budget table.
`;
const DECISIONS = '# Decisiones\n\n| ID | Decisión | Estado | Fuente |\n|---|---|---|---|\n| K1 | Retener | Aceptada | widget-rules.md CA1 |\n';

async function setup() {
  const f = fixture(); await f.specs(); f.put('docs/decisions-made.md', DECISIONS); f.put('docs/errata.md', ERRATA);
  await f.run(['docs', 'docs/decisions-made.md']);
  return f;
}
type L = Array<{ rel: string; to: string; attrs: { why: string } }>;
const links = (n: { id: string }): L => ((n as { links?: L }).links ?? []);
const must = <T>(v: T | undefined, what: string): T => { assert.ok(v !== undefined, `${what} exists`); return v as T; };

test('each table row is one finding: conflict, left spec line, right errata line, refs, open, affects erratum', async () => {
  const f = await setup();
  assert.equal(await f.run(['errata', 'docs/errata.md']), 0);
  const fs = readNodeKind(f.ctx, 'finding'), reqs = readNodeKind(f.ctx, 'requirement');
  const e1 = must(fs.find((n) => n.ref === 'E1'), 'E1');
  assert.equal(e1.kind, 'conflict');
  assert.equal(e1.state, 'open', 'a table row is a stated correction: open');
  assert.equal(e1.origin, 'erratum');
  assert.equal(e1.left, 'docs/specs/widget-rules.md:5', 'the first E1 row is kept');
  assert.match(String(e1.right), /^docs\/errata\.md:\d+$/);
  assert.deepEqual(e1.refs, ['widget-rules:CA1', 'widget-rules:CA2']);
  const crit = (ref: string, spec: string) => String(reqs.find((r) => r.ref === ref && String(r.source).includes(spec))?.id);
  assert.deepEqual(links(e1), [crit('CA1', 'widget'), crit('CA2', 'widget')].sort().map((to) => ({ rel: 'affects', to, to_type: 'requirement', attrs: { why: 'erratum' } })));
  const e2 = must(fs.find((n) => n.ref === 'E2'), 'E2');
  assert.deepEqual(links(e2).map((l) => l.to), [crit('CA2', 'gadget')], 'the row spec qualifies a bare id');
  assert.equal(e2.left, 'docs/specs/gadget-rules.md:7');
  const e3 = must(fs.find((n) => n.ref === 'E3'), 'E3');
  assert.deepEqual(links(e3), [], 'CA77 is not stored');
  const e5 = must(fs.find((n) => n.ref === 'E5'), 'E5');
  assert.deepEqual(links(e5).map((l) => l.to), [crit('CA1', 'widget')], 'a stem right after the id wins over the stem of the row');
  assert.deepEqual(e5.refs, ['widget-rules:CA1', 'spec:gadget-rules'], 'the stem of the row is text, the criterion is qualified by the stem next to it');
  const text = f.out.join('\n');
  assert.match(text, /STALE_REF docs\/errata\.md:\d+ widget-rules:CA77/);
  assert.match(text, /NO_REF docs\/errata\.md:\d+/);
  assert.match(text, /DUP_REF docs\/errata\.md:\d+ E1/);
  assert.deepEqual(checkStore(f.dir), []);
});

test('candidates: conflict word plus an id; both sides; negated, settled and word-only lines are not candidates; never resolved', async () => {
  const f = await setup();
  await f.run(['errata', 'docs/errata.md']);
  const reqs = readNodeKind(f.ctx, 'requirement');
  const cs = readNodeKind(f.ctx, 'finding').filter((n) => n.origin === 'heuristic');
  assert.equal(cs.length, 3, 'contradice, does not match, contradicts (cross-spec); not corregido, no contradice, resuelto, errata-only, stale, competing');
  for (const c of cs) { assert.equal(c.state, 'candidate'); assert.equal(c.kind, 'conflict'); assert.match(String(c.left), /^docs\/errata\.md:\d+$/); assert.ok(typeof c.right === 'string' && c.right.length > 0, 'the other side is listed'); }
  const k1 = must(cs.find((c) => (c.refs as string[]).join() === 'widget-rules:CA1,K1'), 'the widget candidate');
  assert.ok(links(k1).every((l) => l.attrs.why === 'candidate'));
  const gad = must(cs.find((c) => (c.refs as string[]).join() === 'gadget-rules:CA1,K1'), 'the gadget candidate (stem after the id)');
  assert.ok(links(gad).some((l) => l.to === String(reqs.find((r) => r.ref === 'CA1' && String(r.source).includes('gadget'))?.id)));
  const text = f.out.join('\n');
  assert.match(text, /CANDIDATE docs\/errata\.md:\d+ contradice refs widget-rules:CA1,K1 vs docs\/specs\/widget-rules\.md \(a lead, not a fact\)/);
  assert.match(text, /STALE_REF docs\/errata\.md:\d+ CA55/);
  assert.match(text, /AMBIGUOUS_REF docs\/errata\.md:\d+ CA1/, 'two different specs around one id');
  assert.match(text, /nothing was resolved, confirmed or dropped/);
  assert.ok(!readNodeKind(f.ctx, 'finding').some((n) => n.origin === 'heuristic' && n.state !== 'candidate'));
});

test('a second run gives the same ids and count', async () => {
  const f = await setup();
  await f.run(['errata', 'docs/errata.md']);
  const ids = readNodeKind(f.ctx, 'finding').map((n) => n.id).sort();
  assert.ok(ids.length >= 8);
  await f.run(['errata', 'docs/errata.md']);
  assert.deepEqual(readNodeKind(f.ctx, 'finding').map((n) => n.id).sort(), ids);
  assert.match(f.out[0] ?? '', new RegExp(`errata: ${ids.length} finding\\(s\\) \\(created 0, changed 0, same ${ids.length}\\)`));
});

test('a reworded candidate replaces the old one; a candidate the owner changed and a table finding stay', async () => {
  const f = await setup();
  await f.run(['errata', 'docs/errata.md']);
  const before = readNodeKind(f.ctx, 'finding'), cands = before.filter((n) => n.origin === 'heuristic');
  const settled = must(cands.find((c) => (c.refs as string[]).join() === 'gadget-rules:CA1,K1'), 'the gadget candidate');
  updateNodes(f.ctx, (t) => { t.write('finding', { ...settled, state: 'dismissed' }); });
  f.put('docs/errata.md', ERRATA.replace('CA1 de widget-rules contradice la decisión K1 sobre el límite.', 'CA1 de widget-rules contradice la decisión K1 en otro sentido.').replace('- CA1 of gadget-rules contradicts K1 as written.\n', ''));
  await f.run(['errata', 'docs/errata.md']);
  const after = readNodeKind(f.ctx, 'finding'), now = after.filter((n) => n.origin === 'heuristic');
  assert.equal(now.length, 3, 'one reworded (old removed, new added), the dismissed one stays, the gadget-rules line of the cross-spec candidate is gone but its node was changed by the owner');
  assert.ok(!now.some((n) => String(n.text).includes('sobre el límite')), 'the old wording is gone');
  assert.ok(now.some((n) => String(n.text).includes('en otro sentido')));
  assert.equal(must(after.find((n) => n.id === settled.id), 'the dismissed finding').state, 'dismissed');
  assert.equal(after.filter((n) => n.origin === 'erratum').length, before.filter((n) => n.origin === 'erratum').length);
  assert.match(f.out[0] ?? '', /1 candidate\(s\) no longer found removed/);
});

test('same-basename documents in different folders do not collide', async () => {
  const f = await setup();
  f.put('a/errata.md', '| E1 | widget-rules.md:1 | CA1 uno |\n'); f.put('b/errata.md', '| E1 | widget-rules.md:2 | CA1 dos |\n');
  await f.run(['errata', 'a/errata.md', 'b/errata.md']);
  const e1 = readNodeKind(f.ctx, 'finding').filter((n) => n.ref === 'E1');
  assert.equal(e1.length, 2);
  assert.ok(!f.out.join('\n').includes('ID_COLLISION'));
});

test('a row or line over the cap is ROW_TOO_LONG and read in bounded time', async () => {
  const f = await setup();
  const big = 'CA1 '.repeat(25000);
  f.put('docs/big.md', `| E9 | widget-rules.md | ${big} |\n- ${big} contradice K1\n`);
  const t0 = Date.now();
  await f.run(['errata', 'docs/big.md']);
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
  assert.match(f.out.join('\n'), /ROW_TOO_LONG docs\/big\.md:1 E9/);
  assert.match(f.out.join('\n'), /ROW_TOO_LONG docs\/big\.md:2/);
  assert.equal(readNodeKind(f.ctx, 'finding').length, 0);
  const t1 = Date.now();
  parseErrata(`- ${'CA1 de widget-rules '.repeat(95)} contradice K1\n`, 'x.md', [{ id: 'r1', ref: 'CA1', source: 'docs/specs/widget-rules.md#x' }]);
  assert.ok(Date.now() - t1 < 500);
});

test('each conflict word is detected; a line without an id, a negated line and a settled line are ignored', () => {
  const reqs = [{ id: 'r1', ref: 'CA1', source: 'docs/specs/widget-rules.md#x', text: 'a' }];
  for (const w of ['contradice', 'contradicts', 'no coincide', 'does not match']) {
    assert.ok(CONFLICT_RE.test(`CA1 ${w} algo`), w);
    assert.equal(parseErrata(`- CA1 ${w} algo\n`, 'docs/n.md', reqs).candidates.length, 1, w);
    assert.equal(parseErrata(`- esto ${w} algo\n`, 'docs/n.md', reqs).candidates.length, 0, `${w} without an id`);
  }
  for (const w of ['corregido', 'errata']) assert.ok(!CONFLICT_RE.test(`CA1 ${w}`), `${w} is not a conflict word`);
  for (const l of ['CA1 no contradice nada', 'CA1 does not contradict it', 'CA1 contradice X (resuelto)', 'CA1 contradicts X: applied', 'CA1 contradice X, cerrado']) assert.equal(parseErrata(`- ${l}\n`, 'docs/n.md', reqs).candidates.length, 0, l);
  assert.equal(parseErrata('- CA1 se cumple\n', 'docs/n.md', reqs).candidates.length, 0, 'an id without a conflict word');
  assert.equal(parseErrata('```\nCA1 contradice\n```\n', 'docs/n.md', reqs).candidates.length, 0, 'a fenced line');
});

// ---- the real shape: `| E1 | Where | Wrong | Correct (source) |` inside a mixed document (here a register with other tables) ----
const MIXED = `# Preguntas abiertas

| ID | Estado | Texto |
|---|---|---|
| TES-01 | OPEN | Una pregunta |

## 1. Errors found

| # | Where | Wrong | Correct (source) |
|---|---|---|---|
| E1 | **Built code** \`src/core/rules.ts:121\` (\`LIMIT\`), widget spec Q1 | Texto CA2 equivocado | Texto correcto (Ley 1) |
| E2 | K5 (decisions doc), gadget-rules CA2 | Una cosa | Otra cosa |
| E3 | decision D3 and CA1 de widget-rules | Algo | Otro algo con CA2 |
| E4 | plan notes, CA99, K77 | x | y |

## 2. Más tarde

| Dónde | Incorrecto | Correcto |
|---|---|---|
| E5 | ignorado: la cabecera no trae # | a | b |

| ID | Dónde está | Incorrecto | Correcto |
|---|---|---|---|
| E6 | gadget-rules.md:9 | mal | bien |
`;
const GEN = '# Decisiones tomadas\n\n## widget-rules (2)\n\n- [L40](specs/widget-rules.md#L40) **Retención.** q **Decisión tomada K5:** ok\n- [L41](specs/widget-rules.md#L41) **Otra.** q **Decisión tomada K6:** ok\n- [L50](specs/gadget-rules.md#L50) **Sin id.** q **Decisión tomada:** ok\n';

test('a Where/Wrong/Correct table inside a register: one finding per row, open, K and D ids link to decision nodes, stems and code paths are text', async () => {
  const f = await setup(); f.put('docs/decisiones-tomadas.md', GEN);
  await f.run(['docs', 'docs/decisiones-tomadas.md']);
  f.put('docs/registro.md', MIXED);
  assert.equal(await f.run(['errata', 'docs/registro.md']), 0);
  const fs = readNodeKind(f.ctx, 'finding').filter((n) => n.source === 'docs/registro.md'), reqs = readNodeKind(f.ctx, 'requirement'), decs = readNodeKind(f.ctx, 'decision');
  assert.deepEqual(fs.map((n) => n.ref).sort(), ['E1', 'E2', 'E3', 'E4', 'E5', 'E6'], 'every row whose first cell is E<n> counts, whatever the header');
  assert.ok(fs.every((n) => n.origin === 'erratum' && n.state === 'open' && n.kind === 'conflict'));
  const e = (r: string) => must(fs.find((n) => n.ref === r), r);
  const crit = (spec: string, ref: string) => String(reqs.find((r) => r.ref === ref && String(r.source).includes(spec))?.id);
  assert.deepEqual(links(e('E1')), [], 'a code path and a stem by prefix link to nothing');
  assert.ok((e('E1').refs as string[]).includes('spec:widget-rules'), 'the unique stem prefix is recorded as text');
  assert.ok(!JSON.stringify(e('E1').refs).includes('121'), 'the path is not a ref');
  assert.match(String(e('E1').left), /rules\.ts:121/, 'the path stays as text in the left side');
  const k1 = decs.filter((d) => d.ref === 'K5').map((d) => d.id).sort();
  assert.equal(k1.length, 1, 'one decision node carries K5');
  assert.deepEqual(links(e('E2')).filter((l) => l.attrs.why === 'erratum').map((l) => l.to).sort(), [...k1, crit('gadget', 'CA2')].sort());
  assert.deepEqual((e('E2').refs as string[]).filter((x) => x.startsWith('K')), ['K5'], 'the id is recorded');
  assert.deepEqual(links(e('E3')).map((l) => l.to).sort(), [crit('widget', 'CA1')], 'only the Where cell is read for ids; D3 is not stored');
  assert.deepEqual(links(e('E4')), [], 'CA99 is bare and stored nowhere');
  assert.equal(e('E6').left, 'docs/specs/gadget-rules.md:9');
  assert.match(f.out.join('\n'), /STALE_REF docs\/registro\.md:\d+ K77/);
  assert.deepEqual(checkStore(f.dir), []);
});

const readText = async (f: { root: string }, rel: string) => (await import('node:fs')).readFileSync(`${f.root}/${rel}`, 'utf8');
const tablesOnly = async (f: ReturnType<typeof fixture>, rel: string) => (await import('../src/commands/errata-io.ts')).ingestErrata(f.ctx as never, [{ rel, text: await readText(f, rel) }], { tablesOnly: true });

test('a K or D id in Where links to its decision node when exactly one holds it; two lists with the id is AMBIGUOUS_REF and no link; a header without the id column; no heuristic leads from a tables-only read', async () => {
  const f = await setup(); f.put('docs/decisiones-tomadas.md', `${GEN}- [L60](specs/widget-rules.md#L60) **Repetido.** q **Decisión tomada K1:** ok\n`);
  await f.run(['docs', 'docs/decisiones-tomadas.md']);
  f.put('docs/registro.md', `| Dónde | Incorrecto | Correcto |\n|---|---|---|\n| E1 | K5, gadget | a | b |\n| E2 | K1 | a | b |\n\n- CA1 de widget-rules contradice la decisión K5.\n`);
  await tablesOnly(f, 'docs/registro.md');
  const fs = readNodeKind(f.ctx, 'finding'), e = (r: string) => must(fs.find((n) => n.ref === r), r);
  assert.deepEqual(fs.map((n) => n.origin), ['erratum', 'erratum'], 'the conflict line in prose is not read as a lead');
  const k5 = readNodeKind(f.ctx, 'decision').filter((d) => d.ref === 'K5').map((d) => d.id);
  assert.deepEqual(links(e('E1')).map((l) => l.to), k5, 'one node holds K5');
  assert.equal(e('E1').text, 'a | b', 'Where is the cell after the id even when the header has no id column');
  assert.deepEqual(links(e('E2')), [], 'K1 is in the table list and in a generated list: no guess');
  assert.match(f.out.join('\n'), /AMBIGUOUS_REF docs\/registro\.md:\d+ K1/);
  assert.deepEqual(checkStore(f.dir), []);
});

test('--as tables: a table counts only when its header names Wrong and Correct; a register with E-prefixed ids creates nothing', async () => {
  const f = await setup();
  f.put('docs/reg.md', '| ID | Estado | Texto |\n|---|---|---|\n| E1 | OPEN | una pregunta |\n| E2 | OPEN | otra |\n');
  await tablesOnly(f, 'docs/reg.md');
  assert.equal(readNodeKind(f.ctx, 'finding').length, 0);
  await f.run(['errata', 'docs/errata.md']);
  assert.ok(readNodeKind(f.ctx, 'finding').filter((n) => n.origin === 'erratum').length >= 4, 'the legacy 3-column shape is read in an errata file');
});

test('an erratum stored as candidate by 2.3.0 becomes open, a state a person set stays; a row removed from the table goes unless a person changed its state (KEPT_STATE)', async () => {
  const f = await setup();
  await f.run(['errata', 'docs/errata.md']);
  const rows = readNodeKind(f.ctx, 'finding').filter((n) => n.origin === 'erratum');
  const e1 = must(rows.find((n) => n.ref === 'E1'), 'E1'), e2 = must(rows.find((n) => n.ref === 'E2'), 'E2'), e3 = must(rows.find((n) => n.ref === 'E3'), 'E3');
  updateNodes(f.ctx, (t) => { t.write('finding', { ...e1, state: 'candidate' }); t.write('finding', { ...e2, state: 'closed' }); });
  await f.run(['errata', 'docs/errata.md']);
  let now = readNodeKind(f.ctx, 'finding');
  assert.equal(must(now.find((n) => n.id === e1.id), 'e1').state, 'open');
  assert.equal(must(now.find((n) => n.id === e2.id), 'e2').state, 'closed');
  f.put('docs/errata.md', ERRATA.split('\n').filter((l) => !/^\| E[23] /.test(l)).join('\n'));
  await f.run(['errata', 'docs/errata.md']);
  now = readNodeKind(f.ctx, 'finding');
  assert.ok(!now.some((n) => n.id === e3.id), 'E3 is no longer in the table: removed');
  assert.ok(now.some((n) => n.id === e2.id && n.state === 'closed'), 'E2 was closed by a person: kept');
  assert.match(f.out.join('\n'), /KEPT_STATE docs\/errata\.md E2 closed/);
  assert.match(f.out[0] ?? '', /1 erratum row\(s\) no longer in the table removed/);
});

test('an errata table is read by its first column, whatever the file; ids are stable and a second run changes nothing', async () => {
  const f = await setup(); f.put('docs/registro.md', MIXED);
  await f.run(['errata', 'docs/registro.md']);
  const ids = readNodeKind(f.ctx, 'finding').map((n) => n.id).sort();
  await f.run(['errata', 'docs/registro.md']);
  assert.deepEqual(readNodeKind(f.ctx, 'finding').map((n) => n.id).sort(), ids);
  assert.match(f.out[0] ?? '', /same \d+\)/);
  assert.match(f.out[0] ?? '', /created 0, changed 0/);
});

test('parseErrata: a generic word (plan) never names a spec by prefix; a prefix of fewer than 4 letters or of two stems names none', () => {
  const reqs = [{ id: 'a', ref: 'CA1', source: 'docs/specs/planner-widgets.md#x' }, { id: 'b', ref: 'CA1', source: 'docs/specs/gadget-billing.md#x' }, { id: 'c', ref: 'CA1', source: 'docs/specs/gadget-special.md#x' }, { id: 'd', ref: 'CA1', source: 'docs/specs/sprocket.md#x' }];
  const t = (where: string) => parseErrata(`| # | Where | Wrong | Correct |\n|---|---|---|---|\n| E1 | ${where} | x | y |\n`, 'docs/r.md', reqs).nodes[0]?.refs;
  assert.deepEqual(t('plan notes'), []);
  assert.deepEqual(t('gadg notes'), [], 'two stems share the prefix');
  assert.deepEqual(t('spr notes'), [], 'three letters');
  assert.deepEqual(t('Sprocket notes'), ['spec:sprocket']);
  assert.deepEqual(t('gadget-b notes'), ['spec:gadget-billing']);
});
