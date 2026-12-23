// The Azure DevOps endpoints the adapter reads (api-version 7.1), GET only, through an injected client (lib/fetch/az.ts azRunner or a fake).
// Every URL is built here from an organization, a project and ids; nothing an answer says is followed. Paths that carry secrets (variable
// groups, service connections, secure files, tokens) are never built: lib/fetch/az.ts refuses them as well.
import { azPages } from '../../fetch/az.ts';
import type { AzClient, AzPaging } from '../../fetch/az.ts';
import { arr, obj, str } from './map.ts';
import type { J } from './map.ts';

const API_VERSION = '7.1';
const ORG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface PrQuery { status: 'all' | 'active' | 'completed' | 'abandoned'; /** only pull requests closed at or after this instant (status completed or abandoned: an active one has no closed time) */ closedSince?: string }

export interface AdoApi {
  readonly org: string;
  projects(): Promise<J[]>;
  project(name: string): Promise<J>;
  repositories(project: string): Promise<J[]>;
  branchStats(project: string, repoGuid: string): Promise<J[]>;
  policies(project: string): Promise<J[]>;
  pipelines(project: string): Promise<J[]>;
  buildDefinition(project: string, id: number): Promise<J>;
  builds(project: string, minTime: string, maxPages: number): Promise<J[]>;
  fileText(project: string, repoGuid: string, path: string, branch: string | undefined): Promise<string | undefined>;
  pullRequests(project: string, repoGuid: string, q: PrQuery): Promise<J[]>;
  prThreads(project: string, repoGuid: string, n: number): Promise<J[]>;
  prCommits(project: string, repoGuid: string, n: number): Promise<J[]>;
  prWorkItems(project: string, repoGuid: string, n: number): Promise<J[]>;
}

export function makeAdoApi(org: string, get: AzClient['get'], apiVersion: string = API_VERSION): AdoApi {
  if (!ORG_RE.test(org)) throw new Error('ado: the organization name must be letters, digits, dot, dash or underscore');
  const e = encodeURIComponent;
  const q = (params: Record<string, string | number | undefined> = {}): string => `?api-version=${apiVersion}${Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => `&${k}=${e(String(v))}`).join('')}`;
  const root = `https://dev.azure.com/${e(org)}`;
  const at = (project: string | undefined, path: string, params?: Record<string, string | number | undefined>): string => `${root}/${project === undefined ? '' : `${e(project)}/`}_apis/${path}${q(params)}`;
  const one = async (url: string): Promise<unknown> => (await get(url)).json;
  const list = async (url: string): Promise<J[]> => { const j = await one(url); return arr(Array.isArray(j) ? j : obj(j).value); };
  const paged = async (url: string, style: AzPaging, pageSize: number, maxPages?: number): Promise<J[]> => {
    const out: J[] = [];
    for await (const p of azPages(get, url, style, { pageSize, ...(maxPages !== undefined ? { maxPages } : {}) })) out.push(...arr(p.items));
    return out;
  };
  const git = (project: string, repo: string, rest: string, params?: Record<string, string | number | undefined>): string => at(project, `git/repositories/${e(repo)}/${rest}`, params);

  const impl: AdoApi = {
    org,
    projects: () => paged(`${root}/_apis/projects${q()}`, 'ado-skip', 100),
    project: async (name) => obj(await one(at(undefined, `projects/${e(name)}`))),
    repositories: (project) => list(at(project, 'git/repositories')),
    branchStats: (project, repo) => list(git(project, repo, 'stats/branches')),
    policies: (project) => paged(at(project, 'policy/configurations'), 'ado-token', 1000),
    pipelines: (project) => paged(at(project, 'pipelines'), 'ado-token', 1000),
    buildDefinition: async (project, id) => obj(await one(at(project, `build/definitions/${id}`))),
    builds: (project, minTime, maxPages) => paged(at(project, 'build/builds', { statusFilter: 'completed', queryOrder: 'finishTimeDescending', minTime }), 'ado-token', 1000, maxPages),
    fileText: async (project, repo, path, branch) => {
      const j = obj(await one(git(project, repo, 'items', { path, includeContent: 'true', $format: 'json', ...(branch !== undefined ? { 'versionDescriptor.version': branch, 'versionDescriptor.versionType': 'branch' } : {}) })));
      return str(j.content);
    },
    pullRequests: (project, repo, pq) => paged(git(project, repo, 'pullrequests', { 'searchCriteria.status': pq.status, ...(pq.closedSince !== undefined ? { 'searchCriteria.queryTimeRangeType': 'closed', 'searchCriteria.minTime': pq.closedSince } : {}) }), 'ado-skip', 1000),
    prThreads: (project, repo, n) => list(git(project, repo, `pullrequests/${n}/threads`)),
    prCommits: (project, repo, n) => paged(git(project, repo, `pullrequests/${n}/commits`), 'ado-token', 100),
    prWorkItems: (project, repo, n) => list(git(project, repo, `pullrequests/${n}/workitems`)),
  };
  return Object.freeze(impl);
}
