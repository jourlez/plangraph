// `ingest errata`: one finding per errata row, heuristic candidates that are never resolved, STALE_REF, idempotence, pruning, bounds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readNodeKind, updateNodes } from '../lib/ingest/write.ts';
import { checkStore } from '../lib/store2/check.ts';
import { CONFLICT_RE, parseErrata } from '../lib/ingest/errata.ts';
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

test('each table row is one finding: conflict, left spec line, right errata line, refs, candidate, affects erratum', async () => {
  const f = await setup();
  assert.equal(await f.run(['errata', 'docs/errata.md']), 0);
  const fs = readNodeKind(f.ctx, 'finding'), reqs = readNodeKind(f.ctx, 'requirement');
  const e1 = must(fs.find((n) => n.ref === 'E1'), 'E1');
  assert.equal(e1.kind, 'conflict');
  assert.equal(e1.state, 'candidate');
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
  assert.deepEqual(e5.refs, ['widget-rules:CA1']);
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
  assert.ok(!readNodeKind(f.ctx, 'finding').some((n) => n.state !== 'candidate'));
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
