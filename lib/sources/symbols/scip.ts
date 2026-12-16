// A bounded, dependency-free reader of SCIP index files (https://github.com/scip-code/scip/blob/main/scip.proto), protobuf wire format. Pure: bytes in, plain objects out.
// Field-number driven: only the fields plangraph uses are read, every other field (and every other wire type) is skipped, so a newer scip.proto does not break it. The input is
// untrusted data: every length is checked against the end of its parent message, a varint is at most 10 bytes, a group (wire type 3 or 4) is refused, nesting is fixed at four
// levels (no recursion), and the counts and string sizes that end up in memory are capped. A violation throws ScipError; nothing is evaluated.
//   Index { metadata = 1, documents = 2, external_symbols = 3 }   Metadata { tool_info = 2 }   ToolInfo { name = 1, version = 2 }
//   Document { relative_path = 1, occurrences = 2 (skipped), symbols = 3, language = 4 }
//   SymbolInformation { symbol = 1, documentation = 3, relationships = 4, kind = 5, display_name = 6, enclosing_symbol = 8 }
//   Relationship { symbol = 1, is_reference = 2, is_implementation = 3, is_type_definition = 4, is_definition = 5 }

export class ScipError extends Error {}

export interface ScipLimits {
  /** documents read (default 1,000,000) */
  maxDocuments: number;
  /** symbol records read per document (default 200,000) */
  maxSymbolsPerDocument: number;
  /** relationships kept per symbol (default 64) */
  maxRelationships: number;
  /** longest symbol string kept, in bytes (default 2048); a longer one is dropped */
  maxSymbolBytes: number;
  /** bytes of documentation kept per symbol (default 1024) */
  maxDocumentationBytes: number;
}
const DEFAULT_LIMITS: Readonly<ScipLimits> = Object.freeze({ maxDocuments: 1_000_000, maxSymbolsPerDocument: 200_000, maxRelationships: 64, maxSymbolBytes: 2048, maxDocumentationBytes: 1024 });

interface ScipRelationship { symbol: string; isImplementation: boolean }
interface ScipSymbol { symbol: string; displayName: string; enclosingSymbol: string; kind: number; documentation: string; relationships: ScipRelationship[] }
export interface ScipDocument { relativePath: string; language: string; symbols: ScipSymbol[] }
interface ScipMetadata { toolName: string; toolVersion: string }
export type ScipEvent = { type: 'metadata'; metadata: ScipMetadata } | { type: 'document'; document: ScipDocument };
/** What a read left out: counts only, so a caller can say that a cap cut. */
export interface ScipStats { documents: number; symbols: number; droppedSymbols: number; droppedDocuments: boolean }

interface Cursor { b: Buffer; i: number; end: number; no: number; wire: number; num: number; s: number; e: number }
const cursor = (b: Buffer, start: number, end: number): Cursor => ({ b, i: start, end, no: 0, wire: 0, num: 0, s: 0, e: 0 });

function varint(c: Cursor): number {
  let r = 0, mul = 1;
  for (let n = 0; n < 10; n++) {
    if (c.i >= c.end) throw new ScipError('truncated varint');
    const x = c.b[c.i++] as number;
    r += (x & 0x7f) * mul;
    mul *= 128;
    if ((x & 0x80) === 0) return r;
  }
  throw new ScipError('varint longer than 10 bytes');
}

/** Moves to the next field of the message the cursor spans. Returns false at its end. After true: `no`, `wire`, and `num` (wire 0) or `s`..`e` (wire 2, the bytes of the value). */
function next(c: Cursor): boolean {
  if (c.i >= c.end) return false;
  const tag = varint(c), no = Math.floor(tag / 8), wire = tag % 8;
  if (no < 1 || no >= 2 ** 29) throw new ScipError('invalid field number');
  c.no = no; c.wire = wire;
  if (wire === 0) c.num = varint(c);
  else if (wire === 2) {
    const n = varint(c);
    if (!(n <= c.end - c.i)) throw new ScipError('length runs past the end of its message');
    c.s = c.i; c.e = c.i + n; c.i = c.e;
  } else if (wire === 1 || wire === 5) {
    const n = wire === 1 ? 8 : 4;
    if (c.end - c.i < n) throw new ScipError('truncated fixed-width field');
    c.i += n;
  } else throw new ScipError(`unsupported wire type ${wire}`);
  return true;
}

const text = (c: Cursor, max: number): string => c.b.toString('utf8', c.s, Math.min(c.e, c.s + max));

function readRelationship(b: Buffer, s: number, e: number, maxSymbol: number): ScipRelationship | null {
  const c = cursor(b, s, e);
  let symbol = '', impl = false, tooLong = false;
  while (next(c)) {
    if (c.no === 1 && c.wire === 2) { if (c.e - c.s > maxSymbol) tooLong = true; else symbol = text(c, maxSymbol); }
    else if (c.no === 3 && c.wire === 0) impl = c.num !== 0;
  }
  return symbol === '' || tooLong ? null : { symbol, isImplementation: impl };
}

function readSymbol(b: Buffer, s: number, e: number, lim: ScipLimits): ScipSymbol | null {
  const c = cursor(b, s, e), out: ScipSymbol = { symbol: '', displayName: '', enclosingSymbol: '', kind: 0, documentation: '', relationships: [] };
  let tooLong = false, docBytes = 0;
  const docs: string[] = [];
  while (next(c)) {
    if (c.wire === 2) {
      if (c.no === 1) { if (c.e - c.s > lim.maxSymbolBytes) tooLong = true; else out.symbol = text(c, lim.maxSymbolBytes); }
      else if (c.no === 3 && docBytes < lim.maxDocumentationBytes) { docs.push(text(c, lim.maxDocumentationBytes - docBytes)); docBytes += c.e - c.s; }
      else if (c.no === 4 && out.relationships.length < lim.maxRelationships) { const r = readRelationship(b, c.s, c.e, lim.maxSymbolBytes); if (r) out.relationships.push(r); }
      else if (c.no === 6) out.displayName = text(c, 256);
      else if (c.no === 8) out.enclosingSymbol = c.e - c.s > lim.maxSymbolBytes ? '' : text(c, lim.maxSymbolBytes);
    } else if (c.wire === 0 && c.no === 5) out.kind = c.num;
  }
  out.documentation = docs.join('\n');
  return out.symbol === '' || tooLong ? null : out;
}

function readDocument(b: Buffer, s: number, e: number, lim: ScipLimits, stats: ScipStats): ScipDocument {
  const c = cursor(b, s, e), doc: ScipDocument = { relativePath: '', language: '', symbols: [] };
  let seen = 0;
  while (next(c)) {
    if (c.wire !== 2) continue;
    if (c.no === 1) doc.relativePath = text(c, 4096);
    else if (c.no === 4) doc.language = text(c, 64);
    else if (c.no === 3) {
      if (++seen > lim.maxSymbolsPerDocument) { stats.droppedSymbols++; continue; }
      const sym = readSymbol(b, c.s, c.e, lim);
      if (sym) { doc.symbols.push(sym); stats.symbols++; } else stats.droppedSymbols++;
    }
  }
  return doc;
}

/** Reads an index. Yields the metadata (when present) and each document in file order. Throws ScipError on malformed input, lazily (documents before the fault were already yielded). */
export function* readScip(buf: Buffer, limits: Partial<ScipLimits> = {}, stats: ScipStats = { documents: 0, symbols: 0, droppedSymbols: 0, droppedDocuments: false }): Generator<ScipEvent, ScipStats> {
  const lim: ScipLimits = { ...DEFAULT_LIMITS, ...limits }, c = cursor(buf, 0, buf.length);
  while (next(c)) {
    if (c.wire !== 2) continue;
    if (c.no === 1) {
      const m = cursor(buf, c.s, c.e);
      let toolName = '', toolVersion = '';
      while (next(m)) if (m.no === 2 && m.wire === 2) {
        const t = cursor(buf, m.s, m.e);
        while (next(t)) { if (t.no === 1 && t.wire === 2) toolName = text(t, 128); else if (t.no === 2 && t.wire === 2) toolVersion = text(t, 128); }
      }
      yield { type: 'metadata', metadata: { toolName, toolVersion } };
    } else if (c.no === 2) {
      if (stats.documents >= lim.maxDocuments) { stats.droppedDocuments = true; continue; }
      stats.documents++;
      yield { type: 'document', document: readDocument(buf, c.s, c.e, lim, stats) };
    }
  }
  return stats;
}
