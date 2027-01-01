// The `sources` and `identity` keys of config.json, read and checked in one place (docs/sources/CONFIG.md). Pure: the parsed config object in, typed settings and a list of
// problems out; no file, no process, no network. A problem names the key path and what is wrong, never the value (the file is hand-edited, and a value may be anything).
// Unknown keys are problems too, so a typo cannot silently turn a setting off. Defaults are the most private choice: identifiers of people are not stored.
import { regexSafe } from '../regexsafe.ts';
import type { EnvRule } from './azure/env.ts';
import type { IdentityConfig, IdentityOverrides } from '../insight/identity.ts';
import type { EntraTenant } from './entra/index.ts';
import { DEFAULT_CAPS } from './ado/index.ts';
import { REPO_RE } from '../fetch/trust.ts';
import { parseSite } from './sharepoint/site.ts';
import type { Caps } from './ado/index.ts';

export const SOURCE_IDS = ['jira', 'git', 'docs', 'settings', 'openapi', 'sql', 'catalog', 'symbols', 'confluence', 'sharepoint', 'ado', 'github', 'azure', 'entra'] as const;

interface JiraSettings { siteUrl?: string; projects?: string[]; jql?: string; remoteLinks?: boolean; reconcile?: boolean; overlapMinutes?: number }
interface GitSettings { roots?: string[]; stats?: 'lines' | 'files' | 'none'; projects?: string[]; tracker?: string }
interface RepoSettings { roots?: string[]; maxFiles?: number }
interface DocsSettings { roots?: string[]; files?: string[]; /** the name a file of `files` is stored under, by its configured path */ aliases?: Record<string, string>; maxDocs?: number; maxTextBytes?: number; textKinds?: string[]; lastModified?: boolean }
// Settings of the sources, one parser each (parseCatalog etc.).
interface CatalogSettings { files?: string[]; roots?: string[]; sbom?: string[]; edgeFiles?: string[] }
interface ConfluenceSettings { spaces: string[]; maxPages?: number; bodyFormat?: 'storage' | 'atlas_doc_format'; maxTextBytes?: number; labels?: boolean; overlapMinutes?: number; reconcileDays?: number }
interface SharepointSettings { tenant: string; sites: string[]; maxFiles?: number; maxTextBytes?: number }
interface SymbolsSettings { indexes: string[]; roots?: string[]; maxSymbols?: number; members?: boolean }
/** A repository that serves an API, and the leading part of its paths that its clients leave out. */
interface Served { provider?: string; stripPrefix?: string }
interface OpenapiSettings { specs: Array<string | (Served & { path: string })>; roots?: string[]; scanClients?: boolean; maxScanFiles?: number; aspnetRoutes?: Array<Served & { provider: string }> }
interface SqlSettings { projects: string[]; defaultSchema?: string; roots?: string[]; scanClients?: boolean; maxScanFiles?: number; maxFileBytes?: number; branches?: Record<string, string> }
interface AdoSettings { org: string; projects?: string[]; branchStats?: boolean; definitions?: boolean; caps?: Partial<Caps>; keys?: { pattern?: string; tracker?: string; ignore?: string[] } }
interface GithubSettings { repos: string[]; tokenEnv: string; since?: string; tracker?: string; deployments?: boolean; maxDeployments?: number }
interface AzureSettings { subscriptions: string[]; envRules?: EnvRule[]; concurrency?: number }
interface EntraSettings { tenants: EntraTenant[] }
export interface SourcesSettings { jira?: JiraSettings; git?: GitSettings; docs?: DocsSettings; settings?: RepoSettings; openapi?: OpenapiSettings; sql?: SqlSettings; catalog?: CatalogSettings; symbols?: SymbolsSettings; confluence?: ConfluenceSettings; sharepoint?: SharepointSettings; ado?: AdoSettings; github?: GithubSettings; azure?: AzureSettings; entra?: EntraSettings }
export interface IdentityPolicy { storeIdentifiers: boolean; config: IdentityConfig; overrides: IdentityOverrides; /** check: PERSON_SHARE */ maxShare?: number }
export interface ParsedSources { sources: SourcesSettings; identity: IdentityPolicy; problems: string[] }

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORG = /^[A-Za-z0-9-]{1,50}$/;
const JIRA_KEY = /^[A-Z][A-Z0-9_]{1,19}$/;
const WORD = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/; // a project, brand, env or role name
const CONTROL = /[\x00-\x1f\x7f]/;
const ENV_WORDS = ['prod', 'qa', 'dev', 'uat', 'staging', 'sandbox', 'nonprod'];
const DOC_KINDS = ['plan', 'spec', 'adr', 'readme', 'agent_instructions', 'runbook', 'register', 'other'];
const MAX_LIST = 500;

class Reader {
  readonly problems: string[] = [];
  bad(path: string, what: string): void { this.problems.push(`${path}: ${what}`); }
  /** The object at `v`, refusing keys not in `known`. */
  obj(v: unknown, path: string, known: readonly string[]): Obj | undefined {
    if (v === undefined) return undefined;
    if (!isObj(v)) { this.bad(path, 'must be an object'); return undefined; }
    for (const k of Object.keys(v)) if (!known.includes(k)) this.bad(`${path}.${k}`, `is not a known key (${known.join(', ')})`);
    return v;
  }
  list<T>(v: unknown, path: string, item: (x: unknown, at: string) => T | undefined, max = MAX_LIST): T[] | undefined {
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) { this.bad(path, 'must be a list'); return undefined; }
    if (v.length > max) { this.bad(path, `has more than ${max} entries`); return undefined; }
    const out: T[] = [];
    v.forEach((x, i) => { const r = item(x, `${path}[${i}]`); if (r !== undefined) out.push(r); });
    return out;
  }
  str(v: unknown, path: string, ok: (s: string) => boolean, what: string): string | undefined {
    if (typeof v !== 'string' || !ok(v)) { this.bad(path, what); return undefined; }
    return v;
  }
  bool(v: unknown, path: string): boolean | undefined {
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') { this.bad(path, 'must be true or false'); return undefined; }
    return v;
  }
  int(v: unknown, path: string, min: number, max: number): number | undefined {
    if (v === undefined) return undefined;
    if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) { this.bad(path, `must be a whole number from ${min} to ${max}`); return undefined; }
    return v as number;
  }
  oneOf<T extends string>(v: unknown, path: string, words: readonly T[]): T | undefined {
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || !(words as readonly string[]).includes(v)) { this.bad(path, `must be one of ${words.join(', ')}`); return undefined; }
    return v as T;
  }
  pattern(v: unknown, path: string): string | undefined {
    const s = this.str(v, path, (x) => x.length > 0 && x.length <= 200 && !CONTROL.test(x), 'must be a regular expression of at most 200 characters');
    if (s === undefined) return undefined;
    try { new RegExp(s, 'i'); } catch { this.bad(path, 'is not a valid regular expression'); return undefined; }
    if (!regexSafe(s, 'i')) { this.bad(path, 'is a regular expression that can backtrack badly; write a simpler one'); return undefined; }
    return s;
  }
}

const set = <T extends object, K extends keyof T>(o: T, k: K, v: T[K] | undefined): void => { if (v !== undefined) o[k] = v; };
const roots = (r: Reader, v: unknown, path: string): string[] | undefined => r.list(v, path, (x, at) => r.str(x, at, (s) => s.length > 0 && s.length <= 500 && !s.includes('\0'), 'must be a folder path (at most 500 characters)'), 50);
const names = (r: Reader, v: unknown, path: string, ok: (s: string) => boolean, what: string): string[] | undefined => r.list(v, path, (x, at) => r.str(x, at, ok, what));

function parseJira(r: Reader, v: unknown): JiraSettings | undefined {
  const o = r.obj(v, 'sources.jira', ['site_url', 'projects', 'jql', 'remote_links', 'reconcile', 'overlap_minutes']);
  if (o === undefined) return undefined;
  const out: JiraSettings = {};
  if (o.site_url !== undefined) {
    const s = r.str(o.site_url, 'sources.jira.site_url', (x) => { try { const u = new URL(x); return u.protocol === 'https:' && u.username === '' && u.password === '' && u.port === '' && u.pathname === '/' && u.search === '' && u.hash === ''; } catch { return false; } }, 'must be the https address of the site, such as https://acme.atlassian.net (no path, user name, port or query)');
    if (s !== undefined) out.siteUrl = new URL(s).origin;
  }
  set(out, 'projects', names(r, o.projects, 'sources.jira.projects', (s) => JIRA_KEY.test(s), 'must be a Jira project key such as ACME'));
  set(out, 'remoteLinks', r.bool(o.remote_links, 'sources.jira.remote_links'));
  set(out, 'reconcile', r.bool(o.reconcile, 'sources.jira.reconcile'));
  if (o.jql !== undefined) set(out, 'jql', r.str(o.jql, 'sources.jira.jql', (q) => q.trim().length > 0 && q.length <= 1000 && !/[\x00-\x1f]/.test(q) && !/\border\s+by\b/i.test(q), 'must be a JQL condition without ORDER BY (at most 1000 characters)'));
  set(out, 'overlapMinutes', r.int(o.overlap_minutes, 'sources.jira.overlap_minutes', 0, 1440));
  return out;
}

function parseGit(r: Reader, v: unknown): GitSettings | undefined {
  const o = r.obj(v, 'sources.git', ['roots', 'stats', 'projects', 'tracker']);
  if (o === undefined) return undefined;
  const out: GitSettings = {};
  set(out, 'roots', roots(r, o.roots, 'sources.git.roots'));
  set(out, 'stats', r.oneOf(o.stats, 'sources.git.stats', ['lines', 'files', 'none'] as const));
  set(out, 'projects', names(r, o.projects, 'sources.git.projects', (s) => JIRA_KEY.test(s), 'must be a tracker project key such as ACME'));
  if (o.tracker !== undefined) set(out, 'tracker', r.str(o.tracker, 'sources.git.tracker', (s) => /^[a-z][a-z0-9-]{0,23}$/.test(s), 'must be a tracker name such as jira'));
  return out;
}

function parseConfluence(r: Reader, v: unknown): ConfluenceSettings | undefined {
  const o = r.obj(v, 'sources.confluence', ['spaces', 'max_pages', 'body_format', 'max_text_bytes', 'labels', 'overlap_minutes', 'reconcile_days']);
  if (o === undefined) return undefined;
  const spaces = names(r, o.spaces, 'sources.confluence.spaces', (s) => /^[A-Za-z0-9~._-]{1,255}$/.test(s), 'must be a Confluence space key such as ENG');
  if (spaces === undefined || spaces.length === 0) { if (spaces?.length === 0 || o.spaces === undefined) r.bad('sources.confluence.spaces', 'is required: a list of Confluence space keys (at most 100)'); return undefined; }
  if (spaces.length > 100) { r.bad('sources.confluence.spaces', 'has more than 100 entries'); return undefined; }
  const out: ConfluenceSettings = { spaces };
  set(out, 'maxPages', r.int(o.max_pages, 'sources.confluence.max_pages', 1, 1000000));
  set(out, 'bodyFormat', r.oneOf(o.body_format, 'sources.confluence.body_format', ['storage', 'atlas_doc_format'] as const));
  set(out, 'maxTextBytes', r.int(o.max_text_bytes, 'sources.confluence.max_text_bytes', 1024, 4 * 1024 * 1024));
  set(out, 'labels', r.bool(o.labels, 'sources.confluence.labels'));
  set(out, 'overlapMinutes', r.int(o.overlap_minutes, 'sources.confluence.overlap_minutes', 0, 1440));
  set(out, 'reconcileDays', r.int(o.reconcile_days, 'sources.confluence.reconcile_days', 0, 365));
  return out;
}
function parseSharepoint(r: Reader, v: unknown): SharepointSettings | undefined {
  const o = r.obj(v, 'sources.sharepoint', ['tenant', 'sites', 'caps']);
  if (o === undefined) return undefined;
  const tenant = r.str(o.tenant, 'sources.sharepoint.tenant', (s) => GUID.test(s), 'is required: the tenant (directory) id, a GUID');
  const sites = names(r, o.sites, 'sources.sharepoint.sites', (s) => parseSite(s) !== null, 'must be a SharePoint site address such as https://acme.sharepoint.com/sites/engineering');
  if (sites === undefined || sites.length === 0) { if (o.sites === undefined || (Array.isArray(o.sites) && o.sites.length === 0)) r.bad('sources.sharepoint.sites', 'is required: a list of site addresses'); return undefined; }
  if (tenant === undefined) return undefined;
  if (new Set(sites).size !== sites.length) r.bad('sources.sharepoint.sites', 'names a site twice');
  const out: SharepointSettings = { tenant: tenant.toLowerCase(), sites };
  const c = r.obj(o.caps, 'sources.sharepoint.caps', ['max_files', 'max_text_bytes']);
  if (c !== undefined) { set(out, 'maxFiles', r.int(c.max_files, 'sources.sharepoint.caps.max_files', 1, 1_000_000)); set(out, 'maxTextBytes', r.int(c.max_text_bytes, 'sources.sharepoint.caps.max_text_bytes', 1024, 2_000_000)); }
  return out;
}

function parseSymbols(r: Reader, v: unknown): SymbolsSettings | undefined {
  const o = r.obj(v, 'sources.symbols', ['indexes', 'roots', 'max_symbols', 'members']);
  if (o === undefined) return undefined;
  const indexes = r.list(o.indexes, 'sources.symbols.indexes', (x, at) => r.str(x, at, (f) => f.length > 0 && f.length <= 500 && !f.includes('\0'), 'must be a path to a SCIP index file (at most 500 characters)'), 100);
  if (indexes === undefined || indexes.length === 0) { if (o.indexes === undefined || (Array.isArray(o.indexes) && o.indexes.length === 0)) r.bad('sources.symbols.indexes', 'is required: a list of SCIP index file paths'); return undefined; }
  const out: SymbolsSettings = { indexes };
  set(out, 'roots', roots(r, o.roots, 'sources.symbols.roots'));
  set(out, 'maxSymbols', r.int(o.max_symbols, 'sources.symbols.max_symbols', 1, 2_000_000));
  set(out, 'members', r.bool(o.members, 'sources.symbols.members'));
  return out;
}

function parseCatalog(r: Reader, v: unknown): CatalogSettings | undefined {
  const o = r.obj(v, 'sources.catalog', ['files', 'roots', 'sbom', 'edge_files']);
  if (o === undefined) return undefined;
  const out: CatalogSettings = {}, paths = (x: unknown, key: string, what: string): string[] | undefined => r.list(x, `sources.catalog.${key}`, (p, at) => r.str(p, at, (f) => f.length > 0 && f.length <= 500 && !CONTROL.test(f), `must be ${what} (at most 500 characters)`));
  set(out, 'files', paths(o.files, 'files', 'a path to a catalog-info.yaml file'));
  set(out, 'roots', roots(r, o.roots, 'sources.catalog.roots'));
  set(out, 'sbom', paths(o.sbom, 'sbom', 'a path to a CycloneDX JSON file'));
  set(out, 'edgeFiles', paths(o.edge_files, 'edge_files', 'a path to an edge file (JSON Lines)'));
  return out;
}

function parseServed(r: Reader, o: Obj, at: string): Served {
  const out: Served = {};
  if (o.provider !== undefined) set(out, 'provider', r.str(o.provider, `${at}.provider`, (s) => s.length > 0 && s.length <= 300 && !CONTROL.test(s), 'must be a repository name or id (at most 300 characters)'));
  if (o.strip_prefix !== undefined) {
    const s = r.str(o.strip_prefix, `${at}.strip_prefix`, (x) => x.length <= 200 && /^\/?[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*\/?$/.test(x), 'must be the leading part of a path, such as /api');
    if (s !== undefined) out.stripPrefix = `/${s.replace(/^\/|\/$/g, '')}`;
  }
  return out;
}

function parseOpenapi(r: Reader, v: unknown): OpenapiSettings | undefined {
  const o = r.obj(v, 'sources.openapi', ['specs', 'roots', 'scan_clients', 'max_scan_files', 'aspnet_routes']);
  if (o === undefined) return undefined;
  const file = (x: unknown, at: string): string | undefined => r.str(x, at, (f) => f.length > 0 && f.length <= 500 && !f.includes('\0'), 'must be a path to an OpenAPI or AsyncAPI JSON document, a .proto file or a GraphQL schema (at most 500 characters)');
  const specs = r.list<string | (Served & { path: string })>(o.specs, 'sources.openapi.specs', (x, at) => {
    if (!isObj(x)) return file(x, at);
    r.obj(x, at, ['path', 'provider', 'strip_prefix']);
    const p = file(x.path, `${at}.path`), served = parseServed(r, x, at);
    return p === undefined ? undefined : { path: p, ...served };
  });
  const out: OpenapiSettings = { specs: specs ?? [] };
  set(out, 'roots', roots(r, o.roots, 'sources.openapi.roots'));
  set(out, 'scanClients', r.bool(o.scan_clients, 'sources.openapi.scan_clients'));
  set(out, 'maxScanFiles', r.int(o.max_scan_files, 'sources.openapi.max_scan_files', 1, 100000));
  set(out, 'aspnetRoutes', r.list(o.aspnet_routes, 'sources.openapi.aspnet_routes', (x, at) => {
    if (!isObj(x)) { r.bad(at, 'must be an object with a provider'); return undefined; }
    r.obj(x, at, ['provider', 'strip_prefix']);
    const served = parseServed(r, x, at);
    if (x.provider === undefined) r.bad(`${at}.provider`, 'is required: the repository whose routes are read');
    return served.provider === undefined ? undefined : { ...served, provider: served.provider };
  }, 20));
  return out;
}

// a git branch name, as far as it is compared with the refs of a clone (it is never passed to git)
const BRANCH = /^(?!-)[^\x00-\x20\x7f~^:?*[\\]{1,200}$/;
function parseSql(r: Reader, v: unknown): SqlSettings | undefined {
  const o = r.obj(v, 'sources.sql', ['projects', 'default_schema', 'roots', 'scan_clients', 'max_scan_files', 'max_file_bytes', 'branches']);
  if (o === undefined) return undefined;
  const projects = r.list(o.projects, 'sources.sql.projects', (x, at) => r.str(x, at, (f) => f.length <= 500 && /\.sqlproj$/i.test(f) && !CONTROL.test(f), 'must be a path to a .sqlproj file (at most 500 characters)'), 100);
  if (projects === undefined || projects.length === 0) { if (o.projects === undefined || (Array.isArray(o.projects) && o.projects.length === 0)) r.bad('sources.sql.projects', 'is required: a list of .sqlproj file paths'); return undefined; }
  const out: SqlSettings = { projects };
  if (o.default_schema !== undefined) set(out, 'defaultSchema', r.str(o.default_schema, 'sources.sql.default_schema', (s) => /^[A-Za-z_]\w{0,127}$/.test(s), 'must be a schema name such as dbo'));
  set(out, 'roots', roots(r, o.roots, 'sources.sql.roots'));
  set(out, 'scanClients', r.bool(o.scan_clients, 'sources.sql.scan_clients'));
  set(out, 'maxScanFiles', r.int(o.max_scan_files, 'sources.sql.max_scan_files', 1, 100000));
  set(out, 'maxFileBytes', r.int(o.max_file_bytes, 'sources.sql.max_file_bytes', 1024, 64 * 1024 * 1024));
  if (o.branches !== undefined) {
    if (!isObj(o.branches) || Object.keys(o.branches).length > MAX_LIST) r.bad('sources.sql.branches', 'must be an object of repository to branch name');
    else {
      const branches: Array<[string, string]> = [];
      for (const [k, b] of Object.entries(o.branches)) {
        if (k.length === 0 || k.length > 300 || CONTROL.test(k) || typeof b !== 'string' || !BRANCH.test(b)) r.bad('sources.sql.branches', 'must map a repository (id or name) to a branch name');
        else branches.push([k, b]);
      }
      out.branches = Object.fromEntries(branches);
    }
  }
  return out;
}

const aliasOk = (a: string): boolean => a.length <= 200 && /^[\w .-]+(\/[\w .-]+)*\.(md|mdx|markdown|txt)$/i.test(a) && !a.split('/').some((p) => p.startsWith('..') || p.trim() !== p);

function parseSettings(r: Reader, v: unknown): RepoSettings | undefined {
  const o = r.obj(v, 'sources.settings', ['roots', 'max_files']);
  if (o === undefined) return undefined;
  const out: RepoSettings = {};
  set(out, 'roots', roots(r, o.roots, 'sources.settings.roots'));
  set(out, 'maxFiles', r.int(o.max_files, 'sources.settings.max_files', 1, 200000));
  return out;
}

function parseDocs(r: Reader, v: unknown): DocsSettings | undefined {
  const o = r.obj(v, 'sources.docs', ['roots', 'files', 'max_docs', 'max_text_bytes', 'text_kinds', 'last_modified']);
  if (o === undefined) return undefined;
  const out: DocsSettings = {};
  set(out, 'roots', roots(r, o.roots, 'sources.docs.roots'));
  const aliases: Record<string, string> = {}, taken = new Set<string>(), file = (x: unknown, at: string): string | undefined => r.str(x, at, (f) => f.length > 0 && f.length <= 500 && !f.includes('\0'), 'must be a file path (at most 500 characters)');
  set(out, 'files', r.list(o.files, 'sources.docs.files', (x, at) => {
    if (!isObj(x)) return file(x, at);
    const e = r.obj(x, at, ['path', 'as']), p = file(e?.path, `${at}.path`), as = r.str(e?.as, `${at}.as`, aliasOk, 'must be a relative name such as map.md or notes/map.md (no "..", "#" or "|")');
    if (p === undefined || as === undefined) return undefined;
    if (taken.has(as)) { r.bad(`${at}.as`, 'is used twice'); return undefined; }
    taken.add(as); aliases[p] = as;
    return p;
  }));
  if (taken.size) out.aliases = aliases;
  set(out, 'maxDocs', r.int(o.max_docs, 'sources.docs.max_docs', 1, 100000));
  set(out, 'maxTextBytes', r.int(o.max_text_bytes, 'sources.docs.max_text_bytes', 1024, 4 * 1024 * 1024));
  set(out, 'textKinds', names(r, o.text_kinds, 'sources.docs.text_kinds', (s) => DOC_KINDS.includes(s), `must be one of ${DOC_KINDS.join(', ')}`));
  set(out, 'lastModified', r.bool(o.last_modified, 'sources.docs.last_modified'));
  return out;
}

function parseGithub(r: Reader, v: unknown): GithubSettings | undefined {
  const o = r.obj(v, 'sources.github', ['repos', 'token_env', 'since', 'tracker', 'deployments', 'max_deployments']);
  if (o === undefined) return undefined;
  const repos = names(r, o.repos, 'sources.github.repos', (s) => REPO_RE.test(s) && !s.includes('..'), 'must be a repository as owner/name');
  if ((repos === undefined || repos.length === 0) && (o.repos === undefined || (Array.isArray(o.repos) && o.repos.length === 0))) r.bad('sources.github.repos', 'is required: a list of owner/name');
  // the NAME of an environment variable; a value that looks like a token is refused without being echoed
  const tokenEnv = r.str(o.token_env, 'sources.github.token_env', (s) => /^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(s) && !/^(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)/i.test(s), 'is required: the NAME of an environment variable that holds the token (never the token itself)');
  let since: string | undefined;
  if (o.since !== undefined) { const t = typeof o.since === 'string' && o.since.length <= 40 ? Date.parse(o.since) : Number.NaN; if (Number.isNaN(t)) r.bad('sources.github.since', 'must be a date or time such as 2026-01-01'); else since = new Date(t).toISOString(); }
  if (repos === undefined || repos.length === 0 || tokenEnv === undefined) return undefined;
  const out: GithubSettings = { repos, tokenEnv };
  if (since !== undefined) out.since = since;
  set(out, 'deployments', r.bool(o.deployments, 'sources.github.deployments'));
  set(out, 'maxDeployments', r.int(o.max_deployments, 'sources.github.max_deployments', 1, 5000));
  if (o.tracker !== undefined) set(out, 'tracker', r.str(o.tracker, 'sources.github.tracker', (s) => /^[a-z][a-z0-9-]{0,23}$/.test(s), 'must be a tracker name such as jira'));
  return out;
}

function parseAdo(r: Reader, v: unknown): AdoSettings | undefined {
  const o = r.obj(v, 'sources.ado', ['org', 'projects', 'branch_stats', 'definitions', 'caps', 'keys']);
  if (o === undefined) return undefined;
  const org = r.str(o.org, 'sources.ado.org', (s) => ORG.test(s), 'is required: the Azure DevOps organization name (letters, digits and hyphens, at most 50)');
  if (org === undefined) return undefined;
  const out: AdoSettings = { org };
  set(out, 'projects', names(r, o.projects, 'sources.ado.projects', (s) => s.length > 0 && s.length <= 64 && !CONTROL.test(s), 'must be a project name (at most 64 characters)'));
  set(out, 'branchStats', r.bool(o.branch_stats, 'sources.ado.branch_stats'));
  set(out, 'definitions', r.bool(o.definitions, 'sources.ado.definitions'));
  const c = r.obj(o.caps, 'sources.ado.caps', ['threads', 'comments_per_thread', 'comment_chars', 'commits_per_pr', 'recent_runs', 'definition_bytes', 'description_chars']);
  if (c !== undefined) {
    const caps: Partial<Caps> = {}, cap = (k: string, to: keyof Caps): void => { set(caps, to, r.int(c[k], `sources.ado.caps.${k}`, 1, DEFAULT_CAPS[to] * 100)); }; // up to a hundred times the default
    cap('threads', 'threads'); cap('comments_per_thread', 'commentsPerThread'); cap('comment_chars', 'commentChars'); cap('commits_per_pr', 'commitsPerPr'); cap('recent_runs', 'recentRuns'); cap('definition_bytes', 'definitionBytes'); cap('description_chars', 'descriptionChars');
    out.caps = caps;
  }
  const k = r.obj(o.keys, 'sources.ado.keys', ['pattern', 'tracker', 'ignore']);
  if (k !== undefined) {
    const keys: NonNullable<AdoSettings['keys']> = {};
    if (k.pattern !== undefined) set(keys, 'pattern', r.pattern(k.pattern, 'sources.ado.keys.pattern'));
    if (k.tracker !== undefined) set(keys, 'tracker', r.str(k.tracker, 'sources.ado.keys.tracker', (s) => /^[a-z][a-z0-9-]{0,23}$/.test(s), 'must be a tracker name such as jira'));
    set(keys, 'ignore', names(r, k.ignore, 'sources.ado.keys.ignore', (s) => /^[A-Z][A-Z0-9]{0,19}$/.test(s), 'must be a key prefix such as UTF'));
    out.keys = keys;
  }
  return out;
}

function parseAzure(r: Reader, v: unknown): AzureSettings | undefined {
  const o = r.obj(v, 'sources.azure', ['subscriptions', 'env_rules', 'concurrency']);
  if (o === undefined) return undefined;
  const subs = names(r, o.subscriptions, 'sources.azure.subscriptions', (s) => GUID.test(s), 'must be a subscription id (a GUID)');
  if (subs === undefined || subs.length === 0) { if (o.subscriptions === undefined || (Array.isArray(o.subscriptions) && o.subscriptions.length === 0)) r.bad('sources.azure.subscriptions', 'is required: a list of subscription ids (GUIDs)'); return undefined; }
  const out: AzureSettings = { subscriptions: [...new Set(subs.map((s) => s.toLowerCase()))].sort() };
  const rules = r.list(o.env_rules, 'sources.azure.env_rules', (x, at): EnvRule | undefined => {
    const e = r.obj(x, at, ['match', 'pattern', 'tag', 'env']);
    if (e === undefined) return undefined;
    const match = r.oneOf(e.match, `${at}.match`, ['subscription', 'group', 'name', 'tag'] as const), pattern = r.pattern(e.pattern, `${at}.pattern`), env = r.oneOf(e.env, `${at}.env`, ENV_WORDS as readonly EnvRule['env'][]);
    if (match === undefined && e.match === undefined) r.bad(`${at}.match`, 'is required');
    if (env === undefined && e.env === undefined) r.bad(`${at}.env`, 'is required');
    let tag: string | undefined;
    if (match === 'tag') tag = r.str(e.tag, `${at}.tag`, (s) => /^[A-Za-z0-9._:-]{1,64}$/.test(s), 'is required for match "tag": the tag name');
    else if (e.tag !== undefined) r.bad(`${at}.tag`, 'goes only with match "tag"');
    return match !== undefined && pattern !== undefined && env !== undefined && (match !== 'tag' || tag !== undefined) ? { match, pattern, env, ...(tag !== undefined ? { tag } : {}) } : undefined;
  }, 200);
  set(out, 'envRules', rules);
  set(out, 'concurrency', r.int(o.concurrency, 'sources.azure.concurrency', 1, 16));
  return out;
}

function parseEntra(r: Reader, v: unknown): EntraSettings | undefined {
  const o = r.obj(v, 'sources.entra', ['tenants']);
  if (o === undefined) return undefined;
  const tenants = r.list(o.tenants, 'sources.entra.tenants', (x, at): EntraTenant | undefined => {
    const t = r.obj(x, at, ['tenant', 'label', 'brand', 'env', 'status', 'kind', 'roles']);
    if (t === undefined) return undefined;
    const id = r.str(t.tenant, `${at}.tenant`, (s) => GUID.test(s), 'is required: the tenant (directory) id, a GUID');
    const out: Partial<EntraTenant> = {};
    if (t.label !== undefined) set(out, 'label', r.str(t.label, `${at}.label`, (s) => s.length > 0 && s.length <= 100 && !CONTROL.test(s), 'must be a short name'));
    if (t.brand !== undefined) set(out, 'brand', r.str(t.brand, `${at}.brand`, (s) => WORD.test(s), 'must be a short name'));
    if (t.env !== undefined) set(out, 'env', r.str(t.env, `${at}.env`, (s) => WORD.test(s), 'must be a short word such as prod or nonprod'));
    set(out, 'status', r.oneOf(t.status, `${at}.status`, ['active', 'retired'] as const));
    set(out, 'kind', r.oneOf(t.kind, `${at}.kind`, ['workforce', 'customer'] as const));
    if (t.roles !== undefined) {
      if (!isObj(t.roles)) r.bad(`${at}.roles`, 'must be an object of client id to role');
      else {
        const roles: Record<string, string> = {}; // keys are GUIDs (checked below), so no key can be __proto__
        for (const [k, role] of Object.entries(t.roles)) {
          if (!GUID.test(k)) r.bad(`${at}.roles`, 'has a key that is not a client id (a GUID)');
          else if (typeof role !== 'string' || !WORD.test(role)) r.bad(`${at}.roles.${k}`, 'must be a short role word such as spa or api');
          else roles[k.toLowerCase()] = role;
        }
        out.roles = roles;
      }
    }
    return id === undefined ? undefined : { tenant: id.toLowerCase(), ...out } as EntraTenant;
  }, 100);
  if (tenants === undefined || tenants.length === 0) { if (o.tenants === undefined || (Array.isArray(o.tenants) && o.tenants.length === 0)) r.bad('sources.entra.tenants', 'is required: a list of tenants'); return undefined; }
  const seen = new Set<string>();
  for (const t of tenants) { if (seen.has(t.tenant)) r.bad('sources.entra.tenants', 'names a tenant twice'); seen.add(t.tenant); }
  return { tenants };
}

const refs = (r: Reader, v: unknown, path: string): string[] | undefined => names(r, v, path, (s) => s.length > 0 && s.length <= 200 && !CONTROL.test(s), 'must be a person reference (an email, login, id or name)');
function parseIdentity(r: Reader, v: unknown): IdentityPolicy {
  const o = r.obj(v, 'identity', ['store_identifiers', 'domains', 'bot_patterns', 'generic_local_parts', 'merge', 'keep_separate', 'external', 'bot', 'max_share']) ?? {};
  const share = o.max_share;
  const maxShare = typeof share === 'number' && share > 0 && share <= 1 ? share : undefined;
  if (share !== undefined && maxShare === undefined) r.bad('identity.max_share', 'must be a number above 0 and at most 1');
  const config: IdentityConfig = {}, overrides: IdentityOverrides = {};
  set(config, 'domains', names(r, o.domains, 'identity.domains', (s) => /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(s) && s.includes('.'), 'must be an email domain such as acme.example'));
  if (o.bot_patterns !== undefined) set(config, 'botPatterns', r.list(o.bot_patterns, 'identity.bot_patterns', (x, at) => r.pattern(x, at)));
  set(config, 'genericLocalParts', names(r, o.generic_local_parts, 'identity.generic_local_parts', (s) => /^[A-Za-z0-9._+-]{1,64}$/.test(s), 'must be an email local part such as info'));
  const pairs = (x: unknown, path: string): [string, string][] | undefined => r.list(x, path, (p, at): [string, string] | undefined => {
    if (!Array.isArray(p) || p.length !== 2 || p.some((e) => typeof e !== 'string' || e === '' || e.length > 200 || CONTROL.test(e))) { r.bad(at, 'must be a pair of person references'); return undefined; }
    return [p[0] as string, p[1] as string];
  });
  set(overrides, 'merge', pairs(o.merge, 'identity.merge'));
  set(overrides, 'keepSeparate', pairs(o.keep_separate, 'identity.keep_separate'));
  set(overrides, 'external', refs(r, o.external, 'identity.external'));
  set(overrides, 'bot', refs(r, o.bot, 'identity.bot'));
  return { storeIdentifiers: r.bool(o.store_identifiers, 'identity.store_identifiers') ?? false, config, overrides, ...(maxShare === undefined ? {} : { maxShare }) };
}

/** The `sources` and `identity` settings of a config.json object (docs/sources/CONFIG.md). A source key that is absent is not configured; git and docs need none (their roots default to the workspace). */
export function parseSourcesConfig(config: unknown): ParsedSources {
  const r = new Reader(), c = isObj(config) ? config : {};
  const s = r.obj(c.sources, 'sources', SOURCE_IDS);
  const sources: SourcesSettings = {};
  if (s !== undefined) {
    set(sources, 'jira', parseJira(r, s.jira));
    set(sources, 'git', parseGit(r, s.git));
    set(sources, 'docs', parseDocs(r, s.docs));
    set(sources, 'settings', parseSettings(r, s.settings));
    set(sources, 'openapi', parseOpenapi(r, s.openapi));
    set(sources, 'sql', parseSql(r, s.sql));
    set(sources, 'catalog', parseCatalog(r, s.catalog));
    set(sources, 'symbols', parseSymbols(r, s.symbols));
    set(sources, 'confluence', parseConfluence(r, s.confluence));
    set(sources, 'sharepoint', parseSharepoint(r, s.sharepoint));
    set(sources, 'ado', parseAdo(r, s.ado));
    set(sources, 'github', parseGithub(r, s.github));
    set(sources, 'azure', parseAzure(r, s.azure));
    set(sources, 'entra', parseEntra(r, s.entra));
  }
  const identity = parseIdentity(r, c.identity);
  return { sources, identity, problems: r.problems };
}
