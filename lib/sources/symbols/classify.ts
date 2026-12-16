// What a SCIP symbol string says about itself, read from the string alone (scip.proto, `Symbol` and `Descriptor`). Language-neutral: the indexers of C# and Python do not set
// `SymbolInformation.kind`, so the descriptor suffix is the one signal that every indexer writes.
//   `name/` namespace   `name#` type   `name.` term   `name(disambiguator).` method   `[name]` type parameter   `(name)` parameter   `name:` meta   `name!` macro
// Pure: no file, no process.

type DescriptorSuffix = 'namespace' | 'type' | 'term' | 'method' | 'type_parameter' | 'parameter' | 'meta' | 'macro';
interface Descriptor { name: string; suffix: DescriptorSuffix }
export interface ParsedSymbol { scheme: string; manager: string; pkg: string; version: string; descriptors: Descriptor[]; /** the descriptor text of the symbol string, as written */ descriptorText: string }

const SIMPLE = /[A-Za-z0-9_+$-]/;

/** One package component: up to the next single space (a double space is a space in the text). Returns the text and the index after the separating space, or null. */
function component(s: string, from: number): { text: string; next: number } | null {
  let out = '', i = from;
  while (i < s.length) {
    if (s[i] === ' ') {
      if (s[i + 1] === ' ') { out += ' '; i += 2; continue; }
      return { text: out, next: i + 1 };
    }
    out += s[i]; i++;
  }
  return null;
}

function descriptors(s: string): Descriptor[] | null {
  const out: Descriptor[] = [];
  let i = 0;
  const name = (): string | null => {
    if (s[i] === '`') {
      let t = '';
      i++;
      for (;;) {
        if (i >= s.length) return null;
        if (s[i] === '`') { if (s[i + 1] === '`') { t += '`'; i += 2; continue; } i++; return t; }
        t += s[i]; i++;
      }
    }
    const start = i;
    while (i < s.length && SIMPLE.test(s[i] as string)) i++;
    return i > start ? s.slice(start, i) : null;
  };
  while (i < s.length) {
    if (s[i] === '[') { i++; const n = name(); if (n === null || s[i] !== ']') return null; i++; out.push({ name: n, suffix: 'type_parameter' }); continue; }
    if (s[i] === '(') { i++; const n = name(); if (n === null || s[i] !== ')') return null; i++; out.push({ name: n, suffix: 'parameter' }); continue; }
    const n = name();
    if (n === null) return null;
    const c = s[i];
    if (c === '/') { i++; out.push({ name: n, suffix: 'namespace' }); }
    else if (c === '#') { i++; out.push({ name: n, suffix: 'type' }); }
    else if (c === '.') { i++; out.push({ name: n, suffix: 'term' }); }
    else if (c === ':') { i++; out.push({ name: n, suffix: 'meta' }); }
    else if (c === '!') { i++; out.push({ name: n, suffix: 'macro' }); }
    else if (c === '(') {
      i++;
      while (i < s.length && SIMPLE.test(s[i] as string)) i++; // method disambiguator
      if (s[i] !== ')' || s[i + 1] !== '.') return null;
      i += 2; out.push({ name: n, suffix: 'method' });
    } else return null;
  }
  return out.length ? out : null;
}

/** The parts of a non-local symbol string, or null when it is local (`local N`) or does not follow the grammar. */
export function parseSymbol(symbol: string): ParsedSymbol | null {
  if (symbol.startsWith('local ') || symbol.length === 0) return null;
  const scheme = component(symbol, 0);
  const manager = scheme && component(symbol, scheme.next), pkg = manager && component(symbol, manager.next), version = pkg && component(symbol, pkg.next);
  if (!scheme || !manager || !pkg || !version) return null;
  const rest = symbol.slice(version.next), d = descriptors(rest);
  return d === null ? null : { scheme: scheme.text, manager: manager.text, pkg: pkg.text, version: version.text, descriptors: d, descriptorText: rest };
}

export type SymbolKind = 'type' | 'method' | 'term';
export interface Classified { kind: SymbolKind; /** the last descriptor's name */ name: string; /** true when the symbol sits inside a type, a method or a term (not only inside namespaces) */ member: boolean }

/** `type`, `method` or `term` for a declaration worth a row, with its name and whether it is a member; null for locals, namespaces, parameters, type parameters, meta and macros, and for a string that is not a symbol. */
export function classify(symbol: string): Classified | null {
  const p = parseSymbol(symbol);
  return p === null ? null : classifyParsed(p);
}
/** `classify` for a symbol already parsed. */
export function classifyParsed(p: ParsedSymbol): Classified | null {
  const last = p.descriptors[p.descriptors.length - 1] as Descriptor;
  if (last.suffix !== 'type' && last.suffix !== 'method' && last.suffix !== 'term') return null;
  const member = p.descriptors.slice(0, -1).some((d) => d.suffix !== 'namespace');
  return { kind: last.suffix, name: last.name, member };
}

/** A readable name for a symbol that has no row (a target in another package): `<package>:<descriptors>`, or the descriptors alone when the package is `.`. */
export function plainName(symbol: string): string {
  const p = parseSymbol(symbol);
  if (p === null) return symbol.slice(0, 200);
  return (p.pkg === '.' || p.pkg === '' ? p.descriptorText : `${p.pkg}:${p.descriptorText}`).slice(0, 200);
}
