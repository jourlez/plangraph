// Manifest files -> direct dependencies and build facts of a repository (repo.packages, repo.build). Pure: file text in, plain facts out.
// File text is untrusted data. Only names, version specs and short tokens matched by strict patterns are copied; nothing else of a file reaches a row.
// Supported: *.csproj/*.fsproj/*.vbproj, Directory.Packages.props, Directory.Build.props, packages.config, global.json, package.json, pyproject.toml,
// requirements*.txt, Cargo.toml, go.mod, pom.xml, .nvmrc/.node-version/.python-version.
import { baseName } from './paths.ts';

export interface PackageFact { ecosystem: string; name: string; spec?: string; scope: string; file: string }
interface BuildFacts { frameworks: string[]; sdk_versions: string[]; package_managers: string[]; lockfiles: string[] }
export interface ManifestFacts { packages: PackageFact[]; build: BuildFacts }

/** Manifest files the scan reads (by base name or extension). */
export const isManifest = (p: string): boolean => {
  const b = baseName(p);
  return /\.(cs|fs|vb)proj$/i.test(b) || /^(Directory\.(Packages|Build)\.props|packages\.config|global\.json|package\.json|pyproject\.toml|Cargo\.toml|go\.mod|pom\.xml|\.nvmrc|\.node-version|\.python-version)$/.test(b) || /^requirements[A-Za-z0-9._-]*\.txt$/.test(b);
};
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'poetry.lock', 'Pipfile.lock', 'uv.lock', 'Cargo.lock', 'go.sum', 'packages.lock.json', 'gradle.lockfile', 'composer.lock', 'Gemfile.lock']);
export const isLockfile = (p: string): boolean => LOCKFILES.has(baseName(p));

const MAX_SPEC = 120;
const NAME_NUGET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const NAME_NPM = /^(?:@[a-z0-9][a-z0-9._-]{0,99}\/)?[a-z0-9][a-z0-9._~-]{0,213}$/;
const NAME_PY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TFM = /^(?:net\d+(?:\.\d+)?(?:-[a-z0-9.]+)?|netstandard\d\.\d|netcoreapp\d\.\d|net\d{2,3}|uap\d+(?:\.\d+)*|monoandroid[\d.]*|xamarin[a-z.]*|portable-[a-z0-9+.-]+)$/i;
const cap = (s: string): string => s.trim().slice(0, MAX_SPEC);
const attr = (tag: string): Record<string, string> => { const o: Record<string, string> = {}; for (const m of tag.matchAll(/([A-Za-z][A-Za-z0-9_.:-]*)\s*=\s*"([^"]*)"/g)) o[(m[1] as string).toLowerCase()] = m[2] as string; return o; };

function frameworkOf(tfm: string): string | null { const t = tfm.trim(); return TFM.test(t) ? t.toLowerCase() : null; }
/** `v4.8` -> `net48`, `v4.6.1` -> `net461`. */
function projectTfm(v: string): string | null { const m = /^v?(\d)\.(\d)(?:\.(\d))?$/.exec(v.trim()); return m ? `net${m[1]}${m[2]}${m[3] ?? ''}` : null; }

class Acc {
  packages: PackageFact[] = [];
  frameworks = new Set<string>(); sdks = new Set<string>(); managers = new Set<string>(); lock = new Set<string>();
  dep(ecosystem: string, name: string, spec: string | undefined, scope: string, file: string): void {
    this.packages.push({ ecosystem, name, ...(spec ? { spec: cap(spec) } : {}), scope, file });
  }
}

function dotnet(a: Acc, file: string, text: string): void {
  const b = baseName(file);
  a.managers.add('nuget');
  for (const m of text.matchAll(/<TargetFramework>([^<]{1,80})<\/TargetFramework>/g)) { const f = frameworkOf(m[1] as string); if (f) a.frameworks.add(f); }
  for (const m of text.matchAll(/<TargetFrameworks>([^<]{1,300})<\/TargetFrameworks>/g)) for (const t of (m[1] as string).split(';')) { const f = frameworkOf(t); if (f) a.frameworks.add(f); }
  for (const m of text.matchAll(/<TargetFrameworkVersion>([^<]{1,20})<\/TargetFrameworkVersion>/g)) { const f = projectTfm(m[1] as string); if (f) a.frameworks.add(f); }
  if (b === 'Directory.Build.props') return;
  const tag = b === 'Directory.Packages.props' ? 'PackageVersion' : 'PackageReference', scope = b === 'Directory.Packages.props' ? 'central' : 'prod';
  const re = new RegExp(`<${tag}\\b([^>]{0,600})>`, 'g');
  for (const m of text.matchAll(re)) {
    const raw = m[1] as string, selfClosed = raw.endsWith('/'), at = attr(raw), name = at.include ?? at.update;
    if (!name || !NAME_NUGET.test(name)) continue;
    let spec: string | undefined = at.version ?? at.versionoverride;
    if (spec === undefined && !selfClosed) {
      const from = (m.index as number) + m[0].length, close = text.indexOf(`</${tag}>`, from), inner = close < 0 ? '' : text.slice(from, Math.min(close, from + 600));
      spec = /<Version>([^<]{1,80})<\/Version>/.exec(inner)?.[1];
    }
    a.dep('nuget', name, spec, scope, file);
  }
  if (b === 'packages.config') {
    for (const m of text.matchAll(/<package\b([^>]{0,400})>/g)) {
      const at = attr(m[1] as string);
      if (at.id && NAME_NUGET.test(at.id)) a.dep('nuget', at.id, at.version, 'prod', file);
      if (at.targetframework) { const f = frameworkOf(at.targetframework); if (f) a.frameworks.add(f); }
    }
  }
}

const NODE_FRAMEWORKS: Record<string, string> = { react: 'react', next: 'next', vue: 'vue', svelte: 'svelte', express: 'express', fastify: 'fastify', hono: 'hono', '@nestjs/core': 'nestjs', '@angular/core': 'angular', nuxt: 'nuxt', 'react-native': 'react-native', electron: 'electron' };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function packageJson(a: Acc, file: string, text: string): void {
  let j: unknown;
  try { j = JSON.parse(text); } catch { return; }
  if (!isObj(j)) return;
  const pm = typeof j.packageManager === 'string' ? /^(npm|pnpm|yarn|bun)@/.exec(j.packageManager) : null;
  a.managers.add(pm ? (pm[1] as string) : 'npm');
  for (const [field, scope] of [['dependencies', 'prod'], ['devDependencies', 'dev'], ['peerDependencies', 'peer'], ['optionalDependencies', 'optional']] as const) {
    const d = j[field];
    if (!isObj(d)) continue;
    for (const [name, spec] of Object.entries(d)) {
      if (!NAME_NPM.test(name) || typeof spec !== 'string') continue;
      a.dep('npm', name, spec, scope, file);
      if (scope !== 'peer' && Object.hasOwn(NODE_FRAMEWORKS, name)) a.frameworks.add(NODE_FRAMEWORKS[name] as string);
    }
  }
  if (isObj(j.engines) && typeof j.engines.node === 'string' && /^[0-9^~<>=. xX*|-]{1,40}$/.test(j.engines.node)) a.sdks.add(`node:${j.engines.node.trim()}`);
}

/** PEP 508 requirement `name[extra]>=1.0; marker` -> name and spec. */
function pep508(line: string): { name: string; spec?: string } | null {
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]{0,99})\s*(?:\[[^\]]*\])?\s*(.*)$/.exec(line.trim());
  if (!m || !NAME_PY.test(m[1] as string)) return null;
  const spec = ((m[2] as string).split(';')[0] as string).replace(/[()\s]/g, '');
  return spec && /^[<>=!~]/.test(spec) ? { name: m[1] as string, spec } : { name: m[1] as string };
}
const PY_FRAMEWORKS = ['django', 'flask', 'fastapi', 'pyramid', 'tornado', 'starlette'];
function pyDep(a: Acc, file: string, name: string, spec: string | undefined, scope: string): void {
  a.dep('pip', name, spec, scope, file);
  if (PY_FRAMEWORKS.includes(name.toLowerCase())) a.frameworks.add(name.toLowerCase());
}
function pyproject(a: Acc, file: string, text: string): void {
  let sect = '', arrayOf: string | null = null;
  const poetry = /^\[tool\.poetry\b/m.test(text);
  a.managers.add(poetry ? 'poetry' : /^\[tool\.uv\b/m.test(text) ? 'uv' : 'pip');
  for (const raw of text.split('\n').slice(0, 4000)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (!line) continue;
    const h = /^\[([A-Za-z0-9_.\-"' ]{1,80})\]$/.exec(line);
    if (h) { sect = (h[1] as string).replace(/["' ]/g, ''); arrayOf = null; continue; }
    if (arrayOf !== null) {
      for (const s of line.matchAll(/"([^"]{1,200})"/g)) { const d = pep508(s[1] as string); if (d) pyDep(a, file, d.name, d.spec, arrayOf); }
      if (line.includes(']')) arrayOf = null;
      continue;
    }
    const arr = /^(dependencies|[A-Za-z0-9_-]+)\s*=\s*\[(.*)$/.exec(line);
    if (arr && (sect === 'project' || sect === 'project.optional-dependencies' || sect === 'dependency-groups')) {
      const scope = sect === 'project' ? 'prod' : (arr[1] as string);
      if (sect === 'project' && arr[1] !== 'dependencies') continue;
      for (const s of (arr[2] as string).matchAll(/"([^"]{1,200})"/g)) { const d = pep508(s[1] as string); if (d) pyDep(a, file, d.name, d.spec, scope); }
      if (!(arr[2] as string).includes(']')) arrayOf = scope;
      continue;
    }
    const rp = /^requires-python\s*=\s*"([^"]{1,40})"/.exec(line);
    if (rp && sect === 'project') { a.sdks.add(`python:${rp[1]}`); continue; }
    const kv = /^([A-Za-z0-9._-]{1,100})\s*=\s*(?:"([^"]{0,120})"|\{[^}]*?version\s*=\s*"([^"]{0,120})")/.exec(line);
    if (kv && /^tool\.poetry\.(dependencies|group\.[A-Za-z0-9_-]+\.dependencies|dev-dependencies)$/.test(sect)) {
      const spec = (kv[2] ?? kv[3]) as string | undefined;
      if (kv[1] === 'python') { if (spec) a.sdks.add(`python:${spec}`); continue; }
      pyDep(a, file, kv[1] as string, spec, sect === 'tool.poetry.dependencies' ? 'prod' : 'dev');
    }
  }
}
function requirements(a: Acc, file: string, text: string): void {
  a.managers.add('pip');
  const scope = /dev|test|lint/i.test(baseName(file)) ? 'dev' : 'prod';
  for (const raw of text.split('\n').slice(0, 5000)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#') || line.startsWith('-') || /^[a-z+]+:\/\//i.test(line) || line.includes('@')) continue;
    const d = pep508(line);
    if (d) pyDep(a, file, d.name, d.spec, scope);
  }
}
function cargo(a: Acc, file: string, text: string): void {
  a.managers.add('cargo');
  let sect = '';
  for (const raw of text.split('\n').slice(0, 4000)) {
    const line = raw.replace(/\s+#.*$/, '').trim(), h = /^\[([A-Za-z0-9_.\-]{1,80})\]$/.exec(line);
    if (h) { sect = h[1] as string; continue; }
    const scope = sect === 'dependencies' ? 'prod' : sect === 'dev-dependencies' ? 'dev' : sect === 'build-dependencies' ? 'build' : null;
    const kv = /^([A-Za-z0-9_-]{1,80})\s*=\s*(?:"([^"]{0,80})"|\{[^}]*?version\s*=\s*"([^"]{0,80})")/.exec(line);
    if (scope && kv) a.dep('cargo', kv[1] as string, (kv[2] ?? kv[3]) as string | undefined, scope, file);
  }
}
function goMod(a: Acc, file: string, text: string): void {
  a.managers.add('go');
  const gv = /^go\s+(\d+\.\d+(?:\.\d+)?)/m.exec(text);
  if (gv) a.sdks.add(`go:${gv[1]}`);
  let block = false;
  for (const raw of text.split('\n').slice(0, 5000)) {
    const line = raw.trim();
    if (/^require\s*\($/.test(line)) { block = true; continue; }
    if (block && line === ')') { block = false; continue; }
    const m = block ? /^(\S+)\s+(v\S+)(.*)$/.exec(line) : /^require\s+(\S+)\s+(v\S+)(.*)$/.exec(line);
    if (m && !/\/\/\s*indirect/.test(m[3] as string)) a.dep('go', m[1] as string, m[2] as string, 'prod', file);
  }
}
function pom(a: Acc, file: string, text: string): void {
  a.managers.add('maven');
  const j = /<(?:maven\.compiler\.(?:release|source)|java\.version)>(\d{1,2}(?:\.\d)?)<\//.exec(text);
  if (j) a.sdks.add(`java:${j[1]}`);
  for (const m of text.matchAll(/<dependency>([\s\S]{0,800}?)<\/dependency>/g)) {
    const inner = m[1] as string, g = /<groupId>([^<]{1,100})<\/groupId>/.exec(inner)?.[1], art = /<artifactId>([^<]{1,100})<\/artifactId>/.exec(inner)?.[1];
    if (g && art && /^[A-Za-z0-9._-]+$/.test(g) && /^[A-Za-z0-9._-]+$/.test(art)) a.dep('maven', `${g}:${art}`, /<version>([^<]{1,60})<\/version>/.exec(inner)?.[1], /<scope>test<\/scope>/.test(inner) ? 'dev' : 'prod', file);
  }
}
function globalJson(a: Acc, text: string): void {
  try { const j = JSON.parse(text) as unknown; const v = isObj(j) && isObj(j.sdk) ? j.sdk.version : undefined; if (typeof v === 'string' && /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?$/.test(v)) a.sdks.add(`dotnet:${v}`); } catch { /* not JSON */ }
}

/** Facts of the manifest `files` (repo-relative path -> text) and the `lockfiles` present in the tree. Output is sorted and identical for any input order. */
export function scanManifests(files: ReadonlyMap<string, string>, lockfiles: readonly string[] = []): ManifestFacts {
  const a = new Acc();
  for (const p of [...files.keys()].sort()) {
    const text = files.get(p) as string, b = baseName(p);
    if (/\.(cs|fs|vb)proj$/i.test(b) || /^(Directory\.(Packages|Build)\.props|packages\.config)$/.test(b)) dotnet(a, p, text);
    else if (b === 'package.json') packageJson(a, p, text);
    else if (b === 'pyproject.toml') pyproject(a, p, text);
    else if (/^requirements/.test(b)) requirements(a, p, text);
    else if (b === 'Cargo.toml') cargo(a, p, text);
    else if (b === 'go.mod') goMod(a, p, text);
    else if (b === 'pom.xml') pom(a, p, text);
    else if (b === 'global.json') globalJson(a, text);
    else if (b === '.nvmrc' || b === '.node-version') { const v = /^v?(\d{1,3}(?:\.\d{1,3}){0,2})\b/.exec(text.trim()); if (v) a.sdks.add(`node:${v[1]}`); }
    else if (b === '.python-version') { const v = /^(\d{1,2}\.\d{1,2}(?:\.\d{1,3})?)/.exec(text.trim()); if (v) a.sdks.add(`python:${v[1]}`); }
  }
  for (const l of lockfiles) {
    a.lock.add(l);
    const b = baseName(l);
    if (b === 'pnpm-lock.yaml') a.managers.add('pnpm'); else if (b === 'yarn.lock') a.managers.add('yarn'); else if (b === 'package-lock.json') a.managers.add('npm');
    else if (b === 'poetry.lock') a.managers.add('poetry'); else if (b === 'Pipfile.lock') a.managers.add('pipenv'); else if (b === 'Cargo.lock') a.managers.add('cargo');
  }
  const seen = new Set<string>(), packages: PackageFact[] = [];
  for (const p of a.packages) { const k = `${p.ecosystem}\0${p.name}\0${p.file}\0${p.spec ?? ''}\0${p.scope}`; if (!seen.has(k)) { seen.add(k); packages.push(p); } }
  packages.sort((x, y) => (x.ecosystem < y.ecosystem ? -1 : x.ecosystem > y.ecosystem ? 1 : 0) || (x.name.toLowerCase() < y.name.toLowerCase() ? -1 : x.name.toLowerCase() > y.name.toLowerCase() ? 1 : 0) || (x.file < y.file ? -1 : x.file > y.file ? 1 : 0) || (x.spec ?? '').localeCompare(y.spec ?? ''));
  const srt = (s: Set<string>): string[] => [...s].sort();
  return { packages, build: { frameworks: srt(a.frameworks), sdk_versions: srt(a.sdks), package_managers: srt(a.managers), lockfiles: srt(a.lock) } };
}
