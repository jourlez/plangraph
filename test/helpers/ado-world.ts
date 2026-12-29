// A fake Azure DevOps for the adapter tests: the "acme" fixture (test/fixtures/acme/ado, shapes marked assumed) answered through the REAL read-only
// client (lib/fetch/az.ts makeAzClient with an org scope), so every URL the adapter builds passes the host, path and secret rules. No network.
import fs from 'node:fs';
import path from 'node:path';
import { makeAzClient } from '../../lib/fetch/az.ts';
import type { AzClient } from '../../lib/fetch/az.ts';
import type { IdentityObservation, SourceContext } from '../../lib/sources/port.ts';

type O = Record<string, any>;
const DIR = path.join(import.meta.dirname, '../fixtures/acme/ado');
const read = (f: string): O => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')) as O;
export const ASOF = '2026-06-15T00:00:00.000Z';
export const ORG = 'acme';
export const PROJECT = 'platform';

export interface World {
  get: AzClient['get'];
  /** every URL requested, in order */
  calls: string[];
  /** make requests whose URL matches answer with this HTTP status (an error body) */
  fail(re: RegExp, status: number): void;
  clear(): void;
  /** replace an answer: the function gets the parsed URL and returns the JSON body, or undefined to fall through */
  override(fn: (u: URL) => unknown): void;
  prs: O[];
}

export function ctxFor(observed: IdentityObservation[] = []): SourceContext {
  return { now: () => new Date(ASOF), person: (o) => { observed.push(o); const raw = (o.name ?? o.email ?? o.id ?? 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); return `person:${raw || 'unknown'}`; } };
}

export function adoWorld(opts: { extraPrs?: O[] } = {}): World {
  const projects = read('projects.json'), repos = read('repositories.json'), pipelines = read('pipelines.json'), runs = read('pipeline-runs.json'), threads = read('pullrequest-threads.json'), manifests = read('repo-manifests.json');
  const prs: O[] = [...read('pullrequests.json').value, ...(opts.extraPrs ?? [])];
  const calls: string[] = [], fails: Array<[RegExp, number]> = [], overrides: Array<(u: URL) => unknown> = [];
  const repoByGuid = new Map<string, O>(repos.value.map((r: O) => [r.id, r]));
  const repoByName = new Map<string, O>(repos.value.map((r: O) => [r.name, r]));
  const builds = Object.values(runs.byPipelineId as O).flatMap((l: O) => l.value.map((r: O) => ({ id: r.id, buildNumber: r.name, status: 'completed', result: r.result, finishTime: r.finishedDate, queueTime: r.createdDate, definition: { id: r.pipeline.id }, sourceBranch: r.resources.repositories.self.refName, reason: 'individualCI', startTime: r.createdDate, sourceVersion: r.resources.repositories.self.version, requestedFor: { displayName: 'Ana Torres', uniqueName: 'ana.torres@acme.example', id: 'u-ana' } })));
  const page = (u: URL, items: O[]): O => { const top = Number(u.searchParams.get('$top') ?? items.length), skip = Number(u.searchParams.get('$skip') ?? 0); return { count: items.length, value: items.slice(skip, skip + top) }; };

  const answer = (u: URL): unknown => {
    for (const o of overrides) { const r = o(u); if (r !== undefined) return r; }
    const p = decodeURIComponent(u.pathname).replace(/^\/acme\//, '');
    let m: RegExpExecArray | null;
    if (p === '_apis/projects') return page(u, projects.value);
    if ((m = /^_apis\/projects\/(.+)$/.exec(p))) return projects.value.find((x: O) => x.name === m![1]);
    if (p === `${PROJECT}/_apis/git/repositories`) return { count: repos.value.length, value: repos.value };
    if ((m = /^platform\/_apis\/git\/repositories\/([^/]+)\/stats\/branches$/.exec(p))) {
      const r = repoByGuid.get(m[1]!)!;
      if (r.isDisabled) return { __status: 404 };
      const c = (sha: string, d: string): O => ({ commitId: sha, author: { name: 'Ana Torres', email: 'ana.torres@acme.example', date: d }, committer: { name: 'Ana Torres', email: 'ana.torres@acme.example', date: d } });
      return { count: 2, value: [{ name: 'main', isBaseVersion: true, aheadCount: 0, behindCount: 0, commit: c(`${r.name}-head`, '2026-06-10T08:00:00Z') }, { name: 'feature/old', aheadCount: 3, behindCount: 40, commit: c(`${r.name}-old`, '2026-01-02T08:00:00Z') }] };
    }
    if (p === 'platform/_apis/policy/configurations') {
      const api = repoByName.get('acme-api')!;
      return { count: 2, value: [
        { id: 36, isEnabled: true, isBlocking: true, isDeleted: false, type: { id: 'fa4e907d-c16b-4a4c-9dfa-4906e5d171dd', displayName: 'Minimum number of reviewers' }, settings: { minimumApproverCount: 2, creatorVoteCounts: false, scope: [{ repositoryId: api.id, refName: 'refs/heads/main', matchKind: 'Exact' }] } },
        { id: 37, isEnabled: true, isBlocking: false, isDeleted: false, type: { id: '0609b952-1397-4640-95ec-e00a01b2c241', displayName: 'Build' }, settings: { buildDefinitionId: 1, scope: [{ repositoryId: null, refName: 'refs/heads/release', matchKind: 'Prefix' }] } },
      ] };
    }
    if (p === 'platform/_apis/pipelines') return { count: pipelines.value.length, value: pipelines.value.map((x: O) => ({ id: x.id, name: x.name, folder: x.folder, revision: x.revision })) };
    if ((m = /^platform\/_apis\/build\/definitions\/(\d+)$/.exec(p))) {
      const d = pipelines.value.find((x: O) => x.id === Number(m![1]))!;
      return { id: d.id, name: d.name, path: d.folder, queueStatus: 'enabled', process: { type: 2, yamlFilename: d.configuration.path }, repository: { id: d.configuration.repository.id, type: 'TfsGit', name: d.configuration.repository.name, defaultBranch: 'refs/heads/main' },
        triggers: [{ triggerType: 'continuousIntegration', branchFilters: ['+refs/heads/main'] }, { triggerType: 'schedule', schedules: [{ startHours: 2, startMinutes: 30, branchFilters: ['+refs/heads/main'] }] }], variables: { Token: { value: 'must-never-be-stored', isSecret: false } } };
    }
    if (p === 'platform/_apis/build/builds') { const min = Date.parse(u.searchParams.get('minTime') ?? '1970-01-01'); return { count: builds.length, value: builds.filter((b: O) => Date.parse(b.finishTime) >= min) }; }
    if ((m = /^platform\/_apis\/git\/repositories\/([^/]+)\/items$/.exec(p))) {
      const r = repoByGuid.get(m[1]!)!, files = manifests.byRepo[r.name] as O | undefined, file = String(u.searchParams.get('path') ?? '').replace(/^\//, '');
      return files?.[file] === undefined ? { __status: 404 } : { path: `/${file}`, content: files[file] };
    }
    if ((m = /^platform\/_apis\/git\/repositories\/([^/]+)\/pullrequests$/.exec(p))) {
      const r = repoByGuid.get(m[1]!)!, status = u.searchParams.get('searchCriteria.status') ?? 'active';
      const since = u.searchParams.get('searchCriteria.minTime');
      let list = prs.filter((x) => x.repository.name === r.name);
      if (status === 'active') list = list.filter((x) => x.status === 'active');
      else if (status === 'completed' || status === 'abandoned') list = list.filter((x) => x.status === status && (since === null || Date.parse(x.closeDate ?? x.closedDate) >= Date.parse(since)));
      return page(u, [...list].sort((a, b) => b.pullRequestId - a.pullRequestId));
    }
    if ((m = /^platform\/_apis\/git\/repositories\/([^/]+)\/pullrequests\/(\d+)\/(threads|commits|workitems)$/.exec(p))) {
      const pr = prs.find((x) => x.pullRequestId === Number(m![2]))!;
      if (m[3] === 'threads') { const t = threads.byPullRequestId[String(pr.pullRequestId)]; return { count: t?.count ?? 0, value: t?.value ?? [] }; }
      if (m[3] === 'commits') return { count: 1, value: [{ commitId: pr.lastMergeSourceCommit?.commitId ?? `sha-${pr.pullRequestId}`, comment: `${pr.title} (commit)`, author: { name: 'Ana Torres', email: 'ana.torres@acme.example', date: pr.creationDate } }] };
      return { count: 0, value: [] };
    }
    return { __status: 404 };
  };

  const fetchImpl = async (url: string): Promise<Response> => {
    calls.push(url);
    const f = fails.find(([re]) => re.test(url));
    if (f) return new Response(JSON.stringify({ message: 'denied' }), { status: f[1] });
    const body = answer(new URL(url)) as O | undefined;
    if (body && body.__status) return new Response(JSON.stringify({ message: 'not found' }), { status: body.__status });
    return new Response(JSON.stringify(body ?? {}), { status: 200 });
  };
  const client = makeAzClient({
    tokens: { get: async () => 'FAKE-token-for-tests-0123456789', forget: () => {} },
    scope: (host, p) => (host === 'dev.azure.com' && p.startsWith(`/${ORG}/`) ? null : 'out of scope'),
    fetchImpl, sleep: async () => {}, random: () => 0.5,
  });
  return { get: client.get, calls, prs, fail: (re, status) => { fails.push([re, status]); }, clear: () => { fails.length = 0; overrides.length = 0; }, override: (fn) => { overrides.push(fn); } };
}
