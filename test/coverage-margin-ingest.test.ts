// Coverage margin for the document readers added in 2.3: the alias and rules parsers on odd input, and the conflict, decision and rules
// listings of the command side, over synthetic text only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aliasesOf } from '../lib/ingest/alias.ts';
import { filesNamed, parseRulesDoc } from '../lib/ingest/rules.ts';
import { conflictLines } from '../src/commands/conflicts-io.ts';
import { reqLite } from '../src/commands/decisions-io.ts';
import { fixture } from './helpers/doc-readers.ts';
import { openStore } from '../lib/planstore.ts';
import { ingestDecisionLists } from '../src/commands/decisions-io.ts';

test('aliasesOf reads a missing text as empty, falls back to the default id pattern when the given one is too long or does not compile, and stops at the cap', () => {
  assert.deepEqual(aliasesOf(undefined as never), []);
  assert.deepEqual(aliasesOf('Alias: CA2', 'CA1', 'x'.repeat(201)), ['CA2']);
  assert.deepEqual(aliasesOf('Alias: CA2', 'CA1', '(unclosed'), ['CA2']);
  assert.deepEqual(aliasesOf('Alias: CA1, CA2', 'CA1'), ['CA2']);
  const many = `Alias: ${Array.from({ length: 12 }, (_, i) => `CA${i + 10}`).join(', ')}`;
  assert.equal(aliasesOf(many).length, 8);
});

test('filesNamed refuses a URL, an absolute path, a dotted-up path, an over-long token and a slash word with odd characters', () => {
  assert.deepEqual(filesNamed('`https://x.test/a.md` `/etc/a.md` `../a.md` `src/ok.ts` `a/b$c` `dir/plain` `README.md` `.`'), ['README.md', 'dir/plain', 'src/ok.ts']);
  assert.deepEqual(filesNamed(`\`${"a/".repeat(120)}x\``), []);
  assert.deepEqual(filesNamed('mira `./a/b.ts` y `../a/b.ts`'), ['a/b.ts']);
});

test('parseRulesDoc: too large, front matter, both fence kinds, continuation lines, a path that is not a source, and an over-long rule', () => {
  assert.equal(parseRulesDoc('x'.repeat(2 * 1024 * 1024), 'AGENTS.md').problems[0]?.code, 'TOO_LARGE');
  const text = ['---', 'title: x', '---', '- Never write secrets into the repository files', '  and also never log them anywhere', '', '```', '- Fenced bullet that is not a rule at all', '```', '~~~', '- Tilde fenced bullet that is not a rule', '~~~', '- Another rule with enough words here'].join('\n');
  const r = parseRulesDoc(text, 'AGENTS.md');
  assert.deepEqual(r.nodes.map((n) => n.text), ['Never write secrets into the repository files and also never log them anywhere', 'Another rule with enough words here']);
  const abs = parseRulesDoc('- A rule read from an absolute path source\n', '/abs/AGENTS.md');
  assert.equal(abs.nodes.length, 1);
  assert.equal(abs.nodes[0]?.source, undefined);
  const long = parseRulesDoc(`- ${'palabra '.repeat(300)}\n  ${'otra '.repeat(10)}\n  ${'mas '.repeat(10)}\n`, 'AGENTS.md');
  assert.equal(long.nodes.length, 1);
  const unterminated = parseRulesDoc('---\n- Rule inside a front matter that never closes\n', 'AGENTS.md');
  assert.equal(unterminated.problems[0]?.code, 'NO_RULES');
});

test('conflictLines prints the defaults for a bare finding and caps its refs and its count', () => {
  const bare = conflictLines([{ id: 'a' } as never], 5)[0] as string;
  assert.match(bare, /^CONFLICT candidate \? <-> \? \(finding\)$/);
  const refs = conflictLines([{ id: 'a', state: 'open', left: 'L', right: 'R', origin: 'errata', refs: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'] } as never], 5)[0] as string;
  assert.match(refs, /^CONFLICT open L <-> R refs r1,r2,r3,r4,r5,r6 \(errata\)$/);
  assert.match(conflictLines([{ id: 'a', refs: [] } as never], 5)[0] as string, /^CONFLICT candidate \? <-> \? \(finding\)$/);
  assert.equal(conflictLines([{ id: 'a' }, { id: 'b' }] as never, 1).length, 1);
});

test('reqLite keeps only the string fields', () => {
  assert.deepEqual(reqLite({ id: 'x', ref: 1, source: 2, text: 3, scope: 4, status: 5 } as never), { id: 'x' });
  assert.deepEqual(reqLite({ id: 'x', ref: 'R', source: 's', text: 't', scope: 'c', status: 'ok' } as never), { id: 'x', ref: 'R', source: 's', text: 't', scope: 'c', status: 'ok' });
});

test('ingest rules: a ticket with no ref row, a ref row with a bad files value, a problem line, the line cap and a dropped rule that keeps its status', async () => {
  const f = fixture({}, { plan: true });
  const rules = Array.from({ length: 25 }, (_, i) => `- Rule number ${i} has several words in it\n`).join('');
  f.put('AGENTS.md', `${rules}- Rule number 0 has several words in it\n`);
  const store = openStore({ dir: f.dir, root: f.root });
  store.addRows('ticket', [{ key: 'sp:p/1', summary: 'A', epic: '', sp: 1 }, { key: 'sp:p/2', summary: 'B', epic: '', sp: 1 }]);
  store.addRows('ref', [{ key: 'sp:p/1', plans: [], files: ['a.ts'] }, { key: 'sp:p/9', plans: [], files: { 'a.ts': 'edit' } }, { key: 'sp:p/2', plans: [], files: { 'a.ts': 'edit' } }]);
  assert.equal(await f.run(['rules', 'AGENTS.md']), 0);
  assert.match(f.out.join('\n'), /rules: 25 cross-cutting rule/);
  f.put('EMPTY.md', '# Nada\n');
  assert.equal(await f.run(['rules', 'EMPTY.md']), 0);
  assert.match(f.out.join('\n'), /NO_RULES/);
  const many = Array.from({ length: 22 }, (_, i) => `- Rule number ${i} has several words in it\n`).join('');
  f.put('DUP.md', `${many}${many}`);
  await f.run(['rules', 'DUP.md']);
  assert.match(f.out.join('\n'), /\.\.\. 2 more/);
});

test('ingest decisions list: problem lines with and without a line and a ref, and the per-code cap', async () => {
  const f = fixture(); await f.specs();
  ingestDecisionLists(f.ctx, [{ rel: 'docs/big.md', text: 'x'.repeat(2 * 1024 * 1024) }]);
  assert.match(f.out.join('\n'), /TOO_LARGE docs\/big\.md/);
  f.out.length = 0;
  const rows = Array.from({ length: 7 }, (_, i) => `| K${i + 1} | Tema ${i} | Aceptada | widget-rules.md CA9 |`).join('\n');
  f.put('docs/decisions-made.md', `# Decisiones tomadas\n\n| ID | Decisión | Estado | Fuente |\n|---|---|---|---|\n${rows}\n`);
  assert.equal(await f.run(['docs', 'docs/decisions-made.md']), 0);
  const out = f.out.join('\n');
  assert.match(out, /UNKNOWN_REF docs\/decisions-made\.md K\d/);
  assert.match(out, /\.\.\. 2 more UNKNOWN_REF/);
});
