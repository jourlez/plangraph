// A test-only encoder for the few SCIP messages the symbols source reads (scip.proto field numbers), so tests build tiny indexes instead of committing binaries.
const varint = (n: number): number[] => { const o: number[] = []; let v = n; while (v >= 128) { o.push((v % 128) | 128); v = Math.floor(v / 128); } o.push(v); return o; };
const cat = (...p: Array<readonly number[] | Buffer>): Buffer => Buffer.concat(p.map((x) => Buffer.from(x)));
export const tag = (no: number, wire: number): number[] => varint(no * 8 + wire);
export const ld = (no: number, body: Buffer | string): Buffer => { const b = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'); return cat(tag(no, 2), varint(b.length), b); };
export const vi = (no: number, n: number): Buffer => cat(tag(no, 0), varint(n));

export interface Rel { symbol: string; impl?: boolean; ref?: boolean }
export interface Sym { symbol: string; kind?: number; display?: string; doc?: string[]; enclosing?: string; rels?: Rel[] }
export const rel = (r: Rel): Buffer => cat(ld(1, r.symbol), r.ref ? vi(2, 1) : Buffer.alloc(0), r.impl ? vi(3, 1) : Buffer.alloc(0));
export const sym = (s: Sym): Buffer => cat(ld(1, s.symbol), ...(s.doc ?? []).map((d) => ld(3, d)), ...(s.rels ?? []).map((r) => ld(4, rel(r))), s.kind ? vi(5, s.kind) : Buffer.alloc(0), s.display ? ld(6, s.display) : Buffer.alloc(0), s.enclosing ? ld(8, s.enclosing) : Buffer.alloc(0));
export const doc = (relativePath: string, symbols: Sym[], language = ''): Buffer => cat(ld(1, relativePath), ...(language ? [ld(4, language)] : []), ...symbols.map((s) => ld(3, sym(s))));
export const index = (docs: Buffer[], tool = 'scip-test'): Buffer => cat(ld(1, cat(vi(1, 0), ld(2, cat(ld(1, tool), ld(2, '1.0.0'))))), ...docs.map((d) => ld(2, d)));

/** `scip-test nuget Acme.Orders 1.0.0 <descriptors>` */
export const S = (descriptors: string): string => `scip-test nuget Acme.Orders 1.0.0 ${descriptors}`;
