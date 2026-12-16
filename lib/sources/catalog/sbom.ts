// CycloneDX JSON (ECMA-424, https://cyclonedx.org/specification/overview/): the components with a package URL become packages, the dependency graph becomes package-to-package pairs
// kept only when both ends are components of the same document. Pure: text in, plain facts out. Untrusted input: every field is type-checked, text is cut, counts are capped.
export const MAX_COMPONENTS = 50_000, MAX_PAIRS = 100_000, MAX_NEST = 8;

export interface SbomPackage { id: string; ecosystem: string; name: string; version?: string; ref?: string }
export interface Sbom {
  specVersion: string;
  packages: SbomPackage[];
  /** [from package id, to package id], sorted, no repeat, both ends are components of this document */
  pairs: Array<[string, string]>;
  /** components with no package URL: they have no ecosystem, so they are not packages */
  withoutPurl: number;
  services: number;
  truncated: boolean;
}
export type SbomResult = { ok: true; bom: Sbom } | { ok: false; error: string };

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown, max = 300): string | undefined => (typeof x === 'string' && x.trim() !== '' && x.length <= max && !/[\x00-\x1f\x7f]/.test(x) ? x.trim() : undefined);
/** The ecosystem names the git source uses for the same package types; any other purl type is its own ecosystem. */
const ECO: Readonly<Record<string, string>> = { pypi: 'pip', golang: 'go' };

function decode(s: string): string | null { try { return decodeURIComponent(s); } catch { return null; } }

/** A package URL (`pkg:type/namespace/name@version?qualifiers#subpath`) as a package id: `<ecosystem>:<name>`; npm keeps its scope, maven is `group:artifact`, go is the module path. null when it is not a usable purl. */
export function purlPackage(purl: string): { id: string; ecosystem: string; name: string; version?: string } | null {
  if (purl.length > 500 || !purl.startsWith('pkg:')) return null;
  const body = purl.slice(4).replace(/^\/+/, '').replace(/[?#].*$/, '');
  const slash = body.indexOf('/');
  if (slash <= 0) return null;
  const type = body.slice(0, slash).toLowerCase();
  if (!/^[a-z][a-z0-9.+-]{0,30}$/.test(type)) return null;
  const rest = body.slice(slash + 1), at = rest.lastIndexOf('@');
  const pathPart = at > 0 ? rest.slice(0, at) : rest, version = at > 0 ? decode(rest.slice(at + 1)) : null;
  const segs = pathPart.split('/').map(decode);
  if (segs.some((s) => s === null || s === '') || segs.length === 0) return null;
  const parts = segs as string[], name = parts[parts.length - 1] as string, ns = parts.slice(0, -1).join('/');
  const full = type === 'maven' ? (ns ? `${ns}:${name}` : name) : ns ? `${ns}/${name}` : name;
  if (full.length > 300 || /[\x00-\x1f\x7f|]/.test(full)) return null;
  const ecosystem = ECO[type] ?? type;
  return { id: `${ecosystem}:${full}`, ecosystem, name: full, ...(version && version.length <= 120 && !/[\x00-\x1f\x7f]/.test(version) ? { version } : {}) };
}

export function parseCycloneDx(raw: string): SbomResult {
  let doc: unknown;
  try { doc = JSON.parse(raw); } catch { return { ok: false, error: 'invalid JSON' }; }
  if (!isObj(doc) || doc.bomFormat !== 'CycloneDX') return { ok: false, error: 'not a CycloneDX document (bomFormat is not "CycloneDX")' };
  const specVersion = str(doc.specVersion, 20);
  if (!specVersion) return { ok: false, error: 'no specVersion' };
  const byPkg = new Map<string, SbomPackage>(), byRef = new Map<string, string>();
  let withoutPurl = 0, count = 0, truncated = false;
  const walk = (list: unknown, depth: number): void => {
    if (!Array.isArray(list)) return;
    for (const c of list) {
      if (!isObj(c)) continue;
      if (++count > MAX_COMPONENTS) { truncated = true; return; }
      const purl = str(c.purl, 500), p = purl ? purlPackage(purl) : null, ref = str(c['bom-ref'], 500);
      if (p) {
        const version = str(c.version, 120) ?? p.version, prior = byPkg.get(p.id);
        if (!prior) byPkg.set(p.id, { id: p.id, ecosystem: p.ecosystem, name: p.name, ...(version ? { version } : {}), ...(ref ? { ref } : {}) });
        else if (version && (prior.version === undefined || version > prior.version)) prior.version = version;
        if (ref) byRef.set(ref, p.id);
      } else withoutPurl++;
      if (depth < MAX_NEST) walk(c.components, depth + 1);
    }
  };
  walk(doc.components, 0);
  const pairs = new Set<string>();
  if (Array.isArray(doc.dependencies)) {
    for (const d of doc.dependencies) {
      if (!isObj(d) || !Array.isArray(d.dependsOn)) continue;
      const from = typeof d.ref === 'string' ? byRef.get(d.ref) : undefined;
      if (!from) continue;
      for (const t of d.dependsOn) {
        const to = typeof t === 'string' ? byRef.get(t) : undefined;
        if (to && to !== from) { if (pairs.size >= MAX_PAIRS) { truncated = true; break; } pairs.add(`${from}\n${to}`); }
      }
    }
  }
  const services = Array.isArray(doc.services) ? doc.services.length : 0;
  return { ok: true, bom: { specVersion, packages: [...byPkg.values()].sort((a, b) => (a.id < b.id ? -1 : 1)), pairs: [...pairs].sort().map((k) => k.split('\n') as [string, string]), withoutPurl, services, truncated } };
}
