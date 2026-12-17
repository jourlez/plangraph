// lib/sources/sharepoint/zip.ts: every refusal of the bounded zip reader and the odd corners of the .docx text reader, on hand-built archives.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { ZipRefused, docxText, readZipEntry } from '../lib/sources/sharepoint/zip.ts';

function zip(name: string, data: Buffer, o: { method?: number; flags?: number; csize?: number; usize?: number; extra?: number } = {}): Buffer {
  const method = o.method ?? 8, body = method === 8 ? deflateRawSync(data) : data, n = Buffer.from(name);
  const loc = Buffer.alloc(30); loc.writeUInt32LE(0x04034b50, 0); loc.writeUInt16LE(method, 8); loc.writeUInt16LE(n.length, 26);
  const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(o.flags ?? 0, 8); cen.writeUInt16LE(method, 10);
  cen.writeUInt32LE(o.csize ?? body.length, 20); cen.writeUInt32LE(o.usize ?? data.length, 24); cen.writeUInt16LE(n.length, 28); cen.writeUInt32LE(0, 42);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + n.length, 12); eocd.writeUInt32LE(30 + n.length + body.length, 16);
  return Buffer.concat([loc, n, body, cen, n, eocd]);
}
const L: { maxEntryBytes: number; maxEntries?: number } = { maxEntryBytes: 1000 };
const refused = (b: Buffer, re: RegExp, limits = L, name = 'a.txt'): void => { assert.throws(() => readZipEntry(b, name, limits), (e: unknown) => e instanceof ZipRefused && re.test(e.reason)); };
const eocdAt = (b: Buffer): number => b.length - 22;
const patched = (b: Buffer, f: (b: Buffer, eocd: number) => void): Buffer => { const c = Buffer.from(b); f(c, eocdAt(c)); return c; };
const base = (): Buffer => zip('a.txt', Buffer.from('hello'));

test('zip: a buffer shorter than an end record, and a buffer with no end record, are not archives', () => {
  refused(Buffer.alloc(10), /not a zip archive$/);
  refused(Buffer.alloc(100), /no end record/);
});
test('zip: a multi-disk archive, zip64 markers, too many entries and a directory past the end record are refused', () => {
  refused(patched(base(), (b, e) => b.writeUInt16LE(1, e + 4)), /multi-disk/);
  refused(patched(base(), (b, e) => b.writeUInt16LE(1, e + 6)), /multi-disk/);
  refused(patched(base(), (b, e) => b.writeUInt16LE(0xffff, e + 10)), /zip64/);
  refused(patched(base(), (b, e) => b.writeUInt32LE(0xffffffff, e + 12)), /zip64/);
  refused(patched(base(), (b, e) => b.writeUInt32LE(0xffffffff, e + 16)), /zip64/);
  refused(patched(base(), (b, e) => b.writeUInt16LE(5, e + 10)), /lists 5 entries, over 2/, { maxEntryBytes: 1000, maxEntries: 2 });
  refused(patched(base(), (b, e) => b.writeUInt32LE(9999, e + 12)), /out of bounds/);
});
test('zip: a damaged central directory is refused whether the signature or the name length is wrong', () => {
  refused(patched(base(), (b, e) => b.writeUInt32LE(0, b.readUInt32LE(e + 16))), /damaged central directory/);
  const b = base(), cd = b.readUInt32LE(eocdAt(b) + 16);
  refused(patched(b, (c) => c.writeUInt16LE(60000, cd + 28)), /damaged central directory/);
  refused(patched(b, (c, e) => c.writeUInt16LE(2, e + 10)), /damaged central directory/, L, 'other.txt');
});
test('zip: an encrypted entry, a zip64 entry, an oversize entry, a bad local header and an entry past the end are refused', () => {
  refused(zip('a.txt', Buffer.from('x'), { flags: 1 }), /encrypted/);
  refused(zip('a.txt', Buffer.from('x'), { csize: 0xffffffff }), /zip64 entry/);
  refused(zip('a.txt', Buffer.from('x'), { usize: 0xffffffff }), /zip64 entry/);
  refused(zip('a.txt', Buffer.from('x'), { usize: 5000 }), /5000 bytes inflated, over 1000/);
  const b = base(), cd = b.readUInt32LE(eocdAt(b) + 16);
  refused(patched(b, (c) => c.writeUInt32LE(0, 0)), /damaged local header/);
  refused(patched(b, (c) => c.writeUInt32LE(c.length, cd + 42)), /damaged local header/);
  refused(patched(b, (c) => c.writeUInt32LE(100000, cd + 20)), /entry is out of bounds/);
});
test('zip: a stored entry over the limit, an unknown method and data that does not inflate are refused', () => {
  refused(zip('a.txt', Buffer.alloc(50, 97), { method: 0, usize: 5 }), /over the limit/, { maxEntryBytes: 10 });
  refused(zip('a.txt', Buffer.from('x'), { method: 12 }), /compression method 12 is not read/);
});
test('zip: a deflate entry that is garbage does not inflate and a bomb that lies about its size is named as a bomb', () => {
  const g = zip('a.txt', Buffer.from('zzzz'));
  const start = 30 + 5;
  const bad = Buffer.from(g); bad.fill(0xff, start, start + 4);
  refused(bad, /does not inflate/);
  refused(zip('a.txt', Buffer.alloc(5000, 97), { usize: 10 }), /decompression bomb/);
});
test('zip: a name that is absent in a multi-entry directory is null; the skipped entries still advance the cursor', () => {
  const a = zip('a.txt', Buffer.from('1')), b = zip('b.txt', Buffer.from('2'));
  const cenA = a.subarray(a.length - 22 - 46 - 5, a.length - 22), cenB = b.subarray(b.length - 22 - 46 - 5, b.length - 22);
  const bodyA = a.subarray(0, a.length - 22 - 51), bodyB = Buffer.from(b.subarray(0, b.length - 22 - 51));
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(2, 8); eocd.writeUInt16LE(2, 10); eocd.writeUInt32LE(102, 12); eocd.writeUInt32LE(bodyA.length + bodyB.length, 16);
  const cenB2 = Buffer.from(cenB); cenB2.writeUInt32LE(bodyA.length, 42 );
  const two = Buffer.concat([bodyA, bodyB, cenA, cenB2, eocd]);
  assert.equal(readZipEntry(two, 'b.txt', L)?.toString(), '2');
  assert.equal(readZipEntry(two, 'a.txt', L)?.toString(), '1');
  assert.equal(readZipEntry(two, 'c.txt', L), null);
});

const wrap = (xml: string): Buffer => zip('word/document.xml', Buffer.from(`<w:document><w:body>${xml}</w:body></w:document>`));
test('docx: tabs and breaks become whitespace, blank paragraphs collapse, a second Title is a heading-less line, headings are capped', () => {
  const r = docxText(wrap('<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:br/></w:r></w:p><w:p></w:p><w:p></w:p><w:p><w:r><w:t>c</w:t></w:r></w:p>'), 10_000);
  assert.equal(r.text, 'a\tb\n\n\nc');
  assert.equal(r.title, undefined);
  const two = docxText(wrap(`<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>First</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Second</w:t></w:r></w:p>`), 10_000);
  assert.equal(two.title, 'First');
  assert.deepEqual(two.headings, []);
  const many = docxText(wrap(Array.from({ length: 120 }, (_, i) => `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>H${i}</w:t></w:r></w:p>`).join('')), 100_000);
  assert.equal(many.headings.length, 100);
});
test('docx: numeric and hex entities decode, control characters and surrogates vanish, unknown names stay', () => {
  const r = docxText(wrap('<w:p><w:r><w:t>&#65;&#x42;&#1;&#9;&#xD800;&#x110000;&bogus;&amp;</w:t></w:r></w:p>'), 10_000);
  assert.equal(r.text, 'AB\t&bogus;&');
});
