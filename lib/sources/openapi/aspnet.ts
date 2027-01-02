// The routes an ASP.NET Core project declares, read from its C# text: attribute routes on controllers (`[Route]`, `[HttpGet]` and the like, inherited from base classes,
// built from string constants) and direct `app.MapGet("...")` calls, also through a `MapGroup` kept in a variable of the same file. Nothing is compiled or run. Pure and
// strict about what it does not know: a route it cannot work out is counted, never guessed. Not read: conventional routing, route conventions, UsePathBase.
import { MAX_OPS } from './parse.ts';
import type { ApiOp } from './parse.ts';

interface Tok { t: string; k: 'name' | 'str' | 'p' }
const NAME_START = /[\p{L}_@]/u, NAME = /[\p{L}\p{N}_]/u;
const MAX_TOKENS = 2_000_000, MAX_ROUTE = 500, MAX_DEPTH = 8;
// bounds for hostile text: the terms of all route expressions, and the tokens walked back from one Map call to its receiver
const MAX_TERMS = 500_000, MAX_CHAIN = 400;

/** The end (exclusive) of the string literal that opens at `i` (its first quote), and its text. An interpolated one keeps `{...}` as written; quotes inside a hole do not close it. */
function string(src: string, i: number, verbatim: boolean, interpolated: boolean): { end: number; text: string } {
  let quotes = 1;
  while (src[i + quotes] === '"') quotes++;
  if (quotes >= 3) { // raw string literal
    const close = '"'.repeat(quotes), e = src.indexOf(close, i + quotes);
    return e < 0 ? { end: src.length, text: '' } : { end: e + quotes, text: src.slice(i + quotes, e).trim() };
  }
  let j = i + 1, depth = 0, out = '';
  while (j < src.length) {
    const c = src[j] as string;
    if (depth === 0 && c === '"') { if (verbatim && src[j + 1] === '"') { out += '"'; j += 2; continue; } return { end: j + 1, text: out }; }
    if (depth === 0 && c === '\\' && !verbatim) { out += src[j + 1] ?? ''; j += 2; continue; }
    if (interpolated && (c === '{' || c === '}')) {
      if (depth === 0 && src[j + 1] === c) { out += c; j += 2; continue; }
      depth += c === '{' ? 1 : -1;
    } else if (depth > 0 && c === '"') { const inner = string(src, j, false, false); out += src.slice(j, inner.end); j = inner.end; continue; }
    out += c; j++;
  }
  return { end: src.length, text: out };
}

function tokens(src: string): Tok[] {
  const out: Tok[] = [], n = src.length;
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0, lineStart = true;
  while (i < n && out.length < MAX_TOKENS) {
    const c = src[i] as string;
    if (c === '\n') { lineStart = true; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#' && lineStart) { while (i < n && src[i] !== '\n') i++; continue; }
    lineStart = false;
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    const prefix = /^(?:\$@|@\$|\$+|@)?(?=")/.exec(src.slice(i, i + 8));
    if (prefix) { const p = prefix[0], s = string(src, i + p.length, p.includes('@'), p.includes('$')); out.push({ t: s.text, k: 'str' }); i = s.end; continue; }
    if (c === '\'') { let j = i + 1; while (j < n && src[j] !== '\'' && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1; i = j + 1; continue; }
    if (NAME_START.test(c)) { let j = i + 1; while (j < n && NAME.test(src[j] as string)) j++; out.push({ t: src.slice(c === '@' ? i + 1 : i, j), k: 'name' }); i = j; continue; }
    if (c === '=' && src[i + 1] === '>') { out.push({ t: '=>', k: 'p' }); i += 2; continue; }
    out.push({ t: c, k: 'p' }); i++;
  }
  return out;
}

const is = (x: Tok | undefined, t: string): boolean => x !== undefined && x.k !== 'str' && x.t === t;
const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
/** The index of the token that closes the bracket at `at`. */
function close(t: readonly Tok[], at: number): number {
  const open = (t[at] as Tok).t, end = OPEN[open] as string;
  let depth = 0;
  for (let i = at; i < t.length; i++) { if (is(t[i], open)) depth++; else if (is(t[i], end) && --depth === 0) return i; }
  return t.length;
}
/** The arguments between a pair of brackets, split at the commas of depth 0. */
function split(t: readonly Tok[]): Tok[][] {
  const out: Tok[][] = [[]];
  let depth = 0;
  for (const x of t) {
    if (x.k !== 'str' && x.t in OPEN) depth++; else if (x.k !== 'str' && (x.t === ')' || x.t === ']' || x.t === '}')) depth--;
    if (depth === 0 && is(x, ',')) out.push([]); else (out.at(-1) as Tok[]).push(x);
  }
  return out.filter((a) => a.length > 0);
}

interface Attr { name: string; args: Tok[][] }
interface Method { name: string; attrs: Attr[] }
/** What the `using` lines of one file rename: `using R = A.B;` and `using static A.B;`. */
interface Usings { alias: Map<string, string[]>; statics: string[][] }
interface Type { name: string; space: string; partial: boolean; outer?: Type | undefined; usings: Usings; attrs: Attr[]; base?: string; abstract: boolean; consts: Map<string, Tok[]>; methods: Method[] }
interface Found { types: Type[]; maps: Array<{ method: string; path: string }>; unknown: number }

const attributes = (t: readonly Tok[]): Attr[] => split(t).flatMap((a) => {
  let i = 0;
  if (is(a[1], ':')) i = 2; // a target such as `return:`
  while (is(a[i + 1], '.')) i += 2;
  const name = a[i]?.k === 'name' ? (a[i] as Tok).t.replace(/Attribute$/, '') : '';
  return name ? [{ name, args: is(a[i + 1], '(') ? split(a.slice(i + 2, close(a, i + 1))) : [] }] : [];
});

const VERB: Record<string, ApiOp['method']> = { HttpGet: 'get', HttpPost: 'post', HttpPut: 'put', HttpDelete: 'delete', HttpPatch: 'patch', HttpHead: 'head', HttpOptions: 'options' };
const MAPS: Record<string, ApiOp['method']> = { MapGet: 'get', MapPost: 'post', MapPut: 'put', MapDelete: 'delete', MapPatch: 'patch' };
const ROOTS = new Set(['app', 'endpoints', 'webApplication']);

/** Direct `Map*` calls of one file. A receiver whose prefix is not known (a group from elsewhere) is counted, never guessed. */
function minimalApis(t: readonly Tok[], out: Found): void {
  const groups = new Map<string, string>([...ROOTS].map((r) => [r, '']));
  const join = (a: string, b: string): string => `${a}/${b}`.replace(/\/{2,}/g, '/');
  for (let i = 2; i < t.length; i++) {
    const name = (t[i] as Tok).t;
    if (!is(t[i - 1], '.') || !is(t[i + 1], '(') || !(name === 'MapGroup' || name in MAPS)) continue;
    // walk back over `receiver.A(...).B(...)` to the receiver and the MapGroup prefixes of the chain
    let at = i - 2, chained = '';
    while (at > 0 && is(t[at], ')')) {
      let depth = 0, j = at;
      for (; j >= 0 && i - j < MAX_CHAIN; j--) { if (is(t[j], ')')) depth++; else if (is(t[j], '(') && --depth === 0) break; }
      if (i - j >= MAX_CHAIN) { at = -1; break; }
      if (is(t[j - 1], 'MapGroup') && t[j + 1]?.k === 'str') chained = join((t[j + 1] as Tok).t, chained);
      else if (is(t[j - 1], 'MapGroup')) return void out.unknown++;
      at = j - 3;
    }
    const base = at < 0 ? undefined : groups.get((t[at] as Tok | undefined)?.t ?? ''), arg = t[i + 2];
    const path = base === undefined || arg?.k !== 'str' || !(is(t[i + 3], ',') || is(t[i + 3], ')')) ? undefined : join(join(base, chained), arg.t);
    if (name === 'MapGroup') { if (path !== undefined && is(t[at - 1], '=') && t[at - 2]?.k === 'name') groups.set((t[at - 2] as Tok).t, path); continue; }
    if (path === undefined) out.unknown++; else out.maps.push({ method: MAPS[name] as string, path });
  }
}

function usings(t: readonly Tok[]): Usings {
  const out: Usings = { alias: new Map(), statics: [] };
  const dotted = (from: number): string[] => { const p: string[] = []; for (let i = from; t[i]?.k === 'name'; i += 2) { p.push((t[i] as Tok).t); if (!is(t[i + 1], '.')) break; } return p; };
  for (let i = 0; i < t.length; i++) {
    if (!is(t[i], 'using')) continue;
    if (is(t[i + 1], 'static')) out.statics.push(dotted(i + 2));
    else if (t[i + 1]?.k === 'name' && is(t[i + 2], '=')) out.alias.set((t[i + 1] as Tok).t, dotted(i + 3));
  }
  return out;
}

/** The classes, constants, attributed methods and direct Map calls of one file. */
function readFile(src: string, out: Found): void {
  const t = tokens(src);
  minimalApis(t, out);
  const file = usings(t);
  const stack: Array<{ type?: Type; depth: number }> = [];
  let depth = 0, pending: Attr[] = [], modifiers = new Set<string>(), open: Type | undefined, space = '';
  const reset = (): void => { pending = []; modifiers = new Set(); };
  for (let i = 0; i < t.length; i++) {
    const x = t[i] as Tok, top = stack.at(-1), type = top?.type, atMember = top === undefined || depth === top.depth;
    if (is(x, '{')) { depth++; if (open) { stack.push({ type: open, depth }); open = undefined; } reset(); continue; }
    if (is(x, '}')) { if (top && depth === top.depth) stack.pop(); depth--; reset(); continue; }
    if (!atMember) continue;
    if (is(x, ';')) { if (open) { open = undefined; } reset(); continue; }
    if (is(x, '[')) { const prev = t[i - 1]; const end = close(t, i); if (prev === undefined || ['{', '}', ';', ']'].some((p) => is(prev, p))) pending.push(...attributes(t.slice(i + 1, end))); i = end; continue; }
    if (x.k === 'name' && x.t === 'namespace') {
      let j = i + 1;
      space = '';
      while (t[j]?.k === 'name' || is(t[j], '.')) space += (t[j++] as Tok).t;
      if (is(t[j], '{')) depth++; // the classes of a block namespace sit one level down, and no class owns them
      if (is(t[j], '{')) stack.push({ depth });
      i = j; reset(); continue;
    }
    if (x.k !== 'name') { if (is(x, '=>') || is(x, '=')) { while (i < t.length && !is(t[i], ';')) { if (['(', '[', '{'].some((p) => is(t[i], p))) i = close(t, i); i++; } reset(); } continue; }
    if ((x.t === 'class' || x.t === 'record') && t[i + 1]?.k === 'name' && !is(t[i + 1], 'class') && !is(t[i + 1], 'struct')) {
      open = { name: (t[i + 1] as Tok).t, space, partial: modifiers.has('partial'), outer: type, usings: file, attrs: pending, abstract: modifiers.has('abstract') || modifiers.has('static'), consts: new Map(), methods: [] };
      out.types.push(open);
      let j = i + 2;
      if (is(t[j], '<')) { while (j < t.length && !is(t[j], '>')) j++; j++; }
      if (is(t[j], '(')) j = close(t, j) + 1; // primary constructor
      if (is(t[j], ':')) { let k = j + 1; while (is(t[k + 1], '.')) k += 2; if (t[k]?.k === 'name') open.base = (t[k] as Tok).t; }
      while (j < t.length && !is(t[j], '{') && !is(t[j], ';')) j = is(t[j], '(') ? close(t, j) + 1 : j + 1;
      i = j - 1; reset(); continue;
    }
    if (x.t === 'const' && type) {
      const name = t[i + 2];
      let j = i + 3;
      if (is(name && t[i + 1], 'string') && is(t[j], '=')) { const from = j + 1; while (j < t.length && !is(t[j], ';')) j++; type.consts.set((name as Tok).t, t.slice(from, j)); i = j; reset(); }
      continue;
    }
    if (is(t[i + 1], '(') || (is(t[i + 1], '<') && pending.length)) {
      let j = i + 1;
      if (is(t[j], '<')) { while (j < t.length && !is(t[j], '>')) j++; j++; if (!is(t[j], '(')) { modifiers.add(x.t); continue; } }
      if (['public', 'private', 'protected', 'internal', 'static', 'async', 'virtual', 'override', 'new', 'abstract', 'sealed'].includes(x.t)) { modifiers.add(x.t); i = close(t, j); continue; } // a tuple return type
      if (type && modifiers.has('public') && pending.length) type.methods.push({ name: x.t, attrs: pending });
      i = close(t, j); reset(); continue;
    }
    modifiers.add(x.t);
  }
}

/** The routes of the C# files of one project; `unknown` counts the routes that are declared but could not be worked out. */
export function aspnetRoutes(files: Iterable<string>): { ops: ApiOp[]; unknown: number; truncated: boolean } {
  const found: Found = { types: [], maps: [], unknown: 0 };
  for (const src of files) readFile(src, found);
  // the parts of a partial class are one class
  const parts = new Map<string, Type>();
  found.types = found.types.filter((t) => {
    if (!t.partial) return true;
    const key = `${t.space}.${t.name}`, first = parts.get(key);
    if (!first) { parts.set(key, t); return true; }
    first.attrs.push(...t.attrs); first.methods.push(...t.methods); if (first.base === undefined && t.base !== undefined) first.base = t.base;
    first.abstract ||= t.abstract;
    for (const [k, v] of t.consts) first.consts.set(k, v);
    return false;
  });
  const byName = new Map<string, Type[]>();
  for (const t of found.types) { const l = byName.get(t.name); if (l) l.push(t); else byName.set(t.name, [t]); }

  /** The value of a string expression: literals, constants of this class, its bases or `Class.Name`, `+`, `nameof` and interpolations of those. */
  let terms = 0;
  const text = (e: readonly Tok[], from: Type | undefined, depth = 0): string | undefined => {
    if (depth > MAX_DEPTH) return undefined;
    let out = '';
    for (let i = 0; i < e.length; i++) {
      if (++terms > MAX_TERMS) return undefined;
      const x = e[i] as Tok;
      if (x.k === 'str') {
        let bad = false;
        const v = x.t.replace(/\{([A-Z_a-z][\w.]*)\}/g, (m, name: string) => { const r = constant(name.split('.'), from, depth + 1); if (r === undefined) { bad = name.includes('.') || /^[A-Z]/.test(name); return m; } return r; });
        if (bad) return undefined;
        out += v;
      } else if (x.t === 'nameof' && is(e[i + 1], '(')) { const end = close(e, i + 1); out += e[end - 1]?.t ?? ''; i = end; }
      else if (x.k === 'name') {
        const parts = [x.t];
        while (is(e[i + 1], '.') && e[i + 2]?.k === 'name') { parts.push((e[i + 2] as Tok).t); i += 2; }
        const r = constant(parts, from, depth + 1);
        if (r === undefined) return undefined;
        out += r;
      } else if (x.t !== '+') return undefined;
      if (out.length > MAX_ROUTE) return undefined;
    }
    return out;
  };
  const constant = (parts: readonly string[], from: Type | undefined, depth: number): string | undefined => {
    const name = parts.at(-1) as string;
    if (parts.length === 1) {
      // this class, its bases, the classes around it, then the ones the file imports with `using static`
      const near: Type[] = [];
      for (let t = from, d = 0; t && d < MAX_DEPTH; t = baseOf(t), d++) near.push(t);
      for (let t = from?.outer; t; t = t.outer) near.push(t);
      for (const o of [...near, ...(from?.usings.statics ?? []).flatMap((s) => named(s))]) { const e = o.consts.get(name); if (e) return text(e, o, depth); }
      return undefined;
    }
    const aliased = from?.usings.alias.get(parts[0] as string);
    const values = new Set(named(aliased ? [...aliased, ...parts.slice(1, -1)] : parts.slice(0, -1)).flatMap((o) => { const e = o.consts.get(name); return e ? [text(e, o, depth)] : []; }));
    return values.size === 1 ? [...values][0] : undefined; // two classes that disagree: not known
  };
  /** The classes a dotted name can mean: by its last part, narrowed by the classes around them when there are several. */
  const named = (parts: readonly string[]): Type[] => {
    let all = byName.get(parts.at(-1) as string) ?? [];
    const around = parts.at(-2);
    if (all.length > 1 && around !== undefined) { const inner = all.filter((t) => t.outer?.name === around); if (inner.length) all = inner; }
    return all;
  };
  const baseOf = (t: Type): Type | undefined => (t.base === undefined ? undefined : byName.get(t.base)?.find((b) => b !== t));

  const ops = new Map<string, ApiOp>();
  let truncated = false;
  const add = (method: ApiOp['method'], raw: string, extra: Partial<ApiOp> = {}): void => {
    // `{id:int}`, `{id?}`, `{**rest}` and `{x=1}` all name one parameter
    const path = `/${raw.replace(/\{\**\s*(\w+)(?:[^{}]|\{[^{}]*\})*\}/g, '{$1}')}`.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
    const key = `${method} ${path}`;
    if (ops.has(key) || path.length > MAX_ROUTE || /[\x00-\x1f]/.test(path)) return;
    if (ops.size >= MAX_OPS) { truncated = true; return; }
    ops.set(key, { method, path, ...extra });
  };
  for (const m of found.maps) add(m.method as ApiOp['method'], m.path);

  for (const t of found.types) {
    const chain: Type[] = [];
    for (let c: Type | undefined = t; c && chain.length < MAX_DEPTH; c = baseOf(c)) chain.push(c);
    const isController = !t.abstract && (t.name.endsWith('Controller') || chain.some((c) => c.attrs.some((a) => a.name === 'ApiController')));
    if (!isController) continue;
    const controller = t.name.replace(/Controller$/, '');
    const inherited = chain.find((c) => c.attrs.some((a) => a.name === 'Route'));
    const routes = inherited?.attrs.filter((a) => a.name === 'Route').map((a) => text(a.args[0] ?? [], inherited)) ?? [''];
    const area = chain.flatMap((c) => c.attrs).find((a) => a.name === 'Area');
    for (const [owner, m] of chain.flatMap((c) => c.methods.map((m) => [c, m] as const))) {
      const own = m.attrs.filter((a) => a.name === 'Route');
      for (const attr of m.attrs) {
        const verb = VERB[attr.name];
        if (!verb) continue;
        const positional = attr.args.filter((a) => !(is(a[1], '=') || (is(a[1], ':') && !is(a[0], 'template')))).map((a) => (is(a[1], ':') ? a.slice(2) : a));
        const templates = positional.length ? [positional[0] as Tok[]] : own.length ? own.map((a) => a.args[0] ?? []) : [[]];
        const action = m.name.replace(/Async$/, '');
        for (const template of templates) for (const route of routes) {
          const tpl = text(template, owner);
          if (tpl === undefined || (route === undefined && !/^[~/]/.test(tpl))) { found.unknown++; continue; }
          let full = /^[~/]/.test(tpl) ? tpl.replace(/^~/, '') : `${route as string}/${tpl}`;
          full = full.replace(/\[controller\]/gi, controller).replace(/\[action\]/gi, action);
          if (area) full = full.replace(/\[area\]/gi, text(area.args[0] ?? [], t) ?? '[area]');
          if (full.includes('[')) { found.unknown++; continue; }
          add(verb, full, { operationId: `${controller}.${m.name}`, tags: [controller] });
        }
      }
    }
  }
  return { ops: [...ops.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.method < b.method ? -1 : 1)), unknown: found.unknown, truncated };
}
