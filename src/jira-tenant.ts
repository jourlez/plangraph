// Which Jira tenant a plan dir talks to, and the user-level registry that binds each tenant to its own credential source.
// The registry lives outside every repository (never committed) and holds NAMES and references only: env var names, an op:// ref or a
// keychain service. A secret is never stored here. lib/jira.ts stays free of fs; this module does the reading.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AUTH_MODES, JiraError, dcHostsFromEnv, getCredentialsFor, isAuthMode, parseSiteRegistry, siteHostsFromEnv, validateBase } from '../lib/jira.ts';
import type { AliasEntry, AuthMode, Exec, JiraCredentials, TenantFields, SiteEntry } from '../lib/jira.ts';
import { ALIAS_RE, isAliasName, withAliasEntry } from '../lib/jira/registry.ts';
import { writeCredentialFrom } from '../lib/jira/credentials.ts';
import { gitCommonDir } from '../lib/gitsafe.ts';
import { writeAtomicSafe } from '../lib/fsafe.ts';
import { canonicalTarget, configRoot, isSiteProof, userConfigDir } from '../lib/fetch/trust.ts';
import type { SiteProof } from '../lib/fetch/trust.ts';
import { ignoredTrustLine, insideClaudeCode, interceptProblem, trustVar } from '../lib/trustenv.ts';
import { openNoFollow } from '../lib/platform-fs.ts';

/** The Jira settings of one project: the committed config.jira block with the approved alias it names laid over it. */
export interface JiraSettings extends TenantFields {
  /** true when the tenant field the merged mode uses (cloud_id for scoped, else base_url) came from the user's own registry file, not from the (untrusted) committed config */
  userTenant?: boolean;
  /** committed config only: the NAME of an alias in the user's registry (`"tenant": "work"`); never a host. See ALIAS_RE. */
  tenant?: string;
  /** committed config only: force a full pull every N delta pulls (0 or absent: never) */
  full_reconcile_every?: number;
}
/** The user-level registry as read from disk; `exists` is false when there is no file (then every map is empty). */
export interface LoadedRegistry { file: string; exists: boolean; reg: Record<string, SiteEntry>; aliases: Record<string, AliasEntry>; problems: string[] }
/** The one trust decision for a project: which tenant, which mode, and whether generic credentials may be sent there. */
export interface TenantResolution {
  jira: JiraSettings; tenant: string; mode: AuthMode; registry: LoadedRegistry; entry: SiteEntry | null; pinned: boolean; allowGeneric: boolean; trust: Trust;
  /** the alias that decided the tenant (named by the committed config, defined in the user's file and approved for this repository), else null */
  alias: string | null;
  /** the committed config names an alias the user's file does not define */
  aliasMissing: boolean;
  /** why a named alias does not resolve (missing, or not approved for this repository): one line for the refusal and for doctor; null when it resolves or none is named */
  aliasProblem: string | null;
  /** which source decided this resolution: the approved alias config.json names, the committed config only, or nothing */
  source: 'alias' | 'committed' | 'none';
  /** the other aliases approved for this repository, besides the one in force or named (sorted): config.json names exactly one, the rest are unused */
  otherAliases: string[];
}

declare const TRUST: unique symbol; // module-private and type-only: no object can carry the brand without a cast
/** The decision of resolveTenant as a token a networked tracker member requires. The tenant is part of the decision, so a trust minted for one
 * site cannot be presented for another. Type-level brand only: isMintedTrust is the runtime check (a cast or a spread copy is not minted). */
export type Trust = { readonly tenant: string; readonly allowGeneric: boolean; readonly pinned: boolean; readonly userTenant: boolean; readonly [TRUST]: true };
// Every trust resolveTenant minted, with the resolution it stands for. A WeakMap keyed by identity: a copy of a trust is not in it.
const MINTED = new WeakMap<object, TenantResolution>();
/** true only for an object resolveTenant minted (not for a hand-built object, a cast, or a copy of a minted trust). */
export function isMintedTrust(t: unknown): t is Trust { return typeof t === 'object' && t !== null && MINTED.has(t); }
/** The resolution a minted trust stands for. @throws JiraError bad_config for anything else, before any helper runs. */
export function resolutionOf(t: Trust): TenantResolution {
  const r = isMintedTrust(t) ? MINTED.get(t) : undefined;
  if (!r) throw new JiraError('bad_config', 'the tracker needs a tenant decision minted by resolveTenant');
  return r;
}

const MAX_REGISTRY = 64 * 1024;

/** Directory of the user-level config: PLANGRAPH_CONFIG_DIR, else $XDG_CONFIG_HOME/plangraph, else ~/.config/plangraph (lib/fetch/trust.ts userConfigDir: one rule with the trust list and the consent tokens). Inside Claude Code only the fixed directory is read or written (configRoot; readRegistryText refuses another one). */
export function configDir(env: Record<string, string | undefined> = {}): string {
  return userConfigDir(env);
}
export const registryFile = (env: Record<string, string | undefined> = {}): string => path.join(configDir(env), 'jira-sites.json');

/** Reads the user registry as a trust root: the config directory and the file must belong to the current user and carry no group or world write bit, and the file is opened with O_NOFOLLOW (a symlink is refused) and checked with fstat on the open descriptor. Returns `missing` when there is no file, a fixed one-line `problem` (never any content) when it is refused. */
function readRegistryText(file: string, env: Record<string, string | undefined>): { text: string } | { missing: true } | { problem: string } {
  const root = configRoot(env).problem; // inside Claude Code the environment cannot move the registry: before any file is touched
  if (root !== null) return { problem: `${root}; jira-sites.json was not read` };
  const posix = process.platform !== 'win32' && typeof process.getuid === 'function';
  const unsafe = (st: fs.Stats): boolean => posix && (st.uid !== (process.getuid as () => number)() || (st.mode & 0o022) !== 0);
  try { const d = fs.statSync(path.dirname(file)); if (!d.isDirectory() || unsafe(d)) return { problem: 'the config directory is not owned by you or is group or world writable; jira-sites.json was not read' }; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { missing: true } : { problem: 'the config directory cannot be read; jira-sites.json was not read' }; }
  let fd: number | undefined;
  try {
    fd = openNoFollow(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { problem: 'jira-sites.json is not a regular file (a symlink is refused)' };
    if (unsafe(st)) return { problem: 'jira-sites.json is not owned by you or is group or world writable; it was not read' };
    if (st.size > MAX_REGISTRY) return { problem: 'jira-sites.json is larger than 64 KiB' };
    return { text: fs.readFileSync(fd, 'utf8') };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { missing: true };
    return { problem: code === 'ELOOP' ? 'jira-sites.json is not a regular file (a symlink is refused)' : 'jira-sites.json cannot be read' };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function loadRegistry(env: Record<string, string | undefined> = {}): LoadedRegistry {
  const file = registryFile(env);
  const none = (exists: boolean, problems: string[]): LoadedRegistry => ({ file, exists, reg: Object.create(null), aliases: Object.create(null), problems });
  const r = readRegistryText(file, env);
  if ('missing' in r) return none(false, []);
  if ('problem' in r) return none(true, [r.problem]);
  const { reg, aliases, problems } = parseSiteRegistry(r.text);
  return { file, exists: true, reg, aliases, problems };
}

/** The tenant key credentials are bound to: the cloud id for a scoped token, else the site or Data Center host. '' when it cannot be told. */
export function tenantOf(cfg: JiraSettings = {}, env: Record<string, string | undefined> = {}): string {
  const mode = cfg.auth?.mode || AUTH_MODES.SCOPED;
  if (mode === AUTH_MODES.SCOPED) return String(cfg.cloud_id || '').toLowerCase();
  const url = trustVar(env, 'JIRA_BASE_URL') || cfg.base_url;
  try { return new URL(String(url)).host.toLowerCase(); } catch { return ''; }
}

/**
 * The Jira settings of one project: the committed config.jira (optional, may be empty) with the approved alias it names laid over it
 * (`via.alias`), so a project can keep its tenant (site, cloud id, JQL) out of the repository entirely.
 * A layer that names ANY tenant field (base_url, cloud_id or auth) decides the WHOLE tenant: the committed base_url, cloud_id and auth
 * are then dropped, so a committed file can never fill in the half the user left out (a user cloud id plus a committed site-token mode and
 * host would otherwise aim the generic credentials at the committed host). Non-tenant committed fields (jql, sprint_field,
 * full_reconcile_every) still apply unless the alias sets them: they only shape the query sent to the tenant the user chose.
 * `via.blocked`: the committed config names an alias that does not resolve; the committed tenant fields are dropped and nothing replaces them.
 */
export function effectiveJira(committed: JiraSettings = {}, via: { alias?: TenantFields; blocked?: boolean } = {}): JiraSettings {
  if (!via.alias && via.blocked !== true) return { ...committed, userTenant: false };
  const u = via.alias || {}, decides = via.blocked === true || Boolean(u.base_url || u.cloud_id || u.auth);
  const { base_url: _b, cloud_id: _c, auth: _a, ...rest } = committed; // the committed tenant fields, dropped when the alias decides
  const merged: JiraSettings = decides ? { ...rest, ...u } : { ...committed, ...u };
  // userTenant: the field the merged mode actually uses came from the user's own file, so generic credentials may go there
  const mode = merged.auth?.mode || AUTH_MODES.SCOPED;
  return { ...merged, userTenant: decides && Boolean(mode === AUTH_MODES.SCOPED ? u.cloud_id : u.base_url) };
}

/** The hex SHA-256 of the real path of this repository's git common directory (the key of an alias approval); null outside a git repository. A workspace root that is not itself a repository is keyed by its graph repository (.plangraph has its own .git there). */
const repoKeys = new Map<string, string>(); // a non-null key per root: git is asked once per process (null is not cached, a repository may be created later)
export function repoKey(root: string): string | null {
  const hit = repoKeys.get(root);
  if (hit !== undefined) return hit;
  const c = gitCommonDir(root) ?? (fs.existsSync(path.join(root, '.plangraph', '.git')) ? gitCommonDir(path.join(root, '.plangraph')) : null), k = c ? crypto.createHash('sha256').update(c).digest('hex') : null;
  if (k !== null) repoKeys.set(root, k);
  return k;
}
/** The alias a committed config names: null when it names none. @throws JiraError bad_input (exit 2) when `tenant` is present and not an alias name (ALIAS_RE, no Object.prototype member): never looked up. */
function aliasNamed(committed: JiraSettings): string | null {
  const t: unknown = committed.tenant;
  if (t === undefined) return null;
  if (!isAliasName(t)) throw new JiraError('bad_input', `jira.tenant must be an alias name (ALIAS_RE ${ALIAS_RE.source}) that names an entry of "aliases" in your jira-sites.json, never a host; see docs/JIRA.md (Keep the tenant out of the repository, portably)`);
  return t;
}
/** Records `key` as an approved repository of alias `name` in the user's registry file: the file is rewritten whole (other content kept), atomically, mode 0600. @throws JiraError bad_config when the file or the alias is unusable. */
export function approveAlias(env: Record<string, string | undefined>, name: string, key: string): void {
  const file = registryFile(env);
  let j: { aliases?: Record<string, { repos?: unknown } | null> } | null;
  const r = readRegistryText(file, env);
  if (!('text' in r)) throw new JiraError('bad_config', `${file} is missing or refused: ${'problem' in r ? r.problem : 'no such file'}`);
  try { j = JSON.parse(r.text); } catch { throw new JiraError('bad_config', `${file} is not valid JSON`); }
  const e = j && typeof j === 'object' && j.aliases && typeof j.aliases === 'object' && isAliasName(name) && Object.hasOwn(j.aliases, name) ? j.aliases[name] : null;
  if (!e || typeof e !== 'object') throw new JiraError('bad_config', `alias ${name} is not defined in ${file}`);
  const repos = Array.isArray(e.repos) ? e.repos.filter((x): x is string => typeof x === 'string') : [];
  if (!repos.includes(key)) repos.push(key);
  e.repos = repos;
  writeAtomicSafe(file, `${JSON.stringify(j, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Writes alias `name` = `entry` into the user's registry file (`plangraph setup connect`): host, query and credential NAMES only, never a
 * secret. The file is read with the same checks as loadRegistry (owned by you, no group or world write bit, no symlink, at most 64 KiB; a
 * refused file is never overwritten), rewritten whole with every other key kept (lib/jira/registry.ts withAliasEntry), atomically, mode
 * 0600; the config directory is created 0700 when missing. A registry that would live inside the repository at `root` is refused: the
 * repository must not be able to hold its own registry. Returns the file written. @throws JiraError bad_config (nothing written).
 */
export function writeAliasEntry(name: string, entry: AliasEntry, root: string, env: Record<string, string | undefined> = {}): string {
  const { file, text } = prepareAliasEntry(name, entry, root, env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeAtomicSafe(file, text, { mode: 0o600 });
  return file;
}
/** Every check of writeAliasEntry, nothing written: the file and the text it would write. `setup connect` calls it before it asks for consent. @throws JiraError bad_config */
export function prepareAliasEntry(name: string, entry: AliasEntry, root: string, env: Record<string, string | undefined> = {}): { file: string; text: string } {
  const file = registryFile(env), dir = path.dirname(file);
  const real = (p: string): string => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  const inside = (p: string): boolean => { const r = path.relative(real(root), p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  if (root && (inside(path.resolve(dir)) || inside(real(dir)))) throw new JiraError('bad_config', `${file} would be inside the repository; your registry must live outside every repository (set PLANGRAPH_CONFIG_DIR elsewhere)`);
  const r = readRegistryText(file, env);
  if ('problem' in r) throw new JiraError('bad_config', `${file} was refused: ${r.problem}`);
  let text: string;
  try { text = withAliasEntry('text' in r ? r.text : null, name, entry); } catch (e) { throw new JiraError('bad_config', `${file}: ${(e as Error).message}`); }
  if (Buffer.byteLength(text) > MAX_REGISTRY) throw new JiraError('bad_config', `${file} would be larger than 64 KiB`);
  return { file, text };
}

export { isAliasName };

// committed is untrusted at runtime: its auth.mode is checked here, before any credential helper runs (makeClient checks it again).
/**
 * The ONE place that decides which tenant a project talks to and whether the generic credentials may be used for it. `jira-pull` (which
 * acts on the decision) and `plangraph setup doctor` (which only describes it) both call this, so they cannot disagree.
 * Throws JiraError bad_config when auth.mode is not one of AUTH_MODES (compared exactly: no case folding, no trimming).
 * @param committed the committed config.jira block (untrusted, may be empty)
 * @param root the repository root
 */
export function resolveTenant(committed: JiraSettings | undefined, root: string, env: Record<string, string | undefined> = {}): TenantResolution {
  const config = committed || {}, registry = loadRegistry(env), named = aliasNamed(config); // the alias name is checked first: a bad one is a data error (exit 2), never looked up
  let alias: string | null = null, aliasEntry: AliasEntry | null = null, aliasProblem: string | null = null, missing = false;
  if (named !== null) {
    const ae = Object.hasOwn(registry.aliases, named) ? registry.aliases[named] as AliasEntry : null; // aliases is a null-prototype map and `named` passed isAliasName
    if (!ae) { missing = true; aliasProblem = `jira.tenant names alias ${named}, which is not defined in ${registry.file}; add it under "aliases" (docs/JIRA.md, Keep the tenant out of the repository, portably)`; }
    else {
      const key = repoKey(root);
      if (!key) aliasProblem = `alias ${named} needs a git repository (its approval is keyed by the repository's common directory); this directory is not one`;
      else if (!ae.repos?.includes(key)) aliasProblem = `alias ${named} is not approved for this repository; only you can approve it: inside Claude Code through the permission dialog (ask Claude to run \`plangraph setup connect ...\` or \`plangraph setup doctor --fix --alias ${named}\`), elsewhere in an interactive terminal (docs/JIRA.md, Approving an alias)`;
      else if (ae.invalid) throw new JiraError('bad_config', `alias ${named}: ${ae.invalid} (${registry.file})`);
      else { alias = named; aliasEntry = ae; }
    }
  }
  // An approved alias that config.json names is the only way a repository is bound to a Jira site in the user's registry. A named alias that
  // does not resolve blocks the committed tenant fields (nothing replaces them). The old path-keyed `projects` map is never read.
  const blocked = aliasProblem !== null;
  const { credentials: aliasCreds, repos: _repos, invalid: _invalid, ...aliasFields } = aliasEntry || {};
  const jira = effectiveJira(config, { ...(aliasEntry ? { alias: aliasFields } : {}), blocked }), raw: unknown = jira.auth?.mode ?? AUTH_MODES.SCOPED; // same default as makeClient
  if (!isAuthMode(raw)) throw new JiraError('bad_config', 'auth.mode must be scoped, site-token or datacenter');
  const mode = raw, tenant = tenantOf(jira, env);
  const aliasDecides = alias !== null && Boolean(aliasFields.base_url || aliasFields.cloud_id || aliasFields.auth);
  const entry = aliasDecides && aliasCreds ? aliasCreds : tenant && Object.hasOwn(registry.reg, tenant) ? registry.reg[tenant] as SiteEntry : null; // the alias's own credentials names only for the tenant it decided; Object.hasOwn on the same line
  const pins = String(trustVar(env, 'PLANGRAPH_JIRA_SITES') || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  const pinned = tenant !== '' && pins.includes(tenant.split(':')[0] as string); // split always returns at least one item
  const dcHosts = dcHostsFromEnv(env);
  // Generic credentials only go where the host is NOT chosen by a committed config (a positive list, so an unknown mode never qualifies):
  // the fixed scoped gateway, the ONLY host of the user-level Data Center allowlist (with several, a committed config could pick any of
  // them: a registry or per-host binding is required), a site the user pinned, or the tenant field the user named in their own file.
  const allowGeneric = mode === AUTH_MODES.SCOPED || (mode === AUTH_MODES.DATACENTER && dcHosts.length === 1 && dcHosts[0] === tenant) || pinned || jira.userTenant === true;
  const trust = Object.freeze({ tenant, allowGeneric, pinned, userTenant: jira.userTenant === true }) as Trust; // as Trust: the brand is type-only; minted here and recorded in MINTED
  const key2 = repoKey(root), approvedHere = key2 === null ? [] : Object.keys(registry.aliases).filter((n) => registry.aliases[n]?.repos?.includes(key2)).sort();
  const source = alias !== null ? 'alias' : (config.base_url || config.cloud_id || config.auth || config.jql) ? 'committed' : 'none';
  const res: TenantResolution = { jira, tenant, mode, registry, entry, pinned, allowGeneric, trust, alias: aliasDecides ? alias : null, aliasMissing: missing, aliasProblem,
    source, otherAliases: approvedHere.filter((n) => n !== named) };
  MINTED.set(trust, res);
  return res;
}

/**
 * One line that says which source decides the Jira site and query of this repository, and what is NOT in force: printed by `ingest jira pull`,
 * `setup doctor` and `setup connect`, so nobody has to infer it. Null when nothing is configured. The alias name is an alias name (ALIAS_RE
 * checked by resolveTenant); the registry path is the user's own file. No host, no query, no credential.
 */
export function sourceLine(t: TenantResolution): string | null {
  const named = isAliasName(t.jira.tenant) ? t.jira.tenant : null;
  const unused = t.otherAliases.length ? `; other aliases approved for this repository are not used: ${t.otherAliases.slice(0, 5).join(', ')}${named !== null ? ` (config.json jira.tenant names ${named})` : ''}` : '';
  const exposes = t.mode === 'scoped' ? '; scoped mode sends the token to one fixed host, api.atlassian.com, and the token reads whatever its account can read until you revoke it' : '';
  if (t.source === 'alias') return `jira source: alias ${t.jira.tenant} (named by jira.tenant in config.json, approved for this repository; its site and query are in force)${exposes}${unused}`;
  if (t.source === 'committed') return `jira source: the committed config.json "jira" block only${exposes}${unused}`;
  return null;
}
/** Whether `ingest fetch` can read Jira for this repository, from the same resolveTenant decision `setup doctor` and `ingest jira pull` read.
 *  The fetch labels what it reads with the alias config.json names in `jira.tenant` (cursors, observations, plan matches), so it reads only
 *  an alias-named site. A site decided another way (a committed base_url or cloud_id) serves `ingest jira
 *  pull` and doctor, never the fetch: `problem` says so and `fix` is the one command that names an alias for this repository (an alias of
 *  your registry already approved here is offered by name). An alias that is named but does not resolve is resolveTenant's `aliasProblem`.
 *  Host and query are never printed: the command keeps placeholders for them. @throws JiraError as resolveTenant. */
interface FetchDecision { alias: string | null; jql: string; problem: string | null; fix: string | null }
export function fetchDecision(committed: JiraSettings | undefined, root: string, env: Record<string, string | undefined> = {}): FetchDecision {
  const t = resolveTenant(committed, root, env), q: unknown = t.jira.jql, jql = typeof q === 'string' ? q.trim() : '';
  if (aliasNamed(committed || {}) !== null) return { alias: t.alias, jql: t.alias !== null ? jql : '', problem: t.aliasProblem, fix: null };
  if (t.tenant === '' || jql === '') return { alias: null, jql: '', problem: null, fix: null }; // nothing decided: nothing to fetch
  const key = repoKey(root), approved = key === null ? [] : Object.keys(t.registry.aliases).filter((n) => t.registry.aliases[n]?.repos?.includes(key)).sort();
  const name = approved.length === 1 ? approved[0] as string : '<name>';
  return {
    alias: null, jql: '',
    problem: `config.json names no jira.tenant alias: a Jira site is set for this repository (\`ingest jira pull\` and \`setup doctor\` use it), but \`ingest fetch\` reads only the site of the alias config.json names in jira.tenant${approved.length === 1 ? ` (alias ${name} is approved for this repository)` : ''}`,
    fix: `plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias ${name}`,
  };
}

/** true when the tenant of `t` was decided by the person's own registry file (an approved alias), not by the committed config. */
const userDecided = (t: TenantResolution): boolean => t.alias !== null || t.jira.userTenant === true;

/**
 * The host lists the client checks a base URL against. Outside Claude Code: the environment's (PLANGRAPH_JIRA_DC_HOSTS, PLANGRAPH_JIRA_SITES),
 * as before. Inside Claude Code PLANGRAPH_JIRA_DC_HOSTS reads as unset (lib/trustenv.ts), so the only Data Center host is the one the
 * person's own registry decided for this repository; PLANGRAPH_JIRA_SITES still narrows (it can only refuse a site).
 */
export function hostLists(t: TenantResolution, env: Record<string, string | undefined> = {}): { dcHosts: string[]; siteHosts: string[] } {
  const own = insideClaudeCode(env) && t.mode === AUTH_MODES.DATACENTER && userDecided(t) && t.tenant !== '';
  return { dcHosts: own ? [t.tenant] : dcHostsFromEnv(env), siteHosts: siteHostsFromEnv(env) };
}

/** true only when `proof` is a proof lib/fetch/trust.ts proveTrusted made for this tenant: `jira:<tenant>`, or `confluence:<tenant>/<space>` (the same site and credentials). */
export function proofCovers(proof: unknown, tenant: string): proof is SiteProof {
  const site = tenant ? canonicalTarget(`jira:${tenant}`) : null;
  return site !== null && isSiteProof(proof) && (proof.target === site || proof.target.startsWith(`confluence:${site.slice('jira:'.length)}/`));
}

/** The refusal of an untrusted site: the exact command to run. A site the committed config chose is never printed (a repository cannot word the command the person is told to run); a site the person's own registry decided is. */
function notTrusted(t: TenantResolution, env: Record<string, string | undefined>): JiraError {
  const site = canonicalTarget(`jira:${t.tenant}`), ignored = ignoredTrustLine(env), tail = ignored === null ? '' : ` (${ignored})`;
  if (site === null) return new JiraError('not_trusted', `the Jira site of this repository is not a plain host, so it cannot be trusted and no credential was read (see docs/JIRA.md)${tail}`);
  if (userDecided(t)) return new JiraError('not_trusted', `${site} is not trusted yet on this machine, so no credential was read; to allow it run: plangraph setup trust ${site}${tail}`);
  const named = isAliasName(t.jira.tenant) ? t.jira.tenant : '<name>';
  return new JiraError('not_trusted', `the Jira site this repository names is not trusted on this machine, so no credential was read: a repository cannot choose where your credentials go. Connect the site yourself: plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias ${named} (to keep a scoped token instead, name the cloud id in your own jira-sites.json and run plangraph setup trust jira:<your-cloud-id>; docs/JIRA.md)${tail}`);
}

/**
 * THE choke point of credentials: the only function of lib/ and src/ that calls a credential getter (lib/jira/credentials.ts), so every
 * path that attaches a credential to a request passes here (`ingest fetch` for Jira and Confluence, `ingest jira pull`, `ingest jira text`,
 * any later command; test/trust-boundary.test.ts pins it). It reads NO credential (no environment value, no `op`, no keychain helper) until
 * `proof` shows the site is trusted: a proof only lib/fetch/trust.ts proveTrusted makes, after isTrusted said yes (this user's trust file
 * or the organisation allowlist), and only for this tenant. A committed config alone (a cloud id, a host, an alias name) is never enough.
 * The credentials are bound to the tenant (lib/jira.ts getCredentialsFor). An empty tenant (no cloud id in scoped mode, no usable
 * base_url otherwise) is refused HERE, before any credential helper (op, security, secret-tool) runs: the client would refuse it anyway, so
 * running a helper first only leaks that a pull was tried. The error names what is missing and points to docs/JIRA.md. The same holds for a
 * base URL the client would refuse (a Data Center host that is not allowed) and, inside Claude Code, for a proxy or certificate variable
 * (lib/trustenv.ts interceptProblem): both are refused before any helper.
 * @param t the decision of resolveTenant
 * @param proof what proveTrusted returned for `jira:<tenant>` (or `confluence:<tenant>/<space>`); null or anything else is refused (not_trusted)
 * @param opts exec and platform: test seams for the helper calls
 */
export async function tenantCredentials(t: TenantResolution, proof: SiteProof | null, env: Record<string, string | undefined> = {}, opts: { exec?: Exec; platform?: string } = {}): Promise<JiraCredentials> {
  if (t.aliasProblem) throw new JiraError('bad_config', t.aliasProblem); // a named alias that does not resolve never falls back to the committed fields, and no helper runs
  const baseUrl = trustVar(env, 'JIRA_BASE_URL') || t.jira.base_url;
  if (!t.tenant) {
    if (t.mode === AUTH_MODES.SCOPED) {
      if (baseUrl) throw new JiraError('bad_config', 'scoped mode (the default auth.mode) needs cloud_id; for a site URL alone add "auth": {"mode": "site-token"} (see docs/JIRA.md)');
      throw new JiraError('bad_config', 'scoped mode needs a cloud_id (see docs/JIRA.md)');
    }
    // site-token or datacenter: validateBase names what is wrong with the URL (empty, not absolute, not allowlisted)
    try { validateBase(baseUrl, { mode: t.mode, ...hostLists(t, env) }); } catch (e) { throw new JiraError('bad_host', `${(e as Error).message} (see docs/JIRA.md)`); } // validateBase throws only JiraError bad_host
    throw new JiraError('bad_host', `base URL rejected: no host (see docs/JIRA.md)`);
  }
  if (!proofCovers(proof, t.tenant)) throw notTrusted(t, env); // the boundary: nothing below runs for a site that is not trusted
  const intercept = interceptProblem(env); // inside Claude Code a proxy or certificate variable could read the token on its way
  if (intercept !== null) throw new JiraError('bad_config', intercept);
  // The host check the client makes (lib/jira/client.ts makeClient), made here first: no helper runs for a request that would be refused.
  const DC_INSIDE = 'inside Claude Code a Data Center host is read only when your own registry names it for this repository (an approved alias: plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias <name>); PLANGRAPH_JIRA_DC_HOSTS is ignored there';
  try { validateBase(baseUrl || (t.mode === AUTH_MODES.SCOPED ? 'https://api.atlassian.com' : ''), { mode: t.mode, ...hostLists(t, env), ...(insideClaudeCode(env) ? { dcRefusal: DC_INSIDE } : {}) }); }
  catch (e) { throw new JiraError('bad_host', `${(e as Error).message} (see docs/JIRA.md)`); } // validateBase throws only JiraError bad_host
  const registry: Record<string, SiteEntry> = Object.create(null);
  if (t.entry) registry[t.tenant] = t.entry;
  return getCredentialsFor(t.tenant, { env, registry, allowGeneric: t.allowGeneric, ...opts });
}

/** What makeClient is given for a resolved tenant. JIRA_BASE_URL overrides base_url outside Claude Code (inside it reads as unset, lib/trustenv.ts); an empty base_url (as `plangraph setup init` writes it) counts as
 * unset, so scoped mode uses the fixed gateway instead of failing with bad_host "empty". dcHosts and siteHosts: hostLists. */
export function clientBase(t: TenantResolution, env: Record<string, string | undefined> = {}): { auth: { mode?: unknown } | undefined; cloudId: unknown; baseUrl: string | undefined; dcHosts: string[]; siteHosts: string[] } {
  return { auth: t.jira.auth, cloudId: t.jira.cloud_id, baseUrl: trustVar(env, 'JIRA_BASE_URL') || t.jira.base_url || undefined, ...hostLists(t, env) };
}

/**
 * The WRITE credential of a trusted tenant: the same boundary as tenantCredentials (an unresolved alias, an empty tenant, a site that is not trusted
 * on this machine, a proxy or certificate variable inside Claude Code: all refused before the environment is read), then the separate write variables
 * (lib/jira/credentials.ts writeCredentialFrom). The read credential is never consulted here and the write credential never serves a read.
 * @throws JiraError no_credentials when no write credential is set (every write is then refused)
 */
export function writeCredentials(t: TenantResolution, proof: SiteProof | null, env: Record<string, string | undefined> = {}): JiraCredentials {
  if (t.aliasProblem) throw new JiraError('bad_config', t.aliasProblem);
  if (!t.tenant) throw new JiraError('bad_config', 'no tracker site is decided for this repository, so nothing can be written (see docs/JIRA.md)');
  if (!proofCovers(proof, t.tenant)) throw notTrusted(t, env);
  const intercept = interceptProblem(env);
  if (intercept !== null) throw new JiraError('bad_config', intercept); // the same refusal as the read path: a proxy or certificate variable inside Claude Code
  const c = writeCredentialFrom(env);
  if (c === null) throw new JiraError('no_credentials', 'no write credential: set PLANGRAPH_TRACKER_WRITE_TOKEN (and PLANGRAPH_TRACKER_WRITE_EMAIL for a Cloud site); every write is refused without it (see docs/JIRA.md, Writing to the tracker)');
  return c;
}
