// `ingest rules`: rule lists as cross-cutting requirement nodes (RULE-n), linked to the tasks that touch the files they name, and left out of
// the `covered C of T` count of `ingest trace`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readNodeKind } from '../lib/ingest/write.ts';
import { checkStore } from '../lib/store2/check.ts';
import { filesNamed, fileMatches, parseRulesDoc } from '../lib/ingest/rules.ts';
import { openStore } from '../lib/planstore.ts';
import { fixture } from './helpers/doc-readers.ts';

const RULES = `# Reglas de implementación

- Todo contenido público debe estar en español neutro.
- Cada herramienta nueva necesita su entrada en \`apps/web/lib/tool-access.ts\` (el test falla si falta).
- Documentos de cliente se guardan en almacenamiento privado, nunca en rutas públicas.
- Short rule
  - nested detail that is not a rule of its own
- Never write the token in files; see docs/jira/CHANGELOG.md for the history of mistakes.

Texto suelto que no es una regla.

| a | b |
|---|---|
`;
const PLAN = '# Widget Plan\n\n**Goal:** G.\n\n**Spec:** docs/specs/widget-rules.md\n\n---\n\n### Task 1: Copy\n\n**Spec coverage:** CA1\n\n- [ ] **Step 1: Copy**\n';

test('list items become cross-cutting requirements RULE-n; headings, prose, tables and short items are not rules', () => {
  const r = parseRulesDoc(RULES, 'AGENTS.md');
  assert.deepEqual(r.nodes.map((n) => n.ref), ['RULE-1', 'RULE-2', 'RULE-3', 'RULE-4']);
  for (const n of r.nodes) { assert.equal(n.scope, 'cross-cutting'); assert.equal(n.kind, 'free'); assert.equal(n.source, 'AGENTS.md#rules'); }
  assert.deepEqual([...r.files.values()].flat().sort(), ['apps/web/lib/tool-access.ts', 'docs/jira/CHANGELOG.md']);
  assert.equal(parseRulesDoc('# Nada\n\nSolo prosa.\n', 'x.md').problems[0]?.code, 'NO_RULES');
});

test('rules with the same first 40 characters are separate; an identical rule is DUP_RULE with the ref of the first', () => {
  const head = 'Every public page must state the organization name configured in settings';
  const r = parseRulesDoc(`- ${head} for the footer.\n- ${head} for the header.\n- ${head}  for the FOOTER.\n`, 'AGENTS.md');
  assert.deepEqual(r.nodes.map((n) => n.ref), ['RULE-1', 'RULE-2']);
  assert.equal(new Set(r.nodes.map((n) => n.id)).size, 2);
  assert.deepEqual(r.problems, [{ code: 'DUP_RULE', ref: 'RULE-1', message: 'a rule with the same text as RULE-1 is skipped' }]);
  const swapped = parseRulesDoc(`- ${head} for the header.\n- ${head} for the footer.\n`, 'AGENTS.md');
  assert.deepEqual(swapped.nodes.map((n) => n.id).sort(), r.nodes.map((n) => n.id).sort(), 'a reordered list keeps its ids');
});

test('filesNamed and fileMatches', () => {
  assert.deepEqual(filesNamed('usa `src/a.ts`, `npm test` y docs/b.md; no https://x.test/c.md ni `../etc.md`'), ['docs/b.md', 'src/a.ts']);
  assert.ok(fileMatches('apps/web/lib/a.ts', 'lib/a.ts'), 'the named path ends with the task path');
  assert.ok(!fileMatches('lib/a.ts', 'apps/web/lib/a.ts'), 'not the other direction');
  assert.ok(!fileMatches('docs/jira/CHANGELOG.md', 'CHANGELOG.md'), 'a bare file name matches only itself');
  assert.ok(fileMatches('CHANGELOG.md', 'CHANGELOG.md'));
  assert.ok(fileMatches('apps/web/', 'apps/web/lib/a.ts'));
  assert.ok(!fileMatches('a.ts', 'apps/web/lib/ba.ts'));
});

test('the command stores the rules and links the tasks that list a file the rule names; a second run is the same', async () => {
  const f = fixture({}, { plan: true }); f.put('AGENTS.md', RULES);
  const store = openStore({ dir: f.dir, root: f.root });
  store.addRows('ticket', [{ key: 'sp:p/1', summary: 'Tool', epic: '', sp: 1 }, { key: 'sp:p/2', summary: 'Other', epic: '', sp: 1 }]);
  store.addRows('ref', [{ key: 'sp:p/1', plans: [], files: { 'apps/web/lib/tool-access.ts': 'edit' } }, { key: 'sp:p/2', plans: [], files: { 'src/other.ts': 'edit' } }]);
  assert.equal(await f.run(['rules', 'AGENTS.md']), 0);
  assert.match(f.out[0] ?? '', /^rules: 4 cross-cutting rule\(s\) \(created 4, changed 0, same 0\), 1 affects link\(s\) to tasks$/);
  const rs = readNodeKind(f.ctx, 'requirement'), r2 = rs.find((n) => n.ref === 'RULE-2');
  assert.ok(r2, 'RULE-2 exists');
  assert.deepEqual(r2.links, [{ rel: 'affects', to: 'sp:p/1', to_type: 'ticket', attrs: { why: 'rule' } }]);
  const r1 = rs.find((n) => n.ref === 'RULE-1');
  assert.ok(r1, 'RULE-1 exists');
  assert.equal(r1.links, undefined);
  assert.deepEqual(checkStore(f.dir), []);
  await f.run(['rules', 'AGENTS.md']);
  assert.match(f.out[0] ?? '', /\(created 0, changed 0, same 4\)/);
});

test('a cross-cutting rule is not an orphan in covered C of T and has its own line', async () => {
  const f = fixture({}, { plan: true }); await f.specs(); f.put('AGENTS.md', RULES);
  f.put('docs/superpowers/plans/widget.md', PLAN);
  const store = openStore({ dir: f.dir, root: f.root });
  store.addRows('ticket', [{ key: 'sp:widget/1', summary: 'Copy', epic: '', sp: 1 }]);
  store.addRows('ref', [{ key: 'sp:widget/1', plans: [{ plan: 'docs/superpowers/plans/widget.md', task: '1' }], files: {} }]);
  await f.run(['trace']);
  const without = f.out.join('\n');
  assert.match(without, /covered 1 of 4 requirement\(s\)/);
  assert.ok(!/cross-cutting/.test(without));
  await f.run(['rules', 'AGENTS.md']);
  await f.run(['trace']);
  const text = f.out.join('\n');
  assert.match(text, /covered 1 of 4 requirement\(s\)/, 'the denominator does not change');
  assert.match(text, /cross-cutting rules: 4 \(constraints on all work, not counted in covered 1 of 4\)/);
  assert.ok(!/ORPHAN RULE-/.test(text) && !/orphans by spec: .*AGENTS/.test(text));
});
