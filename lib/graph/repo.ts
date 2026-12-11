// Pure parsers behind `plangraph ingest repos` (docs/superpowers/plans/2026-11-25-graph-v2-amendment.md section 3.10): allowlisted file text in, one canonical
// repos.jsonl row out. No I/O. Scanned text is untrusted data: only allowlisted tokens (enums, short names matched by a strict pattern, person ids
// already in people.jsonl) reach the row; nothing else from a file is copied.
import { createHash } from 'node:crypto';
import { parseCatalogInfo } from './catalog.ts';

export const MAX_FILE = 256 * 1024;
const SCANNER = 'plangraph-scan/1';
const FIXED = new Set(['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', '.nvmrc', '.node-version', '.python-version', '.tool-versions', 'CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS', 'Dockerfile', 'catalog-info.yaml', 'pnpm-workspace.yaml', 'go.work', '.env.example']);
/** True for a repo-relative path the scan may read. */
export const isScanFile = (p: string): boolean => FIXED.has(p);

export interface ScanFile { path: string; sha: string; text?: string } // text absent: the file was over MAX_FILE (refused, still part of fp)
export type Row = Record<string, unknown>;

/** SHA-256 of the sorted (path, blob sha) pairs of the files read. */
export const fingerprint = (files: readonly { path: string; sha: string }[]): string =>
  createHash('sha256').update([...files].map((f) => `${f.path}\0${f.sha}\n`).sort().join('')).digest('hex');

const NAME = /^[a-z0-9][a-z0-9@/._-]{0,99}$/;
const PATHLIKE = /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,99}$/;
const SUB = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const CMD = /^[A-Za-z0-9][A-Za-z0-9 ._:/@=,+-]{0,199}$/; // a plain command: no shell metacharacter, quote, newline or control character
const VERSION = /^v?(\d{1,4}(?:\.\d{1,4}){0,2})$/;
export const slugOf = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

const FRAMEWORKS: Record<string, string> = { react: 'react', next: 'next', vue: 'vue', svelte: 'svelte', express: 'express', fastify: 'fastify', hono: 'hono', '@nestjs/core': 'nestjs', '@angular/core': 'angular' };
const PY_FRAMEWORKS = ['django', 'flask', 'fastapi'];
const EXT: Record<string, string> = { ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', py: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', rb: 'ruby', php: 'php', cs: 'csharp', swift: 'swift', c: 'c', cpp: 'cpp' };
const TOOL_RUNTIMES: Record<string, string> = { nodejs: 'node', python: 'python', ruby: 'ruby', golang: 'go' };

/** Top 3 languages by extension count (ties by name). */
export function langsOf(paths: readonly string[]): string[] {
  const n = new Map<string, number>();
  for (const p of paths) { const m = /\.([A-Za-z]{1,5})$/.exec(p), l = m && EXT[(m[1] as string).toLowerCase()]; if (l) n.set(l, (n.get(l) ?? 0) + 1); }
  return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).map((e) => e[0]);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function parsePackageJson(text: string): Row {
  let j: unknown; try { j = JSON.parse(text); } catch { return {}; }
  if (!isObj(j)) return {};
  const out: Row = { runtime: 'node', pm: 'npm' };
  if (typeof j.name === 'string' && NAME.test(j.name)) out.name = j.name;
  const pm = typeof j.packageManager === 'string' ? /^(npm|pnpm|yarn|bun)@/.exec(j.packageManager) : null;
  if (pm) out.pm = pm[1];
  const deps = { ...(isObj(j.devDependencies) ? j.devDependencies : {}), ...(isObj(j.dependencies) ? j.dependencies : {}) };
  const fw = Object.keys(FRAMEWORKS).filter((k) => Object.hasOwn(deps, k)).map((k) => FRAMEWORKS[k] as string);
  if (fw.length) out.frameworks = fw;
  if (isObj(j.scripts)) { const cmds: Record<string, string> = {}; for (const k of ['build', 'test', 'lint']) if (typeof j.scripts[k] === 'string') cmds[k] = k; if (Object.keys(cmds).length) out.cmds = cmds; } // the script NAME, never its body
  if (isObj(j.scripts)) { // command strings, copied only from allowlisted script names (never `postinstall` or any lifecycle hook) and only when they are one short plain line
    const pick = (...names: string[]): string | undefined => { for (const n of names) { const v = (j.scripts as Record<string, unknown>)[n]; if (typeof v === 'string' && CMD.test(v)) return v; } return undefined; };
    for (const [field, names] of [['test', ['test']], ['lint', ['lint']], ['build', ['build']], ['run', ['start', 'dev']]] as const) { const v = pick(...names); if (v !== undefined) out[field] = v; }
  }
  const bins = typeof j.bin === 'string' ? [j.bin] : isObj(j.bin) ? Object.values(j.bin) : [];
  const entry = [j.main, ...bins].filter((p): p is string => typeof p === 'string' && PATHLIKE.test(p) && !p.split('/').includes('..'));
  if (entry.length) out.entry = [...new Set(entry)].sort().slice(0, 3);
  const ws = Array.isArray(j.workspaces) ? j.workspaces : isObj(j.workspaces) && Array.isArray(j.workspaces.packages) ? j.workspaces.packages : [];
  const globs = ws.filter((g): g is string => typeof g === 'string' && /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/\*{1,2}$/.test(g) && g.length <= 100 && !g.includes('..')).slice(0, 10);
  if (globs.length) out.workspaces = globs; // consumed by subUnits, never copied to the row
  return out;
}

/** Monorepo sub-units: each `<dir>/<name>/package.json` under a `workspaces` glob of the root manifest, as `{glob: "<dir>/<name>/**", sub: <name>}`.
 *  `dir/*` takes packages exactly one level below `dir`; `dir/**` any depth below it (`sub` is then the directories joined with `-`). */
export function subUnits(workspaces: unknown, paths: readonly string[]): Array<{ glob: string; sub: string }> {
  if (!Array.isArray(workspaces)) return [];
  const out = new Map<string, string>();
  for (const g of workspaces) {
    const m = typeof g === 'string' ? /^(.+)\/(\*{1,2})$/.exec(g) : null;
    if (!m) continue;
    const dir = m[1] as string, deep = m[2] === '**', depth = dir.split('/').length;
    for (const p of paths) {
      if (!p.startsWith(`${dir}/`) || !p.endsWith('/package.json')) continue;
      const between = p.split('/').slice(depth, -1), sub = between.join('-');
      if (deep ? between.length < 1 : between.length !== 1) continue;
      if (between.every((seg) => SUB.test(seg)) && SUB.test(sub)) out.set(sub, `${dir}/${between.join('/')}/**`);
    }
  }
  return [...out].map(([sub, glob]) => ({ glob, sub })).sort((a, b) => (a.sub < b.sub ? -1 : 1)).slice(0, 50);
}

const GLOB_ENTRY = /^\.?\/?([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)(\/\*{1,2})?\/?$/;
const MANIFEST_OF = ['package.json', 'Cargo.toml', 'go.mod'];
/** Workspace package directories: each entry is a literal directory or `dir/*` (`dir/**`); `dir/*` keeps the child directories holding a manifest, `dir/**` those at any depth, a literal any directory with a tracked file. */
export function pkgDirs(entries: readonly string[], paths: readonly string[]): string[] {
  const out = new Set<string>(), skip = new Set(entries.filter((e) => e.startsWith('!')).map((e) => e.slice(1).replace(/^\.?\//, '').replace(/\/$/, '')));
  for (const raw of entries.slice(0, 50)) {
    const m = GLOB_ENTRY.exec(raw.trim()); if (!m || raw.includes('..') || raw.startsWith('!')) continue;
    const dir = m[1] as string;
    if (m[2] === '/**') { for (const p of paths) { const parts = p.split('/'), n = dir.split('/').length, between = parts.slice(n, -1); if (p.startsWith(`${dir}/`) && MANIFEST_OF.includes(parts.at(-1) as string) && between.length >= 1 && between.every((seg) => SUB.test(seg))) out.add(`${dir}/${between.join('/')}`); } }
    else if (m[2]) { for (const p of paths) { const parts = p.split('/'), n = dir.split('/').length; if (parts.length === n + 2 && p.startsWith(`${dir}/`) && MANIFEST_OF.includes(parts[n + 1] as string) && SUB.test(parts[n] as string)) out.add(`${dir}/${parts[n]}`); } }
    else if (paths.some((p) => p.startsWith(`${dir}/`))) out.add(dir);
  }
  return [...out].filter((d) => !skip.has(d)).sort().slice(0, 100);
}
const quoted = (text: string): string[] => [...text.matchAll(/["']([^"'\n]{1,100})["']/g)].map((x) => x[1] as string);
/** Entries of the workspace lists of pnpm-workspace.yaml (`packages:` items), Cargo.toml (`[workspace] members`) and go.work (`use`). */
export function workspaceEntries(texts: ReadonlyMap<string, string>): string[] {
  const out: string[] = [];
  const pnpm = texts.get('pnpm-workspace.yaml');
  if (pnpm !== undefined) { let on = false; for (const l of pnpm.split('\n').slice(0, 300)) { if (/^packages:\s*$/.test(l)) on = true; else if (/^\S/.test(l)) on = false; else if (on) { const m = /^\s*-\s+["']?([^"'#\s]{1,100})/.exec(l); if (m) out.push(m[1] as string); } } }
  const cargo = texts.get('Cargo.toml'), ws = cargo !== undefined ? /\[workspace\][^[]*?members\s*=\s*\[([^\]]*)\]/s.exec(cargo) : null;
  if (ws) out.push(...quoted(ws[1] as string));
  const gw = texts.get('go.work');
  if (gw !== undefined) { let blk = false; for (const raw of gw.split('\n').slice(0, 300)) { const l = raw.replace(/\/\/.*$/, '').trim(); if (blk) { if (l === ')') blk = false; else if (l) out.push(l); } else if (/^use\s*\($/.test(l)) blk = true; else { const m = /^use\s+(\S{1,100})$/.exec(l); if (m) out.push(m[1] as string); } } }
  return out;
}
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
/** Environment variable NAMES from `.env.example` and Dockerfile `ENV`; a value is never read into the result. */
function envNames(example: string | undefined, dockerfile: string | undefined): string[] {
  const out = new Set<string>();
  for (const l of (example ?? '').split('\n').slice(0, 2000)) { const m = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(l); if (m && ENV_NAME.test(m[1] as string)) out.add(m[1] as string); }
  for (const l of (dockerfile ?? '').split('\n').slice(0, 2000)) {
    const m = /^\s*ENV\s+(.+)$/i.exec(l); if (!m) continue;
    const body = m[1] as string, pairs = [...body.matchAll(/(?:^|\s)([A-Z_][A-Z0-9_]*)=/g)];
    if (pairs.length) for (const x of pairs) { if (ENV_NAME.test(x[1] as string)) out.add(x[1] as string); }
    else { const k = /^([A-Z_][A-Z0-9_]*)\s/.exec(body); if (k && ENV_NAME.test(k[1] as string)) out.add(k[1] as string); }
  }
  return [...out].sort().slice(0, 100);
}
/** Team ids from CODEOWNERS group handles (`@org/platform` gives `platform`): the handle only, never the organisation. */
function teamIds(rules: readonly Rule[]): string[] {
  const out = new Set<string>();
  for (const r of rules) for (const o of r.owners) { const m = /^@[A-Za-z0-9][A-Za-z0-9-]{0,38}\/([A-Za-z0-9][A-Za-z0-9_.-]{0,59})$/.exec(o); if (m) out.add((m[1] as string).toLowerCase()); }
  return [...out].sort().slice(0, 20);
}

function tomlSections(text: string): Map<string, Map<string, string>> {
  const secs = new Map<string, Map<string, string>>([['', new Map()]]); let cur = secs.get('') as Map<string, string>;
  for (const raw of text.split('\n')) {
    const line = raw.trim(), h = /^\[([A-Za-z0-9_.-]{1,60})\]$/.exec(line);
    if (h) { cur = secs.get(h[1] as string) ?? new Map(); secs.set(h[1] as string, cur); continue; }
    const kv = /^([A-Za-z0-9_-]{1,40})\s*=\s*"([^"]{0,200})"/.exec(line);
    if (kv) cur.set(kv[1] as string, kv[2] as string);
  }
  return secs;
}
function parsePyproject(text: string): Row {
  const s = tomlSections(text), out: Row = { runtime: 'python', pm: s.has('tool.poetry') ? 'poetry' : s.has('tool.uv') ? 'uv' : 'pip' };
  const name = s.get('project')?.get('name') ?? s.get('tool.poetry')?.get('name');
  if (name !== undefined && NAME.test(name.toLowerCase())) out.name = name.toLowerCase();
  const fw = PY_FRAMEWORKS.filter((f) => new RegExp(`^\\s*"?${f}\\b`, 'mi').test(text));
  if (fw.length) out.frameworks = fw;
  return out;
}
function parseCargo(text: string): Row {
  const out: Row = { runtime: 'rust', pm: 'cargo' }, name = tomlSections(text).get('package')?.get('name');
  if (name !== undefined && NAME.test(name)) out.name = name;
  return out;
}
function parseGoMod(text: string): Row {
  const out: Row = { runtime: 'go', pm: 'go' }, m = /^module\s+(\S{1,200})/m.exec(text), last = m ? (m[1] as string).split('/').pop() : undefined;
  if (last && NAME.test(last)) out.name = last;
  return out;
}

/** CODEOWNERS rules in file order; comments, blank lines and negations (`!`) are skipped. */
export interface Rule { pattern: string; owners: string[] }
export function parseCodeowners(text: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.split('\n').slice(0, 5000)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line || line.startsWith('!')) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    if (pattern && pattern.length <= 200 && !/[\u0000-\u001f\u007f]/.test(pattern)) rules.push({ pattern, owners: owners.slice(0, 20) });
  }
  return rules;
}
export interface Glob { test(path: string): boolean }
const LINE_END = /[\n\r\u2028\u2029]/;
/** A CODEOWNERS-style glob as a matcher: `**` matches any run of characters (not a line break), `*` any run without `/`, `?` one character without `/`.
 *  Unanchored at the end (the body is followed by `/` or the end of the path, or only by `/` for a pattern ending in `/`); a pattern without a `/`
 *  may start at any segment. It runs as an NFA over the pattern tokens, one pass over the path: time is O(path x pattern), never exponential. */
export function globRe(pattern: string): Glob {
  const dirOnly = pattern.endsWith('/'), p = dirOnly ? pattern.slice(0, -1) : pattern, anchored = p.startsWith('/') || p.includes('/'), body = p.startsWith('/') ? p.slice(1) : p;
  const toks: string[] = []; // a literal character, or '**', '*', '?'
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (c === '*') { let n = 1; while (body[i + 1] === '*') { n++; i++; } for (let q = 0; q + 1 < n; q += 2) toks.push('**'); if (n % 2) toks.push('*'); } // pairs of `*` are `**`, a lone one `*`: the same reading the regex had
    else if (c === '?') toks.push('?');
    else toks.push(`=${c}`);
  }
  const m = toks.length, isStar = (t: string): boolean => t === '*' || t === '**';
  return {
    test(s: string): boolean {
      let cur = new Uint8Array(m + 1), nxt = new Uint8Array(m + 1);
      const close = (set: Uint8Array): void => { for (let t = 0; t < m; t++) if (set[t] && isStar(toks[t] as string)) set[t + 1] = 1; };
      for (let k = 0; k <= s.length; k++) {
        if (!anchored ? k === 0 || s[k - 1] === '/' : k === 0) { cur[0] = 1; }
        close(cur);
        if (cur[m] && (k < s.length ? s[k] === '/' : !dirOnly)) return true;
        if (k === s.length) return false;
        const ch = s[k] as string;
        nxt.fill(0);
        for (let t = 0; t < m; t++) {
          if (!cur[t]) continue;
          const tk = toks[t] as string;
          if (tk === '**') { if (!LINE_END.test(ch)) nxt[t] = 1; }
          else if (tk === '*') { if (ch !== '/') nxt[t] = 1; }
          else if (tk === '?') { if (ch !== '/') nxt[t + 1] = 1; }
          else if (tk[1] === ch) nxt[t + 1] = 1;
        }
        [cur, nxt] = [nxt, cur];
      }
      return false;
    },
  };
}
/** The owners of `path`: the last matching rule wins. */
export function ownersFor(rules: readonly Rule[], path: string): string[] {
  let hit: Rule | undefined;
  for (const r of rules) if (globRe(r.pattern).test(path)) hit = r;
  return hit ? hit.owners : [];
}
const ROOT_PATTERNS = new Set(['*', '**', '/', '/*', '/**']);
/** The default owners of the whole repository: the last catch-all rule, resolved to person ids (an unresolvable owner is dropped). */
export function repoOwners(rules: readonly Rule[], people: ReadonlySet<string>): string[] {
  let hit: Rule | undefined;
  for (const r of rules) if (ROOT_PATTERNS.has(r.pattern)) hit = r;
  const ids = (hit?.owners ?? []).filter((o) => /^@[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/.test(o)).map((o) => o.slice(1)).filter((id) => people.has(id));
  return [...new Set(ids)].sort();
}

const MANIFESTS: Array<[string, (t: string) => Row]> = [['package.json', parsePackageJson], ['pyproject.toml', parsePyproject], ['Cargo.toml', parseCargo], ['go.mod', parseGoMod]];
function versioned(files: ReadonlyMap<string, string>): Map<string, string> {
  const out = new Map<string, string>(), put = (family: string, v: string | undefined) => { const m = v ? VERSION.exec(v.trim()) : null; if (m && !out.has(family)) out.set(family, `${family}@${m[1]}`); };
  put('node', files.get('.nvmrc')); put('node', files.get('.node-version')); put('python', files.get('.python-version'));
  for (const line of (files.get('.tool-versions') ?? '').split('\n').slice(0, 200)) { const [t, v] = line.trim().split(/\s+/); const fam = TOOL_RUNTIMES[t ?? '']; if (fam) put(fam, v); }
  return out;
}

export interface ScanInput { slug: string; files: readonly ScanFile[]; paths: readonly string[]; people: ReadonlySet<string> }
export interface ScanResult { row: Row; warnings: string[] }
/** One scanned row (no `scanned_at`: the caller adds it, it is not part of the fingerprinted data). */
export function scanRepo({ slug, files, paths, people }: ScanInput): ScanResult {
  const warnings: string[] = [], texts = new Map<string, string>();
  for (const f of files) { if (f.text === undefined) warnings.push(`${f.path}: over ${MAX_FILE / 1024} KB, not read`); else texts.set(f.path, f.text); }
  let m: Row = {};
  for (const [file, parse] of MANIFESTS) { const t = texts.get(file); if (t !== undefined) { m = { ...parse(t), ...m }; } } // the first manifest in MANIFESTS order wins a field
  const vr = versioned(texts), fam = typeof m.runtime === 'string' ? m.runtime : undefined;
  if (fam && vr.has(fam)) m.runtime = vr.get(fam); else if (!fam && vr.size) m.runtime = [...vr.values()].sort()[0];
  const rules = parseCodeowners(['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS'].map((p) => texts.get(p) ?? '').join('\n')), owners = repoOwners(rules, people);
  const seed = parseCatalogInfo(texts.get('catalog-info.yaml') ?? '', people); // an optional seed: it only fills what the scan found nothing for
  const langs = langsOf(paths), row: Row = { id: `repo:${slug}`, name: typeof m.name === 'string' ? m.name : seed.name ?? slug, src: typeof m.name !== 'string' && seed.name !== undefined ? 'catalog' : 'scan', fp: fingerprint(files), scanner: SCANNER };
  if (seed.role !== undefined) row.role = seed.role;
  const subs = subUnits(m.workspaces, paths);
  if (subs.length) { row.paths = subs; row.role = 'monorepo'; }
  if (langs.length) row.langs = langs;
  for (const k of ['pm', 'runtime', 'frameworks', 'cmds', 'entry', 'test', 'lint', 'build', 'run']) if (m[k] !== undefined) row[k] = m[k];
  if (texts.has('Dockerfile')) row.deploy = 'docker';
  const pkgs = pkgDirs([...(Array.isArray(m.workspaces) ? (m.workspaces as string[]) : []), ...workspaceEntries(texts)], paths);
  if (pkgs.length) row.pkgs = pkgs;
  const env = envNames(texts.get('.env.example'), texts.get('Dockerfile'));
  if (env.length) row.env = env;
  const teams = teamIds(rules);
  if (teams.length) row.teams = teams;
  const own = owners.length ? owners : seed.owners ?? [];
  if (own.length) row.owners = own;
  return { row, warnings };
}

const SCANNED = ['name', 'langs', 'pm', 'runtime', 'frameworks', 'cmds', 'entry', 'test', 'lint', 'build', 'run', 'pkgs', 'env', 'teams', 'deploy', 'src', 'fp', 'scanned_at', 'scanner'];
/** A rescan: scanned fields are overwritten (and removed when no longer found), hand-written ones (`role`, `paths`, anything else) stay, owners are unioned. */
export function mergeRow(existing: Row | undefined, scanned: Row): Row {
  if (!existing) return scanned;
  const out: Row = { ...existing };
  for (const k of ['role', 'paths']) if (out[k] === undefined && scanned[k] !== undefined) out[k] = scanned[k]; // a seed fills a gap, never overwrites a hand-written value
  for (const k of SCANNED) { if (scanned[k] !== undefined) out[k] = scanned[k]; else delete out[k]; }
  const owners = [...new Set([...(Array.isArray(existing.owners) ? (existing.owners as string[]) : []), ...((scanned.owners as string[] | undefined) ?? [])])].sort();
  if (owners.length) out.owners = owners; else delete out.owners;
  return out;
}
