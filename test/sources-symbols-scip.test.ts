// The SCIP reader and the symbol classifier: field numbers, unknown fields, and input that is truncated, overlong or hostile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, parseSymbol, plainName } from '../lib/sources/symbols/classify.ts';
import { ScipError, readScip } from '../lib/sources/symbols/scip.ts';
import type { ScipDocument } from '../lib/sources/symbols/scip.ts';
import { S, doc, index, ld, sym, tag, vi } from './helpers/scip-encode.ts';

const read = (b: Buffer, limits = {}): { docs: ScipDocument[]; tool: string } => {
  const docs: ScipDocument[] = []; let tool = '';
  for (const ev of readScip(b, limits)) { if (ev.type === 'metadata') tool = ev.metadata.toolName; else docs.push(ev.document); }
  return { docs, tool };
};

test('reads metadata, documents, symbols, relationships, kind, display name, enclosing symbol and documentation', () => {
  const b = index([doc('src/Order.cs', [{ symbol: S('Acme/Order#'), kind: 7, display: 'Order', doc: ['An order.', 'More.'], enclosing: S('Acme/'), rels: [{ symbol: S('Acme/IOrder#'), impl: true }, { symbol: S('Acme/Base#'), ref: true }] }], 'C#')]);
  const { docs, tool } = read(b);
  assert.equal(tool, 'scip-test');
  assert.equal(docs.length, 1);
  assert.equal(docs[0]?.relativePath, 'src/Order.cs');
  assert.equal(docs[0]?.language, 'C#');
  const s = docs[0]?.symbols[0];
  assert.equal(s?.symbol, S('Acme/Order#'));
  assert.equal(s?.kind, 7);
  assert.equal(s?.displayName, 'Order');
  assert.equal(s?.enclosingSymbol, S('Acme/'));
  assert.equal(s?.documentation, 'An order.\nMore.');
  assert.deepEqual(s?.relationships, [{ symbol: S('Acme/IOrder#'), isImplementation: true }, { symbol: S('Acme/Base#'), isImplementation: false }]);
});

test('unknown fields of every wire type are skipped, at every level', () => {
  const junk = Buffer.concat([vi(99, 5), Buffer.from([...tag(98, 1), 1, 2, 3, 4, 5, 6, 7, 8]), Buffer.from([...tag(97, 5), 1, 2, 3, 4]), ld(96, 'ignored')]);
  const b = Buffer.concat([junk, ld(2, Buffer.concat([junk, ld(1, 'a.ts'), ld(3, Buffer.concat([junk, ld(1, S('Acme/A#'))]))])), ld(3, 'external symbols are skipped')]);
  const { docs } = read(b);
  assert.deepEqual(docs.map((d) => [d.relativePath, d.symbols.map((s) => s.symbol)]), [['a.ts', [S('Acme/A#')]]]);
});

test('a truncated index never reads past its end: every prefix either decodes or throws ScipError', () => {
  const b = index([doc('a.cs', [{ symbol: S('Acme/A#'), rels: [{ symbol: S('Acme/I#'), impl: true }], doc: ['x'.repeat(300)] }, { symbol: S('Acme/B#') }]), doc('b.cs', [{ symbol: S('Acme/C#') }])]);
  let threw = 0;
  for (let n = 0; n < b.length; n++) {
    try { read(b.subarray(0, n)); } catch (e) { assert.ok(e instanceof ScipError, `prefix ${n}: ${String(e)}`); threw++; }
  }
  assert.ok(threw > b.length / 3);
});

test('hostile bytes throw ScipError: overlong varint, huge length, field number 0, a group, truncated fixed fields', () => {
  const cases: Array<[string, Buffer]> = [
    ['overlong varint', Buffer.from([0x08, ...new Array(11).fill(0xff), 0x01])],
    ['length past the end', Buffer.from([0x12, 0xff, 0xff, 0xff, 0xff, 0x0f, 1, 2, 3])],
    ['length larger than 2^53', Buffer.from([0x12, ...new Array(9).fill(0xff), 0x01])],
    ['field number 0', Buffer.from([0x00, 0x01])],
    ['start group', Buffer.from([0x0b, 0x0c])],
    ['truncated 64-bit field', Buffer.from([0x09, 1, 2, 3])],
    ['truncated 32-bit field', Buffer.from([0x0d, 1, 2])],
    ['varint cut off', Buffer.from([0x08, 0x80])],
    ['inner length past the document', ld(2, Buffer.from([0x0a, 0x7f, 0x61]))],
  ];
  for (const [name, b] of cases) assert.throws(() => read(b), ScipError, name);
});

test('random bytes never crash the reader with anything but ScipError', () => {
  let seed = 12345;
  const rnd = (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  for (let i = 0; i < 500; i++) {
    const b: Buffer = Buffer.alloc(rnd() % 200); for (let j = 0; j < b.length; j++) b[j] = rnd() & 0xff;
    try { read(b); } catch (e) { assert.ok(e instanceof ScipError, String(e)); }
  }
});

test('nesting is fixed: deeply nested length-delimited fields are skipped as bytes, not followed', () => {
  let inner: Buffer = Buffer.from('x');
  for (let i = 0; i < 5000; i++) inner = ld(7, inner);
  assert.equal(read(ld(2, ld(2, inner))).docs.length, 1);
});

test('caps: symbols per document, documents, relationships, symbol size and documentation size are bounded and counted', () => {
  const many = index([doc('a.cs', [{ symbol: S('Acme/A#') }, { symbol: S('Acme/B#') }, { symbol: S('Acme/C#') }]), doc('b.cs', [{ symbol: S('Acme/D#') }])]);
  const stats = { documents: 0, symbols: 0, droppedSymbols: 0, droppedDocuments: false };
  const docs: ScipDocument[] = [];
  for (const ev of readScip(many, { maxSymbolsPerDocument: 2, maxDocuments: 1 }, stats)) if (ev.type === 'document') docs.push(ev.document);
  assert.deepEqual(docs.map((d) => d.symbols.length), [2]);
  assert.equal(stats.droppedSymbols, 1);
  assert.equal(stats.droppedDocuments, true);
  const rels = index([doc('a.cs', [{ symbol: S('Acme/A#'), rels: Array.from({ length: 10 }, (_, i) => ({ symbol: S(`Acme/I${i}#`), impl: true })), doc: ['y'.repeat(5000)] }])]);
  const s = read(rels, { maxRelationships: 3, maxDocumentationBytes: 100 }).docs[0]?.symbols[0];
  assert.equal(s?.relationships.length, 3);
  assert.equal(s?.documentation.length, 100);
  const long = index([doc('a.cs', [{ symbol: `scip-test nuget P 1 ${'a'.repeat(3000)}#` }, { symbol: S('Acme/Ok#') }])]);
  assert.deepEqual(read(long).docs[0]?.symbols.map((x) => x.symbol), [S('Acme/Ok#')]);
});

test('a symbol record is only what its field says: an empty symbol is dropped, a kind field of a newer proto is not misread', () => {
  const b = Buffer.concat([ld(2, Buffer.concat([ld(1, 'a.ts'), ld(3, sym({ symbol: '' })), ld(3, Buffer.concat([ld(1, S('Acme/A#')), vi(5, 7), vi(10, 1)]))]))]);
  const d = read(b).docs[0];
  assert.deepEqual(d?.symbols.map((s) => [s.symbol, s.kind]), [[S('Acme/A#'), 7]]);
});

test('classify: descriptor suffix gives type, method or term, whatever the language and whether or not kind is set', () => {
  const k = (d: string): string | null => { const c = classify(S(d)); return c ? `${c.kind}${c.member ? '+member' : ''}:${c.name}` : null; };
  assert.equal(k('Acme/Order#'), 'type:Order');
  assert.equal(k('Acme/order/get().'), 'method:get');
  assert.equal(k('Acme/order/get(+1).'), 'method:get');
  assert.equal(k('Acme/VERSION.'), 'term:VERSION');
  assert.equal(k('Acme/Order#Total.'), 'term+member:Total');
  assert.equal(k('Acme/Order#Place().'), 'method+member:Place');
  assert.equal(k('Acme/Order#Inner#'), 'type+member:Inner');
  assert.equal(k('Acme/Order#Place().(qty)'), null);
  assert.equal(k('Acme/Order#[T]'), null);
  assert.equal(k('Acme/'), null);
  assert.equal(k('Acme/Order#meta:'), null);
  assert.equal(k('Acme/`odd name`#'), 'type:odd name');
  assert.equal(k('Acme/`a``b`.'), 'term:a`b');
  assert.equal(classify('local 12'), null);
  assert.equal(classify('garbage'), null);
  assert.equal(classify(S('Acme/Order')), null);
  assert.equal(classify(S('Acme/Order#bad char.')), null);
});

test('parseSymbol: space is escaped by a double space in the package fields; plainName names a target outside the index', () => {
  const p = parseSymbol('scip-x npm my  pkg 1.0 src/`a.ts`/Foo#');
  assert.equal(p?.manager, 'npm');
  assert.equal(p?.pkg, 'my pkg');
  assert.equal(p?.descriptors.length, 3);
  assert.equal(plainName('scip-dotnet nuget System.Runtime 8.0.0 System/IDisposable#'), 'System.Runtime:System/IDisposable#');
  assert.equal(plainName('scip-dotnet nuget . . Acme/IFoo#'), 'Acme/IFoo#');
});
