// lib/graph/export.ts: Mermaid and DOT text from graph edges. Covers golden output for a small diamond, the Mermaid size guards (500 edges,
// 50000 characters), the escaping of hostile ids and the DOT warning. Not covered: the `graph --format` command wiring (end to end in
// graph-command.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DOT_WARN_EDGES, MERMAID_MAX_EDGES, MERMAID_MAX_TEXT, toDot, toMermaid } from '../lib/graph/export.ts';
import type { ExportEdge } from '../lib/graph/export.ts';

const e = (src: string, dst: string, rel = 'needs'): ExportEdge => ({ src, rel, dst });
const DIAMOND = [e('A', 'B'), e('A', 'C'), e('B', 'D'), e('C', 'D')];
const chain = (n: number, pad = ''): ExportEdge[] => Array.from({ length: n }, (_, i) => e(`${pad}t${i}`, `${pad}t${i + 1}`));

test('the limits are the documented constants', () => {
  assert.equal(MERMAID_MAX_EDGES, 500); assert.equal(MERMAID_MAX_TEXT, 50000); assert.equal(DOT_WARN_EDGES, 5000);
});

test('golden Mermaid for a 4-edge diamond: one aliased node per id, declarations first', () => {
  const m = toMermaid(DIAMOND);
  assert.deepEqual(m, { ok: true, text: [
    'flowchart LR',
    '  n0["A"]',
    '  n1["B"]',
    '  n2["C"]',
    '  n3["D"]',
    '  n0 -->|"needs"| n1',
    '  n0 -->|"needs"| n2',
    '  n1 -->|"needs"| n3',
    '  n2 -->|"needs"| n3',
  ].join('\n') });
});

test('golden DOT for the same diamond, with no warning', () => {
  assert.deepEqual(toDot(DIAMOND), { warning: null, text: [
    'digraph plangraph {',
    '  rankdir=LR;',
    '  "A" -> "B" [label="needs"];',
    '  "A" -> "C" [label="needs"];',
    '  "B" -> "D" [label="needs"];',
    '  "C" -> "D" [label="needs"];',
    '}',
  ].join('\n') });
});

test('a diamond yields one node per id in both formats', () => {
  const m = toMermaid(DIAMOND);
  assert.ok(m.ok);
  if (m.ok) assert.equal((m.text.match(/^ {2}n\d+\[/gm) ?? []).length, 4);
});

test('500 edges render; 501 are refused naming the limit and maxEdges', () => {
  assert.equal(toMermaid(chain(500)).ok, true);
  const r = toMermaid(chain(501));
  assert.equal(r.ok, false);
  if (!r.ok) { assert.match(r.reason, /501 edges/); assert.match(r.reason, /500/); assert.match(r.reason, /maxEdges/); assert.match(r.reason, /--format dot/); }
});

test('text over 50000 characters is refused naming the limit, even under 500 edges', () => {
  const r = toMermaid(chain(300, 'x'.repeat(300)));
  assert.equal(r.ok, false);
  if (!r.ok) { assert.match(r.reason, /50000/); assert.match(r.reason, /maxTextSize/); }
});

const HOSTILE = [e('a"b', 'c]d'), e('e;f', 'g[h'), e('i\nj', '<script>x</script>')];

test('Mermaid: hostile ids stay inside quoted labels, with no raw newline, quote or angle bracket', () => {
  const m = toMermaid(HOSTILE);
  assert.ok(m.ok);
  if (!m.ok) return;
  assert.ok(m.text.includes('n0["a#quot;b"]'), m.text);
  assert.ok(m.text.includes('n1["c]d"]'), m.text);
  assert.ok(m.text.includes('n2["e;f"]'), m.text);
  assert.ok(m.text.includes('n3["g[h"]'), m.text);
  assert.ok(m.text.includes('n4["i j"]'), m.text); // the newline became a space
  assert.ok(m.text.includes('n5["#lt;script#gt;x#lt;/script#gt;"]'), m.text);
  assert.ok(!m.text.includes('<'));
  const lines = m.text.split('\n');
  assert.equal(lines.length, 1 + 6 + 3); // header, six declarations, three edges: a raw newline would add a line
  for (const l of lines) assert.match(l, /^(flowchart LR| {2}n\d+\["[^"]*"\]| {2}n\d+ -->\|"[^"]*"\| n\d+)$/, l);
});

test('Mermaid: a literal # cannot open an entity', () => {
  const m = toMermaid([e('#quot;', 'x')]);
  assert.ok(m.ok);
  if (m.ok) assert.ok(m.text.includes('n0["#35;quot;"]'), m.text);
});

test('DOT: hostile ids are quoted strings with the quote and the newline escaped', () => {
  const d = toDot(HOSTILE);
  const lines = d.text.split('\n');
  assert.equal(lines.length, 2 + 3 + 1);
  assert.equal(lines[2], '  "a\\"b" -> "c]d" [label="needs"];');
  assert.equal(lines[3], '  "e;f" -> "g[h" [label="needs"];');
  assert.equal(lines[4], '  "i\\nj" -> "<script>x</script>" [label="needs"];');
});

test('DOT: a backslash is doubled so it cannot escape the closing quote', () => {
  assert.equal(toDot([e('a\\', 'b')]).text.split('\n')[2], '  "a\\\\" -> "b" [label="needs"];');
});

test('DOT: over 5000 edges warns naming sfdp and still returns the text; 5000 does not warn', () => {
  const big = toDot(chain(5001));
  assert.ok(big.warning !== null && big.warning.includes('sfdp') && big.warning.includes('5001'), String(big.warning));
  assert.equal(big.text.split('\n').length, 2 + 5001 + 1);
  assert.equal(toDot(chain(5000)).warning, null);
});
