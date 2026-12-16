// A minimal, bounded reader of ONE entry of a zip archive held in memory, and the text of a .docx (a zip whose `word/document.xml` holds the
// paragraphs). No dependency beyond node:zlib. Untrusted input: every offset is checked against the buffer, a zip64, encrypted or multi-disk
// archive is refused, and the entry is inflated with a hard output limit (`maxOutputLength`), so a decompression bomb ends in a refusal and never
// in memory. Nothing is written to disk and no other entry is read.
import { inflateRawSync } from 'node:zlib';

export class ZipRefused extends Error {
  declare readonly reason: string;
  constructor(reason: string) { super(reason); this.name = 'ZipRefused'; Object.defineProperty(this, 'reason', { value: reason, enumerable: true }); }
}

export interface ZipLimits { /** bytes the entry may have once inflated */ maxEntryBytes: number; /** entries the central directory may list */ maxEntries?: number }

const EOCD = 0x06054b50, CEN = 0x02014b50, LOC = 0x04034b50;

/** The bytes of the entry `name` (exact name), or null when the archive has no such entry. Throws ZipRefused for anything unsafe or damaged. */
export function readZipEntry(buf: Buffer, name: string, limits: ZipLimits): Buffer | null {
  const maxEntries = limits.maxEntries ?? 10_000;
  if (buf.length < 22) throw new ZipRefused('not a zip archive');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  if (eocd < 0) throw new ZipRefused('not a zip archive (no end record)');
  const disk = buf.readUInt16LE(eocd + 4), total = buf.readUInt16LE(eocd + 10), cdSize = buf.readUInt32LE(eocd + 12), cdOff = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || buf.readUInt16LE(eocd + 6) !== 0) throw new ZipRefused('a multi-disk archive is not read');
  if (total === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) throw new ZipRefused('a zip64 archive is not read');
  if (total > maxEntries) throw new ZipRefused(`the archive lists ${total} entries, over ${maxEntries}`);
  if (cdOff + cdSize > eocd) throw new ZipRefused('the central directory is out of bounds');
  let p = cdOff;
  for (let n = 0; n < total; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN) throw new ZipRefused('damaged central directory');
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen > buf.length) throw new ZipRefused('damaged central directory');
    const entry = buf.toString('latin1', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (entry !== name) continue;
    if ((flags & 1) !== 0) throw new ZipRefused('the entry is encrypted');
    if (csize === 0xffffffff || usize === 0xffffffff) throw new ZipRefused('a zip64 entry is not read');
    if (usize > limits.maxEntryBytes) throw new ZipRefused(`the entry is ${usize} bytes inflated, over ${limits.maxEntryBytes}`);
    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== LOC) throw new ZipRefused('damaged local header');
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    if (start + csize > buf.length) throw new ZipRefused('the entry is out of bounds');
    const data = buf.subarray(start, start + csize);
    if (method === 0) { if (data.length > limits.maxEntryBytes) throw new ZipRefused('the entry is over the limit'); return Buffer.from(data); }
    if (method !== 8) throw new ZipRefused(`compression method ${method} is not read`);
    try { return inflateRawSync(data, { maxOutputLength: limits.maxEntryBytes }); }
    catch (e) { throw new ZipRefused((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? `the entry inflates to more than ${limits.maxEntryBytes} bytes (a decompression bomb is refused)` : 'the entry does not inflate'); }
  }
  return null;
}

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string): string => s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]{2,4});/g, (m, e: string) => {
  if (e[0] !== '#') return ENTITY[e] ?? m;
  const cp = e[1] === 'x' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
  return cp >= 32 || cp === 9 || cp === 10 ? (cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '') : '';
});

export interface DocxText { text: string; headings: string[]; title?: string }
/** The text of a .docx: paragraphs separated by newlines, the headings (Heading1 to Heading9) and the Title paragraph. Reads only word/document.xml. */
export function docxText(buf: Buffer, maxXmlBytes: number): DocxText {
  const xml = readZipEntry(buf, 'word/document.xml', { maxEntryBytes: maxXmlBytes });
  if (xml === null) throw new ZipRefused('not a Word document (no word/document.xml)');
  const out: string[] = [], headings: string[] = [];
  let title: string | undefined;
  for (const para of xml.toString('utf8').split('</w:p>')) {
    let line = '';
    for (const m of para.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g)) line += m[1] !== undefined ? decode(m[1]) : m[0].startsWith('<w:tab') ? '\t' : '\n';
    if (line.trim() === '') { if (out.length > 0 && out[out.length - 1] !== '') out.push(''); continue; }
    out.push(line);
    const style = /<w:pStyle\s+w:val="([^"]{1,40})"/.exec(para)?.[1] ?? '';
    if (/^Title$/i.test(style) && title === undefined) title = line.trim().slice(0, 200);
    else if (/^Heading\s?[1-9]$/i.test(style) && headings.length < 100) headings.push(line.trim().slice(0, 200));
  }
  return { text: out.join('\n').trim(), headings, ...(title === undefined ? {} : { title }) };
}
