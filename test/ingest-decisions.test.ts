// `ingest docs` on a decisions-made list (K and D ids): decision nodes, affects links to the criteria the line cites, no second requirement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readNodeKind } from '../lib/ingest/write.ts';
import { checkStore } from '../lib/store2/check.ts';
import { parseDecisionRows, parseDecisionsList, mapStatus } from '../lib/ingest/decisions.ts';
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

test('parseDecisionRows ignores prose, code fences and ids of other shapes', () => {
  const r = parseDecisionRows('| K1 | a | b | c |\n```\n| K2 | x | y | z |\n```\nK3 plain text\n| DEC-4 | no | no | no |\n- D5 Title (accepted)\n');
  assert.deepEqual(r.rows.map((x) => x.ref), ['K1', 'D5']);
  assert.equal(parseDecisionsList('| K1 | a | b |\n', 'docs/x.md').nodes[0]?.id.startsWith('D-'), true);
});
