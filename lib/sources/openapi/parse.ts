// Pure parsers for the openapi source: an OpenAPI document (JSON) to its operations, a Kiota lock file to its include patterns, and the match of a string literal
// in client code to an operation path. No I/O. Untrusted input: every field is type-checked and capped, nothing is evaluated.
export const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options', 'trace'] as const;
export type Method = (typeof METHODS)[number];
/** The methods of the other contract formats (lib/sources/openapi/contracts.ts): protobuf rpc, AsyncAPI send and receive, GraphQL root fields. */
export const CONTRACT_METHODS = ['rpc', 'send', 'receive', 'query', 'mutation', 'subscription'] as const;
export type ContractMethod = (typeof CONTRACT_METHODS)[number];
export const MAX_OPS = 5000, MAX_TEXT = 300;

export interface ApiOp { method: Method | ContractMethod; path: string; operationId?: string; summary?: string; tags?: string[]; deprecated?: boolean }
export interface ApiSpec { title?: string; version?: string; servers: string[]; ops: ApiOp[]; truncated: boolean; /** operations left out because another had the same method and path (contract formats only) */ duplicates?: number }
export type SpecResult = { ok: true; spec: ApiSpec } | { ok: false; error: string };

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const text = (x: unknown): string | undefined => (typeof x === 'string' && x.trim() !== '' ? x.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT) : undefined);

/** An OpenAPI 3.x or Swagger 2 document as JSON. YAML is refused with the reason (the ASP.NET build-time document is JSON). */
export function parseSpec(raw: string): SpecResult {
  const t = raw.trimStart();
  if (!t.startsWith('{')) return { ok: false, error: 'not JSON (YAML documents are not read; use the JSON document, for example the build-time output obj/<project>.json)' };
  let doc: unknown;
  try { doc = JSON.parse(raw); } catch { return { ok: false, error: 'invalid JSON' }; }
  if (!isObj(doc) || !(typeof doc.openapi === 'string' || typeof doc.swagger === 'string')) return { ok: false, error: 'not an OpenAPI or Swagger document (no openapi or swagger field)' };
  if (!isObj(doc.paths)) return { ok: false, error: 'the document has no paths object' };
  const info = isObj(doc.info) ? doc.info : {}, ops: ApiOp[] = [];
  let truncated = false;
  for (const p of Object.keys(doc.paths).sort()) {
    const item = (doc.paths as Record<string, unknown>)[p];
    if (!isObj(item) || !p.startsWith('/') || p.length > 500 || /[\x00-\x1f]/.test(p)) continue;
    for (const m of METHODS) {
      const o = item[m];
      if (!isObj(o)) continue;
      if (ops.length >= MAX_OPS) { truncated = true; break; }
      const op: ApiOp = { method: m, path: p };
      const id = text(o.operationId), summary = text(o.summary) ?? text(o.description);
      if (id) op.operationId = id;
      if (summary) op.summary = summary;
      if (Array.isArray(o.tags)) { const tags = o.tags.map(text).filter((x): x is string => x !== undefined).slice(0, 10); if (tags.length) op.tags = tags; }
      if (o.deprecated === true) op.deprecated = true;
      ops.push(op);
    }
  }
  const servers = Array.isArray(doc.servers) ? doc.servers.map((s) => (isObj(s) ? text(s.url) : undefined)).filter((x): x is string => x !== undefined).slice(0, 10) : [];
  const out: ApiSpec = { servers, ops, truncated };
  const title = text(info.title), version = text(info.version);
  if (title) out.title = title;
  if (version) out.version = version;
  return { ok: true, spec: out };
}

/** A path or a literal with its parameters folded to `{}`: `{id}`, `${id}`, `{0}`, `:id`; query, fragment, scheme and host and the trailing slash removed. */
export function normalizePath(p: string): string {
  return p.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/[?#].*$/, '').replace(/\$\{[^}]*\}|\{[^}]*\}|(?<=\/):[A-Za-z_]\w*/g, '{}').replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
}

/** An operation path is specific enough to match a literal: at least two segments or seven characters, and at least one static segment. */
export function specificEnough(opPath: string): boolean {
  const n = normalizePath(opPath), segs = n.split('/').filter(Boolean);
  return (segs.length >= 2 || n.length >= 7) && segs.some((s) => s !== '{}');
}

const LITERAL = /(["'`])((?:\\.|(?!\1)[^\n\\]){2,300}?)\1/g;
/** The operations (by index into `ops`) whose path some string literal of `source` ends with, after parameter folding. A literal under a base URL or route prefix still matches. */
export function literalMatches(source: string, ops: readonly { path: string }[], norm: readonly string[] = ops.map((o) => normalizePath(o.path)), usable: readonly boolean[] = ops.map((o) => specificEnough(o.path))): number[] {
  const hit = new Set<number>(), lits = new Set<string>();
  for (const m of source.matchAll(LITERAL)) { const s = m[2] as string; if (s.includes('/')) { const n = normalizePath(s); lits.add(n.startsWith('/') ? n : `/${n}`); } if (lits.size >= 2000) break; }
  for (const l of lits) for (let i = 0; i < ops.length; i++) if (usable[i] && (l === norm[i] || l.endsWith(norm[i] as string))) hit.add(i);
  return [...hit].sort((a, b) => a - b);
}

export interface KiotaLock { descriptionLocation?: string; clientClassName?: string; includePatterns: string[]; excludePatterns: string[] }
/** A `kiota-lock.json` (keys checked against kiota 1.39.0 output): where the description came from and which paths the client keeps. */
export function parseKiotaLock(raw: string): KiotaLock | null {
  let j: unknown;
  try { j = JSON.parse(raw); } catch { return null; }
  if (!isObj(j) || typeof j.descriptionHash !== 'string') return null;
  const list = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string' && s.length <= 300).slice(0, 200) : []);
  const out: KiotaLock = { includePatterns: list(j.includePatterns), excludePatterns: list(j.excludePatterns) };
  const loc = text(j.descriptionLocation), cls = text(j.clientClassName);
  if (loc) out.descriptionLocation = loc;
  if (cls) out.clientClassName = cls;
  return out;
}

/** Kiota's include/exclude path glob: `*` matches any run of characters, including `/` (the inclusive reading, so a pattern never hides an operation it meant to keep). */
export function kiotaPatternMatches(pattern: string, opPath: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
  return re.test(opPath);
}
/** The operations a Kiota client keeps: matched by an include pattern (all when there is none) and by no exclude pattern. */
export function kiotaOps(lock: KiotaLock, ops: readonly { path: string }[]): number[] {
  const out: number[] = [];
  ops.forEach((o, i) => { if ((lock.includePatterns.length === 0 || lock.includePatterns.some((p) => kiotaPatternMatches(p, o.path))) && !lock.excludePatterns.some((p) => kiotaPatternMatches(p, o.path))) out.push(i); });
  return out;
}
