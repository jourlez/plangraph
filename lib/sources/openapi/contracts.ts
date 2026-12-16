// Pure readers for the API contract formats beside OpenAPI: AsyncAPI (JSON), protobuf `.proto` service definitions and GraphQL SDL. Each gives the same `ApiSpec` as parseSpec,
// so every operation becomes one `api_operation` row. No I/O, nothing is evaluated, no import is followed. Input is untrusted: sizes, depth and counts are capped and a
// document that does not read strictly is refused with the reason (never half read). The protobuf and GraphQL readers are small tokenizers plus a strict line of grammar, not
// full parsers: they read exactly the operation names (services and rpc methods, root type fields) and skip everything else by balanced braces.
import { CONTRACT_METHODS, MAX_OPS, MAX_TEXT, parseSpec } from './parse.ts';
import type { ApiOp, ApiSpec, SpecResult } from './parse.ts';

export const MAX_TOKENS = 1_000_000, MAX_DEPTH = 64;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const text = (x: unknown): string | undefined => (typeof x === 'string' && x.trim() !== '' ? x.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT) : undefined);
const fail = (error: string): SpecResult => ({ ok: false, error });
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Collects operations by `<METHOD> <path>`, keeps the first of a repeated pair, counts the repeats and stops at MAX_OPS. */
class Ops {
  readonly list: ApiOp[] = []; dup = 0; truncated = false;
  private readonly seen = new Set<string>();
  add(op: ApiOp): void {
    const k = `${op.method} ${op.path}`;
    if (this.seen.has(k)) { this.dup++; return; }
    if (this.list.length >= MAX_OPS) { this.truncated = true; return; }
    this.seen.add(k); this.list.push(op);
  }
  done(extra: { title?: string; version?: string; servers?: string[] }): SpecResult {
    this.list.sort((a, b) => cmp(a.path, b.path) || cmp(a.method, b.method));
    const spec: ApiSpec = { servers: extra.servers ?? [], ops: this.list, truncated: this.truncated };
    if (extra.title) spec.title = extra.title;
    if (extra.version) spec.version = extra.version;
    if (this.dup) spec.duplicates = this.dup;
    return { ok: true, spec };
  }
}
const tagNames = (x: unknown): string[] | undefined => {
  if (!Array.isArray(x)) return undefined;
  const t = x.map((e) => (isObj(e) ? text(e.name) : text(e))).filter((e): e is string => e !== undefined).slice(0, 10);
  return t.length ? t : undefined;
};

// ---------------------------------------------------------------- AsyncAPI

/** An AsyncAPI 2.x or 3.x document as JSON. 3.x: each entry of `operations` (action send or receive, its channel's address). 2.x: `publish` (the application receives) and `subscribe` (the application sends) of each channel. */
export function parseAsyncApi(raw: string): SpecResult {
  let doc: unknown;
  try { doc = JSON.parse(raw); } catch { return fail('invalid JSON'); }
  if (!isObj(doc) || typeof doc.asyncapi !== 'string') return fail('not an AsyncAPI document (no asyncapi field)');
  const major = Number.parseInt(doc.asyncapi, 10), channels = isObj(doc.channels) ? doc.channels : {}, ops = new Ops();
  if (major !== 2 && major !== 3) return fail(`AsyncAPI version ${doc.asyncapi.slice(0, 20)} is not read (2.x and 3.x are)`);
  const info = isObj(doc.info) ? doc.info : {}, servers: string[] = [];
  const addServer = (s: unknown): void => {
    if (!isObj(s) || servers.length >= 10) return;
    const url = typeof s.url === 'string' ? s.url : typeof s.host === 'string' ? `${typeof s.protocol === 'string' ? `${s.protocol}://` : ''}${s.host}${typeof s.pathname === 'string' ? s.pathname : ''}` : undefined, t = text(url);
    if (t) servers.push(t);
  };
  if (isObj(doc.servers)) for (const k of Object.keys(doc.servers).sort()) addServer(doc.servers[k]);
  const common = (o: Record<string, unknown>, op: ApiOp): ApiOp => {
    const summary = text(o.summary) ?? text(o.description), tags = tagNames(o.tags);
    if (summary) op.summary = summary;
    if (tags) op.tags = tags;
    if (o.deprecated === true) op.deprecated = true;
    return op;
  };
  const okPath = (p: string): boolean => p.length > 0 && p.length <= 500 && !/[\x00-\x1f]/.test(p);
  if (major === 3) {
    const operations = isObj(doc.operations) ? doc.operations : {};
    for (const key of Object.keys(operations).sort()) {
      const o = operations[key];
      if (!isObj(o) || (o.action !== 'send' && o.action !== 'receive')) continue;
      const ref = isObj(o.channel) && typeof o.channel.$ref === 'string' ? /^#\/channels\/([^/]+)$/.exec(o.channel.$ref)?.[1] : undefined;
      if (ref === undefined) continue; // only a reference inside the document is followed
      const name = ref.replace(/~1/g, '/').replace(/~0/g, '~'), ch = channels[name], address = isObj(ch) && typeof ch.address === 'string' && ch.address !== '' ? ch.address : name;
      if (!okPath(address) || key.length > 200) continue;
      ops.add(common(o, { method: o.action, path: address, operationId: key }));
    }
  } else {
    for (const name of Object.keys(channels).sort()) {
      const ch = channels[name];
      if (!isObj(ch) || !okPath(name)) continue;
      for (const [verb, method] of [['publish', 'receive'], ['subscribe', 'send']] as const) {
        const o = ch[verb];
        if (!isObj(o)) continue;
        const op = common(o, { method, path: name }), id = text(o.operationId);
        if (id) op.operationId = id;
        ops.add(op);
      }
    }
  }
  return ops.done({ ...(text(info.title) ? { title: text(info.title) as string } : {}), ...(text(info.version) ? { version: text(info.version) as string } : {}), servers });
}

// ---------------------------------------------------------------- shared tokens

interface Tok { t: string; k: 'name' | 'str' | 'num' | 'p'; at: number }
class Bad extends Error {}

class Toks {
  i = 0;
  readonly list: Tok[];
  constructor(list: Tok[]) { this.list = list; }
  get peek(): Tok | undefined { return this.list[this.i]; }
  next(): Tok { const t = this.list[this.i++]; if (!t) throw new Bad('the document ends inside a definition'); return t; }
  is(t: string): boolean { const p = this.list[this.i]; return p !== undefined && p.k !== 'str' && p.t === t; }
  eat(t: string): boolean { if (this.is(t)) { this.i++; return true; } return false; }
  expect(t: string): void { const x = this.next(); if (x.k === 'str' || x.t !== t) throw new Bad(`expected "${t}" but found "${x.t.slice(0, 40)}" at offset ${x.at}`); }
  name(): string { const x = this.next(); if (x.k !== 'name') throw new Bad(`expected a name but found "${x.t.slice(0, 40)}" at offset ${x.at}`); return x.t; }
  /** Skips from an opening `{`, `(` or `[` (already consumed) to its match; iterative, bounded depth. */
  skipBlock(): void {
    let depth = 1;
    while (depth > 0) {
      const x = this.next();
      if (x.k === 'str') continue;
      if (x.t === '{' || x.t === '(' || x.t === '[') { if (++depth > MAX_DEPTH) throw new Bad(`nesting deeper than ${MAX_DEPTH}`); } else if (x.t === '}' || x.t === ')' || x.t === ']') depth--;
    }
  }
}

// ---------------------------------------------------------------- protobuf

const PROTO_NAME = /[A-Za-z0-9_.]/;
function protoTokens(src: string): Tok[] {
  const out: Tok[] = [], n = src.length;
  let i = 0;
  const push = (t: string, k: Tok['k'], at: number): void => { out.push({ t, k, at }); if (out.length > MAX_TOKENS) throw new Bad('too many tokens'); };
  while (i < n) {
    const c = src[i] as string;
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\v') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) throw new Bad('a comment is never closed'); i = e + 2; continue; }
    if (c === '"' || c === "'") {
      const at = i; i++;
      let v = '';
      while (i < n && src[i] !== c) { if (src[i] === '\n') throw new Bad(`a string is not closed at offset ${at}`); if (src[i] === '\\') { i++; } v += src[i] ?? ''; i++; if (v.length > 4096) throw new Bad('a string is longer than 4096 characters'); }
      if (i >= n) throw new Bad(`a string is not closed at offset ${at}`);
      i++; push(v, 'str', at); continue;
    }
    if (/[A-Za-z_]/.test(c) || (c === '.' && /[A-Za-z_]/.test(src[i + 1] ?? ''))) {
      const at = i; i++;
      while (i < n && PROTO_NAME.test(src[i] as string)) i++;
      if (i - at > 300) throw new Bad('a name is longer than 300 characters');
      push(src.slice(at, i), 'name', at); continue;
    }
    if (/[0-9+-]/.test(c)) { const at = i; i++; while (i < n && /[0-9A-Za-z_.+-]/.test(src[i] as string)) i++; push(src.slice(at, i), 'num', at); continue; }
    if ('{}()[]<>;=,:'.includes(c)) { push(c, 'p', i); i++; continue; }
    throw new Bad(`unexpected character ${JSON.stringify(c)} at offset ${i}`);
  }
  return out;
}

/** The services of a `.proto` file (proto2, proto3, editions): every `rpc` of every `service`, as method RPC, path `/<package>.<Service>/<Method>`, tags the service name plus `client-streaming` and `server-streaming`. Messages, enums, options and imports are skipped; no import is followed. */
export function parseProto(raw: string): SpecResult {
  try {
    const t = new Toks(protoTokens(raw)), ops = new Ops();
    let pkg = '';
    const skipStatement = (): void => { // to the `;` at depth 0
      for (;;) {
        const x = t.next();
        if (x.k === 'str') continue;
        if (x.t === ';') return;
        if (x.t === '{' || x.t === '(' || x.t === '[') t.skipBlock();
      }
    };
    const option = (): boolean => { // after `option`: true for `deprecated = true`
      let nm = '';
      while (!t.is('=')) { const q = t.next(); if (q.k !== 'str' && q.t === '(') { nm += '('; t.skipBlock(); } else nm += q.t; }
      t.expect('=');
      const v = t.peek, dep = nm === 'deprecated' && v?.k === 'name' && v.t === 'true';
      skipStatement();
      return dep;
    };
    while (t.peek) {
      const x = t.next();
      if (x.k === 'p' && x.t === ';') continue;
      if (x.k !== 'name') throw new Bad(`unexpected "${x.t.slice(0, 40)}" at offset ${x.at}`);
      switch (x.t) {
        case 'syntax': case 'edition': case 'import': case 'option': skipStatement(); break;
        case 'package': { const p = t.name(); if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(p)) throw new Bad(`"${p.slice(0, 60)}" is not a package name`); t.expect(';'); pkg = p; break; }
        case 'message': case 'enum': case 'extend': { t.name(); t.expect('{'); t.skipBlock(); break; }
        case 'service': {
          const svc = t.name();
          if (svc.includes('.')) throw new Bad(`"${svc.slice(0, 60)}" is not a service name`);
          t.expect('{');
          while (!t.eat('}')) {
            const y = t.next();
            if (y.k === 'p' && y.t === ';') continue;
            if (y.k !== 'name') throw new Bad(`unexpected "${y.t.slice(0, 40)}" at offset ${y.at}`);
            if (y.t === 'option') { option(); continue; }
            if (y.t !== 'rpc') throw new Bad(`expected "rpc" but found "${y.t.slice(0, 40)}" at offset ${y.at}`);
            const rpc = t.name();
            if (rpc.includes('.')) throw new Bad(`"${rpc.slice(0, 60)}" is not a method name`);
            const ends: string[] = [];
            const side = (): { stream: boolean; type: string } => { t.expect('('); const stream = t.is('stream') && t.list[t.i + 1]?.k === 'name' ? (t.i++, true) : false; const type = t.name(); t.expect(')'); return { stream, type }; };
            const a = side(); t.expect('returns'); const b = side();
            let deprecated = false;
            if (t.eat('{')) {
              for (;;) {
                if (t.eat('}')) break;
                const z = t.next();
                if (z.k === 'p' && z.t === ';') continue;
                if (z.k === 'name' && z.t === 'option') { if (option()) deprecated = true; continue; }
                throw new Bad(`unexpected "${z.t.slice(0, 40)}" in the body of rpc ${rpc} at offset ${z.at}`);
              }
            } else t.expect(';');
            ends.push(...(a.stream ? ['client-streaming'] : []), ...(b.stream ? ['server-streaming'] : []));
            const op: ApiOp = { method: 'rpc', path: `/${pkg ? `${pkg}.` : ''}${svc}/${rpc}`, operationId: `${pkg ? `${pkg}.` : ''}${svc}.${rpc}`, summary: `${a.stream ? 'stream ' : ''}${a.type} -> ${b.stream ? 'stream ' : ''}${b.type}`.slice(0, MAX_TEXT), tags: [svc, ...ends] };
            if (deprecated) op.deprecated = true;
            ops.add(op);
          }
          break;
        }
        default: throw new Bad(`unexpected "${x.t.slice(0, 40)}" at offset ${x.at}`);
      }
    }
    return ops.done({});
  } catch (e) {
    if (e instanceof Bad) return fail(`not a readable protobuf file: ${e.message}`);
    throw e;
  }
}

// ---------------------------------------------------------------- GraphQL SDL

function gqlTokens(src: string): Tok[] {
  const out: Tok[] = [], n = src.length;
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  const push = (t: string, k: Tok['k'], at: number): void => { out.push({ t, k, at }); if (out.length > MAX_TOKENS) throw new Bad('too many tokens'); };
  while (i < n) {
    const c = src[i] as string;
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === ',') { i++; continue; }
    if (c === '#') { while (i < n && src[i] !== '\n' && src[i] !== '\r') i++; continue; }
    if (c === '"') {
      const at = i;
      if (src.startsWith('"""', i)) {
        i += 3; let v = '';
        for (;;) {
          if (i >= n) throw new Bad(`a block string is not closed at offset ${at}`);
          if (src.startsWith('\\"""', i)) { v += '"""'; i += 4; continue; }
          if (src.startsWith('"""', i)) { i += 3; break; }
          if (v.length < 4096) v += src[i]; i++;
        }
        push(v, 'str', at); continue;
      }
      i++; let v = '';
      while (i < n && src[i] !== '"') { if (src[i] === '\n' || src[i] === '\r') throw new Bad(`a string is not closed at offset ${at}`); if (src[i] === '\\') i++; if (v.length < 4096) v += src[i] ?? ''; i++; }
      if (i >= n) throw new Bad(`a string is not closed at offset ${at}`);
      i++; push(v, 'str', at); continue;
    }
    if (/[_A-Za-z]/.test(c)) { const at = i; i++; while (i < n && /[_0-9A-Za-z]/.test(src[i] as string)) i++; if (i - at > 300) throw new Bad('a name is longer than 300 characters'); push(src.slice(at, i), 'name', at); continue; }
    if (/[0-9-]/.test(c)) { const at = i; i++; while (i < n && /[0-9A-Za-z_.+-]/.test(src[i] as string)) i++; push(src.slice(at, i), 'num', at); continue; }
    if (src.startsWith('...', i)) { push('...', 'p', i); i += 3; continue; }
    if ('!$&():=@[]{|}'.includes(c)) { push(c, 'p', i); i++; continue; }
    throw new Bad(`unexpected character ${JSON.stringify(c)} at offset ${i}`);
  }
  return out;
}

const GQL_ROOTS: ReadonlyArray<readonly ['query' | 'mutation' | 'subscription', string]> = [['query', 'Query'], ['mutation', 'Mutation'], ['subscription', 'Subscription']];
const GQL_DEFS = new Set(['type', 'interface', 'input', 'enum', 'union', 'scalar', 'directive', 'schema', 'extend', 'fragment']);

/** A GraphQL schema in SDL: the fields of the root operation types (`Query`, `Mutation`, `Subscription`, or the types a `schema { query: X }` block names, `extend type` included), as methods QUERY, MUTATION and SUBSCRIPTION, path `<Type>.<field>`. Other definitions are skipped. Descriptions become the summary, `@deprecated` the flag. */
export function parseGraphql(raw: string): SpecResult {
  try {
    const t = new Toks(gqlTokens(raw)), roots = new Map<string, 'query' | 'mutation' | 'subscription'>(), found: Array<{ type: string; field: string; description?: string; deprecated: boolean }> = [];
    const skipDirectives = (): boolean => { // returns true when @deprecated is among them
      let dep = false;
      while (t.eat('@')) { if (t.name() === 'deprecated') dep = true; if (t.eat('(')) t.skipBlock(); }
      return dep;
    };
    const skipType = (): void => { // a type reference: Name, [Type], with !
      if (t.eat('[')) { skipType(); t.expect(']'); } else t.name();
      t.eat('!');
    };
    let schemaDefs = 0, sawType = false;
    while (t.peek) {
      if (t.peek.k === 'str') { t.next(); if (!t.peek) throw new Bad('a description with no definition after it'); }
      const x = t.next();
      if (x.k !== 'name' || !GQL_DEFS.has(x.t)) throw new Bad(`unexpected "${x.t.slice(0, 40)}" at offset ${x.at}`);
      let kw = x.t;
      if (kw === 'extend') { kw = t.name(); if (!GQL_DEFS.has(kw) || kw === 'extend') throw new Bad(`"extend ${kw.slice(0, 30)}" is not a definition`); }
      if (kw === 'schema') {
        skipDirectives(); schemaDefs++;
        if (t.eat('{')) {
          while (!t.eat('}')) {
            const op = t.name(); t.expect(':'); const type = t.name();
            if (op === 'query' || op === 'mutation' || op === 'subscription') roots.set(type, op); else throw new Bad(`"${op.slice(0, 30)}" is not an operation type`);
          }
        }
        continue;
      }
      if (kw === 'type') {
        sawType = true;
        const name = t.name();
        if (t.eat('implements')) { t.eat('&'); t.name(); while (t.eat('&')) t.name(); }
        skipDirectives();
        if (t.eat('{')) {
          while (!t.eat('}')) {
            let d: string | undefined;
            if (t.peek?.k === 'str') d = t.next().t;
            const field = t.name();
            if (t.eat('(')) t.skipBlock();
            t.expect(':'); skipType();
            const dep = skipDirectives();
            found.push({ type: name, field, ...(d !== undefined ? { description: d } : {}), deprecated: dep });
          }
        }
        continue;
      }
      // every other definition: skip its header and its block or its one-line body
      if (kw === 'directive') { t.expect('@'); t.name(); if (t.eat('(')) t.skipBlock(); if (t.eat('repeatable')) { /* flag */ } t.expect('on'); t.eat('|'); t.name(); while (t.eat('|')) t.name(); continue; }
      t.name();
      if (kw === 'union') { skipDirectives(); if (t.eat('=')) { t.eat('|'); t.name(); while (t.eat('|')) t.name(); } continue; }
      if (kw === 'scalar') { skipDirectives(); continue; }
      if (kw === 'interface') { if (t.eat('implements')) { t.eat('&'); t.name(); while (t.eat('&')) t.name(); } }
      skipDirectives();
      if (t.eat('{')) t.skipBlock();
    }
    if (schemaDefs > 1) throw new Bad('more than one schema definition');
    if (!sawType && !roots.size) return fail('not a GraphQL schema: no type definition');
    if (!roots.size) for (const [m, n] of GQL_ROOTS) roots.set(n, m);
    const ops = new Ops();
    for (const f of found) {
      const m = roots.get(f.type);
      if (!m || f.field.startsWith('__')) continue;
      const op: ApiOp = { method: m, path: `${f.type}.${f.field}`, operationId: f.field };
      const summary = f.description ? text(f.description) : undefined;
      if (summary) op.summary = summary;
      if (f.deprecated) op.deprecated = true;
      ops.add(op);
    }
    if (!ops.list.length && !found.length) return fail('not a GraphQL schema: no field in a root operation type');
    return ops.done({});
  } catch (e) {
    if (e instanceof Bad) return fail(`not a readable GraphQL schema: ${e.message}`);
    throw e;
  }
}

// ---------------------------------------------------------------- detection

export type ContractFormat = 'openapi' | 'asyncapi' | 'protobuf' | 'graphql';
const GQL_EXT = /\.(graphql|graphqls|gql)$/i;

/** The format of a file by extension, else by content: a JSON object with an `asyncapi` field, a protobuf file (`syntax =`, `package`, `service` first), GraphQL SDL (`type`, `schema`, `extend`, `directive`). Anything else is read as OpenAPI, which refuses it with the reason. */
export function detectFormat(file: string, raw: string): ContractFormat {
  if (/\.proto$/i.test(file)) return 'protobuf';
  if (GQL_EXT.test(file)) return 'graphql';
  const head = raw.trimStart().slice(0, 4000);
  if (head.startsWith('{')) return /"asyncapi"\s*:/.test(raw.slice(0, 20000)) ? 'asyncapi' : 'openapi';
  const first = head.replace(/^(\s*(\/\/[^\n]*\n|#[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*/, '');
  if (/^(syntax|edition)\s*=|^package\s+[\w.]+\s*;|^service\s+\w+\s*\{/.test(first)) return 'protobuf';
  if (/^("""[\s\S]*?"""\s*)?(type|schema|extend|directive|interface|input|enum|union|scalar)\b/.test(first) && !/^openapi\b/.test(first)) return 'graphql';
  return 'openapi';
}

/** One contract file (text) to its operations, whatever the format. */
export function parseContract(file: string, raw: string): { format: ContractFormat; result: SpecResult } {
  const format = detectFormat(file, raw);
  return { format, result: format === 'asyncapi' ? parseAsyncApi(raw) : format === 'protobuf' ? parseProto(raw) : format === 'graphql' ? parseGraphql(raw) : parseSpec(raw) };
}

/** The operation methods of the HTTP formats: only these can be matched to a route literal or a Kiota lock. */
export const isHttpMethod = (m: ApiOp['method']): boolean => !(CONTRACT_METHODS as readonly string[]).includes(m);
