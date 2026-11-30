// `ingest docs` on a decisions-made list (K and D ids): decision nodes, affects links to the criteria the line cites, no second requirement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readNodeKind } from '../lib/ingest/write.ts';
import { checkStore } from '../lib/store2/check.ts';
import * as D from '../lib/ingest/decisions.ts';
import { readDecisionFormat, type DecisionFormat } from '../lib/ingest/formats.ts';
const { mapStatus } = D;
/** These tests use K and D ids: a project shape, set through decisions.id_pattern. */
const KD = readDecisionFormat({ decisions: { id_pattern: '[KD]\\d+' } }).fmt;
const parseDecisionRows = (t: string, f: DecisionFormat = KD) => D.parseDecisionRows(t, f);
const parseDecisionsList = (t: string, p: string, r: Parameters<typeof D.parseDecisionsList>[2] = [], f: DecisionFormat = KD) => D.parseDecisionsList(t, p, r, f);
import { fixture } from './helpers/doc-readers.ts';

const TABLE = `# Decisiones tomadas

Generado desde las especificaciones: no se edita a mano.

| ID | Decisión | Estado | Fuente |
|---|---|---|---|
| K1 | Retener pedidos grandes | Aceptada | widget-rules.md:12 CA1 |
| D2 | Etiqueta por paquete | decidido | "Se imprime una etiqueta por paquete" (widget-rules) |
| K3 | Tema sin criterio | Pendiente | gadget-rules.md CA9 |
| D4 | Id sin especificación | accepted | CA1 |
| K1 | Duplicado | accepted | CA2 |
`;
const BULLETS = '# Decisions made\n\n- K5: Use a queue for slow jobs — Status: accepted; Source: gadget-rules CA2\n- **D6** Drop the legacy export (rejected) Source: widget-rules:CA2\n';

const find = (ctx: never, ref: string) => readNodeKind(ctx, 'decision').find((n) => n.ref === ref);
const targets = (n: { id: string } | undefined) => ((((n ?? {}) as { links?: unknown }).links ?? []) as Array<{ rel: string; to: string; attrs: { why: string } }>);

test('a table list gives decision nodes with affects links to the cited criteria', async () => {
  const f = await (async () => { const x = fixture(); await x.specs(); x.put('docs/decisions-made.md', TABLE); return x; })();
  const before = readNodeKind(f.ctx, 'requirement');
  assert.equal(await f.run(['docs', 'docs/decisions-made.md']), 0);
  const ds = readNodeKind(f.ctx, 'decision');
  assert.deepEqual(ds.map((d) => d.ref).sort(), ['D2', 'D4', 'K1', 'K3']);
  assert.deepEqual(readNodeKind(f.ctx, 'requirement').map((r) => r.id), before.map((r) => r.id), 'no second requirement from a re-quoted line');
  const crit = (spec: string, ref: string) => String(before.find((r) => r.ref === ref && String(r.source).includes(spec))?.id);
  const k1 = find(f.ctx, 'K1');
  assert.deepEqual(targets(k1), [{ rel: 'affects', to: crit('widget', 'CA1'), to_type: 'requirement', attrs: { why: 'decision' } }]);
  assert.equal(k1?.status, 'accepted');
  assert.equal(k1?.status_text, 'Aceptada');
  assert.equal(k1?.spec_line, 'widget-rules.md:12 CA1');
  assert.equal(find(f.ctx, 'D2')?.status, 'accepted');
  assert.deepEqual(targets(find(f.ctx, 'D2')).map((l) => l.to), [crit('widget', 'CA2')], 'a quoted fragment links when one criterion of the cited spec holds it');
  assert.equal(find(f.ctx, 'K3')?.status, 'proposed');
  assert.ok(find(f.ctx, 'K3') && find(f.ctx, 'D4'), 'K3 and D4 exist');
  assert.deepEqual(targets(find(f.ctx, 'K3')), []);
  assert.deepEqual(targets(find(f.ctx, 'D4')), [], 'a bare id two specs hold is never picked');
  assert.match(f.out.join('\n'), /UNKNOWN_REF docs\/decisions-made\.md K3/);
  assert.match(f.out.join('\n'), /AMBIGUOUS_REF docs\/decisions-made\.md D4/);
  assert.match(f.out.join('\n'), /DUP_REF docs\/decisions-made\.md K1/);
  assert.deepEqual(checkStore(f.dir), []);
});

test('a second run writes the same nodes', async () => {
  const f = fixture(); await f.specs(); f.put('docs/decisions-made.md', TABLE);
  await f.run(['docs', 'docs/decisions-made.md']);
  const ids = readNodeKind(f.ctx, 'decision').map((d) => d.id);
  await f.run(['docs', 'docs/decisions-made.md']);
  assert.deepEqual(readNodeKind(f.ctx, 'decision').map((d) => d.id), ids);
  assert.match(f.out[0] ?? '', /\(created 0, changed 0, same 4\)/);
});

test('bullet lists read, English and Spanish status words map', async () => {
  const f = fixture(); await f.specs(); f.put('docs/decisions.md', BULLETS);
  await f.run(['docs', 'docs/decisions.md']);
  assert.equal(find(f.ctx, 'K5')?.status, 'accepted');
  assert.equal(find(f.ctx, 'D6')?.status, 'proposed', 'the status label was missing: the word in parentheses is not read');
  assert.equal(targets(find(f.ctx, 'K5')).length, 1);
  assert.equal(targets(find(f.ctx, 'D6')).length, 1);
  const words: Array<[string, string]> = [['Rechazada', 'rejected'], ['rejected', 'rejected'], ['reemplazada', 'superseded'], ['superseded', 'superseded'], ['deprecada', 'deprecated'], ['Resuelta', 'accepted'], ['Aprobada', 'accepted'], ['approved', 'accepted'],
    ['Pendiente de aprobación', 'proposed'], ['pending approval', 'proposed'], ['no aceptada', 'proposed'], ['not approved', 'proposed'], ['Parcialmente resuelta', 'proposed'], ['partially resolved', 'proposed'], ['unresolved', 'proposed'], ['OPEN', 'proposed']];
  for (const [w, st] of words) assert.equal(mapStatus(w), st, w);
});

test('Nygard and MADR records still read through ingest docs', async () => {
  const f = fixture();
  f.put('docs/adr/adr-0003-nygard.md', '# 3. Use a queue\n\n## Status\n\nAccepted\n\n## Decision\n\nWe use a queue.\n');
  f.put('docs/adr/adr-0005-madr.md', '---\nstatus: accepted\ndate: 2025-01-15\n---\n# Use a cache\n\n## Decision Outcome\n\nA cache.\n');
  await f.run(['docs', 'docs/adr/adr-0003-nygard.md', 'docs/adr/adr-0005-madr.md']);
  assert.equal(readNodeKind(f.ctx, 'decision').length, 2);
  assert.match(f.out[0] ?? '', /^ingested 2 decision\(s\)/);
});

test('same-basename lists in different folders keep their own decisions; a moved list is new ids', async () => {
  const f = fixture(); await f.specs();
  f.put('a/decisions.md', '| K1 | Uno | accepted | widget-rules CA1 |\n'); f.put('b/decisions.md', '| K1 | Dos | accepted | widget-rules CA2 |\n');
  await f.run(['docs', 'a/decisions.md', 'b/decisions.md']);
  const ds = readNodeKind(f.ctx, 'decision').filter((n) => n.ref === 'K1');
  assert.deepEqual(ds.map((d) => d.title).sort(), ['Dos', 'Uno']);
});

test('a decision record with a K or D row keeps its ADR reading; a list without ADR sections is a list', async () => {
  const f = fixture(); await f.specs();
  f.put('docs/adr/adr-0009-mix.md', '# 9. Use a queue\n\n## Status\n\nAccepted\n\n## Decision\n\n| K1 | not a list row | x | y |\n');
  f.put('docs/adr/adr-0010-bad.md', '## Context\n\nNo title heading, so the ADR reader says NOT_ADR.\n\n- K2 one row\n');
  await f.run(['docs', 'docs/adr/adr-0009-mix.md', 'docs/adr/adr-0010-bad.md']);
  const ds = readNodeKind(f.ctx, 'decision');
  assert.deepEqual(ds.map((d) => d.title), ['Use a queue'], 'the ADR is read as an ADR, no list node');
  assert.match(f.out.join('\n'), /NOT_ADR docs\/adr\/adr-0010-bad\.md/);
});

test('a row over the cap is ROW_TOO_LONG', () => {
  const r = parseDecisionsList(`| K1 | ${'x'.repeat(2100)} | a | b |\n| K2 | ok | accepted | |\n`, 'docs/l.md');
  assert.deepEqual(r.problems.filter((p) => p.code === 'ROW_TOO_LONG').map((p) => p.line), [1]);
  assert.deepEqual(r.nodes.map((n) => n.ref), ['K2']);
});

test('a cite with a stem after the id and one before it is not linked', () => {
  const reqs = [{ id: 'rw', ref: 'CA1', source: 'docs/specs/widget-rules.md#x' }, { id: 'rg', ref: 'CA1', source: 'docs/specs/gadget-rules.md#x' }];
  const ok = parseDecisionsList('| K1 | t | accepted | CA1 de gadget-rules |\n| K2 | t | accepted | widget-rules CA1 of gadget-rules |\n', 'docs/l.md', reqs);
  const link = (ref: string) => ((ok.nodes.find((n) => n.ref === ref) as { links?: Array<{ to: string }> } | undefined)?.links ?? []).map((l) => l.to);
  assert.ok(ok.nodes.length === 2, 'both decisions exist');
  assert.deepEqual(link('K1'), ['rg']);
  assert.deepEqual(link('K2'), []);
  assert.ok(ok.problems.some((p) => p.code === 'AMBIGUOUS_REF' && p.ref === 'K2'));
});

test('parseDecisionRows ignores prose, code fences and ids of other shapes; the defaults read DEC, ADR and D ids only', () => {
  const dflt = (t: string) => D.parseDecisionRows(t).rows.map((x) => x.ref);
  const r = parseDecisionRows('| K1 | a | b | c |\n```\n| K2 | x | y | z |\n```\nK3 plain text\n| DEC-4 | no | no | no |\n- D5 Title (accepted)\n');
  assert.deepEqual(r.rows.map((x) => x.ref), ['K1', 'D5'], 'with decisions.id_pattern [KD]\\d+');
  assert.deepEqual(dflt('| K11 | a |\n| TES-02 | a |\n| 4-DEC | a |\n```\n| D2 | a |\n```\n| DEC-4 | a |\n- D5 Title\n'), ['DEC-4', 'D5'], 'the defaults do not read K11, TES-02 or 4-DEC');
  assert.deepEqual(D.parseDecisionRows('| K11 | a |\n', readDecisionFormat({ decisions: { id_pattern: 'K\\d+' } }).fmt).rows.map((x) => x.ref), ['K11']);
  assert.equal(parseDecisionsList('| K1 | a | b |\n', 'docs/x.md').nodes[0]?.id.startsWith('D-'), true);
});

// ---- a generated list: one bullet per decision, headed by the spec stem, each bullet cites a spec line ----
const WIDGET_IDS = '# Widget Rules\n\n## Criterios de aceptación\n\n- CA1: Un pedido sobre el límite queda retenido, regla K7.\n- CA2: Se imprime una etiqueta por paquete. Decisión K70.\n';
const E40 = '- [L40](specs/widget-rules.md#L40) **Retención de pedidos.** ¿Qué pasa con un pedido grande? **Decisión tomada K7 (alpha):** se retiene hasta revisión, ver CA1. **Artículo respondido (2026-01-01):** texto largo que el spec ya tiene.';
const E52 = '- [L52](specs/widget-rules.md#L52) **Etiqueta.** ¿Cuántas etiquetas? **Decisión tomada:** una por paquete, sin id propio.';
const E61 = '- [L61](specs/widget-rules.md#L61) Sin título en negrita. **Decisión tomada (D9):** nada que enlazar.';
const E12 = '- [L12](specs/gadget-rules.md#L12) **Recibo.** ¿Se imprime? *Decisión tomada (D3).* Sí; criterio CA2 de gadget-rules.';
const E13 = '- [L13](specs/gadget-rules.md#L13) **Repetida.** Otra fila. **Decisión tomada K7:** repite el id en otro spec.';
const list = (...es: string[]) => `# Decisiones tomadas\n\nGenerado por \`scripts/decisions.mjs\`; no se edita a mano.\n\n${es.join('\n')}\n`;
const GEN_LIST = list(E40, E52, E61, E12, E13);
const withSpecs = async () => { const f = fixture(); await f.specs(); f.put('docs/specs/widget-rules.md', WIDGET_IDS); await f.run(['requirements', 'docs/specs/widget-rules.md', 'docs/specs/gadget-rules.md']); return f; };
const shift = (e: string, by: number) => e.replace(/\[L(\d+)\]\(([^)]*)#L(\d+)\)/, (_m, a, h, b) => `[L${Number(a) + by}](${h}#L${Number(b) + by})`);

test('a generated list gives one node per entry: ref only when an id is named, links only by the same id or a written criterion id, no decision text stored', async () => {
  const f = await withSpecs(); f.put('docs/decisiones-tomadas.md', GEN_LIST);
  assert.equal(await f.run(['docs', 'docs/decisiones-tomadas.md']), 0);
  const ds = readNodeKind(f.ctx, 'decision'), reqs = readNodeKind(f.ctx, 'requirement');
  assert.equal(ds.length, 5);
  const crit = (spec: string, ref: string) => String(reqs.find((r) => r.ref === ref && String(r.source).includes(spec))?.id);
  const at = (stem: string, line: number) => ds.find((d) => d.spec_line === `docs/specs/${stem}.md#L${line}`);
  const a = at('widget-rules', 40), b = at('widget-rules', 52), c = at('widget-rules', 61), d = at('gadget-rules', 12), e = at('gadget-rules', 13);
  assert.ok(a && b && c && d && e);
  assert.equal(a?.ref, 'K7'); assert.equal(a?.title, 'Retención de pedidos'); assert.equal(a?.status, 'accepted'); assert.equal(a?.status_text, 'Decisión tomada K7 (alpha)');
  assert.deepEqual(targets(a).map((l) => l.to), [crit('widget', 'CA1')]);
  assert.equal(b?.ref, undefined); assert.deepEqual(targets(b), []);
  assert.equal(c?.ref, 'D9'); assert.equal(c?.title, 'widget-rules L61');
  assert.deepEqual(targets(c), []);
  assert.equal(d?.ref, 'D3'); assert.deepEqual(targets(d).map((l) => l.to), [crit('gadget', 'CA2')]);
  assert.equal(e?.ref, 'K7', 'the same id in another spec is another decision'); assert.deepEqual(targets(e), [], 'gadget-rules has no criterion that names K7');
  assert.equal(JSON.stringify(ds).includes('texto largo'), false);
  assert.match(f.out[0] ?? '', /with id 4, linked 2, no link 3/);
  assert.match(f.out.join('\n'), /NO_LINK docs\/decisiones-tomadas\.md:\d+ widget-rules L52/);
  assert.deepEqual(checkStore(f.dir), []);
});

test('regeneration: shifted spec lines and reordered entries keep ids and nodes; a removed entry goes; an edited run writes nothing new', async () => {
  const f = await withSpecs(); f.put('docs/decisiones-tomadas.md', GEN_LIST);
  await f.run(['docs', 'docs/decisiones-tomadas.md']);
  const ids = readNodeKind(f.ctx, 'decision').map((d) => d.id).sort();
  await f.run(['docs', 'docs/decisiones-tomadas.md']);
  assert.match(f.out[0] ?? '', /created 0, changed 0, same 5/);
  f.put('docs/decisiones-tomadas.md', list(...[E13, E12, E61, E52, E40].map((e) => shift(e, 100))));
  await f.run(['docs', 'docs/decisiones-tomadas.md']);
  const ds = readNodeKind(f.ctx, 'decision');
  assert.deepEqual(ds.map((d) => d.id).sort(), ids, 'same ids, no stale node');
  assert.ok(ds.every((d) => /#L1\d\d$/.test(String(d.spec_line))), 'the line moved into spec_line');
  assert.equal(ds.reduce((n, d) => n + targets(d).length, 0), 2, 'no link piled up');
  f.put('docs/decisiones-tomadas.md', list(E40, E12));
  await f.run(['docs', 'docs/decisiones-tomadas.md']);
  assert.equal(readNodeKind(f.ctx, 'decision').length, 2, 'the removed entries went');
  assert.match(f.out[0] ?? '', /3 stale decision\(s\) removed/);
});

test('a repeated id inside one spec keeps both entries (the title tells them apart, in any order); the same title twice is DUP_REF, first kept', () => {
  const x = '- [L1](specs/widget-rules.md#L1) **Uno.** q **Decisión tomada K7:** a', y = '- [L2](specs/widget-rules.md#L2) **Dos.** q **Decisión tomada K7:** b';
  const reqs = [{ id: 'r1', ref: 'CA1', source: 'docs/specs/widget-rules.md#x' }];
  const a = parseDecisionsList(list(x, y), 'docs/l.md', reqs), b = parseDecisionsList(list(y, x), 'docs/l.md', reqs);
  assert.deepEqual(a.nodes.map((n) => n.id).sort(), b.nodes.map((n) => n.id).sort());
  assert.equal(a.nodes.length, 2);
  const d = parseDecisionsList(list(x, x.replace('L1', 'L9').replace('#L1', '#L9')), 'docs/l.md', reqs);
  assert.equal(d.nodes.length, 1);
  assert.deepEqual(d.problems.filter((p) => p.code === 'DUP_REF').length, 1);
});

test('status comes from the words after the answer marker: pending and negations are not accepted; a marker inside the question is not the answer', () => {
  const reqs = [{ id: 'r1', ref: 'CA1', source: 'docs/specs/widget-rules.md#x' }];
  const st = (body: string) => parseDecisionsList(list(`- [L1](specs/widget-rules.md#L1) ${body}`), 'docs/l.md', reqs).nodes[0]?.status;
  assert.equal(st('**T.** q **Decisión tomada K7:** se hace así'), 'accepted');
  assert.equal(st('**T.** q **Decisión tomada K7:** pendiente de aprobación'), 'proposed');
  assert.equal(st('**T.** q **Decisión tomada:** pending approval of the owner'), 'proposed');
  assert.equal(st('**T.** q No hay decisión tomada todavía.'), 'proposed');
  assert.equal(st('**T.** q Sin decisión tomada: se espera.'), 'proposed');
  assert.equal(st('**T.** q Aún no decisión tomada.'), 'proposed');
  assert.equal(st('**T.** q The owner has not decided.'), 'proposed');
  assert.equal(st('**T.** ¿Se confirma la decisión tomada en alpha? **Decisión tomada:** sí'), 'accepted', 'the marker inside the question is skipped, the answer is read');
  assert.equal(st('**T.** ¿Se confirma la decisión tomada en alpha?'), 'proposed', 'only a question');
  assert.equal(st('**T.** q indecisión tomada por la comisión'), 'proposed', 'no left word boundary, no marker');
});

test('hrefs: only a relative path to a stored spec links; a URL, an absolute or escaping path is BAD_HREF, no link, no spec_line', () => {
  const reqs = [{ id: 'r1', ref: 'CA1', source: 'docs/specs/widget-rules.md#x', text: 'regla K7' }];
  const one = (href: string) => parseDecisionsList(list(`- [L1](${href}#L1) **T.** q **Decisión tomada K7:** ok`), 'docs/l.md', reqs);
  const ok = one('specs/widget-rules.md');
  assert.deepEqual([(ok.nodes[0] as { links?: unknown[] }).links?.length, ok.nodes[0]?.spec_line], [1, 'docs/specs/widget-rules.md#L1']);
  for (const h of ['https://x.example/widget-rules.md', '/etc/widget-rules.md', '../../../widget-rules.md', 'file:widget-rules.md', 'specs/other.md']) {
    const r = one(h), n = r.nodes[0] as { links?: unknown[]; spec_line?: string };
    assert.equal(n.links, undefined, h);
    assert.ok(r.problems.some((p) => p.code === 'BAD_HREF'), h);
    assert.ok(!/^[a-z]+:|^\//i.test(n.spec_line ?? ''), `no URL in spec_line: ${h}`);
  }
});

test('a long generated line without a closing parenthesis is rejected fast', () => {
  const t0 = Date.now();
  const r = parseDecisionRows(`- [L1](${'a'.repeat(19990)}\n- [L2](${'b/'.repeat(9000)}\n`);
  assert.ok(Date.now() - t0 < 200);
  assert.equal(r.rows.length, 0);
  assert.deepEqual(parseDecisionRows(`- [L1](x/${'a'.repeat(30000)}.md#L1) **T.** q\n`).long, [1]);
});

test('both shapes are read by content: a table list and a generated list in one reader', () => {
  const r = parseDecisionRows(`${TABLE}\n- [L5](specs/x-y.md#L5) **Algo.** Decisión tomada K9: ok\n`);
  assert.deepEqual(r.rows.map((x) => x.ref), ['K1', 'D2', 'K3', 'D4', 'K9']);
  assert.equal(r.rows[4]?.gen?.fragment, 'L5'); // 2.3.3: the fragment as written, not a line number
  assert.equal(parseDecisionRows('# Notas\n\n- [L5](otra.txt#L5) no es un spec\n').rows.length, 0);
});

test('a generated entry whose id is in no criterion text is NO_LINK; the same id as a whole word only', () => {
  const reqs = [{ id: 'r1', ref: 'CA1', source: 'docs/specs/widget-rules.md#x', text: 'regla K70 aplica' }, { id: 'r2', ref: 'CA2', source: 'docs/specs/widget-rules.md#x', text: 'regla K7 aplica' }, { id: 'r3', ref: 'CA1', source: 'docs/specs/gadget-rules.md#x', text: 'regla K7 aplica' }];
  const r = parseDecisionsList(list('- [L1](specs/widget-rules.md#L1) **T.** q **Decisión tomada K7:** x', '- [L2](specs/widget-rules.md#L2) **U.** q **Decisión tomada K8:** x'), 'docs/l.md', reqs);
  const link = (n: number) => ((r.nodes[n] as { links?: Array<{ to: string }> }).links ?? []).map((l) => l.to);
  assert.deepEqual(link(0), ['r2']);
  assert.deepEqual(link(1), []);
  assert.deepEqual(r.problems.filter((p) => p.code === 'NO_LINK').map((p) => p.ref), ['K8']);
});

// 2.3.4: a row that starts with an id the pattern refuses (`K1` under the default) is reported, not skipped silently
test('a table row or bullet whose id the decisions pattern refuses is UNREAD_ID; with the pattern set it is read', () => {
  const list = '# Decisions made\n\n| ID | Decision | Status |\n|---|---|---|\n| K1 | Hold big orders | accepted |\n| D2 | Label each parcel | accepted |\n| CA3 | not a decision | x |\n\n- K4: Theme. Status: pending\n- Plain bullet without an id\n';
  const dflt = D.parseDecisionsList(list, 'docs/decisions-made.md');
  assert.deepEqual(dflt.nodes.map((n) => n.ref), ['D2']);
  assert.deepEqual(dflt.problems.filter((p) => p.code === 'UNREAD_ID').map((p) => `${p.ref}:${p.line}`), ['K1:5', 'K4:9'], 'a criteria id and a plain bullet are not reported');
  const kd = parseDecisionsList(list, 'docs/decisions-made.md');
  assert.deepEqual(kd.nodes.map((n) => n.ref).sort(), ['D2', 'K1', 'K4']);
  assert.ok(!kd.problems.some((p) => p.code === 'UNREAD_ID'));
});
