// Synthetic history rows (no company data): one valid draft of every kind, and the generator of the acceptance dataset of the 3.0 design
// (about 8,000 work items with detail rows of about 10 KB, 130,000 commits, 10,000 edges, 171 repos, 250 resources). Drafts are what an
// adapter hands lib/history writeHistoryRows: the envelope without `seen`, `first_seen` and `h`.
import crypto from 'node:crypto';
import { KIND_NAMES } from '../../lib/history/kinds.ts';
import type { Row } from '../../lib/history/kinds.ts';

export const SEEN = '2026-12-15T00:00:00.000Z';
const src = (system: string, n: string): Row => ({ system, tenant: 'acme', native_id: n, url: `https://tracker.example/${n}` });
const person = (i: number): string => `person:dev-${i % 40}`;
const iso = (i: number): string => new Date(Date.UTC(2020, 0, 1) + i * 3_600_000).toISOString();
const sha = (i: number): string => crypto.createHash('sha1').update(`c${i}`).digest('hex');
const WORDS = 'order payment ship address login token refund account invoice stock sync retry queue cache index report export import webhook'.split(' ');
/** About `n` characters of repeatable words (the same i gives the same text). */
export const text = (i: number, n: number): string => { let s = ''; for (let k = i; s.length < n; k++) s += `${WORDS[(k * 7 + i) % WORDS.length]} `; return s.slice(0, n); };

export const repoId = (i: number): string => `azure-devops/acme/proj${i % 7}/repo-${i}`;
export const workKey = (project: string, n: number): string => `${project}-${n}`;

export function workItem(project: string, n: number): Row {
  const key = workKey(project, n);
  return { v: 1, kind: 'work_item', id: `jira:${key}`, src: src('jira', `${n}`), tracker: 'jira', project, key, type: n % 9 === 0 ? 'Bug' : 'Story', status: n % 3 ? 'Done' : 'In UAT', status_category: n % 3 ? 'done' : 'indeterminate',
    summary: `${text(n, 60)}`, created: iso(n), updated: iso(n + 50), assignee: person(n), reporter: person(n + 1), labels: n % 5 ? [] : ['backend'], components: [], fix_versions: [], affects_versions: [], sprints: [`jira:${1000 + (n % 50)}`], subtasks: [],
    parent: n % 11 === 0 && n > 11 ? `jira:${project}-${n - 11}` : null, links: [], custom: { Team: 'Core' }, counts: { comments: 6, changes: 12, attachments: 0, worklogs: 0, remote_links: 0 } };
}
/** A detail row of about `bytes` characters: a description and 6 comments. */
export function workItemDetail(project: string, n: number, bytes = 10_000): Row {
  const each = Math.floor(bytes / 8);
  return { v: 1, kind: 'work_item_detail', id: `jira:${workKey(project, n)}`, src: src('jira', `${n}`), description: text(n, each * 2),
    comments: Array.from({ length: 6 }, (_, k) => ({ id: `${n}${k}`, author: person(n + k), created: iso(n + k), body: text(n + k, each) })), changelog: Array.from({ length: 12 }, (_, k) => ({ id: `${n}c${k}`, author: person(n), created: iso(n + k), items: [{ field: 'status', from: 'To Do', to: 'Done' }] })),
    attachments: [], worklogs: [], remote_links: [] };
}
export function commit(r: number, i: number): Row {
  const repo = repoId(r), s = sha(r * 1_000_000 + i);
  return { v: 1, kind: 'commit_ref', id: `${repo}@${s}`, src: { system: 'git' }, repo, sha: s, date: iso(i * 30 + r), author: person(i), subject: text(i, 50), work_items: i % 4 === 0 ? [`jira:ST-${i % 5000}`] : [], files_changed: 1 + (i % 9), insertions: i % 50, deletions: i % 20 };
}
export function repo(i: number): Row {
  return { v: 1, kind: 'repo', id: repoId(i), src: { system: 'ado', tenant: 'acme' }, host: 'azure-devops', org: 'acme', project: `proj${i % 7}`, name: `repo-${i}`, default_branch: 'main', disabled: false, commit_count: 760, build: { frameworks: [i % 2 ? 'net6.0' : 'net8.0'], package_managers: ['nuget'] }, packages: [{ ecosystem: 'nuget', name: 'Vendor.Package', spec: `1.${i % 10}.0`, scope: 'prod', file: 'a.csproj' }] };
}
export function edge(i: number, repos = 171): Row {
  const type = i % 3 === 0 ? 'touches' : i % 3 === 1 ? 'pins' : 'relates', from = type === 'touches' ? `jira:ST-${i % 5000}` : repoId(i % repos), to = type === 'touches' ? repoId((i * 7) % repos) : type === 'pins' ? `nuget:Vendor.Package@${i % 10}` : `jira:ST-${(i + 1) % 5000}`;
  return { v: 1, kind: 'edge', id: `${type}|${from}|${to}`, src: { system: 'plangraph' }, type, from, to, evidence: [{ kind: 'commit_key', ref: sha(i), weight: 1 }], confidence: i % 2 ? 'deterministic' : 'inferred', confidence_history: [] };
}
export function resource(i: number): Row {
  return { v: 1, kind: 'resource', id: `azure:sub${i % 3}/APP-${i}`, src: { system: 'azure', tenant: 'acme' }, provider: 'azure', account: `sub${i % 3}`, group: `rg-${i % 20}`, type: 'Microsoft.Web/sites', name: `APP-${i}`, state: 'Running', env: i % 2 ? 'prod' : 'nonprod', runtime: { stack: 'dotnet', version: '6', model: 'in-process' }, settings: ['A', 'B'] };
}

const TIME = '2026-11-04T15:20:02.282Z';
/** One valid draft of every kind (the doc test and the validator tests walk this table). */
export const SAMPLES: Readonly<Record<string, Row>> = {
  work_item: workItem('ST', 5469),
  work_item_detail: workItemDetail('ST', 5469, 800),
  sprint: { v: 1, kind: 'sprint', id: 'jira:1587', src: src('jira', '1587'), name: 'Sprint 7', board: 'jira:12', state: 'closed', start: TIME, end: TIME },
  board: { v: 1, kind: 'board', id: 'jira:12', src: src('jira', '12'), name: 'ST board', type: 'scrum', projects: ['ST'] },
  release: { v: 1, kind: 'release', id: 'jira:21433', src: src('jira', '21433'), project: 'ST', name: '2026.11', released: true, release_date: '2026-11-04' },
  person: { v: 1, kind: 'person', id: 'person:jane-doe', src: { system: 'plangraph' }, display_name: 'Jane Doe', aliases: ['jdoe'], active: true, bot: false },
  repo: repo(1),
  commit_ref: commit(1, 1),
  pull_request: { v: 1, kind: 'pull_request', id: `${repoId(1)}#12`, src: { system: 'ado' }, repo: repoId(1), title: 'Fix it', state: 'completed', created: TIME, work_items: ['jira:ST-1'], reviewers: [{ person: 'person:jane-doe', vote: 10 }] },
  pipeline: { v: 1, kind: 'pipeline', id: 'ado:77', src: { system: 'ado' }, project: 'proj1', name: 'ci', repo: repoId(1), runs: [{ window_days: 30, total: 10, succeeded: 9, failed: 1 }] },
  package: { v: 1, kind: 'package', id: 'nuget:Vendor.Package', src: { system: 'nuget' }, ecosystem: 'nuget', name: 'Vendor.Package', internal: false },
  resource: resource(1),
  account: { v: 1, kind: 'account', id: 'azure:sub1', src: { system: 'azure' }, provider: 'azure', name: 'Sub 1', account_kind: 'subscription', readable: true },
  doc: { v: 1, kind: 'doc', id: `${repoId(1)}:docs/plan.md`, src: { system: 'git' }, repo: repoId(1), path: 'docs/plan.md', doc_kind: 'plan', title: 'Plan', headings: ['A'], size: 10, text: '# Plan' },
  decision: { v: 1, kind: 'decision', id: 'decision:one', src: { system: 'docs' }, text: 'Use X', status: 'accepted', affects: ['jira:ST-1'] },
  edge: edge(1),
  open_item: { v: 1, kind: 'open_item', id: 'open:1', src: { system: 'plangraph' }, class: 'access', text: 'no access', needs: 'Reader role', subject: 'azure:sub1', opened: TIME, status: 'open' },
  source_run: { v: 1, kind: 'source_run', id: 'run:1', src: { system: 'plangraph' }, source: 'jira', started: TIME, finished: TIME, tool: { name: 'plangraph', version: '3.0.0' }, mode: 'full', counts: { fetched: 1, added: 1, changed: 0, gone: 0 }, reconcile: { expected: 1, actual: 1, exclusions: [], ok: true } },
  directory: { v: 1, kind: 'directory', id: 'entra:aaaa1111', src: { system: 'entra' }, tenant_id: 'aaaa1111', name: 'Brand A', brand: 'a', env: 'prod', directory_kind: 'customer', status: 'active', readable: true },
  app_registration: { v: 1, kind: 'app_registration', id: 'entra:c1', src: { system: 'entra' }, client_id: 'c1', display_name: 'Portal SPA', role: 'spa', redirect_uris: [{ uri: 'https://a.example/cb', host_kind: 'front-door' }], checks: [{ name: 'fake user', method: 'POST', result: 'rejected', at: TIME }], notes: [{ text: 'do not reuse' }] },
  user_flow: { v: 1, kind: 'user_flow', id: 'entra:flow1', src: { system: 'entra' }, name: 'signup', type: 'signup', app_registrations: ['entra:c1'] },
  access_policy: { v: 1, kind: 'access_policy', id: 'entra:ap1', src: { system: 'entra' }, name: 'mfa', state: 'enabled', target: 'all staff' },
  project: { v: 1, kind: 'project', id: 'jira:ST', src: src('jira', 'ST'), key: 'ST', name: 'Acme Platform', lead: 'person:jane-doe', issue_types: ['Story', 'Bug'] },
  workflow: { v: 1, kind: 'workflow', id: 'jira:wf1', src: src('jira', 'wf1'), name: 'Default', statuses: [{ name: 'To Do' }, { name: 'Done', category: 'done' }], transitions: [{ name: 'Start', from: ['To Do'], to: 'Done' }] },
  field: { v: 1, kind: 'field', id: 'jira:customfield_10020', src: src('jira', 'customfield_10020'), name: 'Sprint', type: 'array', custom: true },
  api_operation: { v: 1, kind: 'api_operation', id: 'local/specs:/s/orders.json#GET /api/orders/{id}', src: src('openapi', 'GET /api/orders/{id}'), spec: 'local/specs:/s/orders.json', method: 'GET', path: '/api/orders/{id}', operation_id: 'getOrder', summary: 'Get one order', tags: ['orders'], deprecated: false, spec_title: 'Orders', spec_version: '2.3', servers: ['https://api.acme.test'] },
  symbol: { v: 1, kind: 'symbol', id: 'acme/orders:index.scip#scip-dotnet nuget Acme.Orders 1.0.0 Acme.Orders/OrderService#', src: src('symbols', 'scip-dotnet nuget Acme.Orders 1.0.0 Acme.Orders/OrderService#'), index: 'acme/orders:index.scip', symbol: 'scip-dotnet nuget Acme.Orders 1.0.0 Acme.Orders/OrderService#', name: 'OrderService', symbol_kind: 'type', member: false, file: 'src/OrderService.cs', repo: 'github.com/acme/orders', language: 'csharp', implements: ['Acme.Orders/IOrderService#'], documentation: 'Places orders.' },
  data_object: { v: 1, kind: 'data_object', id: 'local/shop-db:db/Shop.sqlproj#dbo.orders', src: { system: 'sql' }, database: 'local/shop-db:db/Shop.sqlproj', schema: 'dbo', name: 'Orders', full_name: 'dbo.Orders', object_kind: 'table', repo: 'local/shop-db', file: 'db/Tables/Orders.sql' },
  deployment: { v: 1, kind: 'deployment', id: 'azure:sub1/APP-1@5f2c9d0e', src: { system: 'azure' }, resource: 'azure:sub1/APP-1', at: TIME, finished: TIME, tool: 'VSTS', state: 'Succeeded', active: true, commit: 'a'.repeat(40), branch: 'main', build: { system: 'azure-devops', org: 'acme', project: 'proj1', id: '2001', number: '20261104.1' } },
  pipeline_run: { v: 1, kind: 'pipeline_run', id: 'ado:acme/proj1/run/2001', src: { system: 'ado' }, pipeline: 'ado:77', project: 'proj1', org: 'acme', build: '2001', number: '20261104.1', result: 'succeeded', started: TIME, finished: TIME, commit: 'a'.repeat(40), branch: 'main', reason: 'individualCI', requested_for: 'person:jane-doe' },
  setting: { v: 1, kind: 'setting', id: 'setting:Smtp:Host', src: { system: 'settings' }, name: 'Smtp:Host' },
};
if (Object.keys(SAMPLES).length !== KIND_NAMES.length) throw new Error('SAMPLES must have one draft per kind');

/** The sizes of the acceptance dataset of the design (section 11), or a scaled-down copy of it. */
export interface Shape { workItems: number; detailBytes: number; commits: number; edges: number; repos: number; resources: number }
export const ACCEPTANCE: Shape = { workItems: 8000, detailBytes: 10_000, commits: 130_000, edges: 10_000, repos: 171, resources: 250 };
export const scaled = (div: number): Shape => ({ workItems: Math.round(ACCEPTANCE.workItems / div), detailBytes: ACCEPTANCE.detailBytes, commits: Math.round(ACCEPTANCE.commits / div), edges: Math.round(ACCEPTANCE.edges / div), repos: Math.max(3, Math.round(ACCEPTANCE.repos / div)), resources: Math.max(3, Math.round(ACCEPTANCE.resources / div)) });

/** The drafts of every kind of the shape, in chunks a writer takes one call each: [kind, rows]. */
export function* chunks(shape: Shape, size = 5000): Generator<[string, Row[]]> {
  const flush = function* (kind: string, rows: Row[]): Generator<[string, Row[]]> { for (let i = 0; i < rows.length; i += size) yield [kind, rows.slice(i, i + size)]; };
  const projects = ['ST', 'SE', 'SDH'];
  const mk = (f: (p: string, n: number) => Row): Row[] => Array.from({ length: shape.workItems }, (_, i) => f(projects[i % 3] as string, Math.floor(i / 3) + 1));
  yield* flush('repo', Array.from({ length: shape.repos }, (_, i) => repo(i)));
  yield* flush('work_item', mk(workItem));
  yield* flush('work_item_detail', mk((p, n) => workItemDetail(p, n, shape.detailBytes)));
  const perRepo = Math.floor(shape.commits / shape.repos);
  for (let r = 0; r < shape.repos; r++) yield* flush('commit_ref', Array.from({ length: perRepo }, (_, i) => commit(r, i)));
  const edges = new Map<string, Row>();
  for (let i = 0; edges.size < shape.edges; i++) { const e = edge(i, shape.repos); edges.set(e.id as string, e); }
  yield* flush('edge', [...edges.values()]);
  yield* flush('resource', Array.from({ length: shape.resources }, (_, i) => resource(i)));
}
