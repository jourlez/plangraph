// Builds the prepared sources of one `ingest source` run from settings (lib/sources/config.ts), what the caller can reach (`SourceDeps`: a Jira client, an Azure client per trusted
// target, a git runner) and the watermark store. This is where trust meets the adapters: a source that reads a service gets its client only from a trust proof for its target
// (`ado:ORG`, `azure:GUID`, `entra:GUID`; Jira through its own site decision), and a target that is not trusted becomes a refusal naming the command that connects it. Nothing here
// starts a process or reads the network: that is behind `SourceDeps`, which tests replace.
import path from 'node:path';
import type { AzClient } from '../fetch/az.ts';
import type { SiteProof } from '../fetch/trust.ts';
import { JiraError } from '../jira/error.ts';
import type { JiraClient } from '../jira/types.ts';
import { oneLine } from '../sanitize.ts';
import { DEFAULT_KEYS, adoSource } from './ado/index.ts';
import type { AdoRun, KeyRules } from './ado/index.ts';
import { azureSource } from './azure/index.ts';
import type { AzureRun } from './azure/index.ts';
import { githubSource } from './github/index.ts';
import type { GithubRun } from './github/index.ts';
import type { GhGet } from './github/api.ts';
import { entraSource } from './entra/source.ts';
import { sharepointSource } from './sharepoint/source.ts';
import type { SharepointRun } from './sharepoint/source.ts';
import { createGitSource } from './git/source.ts';
import type { GitExec, GitSource, GitSourceOptions } from './git/index.ts';
import { discoverClones } from './git/access.ts';
import { createOpenapiSource } from './openapi/source.ts';
import { createSqlSource } from './sql/source.ts';
import { createCatalogSource } from './catalog/source.ts';
import { createDocsSource } from './docs/source.ts';
import { createSettingsSource } from './settings/source.ts';
import { createConfluenceSource } from './confluence/index.ts';
import { createSymbolsSource } from './symbols/source.ts';
import { createJiraSource } from './jira/index.ts';
import type { SavedJira } from './jira/saved.ts';
import type { Prepared, Skipped, Step } from './run.ts';
import type { SourcesSettings } from './config.ts';
import { settingsMarks } from './state.ts';
import type { WatermarkStore } from './state.ts';

interface JiraConnection { client: JiraClient; /** the tenant alias or host recorded in `src.tenant` */ tenant: string; /** the site address, when the connection knows it (else sources.jira.site_url) */ siteUrl?: string; /** the connected query, when there is one */ jql?: string; /** the client answers from a saved result (lib/sources/jira/saved.ts): no site is read */ saved?: SavedJira }
export interface SourceDeps {
  /** The read-only Jira client of the connected, trusted site. Throws JiraError: `not_trusted` is a refusal, anything else makes Jira unavailable. */
  jira(): Promise<JiraConnection>;
  /** The trust proof of a canonical target (`ado:ORG`), or null when it is not trusted. */
  proof(target: string): SiteProof | null;
  /** The read-only client bound to one proved target. */
  az(proof: SiteProof): AzClient;
  /** The read-only GitHub client bound to one proved `github:owner/name` target. The token is the value of the environment variable `tokenEnv`, read at the first request only. */
  github?(proof: SiteProof, tokenEnv: string): GhGet;
  /** The git runner; absent: the real one. */
  gitExec?: GitExec;
}

export interface BuildInput {
  settings: SourcesSettings;
  deps: SourceDeps;
  marks: WatermarkStore;
  full: boolean;
  /** `--root` values, absolute: replace the configured roots of git and docs */
  rootOverride: readonly string[];
  /** where a relative configured root and the default root are taken from: the workspace root */
  workspaceRoot: string;
  /** the graph directory: never read as a repository, even when it holds its own .git */
  graphDir: string;
  /** config.json names a `jira.tenant`: the connected alias query is then the Jira scope when sources.jira is absent */
  hasTenant?: boolean;
  /** the ids of the repositories already in the history, for the sources that tie resources and apps to repositories */
  repoIds(): Promise<string[]>;
}

const unconfigured = (what: string): Skipped => ({ skipped: `not configured: add ${what} to config.json`, kind: 'unconfigured' });
const connectLine = (target: string): string => {
  const i = target.indexOf(':'), sys = target.slice(0, i), name = target.slice(i + 1);
  return sys === 'github' ? `plangraph setup connect github --repo ${name}` : sys === 'ado' ? `plangraph setup connect ado --org ${name}` : sys === 'azure' ? `plangraph setup connect azure --subscription ${name}` : `plangraph setup connect ${sys === 'sharepoint' ? 'sharepoint' : 'entra'} --tenant ${name}`;
};
const lowerWin = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
export const inside = (child: string, parent: string): boolean => { const c = lowerWin(path.resolve(child)), p = lowerWin(path.resolve(parent)); return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep); };

/** The source of a repository by the last segment of its id (a bare tag value `acme-api`): the id when exactly one repository has that name, else null. */
export function resolver(ids: readonly string[]): (hint: string) => string | null {
  const by = new Map<string, string[]>();
  for (const id of ids) { const last = (id.split(/[/#:]/).filter(Boolean).pop() ?? id).toLowerCase(); (by.get(last) ?? by.set(last, []).get(last) as string[]).push(id); }
  return (hint) => { const hit = by.get(hint.trim().toLowerCase()); return hit !== undefined && hit.length === 1 ? (hit[0] as string) : null; };
}

/** The tracker key rules of `sources.ado.keys` over the defaults (the pattern is read with the global flag, as the adapter needs). */
export const keyRules = (k: NonNullable<NonNullable<BuildInput['settings']['ado']>['keys']>): KeyRules => ({ pattern: k.pattern === undefined ? DEFAULT_KEYS.pattern : new RegExp(k.pattern, 'g'), tracker: k.tracker ?? DEFAULT_KEYS.tracker, ignore: k.ignore ?? DEFAULT_KEYS.ignore });

/** The project keys a JQL condition names (`project = X`, `project in (A, "B")`); none when it names no project. */
export function projectsOfJql(jql: string): string[] {
  const out = new Set<string>();
  for (const m of jql.matchAll(/\bproject\s*(?:=\s*"?([A-Za-z][A-Za-z0-9_]*)"?|\bin\s*\(([^)]*)\))/gi)) for (const k of (m[1] ?? m[2] ?? '').split(',')) { const key = k.trim().replace(/^["']|["']$/g, '').toUpperCase(); if (/^[A-Z][A-Z0-9_]{0,23}$/.test(key)) out.add(key); }
  return [...out].sort();
}
/** Whether a JQL condition is more than the list of the projects that are read. */
const narrows = (jql: string, projects: readonly string[]): boolean => {
  const named = new Set(projectsOfJql(jql));
  return named.size === 0 || !/^\s*project\s*(?:=\s*"?\w+"?|in\s*\([^)]*\))\s*$/i.test(jql) || projects.some((p) => !named.has(p.toUpperCase()));
};
const withoutOrder = (jql: string): string => jql.replace(/\s+order\s+by\b[\s\S]*$/i, '').trim();

/** The trusted subset of `targets`: their proofs, and a refusal line for each of the others. */
function trusted(deps: SourceDeps, targets: readonly string[]): { proofs: Map<string, SiteProof>; refusals: string[] } {
  const proofs = new Map<string, SiteProof>(), refusals: string[] = [];
  for (const t of targets) {
    const p = deps.proof(t);
    if (p === null) refusals.push(`refused ${oneLine(t, 120)}: not trusted yet; to allow it run: ${connectLine(t)}`); else proofs.set(t, p);
  }
  return { proofs, refusals };
}

export function buildSteps(i: BuildInput): Step[] {
  const { settings: s, deps, marks, full } = i;
  const roots = (configured: readonly string[] | undefined): string[] => (i.rootOverride.length > 0 ? [...i.rootOverride] : configured !== undefined && configured.length > 0 ? configured.map((r) => path.resolve(i.workspaceRoot, r)) : [path.resolve(i.workspaceRoot)]);
  const discover = (root: string): readonly string[] => discoverClones(root).filter((d) => !inside(d, i.graphDir));
  const keys = s.git?.projects ?? s.jira?.projects;

  const jira: Step = {
    id: 'jira',
    async prepare(): Promise<Prepared | Skipped> {
      if (s.jira === undefined && !i.hasTenant) return unconfigured('sources.jira');
      let conn: JiraConnection;
      try { conn = await deps.jira(); } catch (e) {
        if (!(e instanceof JiraError)) throw e;
        return e.code === 'not_trusted' ? { skipped: 'the Jira site is not trusted on this machine', kind: 'refused', lines: [oneLine(e.message, 600)] } : { skipped: oneLine(e.message, 300), kind: 'unavailable', lines: ['plangraph setup doctor'] };
      }
      if (conn.saved !== undefined) {
        const siteUrl = conn.siteUrl ?? s.jira?.siteUrl, allowed = s.jira?.projects, projects = conn.saved.projects.filter((k) => allowed === undefined || allowed.includes(k));
        if (siteUrl === undefined) return { skipped: 'the site address is not known: the saved result carries no webUrl, so set sources.jira.site_url in config.json', kind: 'unavailable' };
        // a saved result is a partial read by nature: every unit is a delta (nothing is marked gone, no open item is closed) and no watermark is stored
        const source = createJiraSource({ client: conn.client, siteUrl, tenant: conn.tenant, projects, saved: conn.saved, since: () => '1970-01-01T00:00:00.000Z' });
        return { id: 'jira', source, note: `jira scope: a saved result, ${conn.saved.issues} issue(s) of project${projects.length === 1 ? '' : 's'} ${projects.join(', ') || '(none)'}; no request is sent`, isDelta: () => true };
      }
      // one scope for both readers: config.json sources.jira wins; else the connected alias query (`setup connect jira --jql`), its project keys read from the query
      const derived = conn.jql === undefined ? '' : withoutOrder(conn.jql);
      const jql = s.jira?.jql ?? (derived !== '' ? derived : undefined);
      const projects = s.jira?.projects ?? (jql === undefined ? undefined : projectsOfJql(jql));
      if (s.jira === undefined && (projects === undefined || !projects.length)) return { skipped: 'the connected query names no project: set sources.jira.projects in config.json', kind: 'unavailable' };
      const note = `jira scope: project${projects?.length === 1 ? '' : 's'} ${projects?.join(', ') ?? '(all visible)'}${jql ? `; query ${oneLine(jql, 200)}` : ''} (${s.jira?.jql !== undefined || s.jira?.projects !== undefined ? 'config.json sources.jira' : 'the connected alias'})`;
      const siteUrl = conn.siteUrl ?? s.jira?.siteUrl;
      if (siteUrl === undefined) return { skipped: 'the site address is not known: set sources.jira.site_url in config.json', kind: 'unavailable' };
      const mark = (unit: string): string => `jira:${conn.tenant}:${unit}`;
      const own = settingsMarks(marks, 'jira:', [jql, projects, s.jira?.remoteLinks]);
      const source = createJiraSource({
        client: conn.client, siteUrl, tenant: conn.tenant,
        ...(projects !== undefined && projects.length ? { projects } : {}), ...(jql !== undefined ? { jql } : {}), ...(s.jira?.remoteLinks !== undefined ? { remoteLinks: s.jira?.remoteLinks } : {}), ...(s.jira?.reconcile !== undefined ? { reconcile: s.jira?.reconcile } : {}), ...(s.jira?.overlapMinutes !== undefined ? { overlapMinutes: s.jira?.overlapMinutes } : {}),
        since: (unit) => own.peek(mark(unit)), // the catalog unit is never asked: the adapter reads it whole and its watermark is never stored
      });
      return {
        id: 'jira', source, note,
        ...(jql !== undefined && narrows(jql, projects ?? []) ? { filter: `only the issues of ${s.jira?.jql !== undefined ? 'sources.jira.jql' : 'the connected Jira query'} are read` } : {}),
        isDelta: (unit) => unit.id !== 'catalog' && own.peek(mark(unit.id)) !== undefined,
        after: (unit) => { const w = source.watermark(unit.id); if (w !== undefined) own.set(mark(unit.id), w); },
      };
    },
  };

  const git: Step = {
    id: 'git',
    async prepare(): Promise<Prepared | Skipped> {
      const options: GitSourceOptions = {
        roots: roots(s.git?.roots), discover, watermarks: marks, full, ...(deps.gitExec !== undefined ? { exec: deps.gitExec } : {}),
        ...(keys !== undefined ? { projects: keys } : {}), ...(s.git?.stats !== undefined ? { stats: s.git.stats } : {}), ...(s.git?.tracker !== undefined ? { tracker: s.git.tracker } : {}),
      };
      const source: GitSource = createGitSource(options);
      return { id: 'git', source, isDelta: (unit) => !full && marks.hit(`git:${unit.id}`) };
    },
  };

  const openapi: Step = {
    id: 'openapi',
    async prepare(): Promise<Prepared | Skipped> {
      const c = s.openapi;
      if (c === undefined) return unconfigured('sources.openapi');
      const source = createOpenapiSource({
        roots: roots(c?.roots ?? s.git?.roots), discover, ...(deps.gitExec !== undefined ? { exec: deps.gitExec } : {}),
        specs: (c?.specs ?? []).map((f) => (typeof f === 'string' ? path.resolve(i.workspaceRoot, f) : { ...f, path: path.resolve(i.workspaceRoot, f.path) })),
        ...(c?.aspnetRoutes !== undefined ? { aspnetRoutes: c.aspnetRoutes } : {}),
        ...(c?.scanClients !== undefined ? { scanClients: c.scanClients } : {}), ...(c?.maxScanFiles !== undefined ? { maxScanFiles: c.maxScanFiles } : {}),
      });
      return { id: 'openapi', source, isDelta: () => false };
    },
  };

  const sql: Step = {
    id: 'sql',
    async prepare(): Promise<Prepared | Skipped> {
      const c = s.sql;
      if (c === undefined) return unconfigured('sources.sql');
      const source = createSqlSource({
        roots: roots(c.roots ?? s.git?.roots), discover, ...(deps.gitExec !== undefined ? { exec: deps.gitExec } : {}),
        projects: c.projects.map((f) => path.resolve(i.workspaceRoot, f)),
        ...(c.defaultSchema !== undefined ? { defaultSchema: c.defaultSchema } : {}), ...(c.scanClients !== undefined ? { scanClients: c.scanClients } : {}),
        ...(c.maxScanFiles !== undefined ? { maxScanFiles: c.maxScanFiles } : {}), ...(c.maxFileBytes !== undefined ? { maxFileBytes: c.maxFileBytes } : {}), ...(c.branches !== undefined ? { branches: c.branches } : {}),
      });
      return { id: 'sql', source, isDelta: () => false };
    },
  };

  // Steps of the sources still to be written: not configured until their owner replaces the body (see docs/research/2026-12-16-enterprise-roadmap.md).
  // Confluence Cloud: the same Atlassian site, trust decision and credentials as Jira (deps.jira()); a site that is not trusted is a refusal that names the `plangraph setup connect jira ...` line.
  const confluence: Step = {
    id: 'confluence',
    async prepare(): Promise<Prepared | Skipped> {
      const c = s.confluence;
      if (c === undefined) return unconfigured('sources.confluence');
      let conn: JiraConnection;
      try { conn = await deps.jira(); } catch (e) {
        if (!(e instanceof JiraError)) throw e;
        return e.code === 'not_trusted' ? { skipped: 'the Atlassian site is not trusted on this machine', kind: 'refused', lines: [oneLine(e.message, 600)] } : { skipped: oneLine(e.message, 300), kind: 'unavailable', lines: ['plangraph setup doctor'] };
      }
      const siteUrl = conn.siteUrl ?? s.jira?.siteUrl;
      const mark = (unit: string): string => `confluence:${conn.tenant}:${unit}`, keysMark = (unit: string): string => `${mark(unit)}:keys`;
      const dueMs = (c.reconcileDays ?? 7) * 86400000;
      const own = settingsMarks(marks, 'confluence:', [c.maxPages, c.bodyFormat, c.maxTextBytes, c.labels, keys, s.git?.tracker]);
      const source = createConfluenceSource({
        client: conn.client, tenant: conn.tenant, spaces: c.spaces, ...(siteUrl !== undefined ? { siteUrl } : {}),
        ...(c.maxPages !== undefined ? { maxPages: c.maxPages } : {}), ...(c.bodyFormat !== undefined ? { bodyFormat: c.bodyFormat } : {}), ...(c.maxTextBytes !== undefined ? { maxTextBytes: c.maxTextBytes } : {}),
        ...(c.labels !== undefined ? { labels: c.labels } : {}), ...(c.overlapMinutes !== undefined ? { overlapMinutes: c.overlapMinutes } : {}),
        ...(keys !== undefined ? { projects: keys } : {}), ...(s.git?.tracker !== undefined ? { tracker: s.git.tracker } : {}),
        since: (unit) => own.peek(mark(unit)),
        reconcile: (unit) => { const t = Date.parse(own.peek(keysMark(unit)) ?? ''); return !Number.isFinite(t) || Date.now() - t >= dueMs; }, // the periodic key pass that finds deleted and moved pages
      });
      return {
        id: 'confluence', source,
        isDelta: (unit) => own.peek(mark(unit.id)) !== undefined,
        after: (unit) => { const w = source.watermark(unit.id), k = source.keyPassAt(unit.id); if (w !== undefined) own.set(mark(unit.id), w); if (k !== undefined) own.set(keysMark(unit.id), k); },
      };
    },
  };

  const symbols: Step = {
    id: 'symbols',
    async prepare(): Promise<Prepared | Skipped> {
      const c = s.symbols;
      if (c === undefined) return unconfigured('sources.symbols');
      const source = createSymbolsSource({
        roots: roots(c.roots ?? s.git?.roots), discover, watermarks: marks, full, ...(deps.gitExec !== undefined ? { exec: deps.gitExec } : {}),
        indexes: c.indexes.map((f) => path.resolve(i.workspaceRoot, f)),
        ...(c.maxSymbols !== undefined ? { maxSymbols: c.maxSymbols } : {}), ...(c.members !== undefined ? { members: c.members } : {}),
      });
      return { id: 'symbols', source, isDelta: (unit) => !full && source.unchanged(unit.id) };
    },
  };

  const catalog: Step = {
    id: 'catalog',
    async prepare(): Promise<Prepared | Skipped> {
      const c = s.catalog;
      if (c === undefined) return unconfigured('sources.catalog');
      const abs = (list: readonly string[] | undefined): string[] => (list ?? []).map((f) => path.resolve(i.workspaceRoot, f));
      const source = createCatalogSource({ roots: roots(c.roots ?? s.git?.roots), discover, ...(deps.gitExec !== undefined ? { exec: deps.gitExec } : {}), files: abs(c.files), sbom: abs(c.sbom), edgeFiles: abs(c.edgeFiles) });
      return { id: 'catalog', source, isDelta: () => false };
    },
  };

  const docs: Step = {
    id: 'docs',
    async prepare(): Promise<Prepared | Skipped> {
      const d = s.docs;
      const own = settingsMarks(marks, 'docs:', [d?.maxDocs, d?.maxTextBytes, d?.textKinds, d?.lastModified, keys, s.git?.tracker], { strict: true });
      const source = createDocsSource({
        roots: roots(d?.roots ?? s.git?.roots), discover, watermarks: own, full, ...(deps.gitExec !== undefined ? { exec: deps.gitExec } : {}),
        ...(keys !== undefined ? { projects: keys } : {}), ...(s.git?.tracker !== undefined ? { tracker: s.git.tracker } : {}),
        ...(d?.maxDocs !== undefined ? { maxDocs: d.maxDocs } : {}), ...(d?.maxTextBytes !== undefined ? { maxTextBytes: d.maxTextBytes } : {}), ...(d?.textKinds !== undefined ? { textKinds: d.textKinds as never } : {}), ...(d?.lastModified !== undefined ? { lastModified: d.lastModified } : {}),
        ...(d?.files?.length ? { files: d.files.map((f) => path.resolve(i.workspaceRoot, f)), aliases: new Map(Object.entries(d.aliases ?? {}).map(([f, as]) => [path.resolve(i.workspaceRoot, f), as])) } : {}),
      });
      return { id: 'docs', source, isDelta: (unit) => !full && marks.hit(`docs:${unit.id}`) };
    },
  };

  const settings: Step = {
    id: 'settings',
    async prepare(): Promise<Prepared | Skipped> {
      const c = s.settings;
      if (c === undefined) return unconfigured('sources.settings');
      const source = createSettingsSource({ roots: roots(c.roots ?? s.git?.roots), discover, watermarks: marks, full, ...(deps.gitExec !== undefined ? { exec: deps.gitExec } : {}), ...(c.maxFiles !== undefined ? { maxFiles: c.maxFiles } : {}) });
      return { id: 'settings', source, isDelta: (unit) => source.unchanged(unit.id) };
    },
  };

  const ado: Step = {
    id: 'ado',
    async prepare(): Promise<Prepared | Skipped> {
      const a = s.ado;
      if (a === undefined) return unconfigured('sources.ado');
      const target = `ado:${a.org}`, t = trusted(deps, [target]), proof = t.proofs.get(target);
      if (proof === undefined) return { skipped: `the organization ${oneLine(a.org, 60)} is not trusted on this machine`, kind: 'refused', lines: [connectLine(target)] };
      const mark = (unit: string): string => `ado:${a.org}:${unit}`;
      const own = settingsMarks(marks, 'ado:', [a.caps, a.keys]);
      const source = adoSource({
        org: a.org, get: deps.az(proof).get, full, watermark: (unit) => own.peek(mark(unit)),
        ...(a.projects !== undefined ? { projects: a.projects } : {}), ...(a.branchStats !== undefined ? { branchStats: a.branchStats } : {}), ...(a.definitions !== undefined ? { definitions: a.definitions } : {}),
        ...(a.caps !== undefined ? { caps: a.caps } : {}), ...(a.keys !== undefined ? { keys: keyRules(a.keys) } : {}),
      });
      return {
        id: 'ado', source,
        isDelta: (_unit, run) => (run as AdoRun | null)?.mode === 'delta',
        after: (unit, run) => { const w = (run as AdoRun).watermark; if (w !== undefined) own.set(mark(unit.id), w); },
      };
    },
  };

  const github: Step = {
    id: 'github',
    async prepare(): Promise<Prepared | Skipped> {
      const g = s.github;
      if (g === undefined) return unconfigured('sources.github');
      if (deps.github === undefined) return { skipped: 'no GitHub client is available here', kind: 'unavailable' };
      const t = trusted(deps, g.repos.map((r) => `github:${r}`));
      const repos = g.repos.filter((r) => t.proofs.has(`github:${r}`));
      if (repos.length === 0) return { skipped: 'no repository of sources.github is trusted on this machine', kind: 'refused', lines: t.refusals.map((l) => l.replace(/^.*run: /, '')) };
      const make = deps.github;
      const mark = (unit: string): string => `github:${unit}`;
      const own = settingsMarks(marks, 'github:', [g.since, g.tracker ?? s.git?.tracker, keys]);
      const source = githubSource({
        repos, get: (r) => make(t.proofs.get(`github:${r}`) as SiteProof, g.tokenEnv), full, watermark: (unit) => own.peek(mark(unit)),
        ...(g.since !== undefined ? { since: g.since } : {}), ...(g.tracker !== undefined ? { tracker: g.tracker } : s.git?.tracker !== undefined ? { tracker: s.git.tracker } : {}),
        ...(keys !== undefined ? { projects: new Set(keys) } : {}),
        deployments: g.deployments !== false, ...(g.maxDeployments !== undefined ? { maxDeployments: g.maxDeployments } : {}),
      });
      return {
        id: 'github', source, refusals: t.refusals, ...(g.since !== undefined ? { filter: 'only the pull requests updated since sources.github.since are read' } : {}),
        isDelta: (_unit, run) => (run as GithubRun | null)?.mode === 'delta',
        after: (unit, run) => { const w = (run as GithubRun).watermark; if (w !== undefined) own.set(mark(unit.id), w); },
      };
    },
  };

  const azure: Step = {
    id: 'azure',
    async prepare(): Promise<Prepared | Skipped> {
      const a = s.azure;
      if (a === undefined) return unconfigured('sources.azure');
      const t = trusted(deps, a.subscriptions.map((g) => `azure:${g}`));
      if (t.proofs.size === 0) return { skipped: 'no subscription of sources.azure is trusted on this machine', kind: 'refused', lines: t.refusals };
      const repos = await i.repoIds();
      const source = azureSource({
        subscriptions: async () => [...t.proofs.keys()].map((k) => k.slice('azure:'.length)),
        client: (id) => deps.az(t.proofs.get(`azure:${id.toLowerCase()}`) as SiteProof),
        resolveRepo: resolver(repos), swapsSince: (key) => marks.peek(key),
        ...(a.envRules !== undefined ? { envRules: a.envRules } : {}), ...(a.concurrency !== undefined ? { concurrency: a.concurrency } : {}),
      });
      // the resource list is read whole every time (never a delta); only the activity log of each app is read from where the last read ended
      return { id: 'azure', source, isDelta: () => false, refusals: t.refusals, after: (_unit, run) => { for (const [k, v] of Object.entries((run as AzureRun).watermarks)) marks.set(k, v); } };
    },
  };

  const entra: Step = {
    id: 'entra',
    async prepare(): Promise<Prepared | Skipped> {
      const e = s.entra;
      if (e === undefined) return unconfigured('sources.entra');
      const t = trusted(deps, e.tenants.map((x) => `entra:${x.tenant}`));
      const tenants = e.tenants.filter((x) => t.proofs.has(`entra:${x.tenant}`));
      if (tenants.length === 0) return { skipped: 'no tenant of sources.entra is trusted on this machine', kind: 'refused', lines: t.refusals };
      const repos = await i.repoIds();
      const source = entraSource({ tenants, client: (tenant) => deps.az(t.proofs.get(`entra:${tenant.toLowerCase()}`) as SiteProof), repoHints: { repos } });
      return { id: 'entra', source, isDelta: () => false, refusals: t.refusals };
    },
  };

  const sharepoint: Step = {
    id: 'sharepoint',
    async prepare(): Promise<Prepared | Skipped> {
      const p = s.sharepoint;
      if (p === undefined) return unconfigured('sources.sharepoint');
      const target = `sharepoint:${p.tenant}`, t = trusted(deps, [target]), proof = t.proofs.get(target);
      if (proof === undefined) return { skipped: `the tenant ${oneLine(p.tenant, 60)} is not trusted for SharePoint on this machine`, kind: 'refused', lines: [connectLine(target)] };
      const own = settingsMarks(marks, 'sharepoint', [p.maxFiles, p.maxTextBytes, s.git?.tracker, keys]);
      const source = sharepointSource({
        tenant: p.tenant, sites: p.sites, client: deps.az(proof), full, watermark: (key) => own.peek(key),
        ...(p.maxFiles !== undefined ? { maxFiles: p.maxFiles } : {}), ...(p.maxTextBytes !== undefined ? { maxTextBytes: p.maxTextBytes } : {}),
        ...(s.git?.tracker !== undefined ? { tracker: s.git.tracker } : {}), ...(keys !== undefined ? { projects: keys } : {}),
      });
      return {
        id: 'sharepoint', source,
        isDelta: (_unit, run) => (run as SharepointRun | null)?.mode === 'delta',
        after: (_unit, run) => { for (const [k, v] of Object.entries((run as SharepointRun).watermarks)) own.set(k, v); },
      };
    },
  };

  return [jira, git, docs, settings, openapi, sql, catalog, symbols, confluence, sharepoint, ado, github, azure, entra];
}
