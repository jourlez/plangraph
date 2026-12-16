// Backstage descriptor files (`catalog-info.yaml`, https://backstage.io/docs/features/software-catalog/descriptor-format) to the relations plangraph keeps. Pure: text in, entities out.
// Read: the kinds Component, API, System and Resource; metadata.name, namespace, description; spec.owner, spec.system, spec.subcomponentOf, spec.providesApis, spec.consumesApis, spec.dependsOn.
// Every other kind (Group, User, Domain, Location, Template) is skipped without a word: it is organization data, not a relation of a repository. An entity that does not read is a problem
// naming the entity or the line, never a crash, and the other entities of the file are still returned. The YAML is read by the strict subset reader (yaml.ts).
import { parseYaml } from './yaml.ts';
import type { Yaml } from './yaml.ts';

export const ENTITY_KINDS = ['component', 'api', 'system', 'resource'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];
export const MAX_RELATIONS = 200;

export interface EntityRef { kind: string; namespace: string; name: string }
export interface Entity {
  kind: EntityKind;
  namespace: string;
  name: string;
  /** `catalog:<kind>:<namespace>/<name>`, lower case: the id used in edges */
  id: string;
  description?: string;
  type?: string;
  lifecycle?: string;
  /** a normalized owner reference, `<kind>:<namespace>/<name>` (a bare name is a group, as in Backstage) */
  owner?: string;
  system?: EntityRef;
  subcomponentOf?: EntityRef;
  providesApis: EntityRef[];
  consumesApis: EntityRef[];
  dependsOn: EntityRef[];
}
export interface ParsedDescriptor { entities: Entity[]; problems: string[] }

const isMap = (v: Yaml | undefined): v is { [k: string]: Yaml } => typeof v === 'object' && v !== null && !Array.isArray(v);
const NAME = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;
const REF = /^(?:([A-Za-z][A-Za-z0-9_-]{0,30}):)?(?:([A-Za-z0-9][A-Za-z0-9._-]{0,62})\/)?([A-Za-z0-9]([A-Za-z0-9._-]{0,62}[A-Za-z0-9])?)$/;
const text = (v: Yaml | undefined): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.replace(/\s+/g, ' ').trim().slice(0, 300) : undefined);

/** `[kind:][namespace/]name` as Backstage writes an entity reference; a missing part takes the default. null when it is not a reference. */
export function parseEntityRef(s: string, defaultKind: string, defaultNamespace: string): EntityRef | null {
  const m = REF.exec(s.trim());
  if (!m) return null;
  return { kind: (m[1] ?? defaultKind).toLowerCase(), namespace: (m[2] ?? defaultNamespace).toLowerCase(), name: (m[3] as string).toLowerCase() };
}
export const entityId = (r: EntityRef): string => `catalog:${r.kind}:${r.namespace}/${r.name}`;

export function parseCatalogInfo(raw: string): ParsedDescriptor {
  const out: ParsedDescriptor = { entities: [], problems: [] };
  const docs = parseYaml(raw), seen = new Set<string>();
  docs.forEach((d, i) => {
    const at = docs.length > 1 ? `document ${i + 1}: ` : '';
    if (!d.ok) { out.problems.push(`${at}${d.error}`); return; }
    const y = d.value;
    if (!isMap(y)) { out.problems.push(`${at}not a mapping (a descriptor is a mapping with apiVersion, kind, metadata and spec)`); return; }
    const kind = typeof y.kind === 'string' ? y.kind.toLowerCase() : '';
    if (!(ENTITY_KINDS as readonly string[]).includes(kind)) return;
    if (typeof y.apiVersion !== 'string' || !/^backstage\.io\/v1(alpha1|beta1)?$/.test(y.apiVersion)) { out.problems.push(`${at}apiVersion "${String(y.apiVersion).slice(0, 40)}" is not a backstage.io/v1 version`); return; }
    const meta = isMap(y.metadata) ? y.metadata : {}, spec = isMap(y.spec) ? y.spec : {};
    const name = typeof meta.name === 'string' ? meta.name : '', namespace = typeof meta.namespace === 'string' && meta.namespace !== '' ? meta.namespace : 'default';
    if (!NAME.test(name) || !NAME.test(namespace)) { out.problems.push(`${at}metadata.name "${String(meta.name).slice(0, 40)}" is not a valid entity name`); return; }
    const e: Entity = { kind: kind as EntityKind, namespace: namespace.toLowerCase(), name: name.toLowerCase(), id: '', providesApis: [], consumesApis: [], dependsOn: [] };
    e.id = entityId({ kind: e.kind, namespace: e.namespace, name: e.name });
    if (seen.has(e.id)) { out.problems.push(`${at}${e.id} is declared twice in the file; the first was kept`); return; }
    seen.add(e.id);
    const description = text(meta.description), type = text(spec.type), lifecycle = text(spec.lifecycle);
    if (description) e.description = description;
    if (type) e.type = type;
    if (lifecycle) e.lifecycle = lifecycle;
    const one = (field: string, v: Yaml | undefined, defaultKind: string): EntityRef | undefined => {
      if (v === undefined || v === null) return undefined;
      const r = typeof v === 'string' ? parseEntityRef(v, defaultKind, e.namespace) : null;
      if (!r) { out.problems.push(`${e.id}: spec.${field} is not an entity reference`); return undefined; }
      return r;
    };
    const many = (field: string, v: Yaml | undefined, defaultKind: string): EntityRef[] => {
      if (v === undefined || v === null) return [];
      if (!Array.isArray(v)) { out.problems.push(`${e.id}: spec.${field} is not a list`); return []; }
      const refs: EntityRef[] = [];
      for (const item of v.slice(0, MAX_RELATIONS)) {
        const r = typeof item === 'string' ? parseEntityRef(item, defaultKind, e.namespace) : null;
        if (r) refs.push(r); else out.problems.push(`${e.id}: an item of spec.${field} is not an entity reference`);
      }
      if (v.length > MAX_RELATIONS) out.problems.push(`${e.id}: spec.${field} has more than ${MAX_RELATIONS} items; the first ${MAX_RELATIONS} were read`);
      return refs;
    };
    const owner = one('owner', spec.owner, 'group');
    if (owner) e.owner = `${owner.kind}:${owner.namespace}/${owner.name}`;
    const system = one('system', spec.system, 'system'), sub = one('subcomponentOf', spec.subcomponentOf, 'component');
    if (system) e.system = system;
    if (sub) e.subcomponentOf = sub;
    e.providesApis = many('providesApis', spec.providesApis, 'api');
    e.consumesApis = many('consumesApis', spec.consumesApis, 'api');
    e.dependsOn = many('dependsOn', spec.dependsOn, 'component');
    out.entities.push(e);
  });
  return out;
}
