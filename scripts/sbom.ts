// CycloneDX 1.6 SBOM (JSON) of the packages in package-lock.json, with no dependency and no network. The release workflow attaches it to the release and attests it.
// Usage: node scripts/sbom.ts [--lock package-lock.json] [--out FILE]   (stdout without --out)
// Deterministic: the serial number is derived from the lock file bytes, and the timestamp is SOURCE_DATE_EPOCH when set (the release step sets it to the commit date) and left out otherwise.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SPEC_VERSION = '1.6';
interface LockPackage { version?: string; integrity?: string; license?: unknown; dev?: boolean; optional?: boolean; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>; devDependencies?: Record<string, string>; name?: string; link?: boolean }
interface Lock { name?: string; version?: string; lockfileVersion?: number; packages?: Record<string, LockPackage> }
type Json = Record<string, unknown>;

const ALGS: Record<string, string> = { sha1: 'SHA-1', sha256: 'SHA-256', sha384: 'SHA-384', sha512: 'SHA-512' };
const purl = (name: string, version: string): string => `pkg:npm/${name.startsWith('@') ? `%40${name.slice(1)}` : name}@${encodeURIComponent(version)}`;
const nameOf = (p: string): string => p.slice(p.lastIndexOf('node_modules/') + 'node_modules/'.length);
/** An SRI string (`sha512-<base64>`) as a CycloneDX hash, or null for a form that is not one. */
function hashOf(integrity: unknown): { alg: string; content: string } | null {
  if (typeof integrity !== 'string') return null;
  const m = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(integrity.split(' ')[0] as string);
  if (!m) return null;
  return { alg: ALGS[m[1] as string] as string, content: Buffer.from(m[2] as string, 'base64').toString('hex') };
}
const licenseOf = (l: unknown): Json[] | null => (typeof l === 'string' && l ? [/[\s()]/.test(l) ? { expression: l } : { license: { name: l } }] : null);
/** A UUID built from the digest of the lock bytes: the same lock gives the same serial number. */
const serialOf = (bytes: string): string => { const h = crypto.createHash('sha256').update(bytes).digest('hex'); return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };

/** The SBOM of a parsed lock file (`raw` is its text, for the serial number). */
export function buildSbom(lock: Lock, raw: string, { timestamp }: { timestamp?: string } = {}): Json {
  const pk = lock.packages ?? {}, root = pk[''] ?? {};
  const rootName = lock.name ?? root.name ?? 'unnamed', rootVersion = lock.version ?? root.version ?? '0.0.0', rootRef = purl(rootName, rootVersion);
  const paths = Object.keys(pk).filter((p) => p !== '' && p.includes('node_modules/') && !pk[p]?.link).sort();
  // dependency name -> the package path node resolution finds: nested first, then each parent directory, then the top level
  const resolve = (from: string, dep: string): string | null => {
    for (let base = from; ; base = base.slice(0, Math.max(0, base.lastIndexOf('/node_modules/')))) {
      const cand = `${base ? `${base}/` : ''}node_modules/${dep}`;
      if (pk[cand]) return cand;
      if (!base) return null;
    }
  };
  const ref = new Map<string, string>(), seen = new Set<string>();
  for (const p of paths) { const v = pk[p]?.version; if (typeof v !== 'string') continue; const r = purl(nameOf(p), v); if (!seen.has(r)) { seen.add(r); ref.set(p, r); } }
  const components = [...ref].map(([p, r]) => {
    const e = pk[p] as LockPackage, h = hashOf(e.integrity), lic = licenseOf(e.license);
    return { type: 'library', 'bom-ref': r, name: nameOf(p), version: e.version as string, scope: e.dev || e.optional ? 'optional' : 'required', purl: r, ...(h ? { hashes: [h] } : {}), ...(lic ? { licenses: lic } : {}), ...(e.dev ? { properties: [{ name: 'npm:dev', value: 'true' }] } : {}) };
  }).sort((a, b) => (a['bom-ref'] < b['bom-ref'] ? -1 : 1));
  const deps = (from: string, e: LockPackage): string[] => [...new Set(Object.keys({ ...e.dependencies, ...e.optionalDependencies, ...(from === '' ? e.devDependencies : {}) }).map((d) => resolve(from, d)).map((p) => (p ? ref.get(p) : undefined)).filter((r): r is string => r !== undefined))].sort();
  const dependencies = [{ ref: rootRef, dependsOn: deps('', root) }, ...[...ref].map(([p, r]) => ({ ref: r, dependsOn: deps(p, pk[p] as LockPackage) })).sort((a, b) => (a.ref < b.ref ? -1 : 1))];
  return {
    bomFormat: 'CycloneDX', specVersion: SPEC_VERSION, serialNumber: serialOf(raw), version: 1,
    metadata: { ...(timestamp ? { timestamp } : {}), component: { type: 'application', 'bom-ref': rootRef, name: rootName, version: rootVersion, ...(typeof root.license === 'string' ? { licenses: licenseOf(root.license) } : {}) } },
    components, dependencies,
  };
}

/** The timestamp for SOURCE_DATE_EPOCH (whole seconds), or undefined. */
export const stampOf = (env: Readonly<Record<string, string | undefined>>): string | undefined => (/^\d{1,12}$/.test(env.SOURCE_DATE_EPOCH ?? '') ? new Date(Number(env.SOURCE_DATE_EPOCH) * 1000).toISOString().replace('.000Z', 'Z') : undefined);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2), val = (f: string): string | undefined => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
  const lockFile = path.resolve(val('--lock') ?? 'package-lock.json'), raw = fs.readFileSync(lockFile, 'utf8');
  const ts = stampOf(process.env), text = `${JSON.stringify(buildSbom(JSON.parse(raw) as Lock, raw, ts ? { timestamp: ts } : {}), null, 2)}\n`;
  const out = val('--out');
  if (out) fs.writeFileSync(out, text); else process.stdout.write(text);
}
