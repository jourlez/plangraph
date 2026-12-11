// Product modules: the parts of a product an owner talks about ("the web app", "billing"), derived from workspace manifests, CODEOWNERS, directory
// names and, on request, from files that change together. Pure: tracked paths and file texts in, rows out. Everything read here is repository text
// and untrusted: a module id and name only ever come from `slugOf`, a path only from segments of safe characters, and no text is copied as it stands.
// Not to be confused with the path-level git facts (`ModuleX` in lib/digest.ts), which are churn per file.
import { ownersFor, parseCodeowners, pkgDirs, slugOf, workspaceEntries } from '../graph/repo.ts';
import type { Rule } from '../graph/repo.ts';

type ModuleSource = 'manifest' | 'codeowners' | 'directory' | 'cochange' | 'owner';
export interface ProductModule {
  id: string; name: string; paths: string[]; source: ModuleSource; conf: 'high' | 'medium' | 'low'; owners: string[]; repo?: string; epics?: string[]; tickets?: string[];
  derived?: string; // fingerprint of the derived row: a row whose content no longer matches it was edited by the owner
  stale?: boolean; // the directory is gone from the tree; the row is kept
}
export interface DeriveInput { repo: string; paths: readonly string[]; manifests: ReadonlyMap<string, string>; codeowners?: string; commits?: ReadonlyArray<{ files: readonly string[] }>; people: ReadonlySet<string>; maxCommitFiles?: number; minCochange?: number }

const MAX_MODULES = 200;
const MAX_DEPTH = 3, MAX_CLUSTER_FILES = 50;
const SEGMENT = /^[A-Za-z0-9_@+][A-Za-z0-9._@+ -]{0,99}$/; // no glob character, no control character, no leading dot: `.github` and `.git` are never modules
const MANIFEST_NAMES = new Set(['package.json', 'Cargo.toml', 'go.mod']);
const NOISE = new Set(['node_modules', 'vendor', 'fixtures', '__fixtures__', 'testdata', 'examples', 'test', 'tests', 'dist', 'build']);
const RANK: Record<ModuleSource, number> = { manifest: 0, codeowners: 1, directory: 2, cochange: 3, owner: -1 };
const CONF: Record<'manifest' | 'codeowners' | 'directory' | 'cochange', ProductModule['conf']> = { manifest: 'high', codeowners: 'medium', directory: 'medium', cochange: 'low' };
const NON_PRODUCT = /^(?:docs|scripts|marketing|research[-_]notes)(?:[-_].*)?$/i; // documentation, tooling and marketing directories are no product module by default, by manifest or by directory (only a CODEOWNERS rule or an owner's own row can name one)
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|c|cc|cpp|h|hpp|vue|svelte)$/i; // a directory of Dockerfiles, shell, SQL, YAML and markdown holds no product code
const ROOT_PATTERNS = new Set(['*', '**', '/', '/*', '/**']);

const safeDir = (dir: string): boolean => { const segs = dir.split('/'); return segs.length >= 1 && segs.length <= MAX_DEPTH && segs.every((s) => SEGMENT.test(s) && !NOISE.has(s)); };
const safePath = (p: string): boolean => p.length <= 300 && p.split('/').every((s) => SEGMENT.test(s));
const under = (p: string, dir: string): boolean => p.startsWith(`${dir}/`);

function rootWorkspaces(text: string | undefined): string[] {
  if (text === undefined) return [];
  let j: unknown; try { j = JSON.parse(text); } catch { return []; }
  const ws = (j as { workspaces?: unknown } | null)?.workspaces;
  const list = Array.isArray(ws) ? ws : ws !== null && typeof ws === 'object' && Array.isArray((ws as { packages?: unknown }).packages) ? (ws as { packages: unknown[] }).packages : [];
  return list.filter((g): g is string => typeof g === 'string' && g.length <= 100).slice(0, 50);
}

interface Cand { dir: string; source: Exclude<ModuleSource, 'owner'>; conf?: ProductModule['conf'] }

function candidates(i: DeriveInput, rules: readonly Rule[]): Cand[] {
  const best = new Map<string, Cand>();
  const offer = (dir: string, source: Cand['source'], conf?: Cand['conf']): void => {
    if (!safeDir(dir) || (source === 'manifest' && dir.split('/').some((seg) => NON_PRODUCT.test(seg)))) return;
    const had = best.get(dir);
    if (!had || RANK[source] < RANK[had.source]) best.set(dir, { dir, source, ...(conf ? { conf } : {}) });
  };
  // manifest: the directories the workspace lists name, then any directory that holds a manifest of its own and sits in no other manifest directory
  for (const d of pkgDirs([...rootWorkspaces(i.manifests.get('package.json')), ...workspaceEntries(i.manifests)], i.paths)) offer(d, 'manifest');
  const own = new Set<string>();
  for (const p of i.paths) { const at = p.lastIndexOf('/'); if (at > 0 && MANIFEST_NAMES.has(p.slice(at + 1)) && safeDir(p.slice(0, at))) own.add(p.slice(0, at)); }
  for (const d of [...own].sort()) if (![...own].some((o) => o !== d && under(d, o))) offer(d, 'manifest');
  // codeowners: the literal directory a rule names (`/apps/web/`, `apps/web/**`), when it holds tracked files
  for (const r of rules) {
    if (ROOT_PATTERNS.has(r.pattern) || !r.owners.length) continue;
    const dir = r.pattern.replace(/^\//, '').replace(/(\/\*{1,2})?\/?$/, '');
    if (dir && safeDir(dir) && i.paths.some((p) => under(p, dir))) offer(dir, 'codeowners');
  }
  // directory: `apps/X` and `packages/X` as soon as they hold a file, any other two-level directory with five code files
  const count = new Map<string, number>(), codeCount = new Map<string, number>();
  for (const p of i.paths) { const s = p.split('/'); if (s.length >= 3) { const d = `${s[0]}/${s[1]}`; count.set(d, (count.get(d) ?? 0) + 1); if (CODE_FILE.test(p)) codeCount.set(d, (codeCount.get(d) ?? 0) + 1); } }
  for (const [d, n] of count) { if (d.split('/').some((seg) => NON_PRODUCT.test(seg))) continue; const home = d.startsWith('apps/') || d.startsWith('packages/'); if (home ? n >= 1 : (codeCount.get(d) ?? 0) >= 5) offer(d, 'directory', home ? 'medium' : 'low'); }
  const manifests = [...best.values()].filter((c) => c.source === 'manifest');
  return [...best.values()].filter((c) => c.source !== 'directory' || !manifests.some((m) => under(m.dir, c.dir))); // `packages/ui` is no module when `packages/ui/button` is one
}

function clusters(i: DeriveInput, covered: (p: string) => boolean): string[][] {
  const max = i.maxCommitFiles ?? 40, min = i.minCochange ?? 5, tracked = new Set(i.paths), pairs = new Map<string, number>();
  for (const c of i.commits ?? []) {
    const files = [...new Set(c.files)].filter((f) => tracked.has(f) && safePath(f)).sort();
    if (c.files.length > max || files.length < 2) continue;
    for (let a = 0; a < files.length; a++) for (let b = a + 1; b < files.length; b++) { const k = `${files[a]}\0${files[b]}`; pairs.set(k, (pairs.get(k) ?? 0) + 1); }
  }
  const parent = new Map<string, string>();
  const find = (x: string): string => { let r = x; while ((parent.get(r) ?? r) !== r) r = parent.get(r) as string; parent.set(x, r); return r; };
  for (const [k, n] of pairs) { if (n < min) continue; const [a, b] = k.split('\0') as [string, string]; parent.set(find(a), find(b)); }
  const groups = new Map<string, string[]>();
  for (const f of parent.keys()) { const r = find(f); groups.set(r, [...(groups.get(r) ?? []), f]); }
  return [...groups.values()].map((g) => [...new Set(g)].sort()).filter((g) => g.length >= 3 && !g.every(covered)).sort((a, b) => (a[0] as string < (b[0] as string) ? -1 : 1));
}
const commonDir = (files: readonly string[]): string => {
  const dirs = files.map((f) => f.split('/').slice(0, -1));
  let n = Math.min(...dirs.map((d) => d.length)), k = 0;
  while (k < n && dirs.every((d) => d[k] === (dirs[0] as string[])[k])) k++;
  n = k;
  return (dirs[0] as string[]).slice(0, n).join('/');
};

/** The product modules of one repository, sorted by id, at most MAX_MODULES. Rows carry no `derived` fingerprint yet (`mergeModules` adds it). */
export function deriveModules(i: DeriveInput): ProductModule[] {
  const rules = parseCodeowners(i.codeowners ?? '');
  const people = i.people, ownersOf = (dir: string): string[] => [...new Set(ownersFor(rules, `${dir}/x`).filter((o) => /^@[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/.test(o)).map((o) => o.slice(1)).filter((id) => people.has(id)))].sort();
  const cands = candidates(i, rules).sort((a, b) => RANK[a.source] - RANK[b.source] || (a.dir < b.dir ? -1 : 1));
  const rows = new Map<string, ProductModule>();
  const add = (id: string, row: ProductModule): void => { if (!rows.has(id) && rows.size < MAX_MODULES) rows.set(id, row); };
  const mk = (id: string, name: string, paths: string[], source: Cand['source'], owners: string[], conf?: Cand['conf']): ProductModule => ({ id, name, paths, source, conf: conf ?? CONF[source], owners, ...(i.repo ? { repo: i.repo } : {}) });
  for (const c of cands) {
    const slug = slugOf(c.dir);
    if (!slug) continue;
    add(`mod:${slug}`, mk(`mod:${slug}`, slugOf(c.dir.split('/').at(-1) as string) || slug, [`${c.dir}/**`], c.source, ownersOf(c.dir), c.conf));
  }
  const globs = [...rows.values()].flatMap((m) => m.paths.map((p) => p.slice(0, -3)));
  for (const files of clusters(i, (p) => globs.some((d) => under(p, d)))) {
    const dir = commonDir(files), slug = slugOf(dir || `cochange ${files[0]}`);
    if (!slug) continue;
    const id = rows.has(`mod:${slug}`) ? `mod:${slug}-cochange` : `mod:${slug}`;
    add(id, mk(id, slug, files.slice(0, MAX_CLUSTER_FILES), 'cochange', []));
  }
  return [...rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}
