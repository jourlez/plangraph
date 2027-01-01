// One database project: which files of the clone a .sqlproj builds, and the model those files make (the objects, what each module uses, what did not resolve, which modules run dynamic SQL).
// Pure: paths and texts in, plain data out. The project file and every .sql file are untrusted data; nothing in them is evaluated.
import { globMatch } from '../../ingest/classify.ts';
import { parseSql } from './refs.ts';
import type { Access, Name, ObjectKind } from './refs.ts';

const MAX_PATTERNS = 20000;
const attr = (tag: string, name: string): string | undefined => new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1];
/** The XML without its comments, by indexOf: an unclosed comment drops the rest. */
function uncomment(xml: string): string {
  let out = '', at = 0;
  for (;;) {
    const open = xml.indexOf('<!--', at);
    if (open < 0) return out + xml.slice(at);
    out += xml.slice(at, open);
    const shut = xml.indexOf('-->', open + 4);
    if (shut < 0) return out;
    at = shut + 3;
  }
}
const norm = (p: string): string => p.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();

/**
 * The .sql files a project builds, from its item list (`projDir` is its folder in the repository, '' for the root; `paths` are the repository's files).
 * A classic project builds the files its `Build Include` names. An SDK project builds every .sql file below it, unless `EnableDefaultSqlItems` is false. `Build Remove` and `Exclude` take files out.
 * `missing`: names listed as one file that is not there.
 */
export function projectFiles(xml: string, projDir: string, paths: readonly string[]): { files: string[]; missing: string[] } {
  const body = uncomment(xml), under = projDir === '' ? '' : `${projDir}/`;
  const local = new Map<string, string>(); // lower-case path inside the project -> repository path
  for (const p of paths) if (p.startsWith(under) && p.toLowerCase().endsWith('.sql')) local.set(p.slice(under.length).toLowerCase(), p);
  const sdk = /<Sdk\s|<Project[^>]*\sSdk\s*=/.test(body) && !/<EnableDefaultSqlItems>\s*false\s*</i.test(body);
  const picked = new Set<string>(), missing: string[] = [];
  const matching = (pattern: string): string[] => {
    const g = norm(pattern);
    if (!/[*?]/.test(g)) return local.has(g) ? [g] : [];
    return [...local.keys()].filter((f) => globMatch(g, f));
  };
  if (sdk) for (const f of local.keys()) if (!f.split('/').slice(0, -1).some((s) => s === 'bin' || s === 'obj')) picked.add(f);
  const items = [...body.matchAll(/<Build\s[^>]*>/g)].slice(0, MAX_PATTERNS).map((m) => m[0]);
  for (const tag of items) {
    const excluded = new Set((attr(tag, 'Exclude') ?? '').split(';').filter(Boolean).flatMap(matching));
    for (const one of (attr(tag, 'Include') ?? '').split(';').filter(Boolean)) {
      const hit = matching(one);
      if (!hit.length && !/[*?]/.test(one) && one.toLowerCase().endsWith('.sql')) missing.push(one.replaceAll('\\', '/'));
      for (const f of hit) if (!excluded.has(f)) picked.add(f);
    }
    for (const one of (attr(tag, 'Remove') ?? '').split(';').filter(Boolean)) for (const f of matching(one)) picked.delete(f);
  }
  // a deployment script is not part of the model, also when the default items found it
  for (const m of body.matchAll(/<(?:PreDeploy|PostDeploy)\s[^>]*>/g)) for (const one of (attr(m[0], 'Include') ?? '').split(';').filter(Boolean)) for (const f of matching(one)) picked.delete(f);
  return { files: [...picked].map((f) => local.get(f) as string).sort(), missing };
}

interface SqlObject { /** lower-case `schema.name` */ key: string; schema: string; name: string; kind: ObjectKind; file: string }
interface Link { from: string; to: string; accesses: Access[]; file: string }
/** What a name can stand for: the objects by key, and the keys that hold each bare name (both lower case). */
export interface Names { defaultSchema: string; kinds: ReadonlyMap<string, ObjectKind>; bare: ReadonlyMap<string, readonly string[]> }
export interface Model {
  objects: Map<string, SqlObject>; links: Link[]; names: Names;
  /** names that resolve to no object of the project, as written (system names left out), with how often */
  unresolved: Map<string, number>;
  /** modules that run SQL text, as `schema.name` */
  dynamic: string[];
  /** references to another database or server */
  crossDatabase: number;
  /** keys a second file also creates; the first file by path wins */
  duplicates: string[];
}
export const keyOf = (schema: string, name: string): string => `${schema}.${name}`.toLowerCase();

export function namesOf(objects: Iterable<readonly [string, ObjectKind]>, defaultSchema: string): Names {
  const kinds = new Map(objects), bare = new Map<string, string[]>();
  for (const key of kinds.keys()) { const n = key.slice(key.indexOf('.') + 1); (bare.get(n) ?? bare.set(n, []).get(n) as string[]).push(key); }
  return { defaultSchema: defaultSchema.toLowerCase(), kinds, bare };
}
/** The key a name stands for: as qualified; else in the schema of the module that names it, then the default schema. null: no such object. */
export function resolveName(names: Names, ref: Name, home?: string): string | null {
  const tries = ref.schema ? [keyOf(ref.schema, ref.name)] : [...(home ? [keyOf(home, ref.name)] : []), keyOf(names.defaultSchema, ref.name)];
  return tries.find((k) => names.kinds.has(k)) ?? null;
}
export const isSystemName = (r: Name): boolean => /^(sys|information_schema)$/i.test(r.schema ?? '') || /^(sp_|xp_|fn_listextendedproperty$)/i.test(r.name);
const CALLABLE: ReadonlySet<ObjectKind> = new Set(['procedure', 'function']);

export function buildModel(files: ReadonlyArray<{ path: string; text: string }>, defaultSchema: string): Model {
  const parsed = [...files].sort((a, b) => (a.path < b.path ? -1 : 1)).map((f) => ({ file: f.path, ...parseSql(f.text, defaultSchema) }));
  const objects = new Map<string, SqlObject>(), duplicates: string[] = [];
  for (const p of parsed) for (const d of p.defs) {
    const key = keyOf(d.schema, d.name);
    if (objects.has(key)) duplicates.push(key); else objects.set(key, { key, ...d, file: p.file });
  }
  const names = namesOf([...objects].map(([k, o]) => [k, o.kind] as const), defaultSchema);
  const links = new Map<string, Link>(), unresolved = new Map<string, number>(), dynamic = new Set<string>();
  let crossDatabase = 0;
  for (const p of parsed) {
    for (const d of p.dynamic) dynamic.add(`${d.schema}.${d.name}`);
    for (const r of p.refs) {
      const from = r.owner ? keyOf(r.owner.schema as string, r.owner.name) : null;
      if (r.external) { crossDatabase++; continue; }
      const to = resolveName(names, r, r.owner?.schema);
      if (to === null) {
        if (r.access !== 'call' && !isSystemName(r)) { const n = r.schema ? `${r.schema}.${r.name}` : r.name; unresolved.set(n, (unresolved.get(n) ?? 0) + 1); }
        continue;
      }
      if (from === null || from === to || !objects.has(from)) continue;
      const kind = names.kinds.get(to) as ObjectKind;
      let access: Access;
      if (r.access === 'call') { if (CALLABLE.has(kind)) access = 'sql_exec'; else if (kind === 'type' || kind === 'sequence') access = 'sql_read'; else continue; }
      else access = r.access === 'sql_read' && CALLABLE.has(kind) ? 'sql_exec' : r.access;
      const id = `${from}\0${to}`, have = links.get(id);
      if (!have) links.set(id, { from, to, accesses: [access], file: p.file });
      else if (!have.accesses.includes(access)) have.accesses.push(access);
    }
  }
  return { objects, names, unresolved, crossDatabase, duplicates, dynamic: [...dynamic].sort(), links: [...links.values()] };
}
