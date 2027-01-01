// plangraph ingest source, end to end through main() against the synthetic acme world: all six sources (Jira, git, docs, Azure DevOps, Azure, Entra) into a temp workspace graph with
// injected fakes for every service (no network, no real credential, no real az), the trust model as in production (a target is read only after `trust`), then `check` clean, a row count
// per kind, a rerun that changes nothing, the identity pass (people, privacy policy, no dangling person id), watermarks, --full, --dry-run, --unit, --root, the refusals and failures.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import type { ContextOptions } from '../src/context.ts';
import { proveTrusted, trust } from '../lib/fetch/trust.ts';
import type { AzClient } from '../lib/fetch/az.ts';
import { checkHistory } from '../lib/history/check.ts';
import { KIND_NAMES, readHistory } from '../lib/history/index.ts';
import { JiraError } from '../lib/jira/error.ts';
import type { SourceDeps } from '../lib/sources/build.ts';
import { ACME_ASOF, buildAcmeRepos } from './helpers/acme.ts';
import { adoWorld } from './helpers/ado-world.ts';
import { fakeArm } from './helpers/azure-arm-fake.ts';
import type { FakeOpts } from './helpers/azure-arm-fake.ts';
import { acmeWorld } from './sources-entra-world.ts';
import { doubleClient, jiraDouble, SITE } from './sources-jira-double.ts';
import './helpers/account-home.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-src-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
const SUBS = ['875e4e61-beb3-4392-a4b7-f207d0a83614', '8c5f4ea9-4050-4861-a8d9-9a9f2d3178e8', 'e6a859a0-c15a-4d32-a739-030dfc71b1e2'];
const EMPTY_STDIN = { isTTY: false, read: (): string => '', readLine: (): string => '', readTty: (): string => '' };
const SOURCE_ORDER = ['jira', 'git', 'docs', 'ado', 'azure', 'entra'];

type Json = Record<string, any>;
interface Result { code: number; out: string[]; err: string[]; data: Json }
interface Worlds { jira: ReturnType<typeof jiraDouble>; ado: ReturnType<typeof adoWorld>; entra: ReturnType<typeof acmeWorld> }
interface Rig {
  ws: string; dir: string; env: Record<string, string>; deps: SourceDeps; worlds: Worlds; calls: string[];
  depsWith(arm?: FakeOpts): SourceDeps;
  run(argv: string[], opts?: { deps?: SourceDeps }): Promise<Result>;
  config(patch: Record<string, unknown>): void;
  live(kind: string): Json[];
  tree(skipRunLog?: boolean): Record<string, string>;
  tenants: Array<{ tenant: string; label: string; brand?: string; env: string }>;
}

function rig(opts: { trustAll?: boolean } = {}): Rig {
  const ws = tmp(), cfgDir = tmp(), home = tmp();
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', HOME: home, PLANGRAPH_CONFIG_DIR: cfgDir, PLANGRAPH_STRICT_OUT: '1', TZ: 'UTC', LC_ALL: 'C', ...GIT_ENV };
  fs.writeFileSync(path.join(ws, '.plangraphrc'), '{}\n'); // a workspace marker: the folder is not a repository, so the default root scans for the clones below it
  const repos = buildAcmeRepos(ws);
  git(repos.api, 'remote', 'add', 'origin', 'https://dev.azure.com/acme/platform/_git/acme-api');
  git(repos.web, 'remote', 'add', 'origin', 'https://dev.azure.com/acme/platform/_git/acme-web');
  const worlds: Worlds = { jira: jiraDouble(), ado: adoWorld(), entra: acmeWorld() }, calls: string[] = [];
  const wrap = (get: AzClient['get'], target: string): AzClient => ({ get: (u, o) => { calls.push(`${target} ${new URL(u).pathname}`); return get(u, o); }, request: (_m, u, o) => get(u, o) });
  const depsWith = (arm?: FakeOpts): SourceDeps => {
    const fake = fakeArm(arm);
    return {
      jira: async () => { calls.push('jira'); return { client: doubleClient(worlds.jira), tenant: 'acme', siteUrl: SITE }; },
      proof: (t) => proveTrusted(t, env),
      az(proof) {
        const sys = proof.target.slice(0, proof.target.indexOf(':')), name = proof.target.slice(proof.target.indexOf(':') + 1);
        if (sys === 'ado') return wrap(worlds.ado.get, proof.target);
        if (sys === 'azure') return wrap(fake.get.bind(fake), proof.target);
        return wrap(worlds.entra.deps.client(name).get, proof.target);
      },
    };
  };
  if (opts.trustAll !== false) { trust('ado:acme', env); for (const s of SUBS) trust(`azure:${s}`, env); for (const t of worlds.entra.tenants) trust(`entra:${t.tenant}`, env); }
  const dir = path.join(ws, '.plangraph'), deps = depsWith();
  return {
    ws, dir, env, deps, worlds, calls, depsWith, tenants: worlds.entra.tenants as Rig['tenants'],
    async run(argv, o = {}) {
      const out: string[] = [], err: string[] = [];
      const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
      const code = await main(argv, { io, env, cwd: ws, makeContext: (c: ContextOptions) => ({ ...makeContext({ stdin: EMPTY_STDIN, ...c, now: () => new Date(ACME_ASOF) }), sourceDeps: o.deps ?? deps }) } as never);
      const parsed = argv.includes('--json') ? (JSON.parse(out.join('\n')) as { data: Json }) : undefined;
      return { code, out, err, data: parsed?.data ?? {} };
    },
    config(patch) {
      const f = path.join(dir, 'config.json');
      fs.writeFileSync(f, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...patch }, null, 2)}\n`);
    },
    live: (kind) => (readHistory(dir, kind) as Json[]).filter((r) => r.gone === undefined),
    tree(skip = false) {
      const out: Record<string, string> = {};
      const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.name === '.git' || e.name.startsWith('plangraph.sqlite') || e.name === '.txn') continue; if (e.isDirectory()) walk(p); else if (!(skip && /^history\/source_run\//.test(path.relative(dir, p).split(path.sep).join('/')))) out[path.relative(dir, p).split(path.sep).join('/')] = createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } };
      walk(dir);
      return out;
    },
  };
}

/** The configuration of the acme world: all six sources. */
const allSources = (r: Rig, identity: Record<string, unknown> = {}): Record<string, unknown> => ({
  sources: {
    jira: { site_url: SITE, projects: ['ACME', 'WEB'] },
    git: { stats: 'files' },
    ado: { org: 'acme', projects: ['platform'], caps: { threads: 100 }, keys: { tracker: 'jira' } },
    azure: { subscriptions: SUBS },
    entra: { tenants: r.tenants.map((t) => ({ tenant: t.tenant, label: t.label, ...(t.brand ? { brand: t.brand } : {}), env: t.env })) },
  },
  identity: { domains: ['acme.example'], external: ['pat@vendor-corp.example'], ...identity },
});
async function ready(r: Rig, identity: Record<string, unknown> = {}): Promise<void> {
  const res = await r.run(['setup', 'init']);
  assert.equal(res.code, 0, res.err.join('\n') + res.out.join('\n'));
  r.config(allSources(r, identity));
}
const show = (x: Result): string => `${x.out.join('\n')}\n${x.err.join('\n')}`;
const walkStrings = (v: unknown, f: (s: string) => void): void => { if (typeof v === 'string') f(v); else if (Array.isArray(v)) for (const x of v) walkStrings(x, f); else if (v && typeof v === 'object') for (const x of Object.values(v)) walkStrings(x, f); };
const coverage = (r: Rig): string => fs.readFileSync(path.join(r.ws, 'docs', 'plangraph', 'coverage.md'), 'utf8');

let shared: { r: Rig; first: Result; before: Record<string, string> } | undefined;
const S = (): NonNullable<typeof shared> => shared as NonNullable<typeof shared>;
before(async () => {
  const r = rig();
  await ready(r);
  const first = await r.run(['ingest', 'source', 'all', '--json']);
  shared = { r, first, before: r.tree(true) };
});

test('all six sources load into the workspace graph, in order, and every count reconciles with what its source reports', () => {
  const { first } = S(), d = first.data as Json;
  assert.equal(first.code, 0, show(first));
  assert.deepEqual(d.sources.map((s: Json) => s.source), SOURCE_ORDER);
  assert.equal(d.failed, 0);
  assert.equal(d.refused, 0);
  assert.equal(d.unchanged, false);
  for (const s of d.sources as Json[]) {
    assert.equal(s.mode, 'full', s.source);
    assert.deepEqual(s.errors, [], s.source);
    assert.equal(s.reconcile?.ok, true, `${s.source} reconciles`);
    assert.equal(s.reconcile.expected, s.reconcile.actual, s.source);
  }
  assert.deepEqual(d.sources.map((s: Json) => [s.source, s.reconcile.actual]), [['jira', 61], ['git', 62], ['docs', 10], ['ado', 20], ['azure', 18], ['entra', 37]]);
});

test('the graph is clean: plangraph check passes, no history violation, the index is built', async () => {
  const { r } = S();
  assert.deepEqual(checkHistory(r.dir), []);
  const c = await r.run(['check']);
  assert.equal(c.code, 0, show(c));
  assert.ok(fs.existsSync(path.join(r.dir, 'plangraph.sqlite')));
  const s = await r.run(['status', '--json']);
  assert.equal(s.code, 0, show(s));
});

test('row counts per kind', () => {
  const { r } = S(), counts: Record<string, number> = {};
  for (const k of KIND_NAMES) { const n = r.live(k).length; if (n > 0) counts[k] = n; }
  assert.deepEqual(counts, {
    work_item: 61, work_item_detail: 61, sprint: 16, board: 2, release: 7, project: 3, workflow: 2, field: 30, // jira (project: two Jira, one Azure DevOps)
    repo: 4, commit_ref: 62, package: 4, doc: 10, // git and docs; the four repo rows are the Azure DevOps repositories, which the git lane shares
    pull_request: 11, pipeline: 4, pipeline_run: 17, account: 3, resource: 18, deployment: 6, // azure devops, azure
    directory: 5, app_registration: 16, user_flow: 5, access_policy: 11, // entra
    edge: 305, person: 7, open_item: 13, source_run: 6, // one open item more than before the deployment history: the author a record names by name alone is merged with the person of that name, and the merge is reported
  });
});

test('the git and Azure DevOps lanes share the repo rows: one row per repository, the server owns the contested fields', () => {
  const { r } = S(), repos = r.live('repo');
  const api = repos.find((x) => x.id === 'azure-devops/acme/platform/acme-api') as Json;
  assert.ok(api, 'acme-api is one row');
  assert.equal(api.src.system, 'azure-devops');
  assert.ok(api.commit_count > 0, 'a git fact is there');
  assert.ok(Array.isArray(api.pipelines), 'an Azure DevOps fact is there');
});

test('a rerun changes nothing: not one byte of the graph, and it says so', async () => {
  const { r, before: was } = S();
  const again = await r.run(['ingest', 'source', 'all', '--json']);
  assert.equal(again.code, 0, show(again));
  assert.equal(again.data.unchanged, true);
  for (const s of again.data.sources as Json[]) { assert.equal(s.written.added, 0, s.source); assert.equal(s.written.changed, 0, s.source); assert.equal(s.written.gone, 0, s.source); }
  assert.deepEqual(r.tree(true), was, 'every file of the graph but the log of runs, history and cache included, is byte for byte what it was');
  const text = await r.run(['ingest', 'source', 'all']);
  assert.ok(text.out.join('\n').endsWith('nothing changed'));
});

test('a rerun reads only what is new (Jira, git, docs and Azure DevOps are delta); --full ignores the watermarks', async () => {
  const { r } = S();
  const marks = JSON.parse(fs.readFileSync(path.join(r.dir, 'cache', 'source-watermarks.json'), 'utf8')) as { v: number; marks: Record<string, string> };
  const keys = Object.keys(marks.marks);
  assert.equal(marks.v, 1);
  for (const p of ['jira:acme:project:ACME', 'git:azure-devops/acme/platform/acme-api', 'docs:', 'ado:acme:prs:']) assert.ok(keys.some((k) => k.startsWith(p)), p);
  const delta = await r.run(['ingest', 'source', 'all', '--json']);
  assert.deepEqual(Object.fromEntries((delta.data.sources as Json[]).map((s) => [s.source, s.mode])), { jira: 'delta', git: 'delta', docs: 'delta', ado: 'delta', azure: 'full', entra: 'full' });
  const full = await r.run(['ingest', 'source', 'all', '--full', '--json']);
  assert.equal(full.code, 0, show(full));
  assert.deepEqual((full.data.sources as Json[]).map((s) => s.mode), ['full', 'full', 'full', 'full', 'full', 'full']);
  assert.equal(full.data.unchanged, true, 'a full reload of an unchanged world changes no row');
  assert.deepEqual(r.tree(true), S().before);
});

test('people: seven, the bot and the external are marked, and no row names a person who has no person row', () => {
  const { r } = S(), people = r.live('person'), ids = new Set(people.map((p) => p.id as string));
  assert.deepEqual(people.map((p) => p.display_name).sort(), ['Ana Torres', 'Ben Okafor', 'Chen Wei', 'Dara Novak', 'Eli Brandt', 'Pat Vendor', 'acme-ci[bot]']);
  assert.equal(people.find((p) => p.display_name === 'acme-ci[bot]')?.bot, true);
  assert.equal(people.find((p) => p.display_name === 'Pat Vendor')?.x['identity.external'], true);
  assert.equal(people.find((p) => p.display_name === 'Ana Torres')?.x['identity.ownership'], true);
  const dangling = new Set<string>();
  for (const kind of KIND_NAMES) for (const row of r.live(kind)) walkStrings({ ...row, id: undefined, x: row.x }, (s) => { if (/^person:[a-z0-9][a-z0-9._-]*$/.test(s) && !ids.has(s)) dangling.add(s); });
  assert.deepEqual([...dangling], []);
});

test('privacy: with the default policy no email, login or account id of a person is in a person, open item or run row, or in the report', () => {
  const { r } = S(), bad = /@acme(?:-mail)?\.example|@vendor-corp\.example|acme-acct-\d+/i, dirty: string[] = [];
  for (const f of Object.keys(r.tree()).filter((x) => /^history\/(?:person|open_item|source_run)\//.test(x))) if (bad.test(fs.readFileSync(path.join(r.dir, f), 'utf8'))) dirty.push(f);
  assert.deepEqual(dirty, []);
  const cov = coverage(r);
  assert.doesNotMatch(cov, bad);
  assert.match(cov, /identity-merge:git:#[0-9a-f]{8}~git:#[0-9a-f]{8}/, 'an inferred merge is listed by a hash of each identity, never by the address');
});

test('coverage.md: counts per kind and source, every source ok, the open items with the exact access needed', () => {
  const { r } = S(), cov = coverage(r);
  assert.match(cov, /^# Coverage\n\nAs of: 2026-06-15T00:00:00\.000Z\n/);
  assert.match(cov, /\| work_item \| jira \| 61 \| 2026-06-15 \|/);
  for (const s of SOURCE_ORDER) assert.match(cov, new RegExp(`\\| ${s} \\| run:${s}:[^|]+\\| [^|]+\\| full \\| ok \\|`), s);
  assert.match(cov, /## Unreachable \(access needed\)\n\n- `azure:e6a859a0-c15a-4d32-a739-030dfc71b1e2`.*Needs: Reader on subscription/);
});

test('open items: an item the source stops reporting is closed as resolved; the items of other sources stay open', async () => {
  const { r } = S();
  const access = r.live('open_item').find((i) => i.class === 'access') as Json;
  assert.equal(access.status, 'open');
  assert.equal(access.x['insight.source'], 'azure');
  const classic = SUBS[2] as string;
  const deps = r.depsWith({ override: { [`/subscriptions/${classic}`]: { subscriptionId: classic, displayName: 'acme-classic', state: 'Enabled' }, [`/subscriptions/${classic}/resources`]: { value: [] } } });
  const res = await r.run(['ingest', 'source', 'azure'], { deps });
  assert.equal(res.code, 0, show(res));
  const after = (readHistory(r.dir, 'open_item') as Json[]).find((i) => i.id === access.id) as Json;
  assert.equal(after.status, 'closed');
  assert.equal(after.closed_reason, 'resolved');
  assert.ok(r.live('open_item').some((i) => i.status === 'open' && i.x['insight.source'] === 'azure'), 'the other azure items are still open');
  assert.ok(r.live('open_item').some((i) => i.x['insight.source'] === 'identity' && i.status === 'open'), 'the identity items stay open');
});

test('--dry-run lists the units each source would load and writes nothing, not even the cache', async () => {
  const r = rig();
  await ready(r);
  const before = r.tree();
  const res = await r.run(['ingest', 'source', 'all', '--dry-run', '--json']);
  assert.equal(res.code, 0, show(res));
  const d = res.data as Json;
  assert.equal(d.dry_run, true);
  assert.deepEqual(d.sources, []);
  assert.deepEqual(d.planned.map((p: Json) => p.source), SOURCE_ORDER);
  assert.deepEqual(d.planned[0].units, ['catalog', 'project:ACME', 'project:WEB']);
  assert.deepEqual(d.planned[1].units, ['azure-devops/acme/platform/acme-api', 'azure-devops/acme/platform/acme-web']);
  assert.deepEqual(r.tree(), before);
  assert.equal(fs.existsSync(path.join(r.dir, 'cache')), false);
  const text = await r.run(['ingest', 'source', 'jira', '--dry-run']);
  assert.ok(text.out.join('\n').endsWith('(dry run: nothing written)'));
});

test('--unit loads one unit of one source; an unknown unit is a usage error', async () => {
  const r = rig();
  await ready(r);
  const one = await r.run(['ingest', 'source', 'jira', '--unit', 'project:WEB', '--json']);
  assert.equal(one.code, 0, show(one));
  assert.deepEqual((one.data.sources as Json[])[0]?.units.map((u: Json) => u.id), ['project:WEB']);
  assert.ok(r.live('work_item').length > 0 && r.live('work_item').every((w) => String(w.id).startsWith('jira:WEB-')));
  const bad = await r.run(['ingest', 'source', 'all', '--unit', 'nope']);
  assert.equal(bad.code, 2, show(bad));
  assert.match(bad.err.join('\n'), /no unit nope in any source/);
});

test('several --unit across sources in one run: one repository from the clone and its pull requests from Azure DevOps, without the list of every project', async () => {
  const r = rig();
  await ready(r);
  r.calls.length = 0;
  const res = await r.run(['ingest', 'source', 'all', '--unit', 'azure-devops/acme/platform/acme-api', '--unit', 'prs:platform/acme-api', '--json']);
  assert.equal(res.code, 0, show(res));
  assert.deepEqual((res.data.sources as Json[]).map((s) => [s.source, s.units.map((u: Json) => u.id)]), [['git', ['azure-devops/acme/platform/acme-api']], ['docs', ['azure-devops/acme/platform/acme-api']], ['ado', ['prs:platform/acme-api']]]);
  assert.deepEqual(res.data.missing_units, []);
  const ado = r.calls.filter((c) => c.startsWith('ado:acme '));
  assert.equal(ado.includes('ado:acme /acme/_apis/projects'), false, 'the project list is not read for one repository');
  assert.equal(ado.filter((c) => c.endsWith('/_apis/git/repositories')).length, 1);
  assert.ok(r.live('pull_request').length > 0 && r.live('pull_request').every((p) => String(p.id).startsWith('azure-devops/acme/platform/acme-api#')));
  assert.deepEqual([...new Set(r.live('commit_ref').map((c) => c.repo))], ['azure-devops/acme/platform/acme-api']);
});

test('--unit: a refused repository list is the error of the run (exit 1), never "no unit"; the other project named still loads', async () => {
  const r = rig();
  await ready(r);
  r.worlds.ado.fail(/\/platform\/_apis\/git\/repositories(\?|$)/, 403);
  const text = await r.run(['ingest', 'source', 'ado', '--unit', 'prs:platform/acme-api']);
  assert.equal(text.code, 1, text.err.join('\n'));
  assert.match(text.out.join('\n'), /prs:platform\/acme-api: the repository list: forbidden 403/);
  assert.doesNotMatch([...text.out, ...text.err].join('\n'), /no unit/);
  const res = await r.run(['ingest', 'source', 'ado', '--unit', 'prs:platform/acme-api', '--unit', 'project:platform', '--unit', 'project:nope', '--json']);
  assert.equal(res.code, 1);
  assert.deepEqual(res.data.missing_units, ['project:nope']);
  assert.deepEqual((res.data.sources as Json[])[0]?.units.map((u: Json) => [u.id, u.errors]), [['project:platform', 0], ['prs:platform/acme-api', 1]]);
  assert.equal(r.live('project').length, 1);
  const dry = await r.run(['ingest', 'source', 'ado', '--unit', 'prs:platform/acme-api', '--dry-run']);
  assert.equal(dry.code, 1);
  assert.match(dry.out.join('\n'), /ado: could not plan prs:platform\/acme-api: the repository list: forbidden 403/);
  const closed = rig({ trustAll: false });
  await ready(closed);
  const untrusted = await closed.run(['ingest', 'source', 'ado', '--unit', 'prs:platform/acme-api']);
  assert.equal(untrusted.code, 4, 'a target that is not trusted says so, not that the unit is not there');
});

test('--root names the folder git and docs read instead of the workspace', async () => {
  const r = rig();
  await ready(r);
  const only = path.join(r.ws, 'acme-api');
  const res = await r.run(['ingest', 'source', 'git', '--root', only, '--json']);
  assert.equal(res.code, 0, show(res));
  assert.deepEqual((res.data.sources as Json[])[0]?.units.map((u: Json) => u.id), ['azure-devops/acme/platform/acme-api']);
  assert.equal((await r.run(['ingest', 'source', 'git', '--root', path.join(r.ws, 'nowhere')])).code, 2);
  const wrong = await r.run(['ingest', 'source', 'jira', '--root', only]);
  assert.equal(wrong.code, 2);
  assert.match(wrong.err.join('\n'), /--root goes with git, docs, settings or all/);
});

test('the graph repository is never read as a clone, even when it is its own repository', async () => {
  const r = rig();
  await ready(r);
  git(r.dir, 'init', '-q');
  const res = await r.run(['ingest', 'source', 'git', '--dry-run', '--json']);
  assert.deepEqual((res.data.planned as Json[])[0]?.units, ['azure-devops/acme/platform/acme-api', 'azure-devops/acme/platform/acme-web']);
});

test('a target that is not trusted is refused with the command that connects it; the sources that can run still run (exit 4)', async () => {
  const r = rig({ trustAll: false });
  await ready(r);
  const one = await r.run(['ingest', 'source', 'ado']);
  assert.equal(one.code, 4, show(one));
  assert.match(show(one), /plangraph setup connect ado --org acme/);
  assert.equal(r.calls.filter((c) => c.startsWith('ado:')).length, 0, 'no request was made');
  assert.deepEqual(r.live('repo'), []);
  const all = await r.run(['ingest', 'source', 'all', '--json']);
  assert.equal(all.code, 4, show(all));
  assert.deepEqual((all.data.sources as Json[]).map((s) => s.source), ['jira', 'git', 'docs'], 'what needs no trust ran');
  assert.deepEqual((all.data.skipped as Json[]).map((s) => [s.source, s.kind]), [['settings', 'unconfigured'], ['openapi', 'unconfigured'], ['sql', 'unconfigured'], ['catalog', 'unconfigured'], ['symbols', 'unconfigured'], ['confluence', 'unconfigured'], ['sharepoint', 'unconfigured'], ['ado', 'refused'], ['github', 'unconfigured'], ['azure', 'refused'], ['entra', 'refused']]);
  assert.equal(r.calls.some((c) => /^(?:ado|azure|entra):/.test(c)), false, 'not one request to a source that is not trusted');
  trust(`azure:${SUBS[0]}`, r.env);
  const some = await r.run(['ingest', 'source', 'azure', '--json']);
  assert.equal(some.code, 4, show(some));
  assert.deepEqual((some.data.sources as Json[])[0]?.units.map((u: Json) => u.id), [SUBS[0]], 'the trusted subscription was read');
  assert.equal((some.data.refusals as Json[]).length, 2);
  assert.match((some.data.refusals as Json[])[0]?.line, /plangraph setup connect azure --subscription /);
});

test('a source that is not configured is a usage error naming the key; a bad config is refused naming the key, never the value', async () => {
  const r = rig();
  assert.equal((await r.run(['setup', 'init'])).code, 0);
  const none = await r.run(['ingest', 'source', 'azure']);
  assert.equal(none.code, 2, show(none));
  assert.match(none.err.join('\n'), /not configured: add sources\.azure to config\.json/);
  assert.equal((await r.run(['ingest', 'source', 'all', '--dry-run', '--json'])).code, 0, 'all skips what is not configured');
  r.config({ sources: { git: { stats: 'SECRET-VALUE', rots: [] }, ado: { org: 'bad org!' } } });
  const bad = await r.run(['ingest', 'source', 'git']);
  assert.equal(bad.code, 2, show(bad));
  const msg = bad.err.join('\n');
  assert.match(msg, /sources\.git\.stats/);
  assert.match(msg, /sources\.git\.rots/);
  assert.doesNotMatch(msg, /SECRET-VALUE|bad org/);
  for (const argv of [['ingest', 'source'], ['ingest', 'source', 'nope'], ['ingest', 'source', 'git', 'extra']]) assert.equal((await r.run(argv)).code, 2, argv.join(' '));
});

test('a failing source never stops the others: exit 1, its errors in the run row and the report, nothing marked gone', async () => {
  const r = rig();
  await ready(r);
  assert.equal((await r.run(['ingest', 'source', 'all'])).code, 0);
  r.worlds.ado.fail(/_apis\/git\/repositories\?/, 500);
  const res = await r.run(['ingest', 'source', 'all', '--full', '--json']);
  assert.equal(res.code, 1, show(res));
  const d = res.data as Json, ado = (d.sources as Json[]).find((s) => s.source === 'ado') as Json;
  assert.ok(ado.errors.length > 0);
  assert.ok(d.failed >= 1);
  assert.deepEqual((d.sources as Json[]).filter((s) => s.source !== 'ado').map((s) => s.errors.length), [0, 0, 0, 0, 0]);
  assert.equal(r.live('repo').length, 4, 'a partial read marks nothing gone');
  const run = (readHistory(r.dir, 'source_run') as Json[]).find((x) => x.source === 'ado') as Json;
  assert.ok(run.errors.length > 0);
  assert.match(coverage(r), /\| ado \| [^|]+\| [^|]+\| full \| failed \|/);
});

test('an empty Azure DevOps repository is a warning: exit 0, no error, one open item in the answer and in the coverage report; it closes after the first push', async () => {
  const r = rig();
  await ready(r);
  const listed = (JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures/acme/ado/repositories.json'), 'utf8')) as { value: Json[] }).value;
  const GUID = '00000000-0000-4000-8000-000000000000';
  let pushed = false;
  r.worlds.ado.override((u) => {
    if (/_apis\/git\/repositories$/.test(u.pathname)) return { count: listed.length + 1, value: [...listed, { id: GUID, name: 'acme-empty', project: { name: 'platform' }, size: 0, isDisabled: false, ...(pushed ? { defaultBranch: 'refs/heads/main' } : {}) }] };
    if (u.pathname.includes(`/${GUID}/pullrequests`)) return { count: 0, value: [] }; // what the service answers for a repository without a branch
    if (u.pathname.includes(`/${GUID}/stats/branches`)) return pushed ? { count: 0, value: [] } : { __status: 400 }; // VS403403 on an empty repository
    return undefined;
  });
  const res = await r.run(['ingest', 'source', 'ado', '--json']);
  assert.equal(res.code, 0, show(res));
  const d = res.data as Json, ado = (d.sources as Json[])[0] as Json;
  assert.equal(d.failed, 0);
  assert.deepEqual(ado.errors, []);
  assert.equal(ado.open_items, 1);
  assert.equal(ado.reconcile.ok, true);
  const open = (): Json[] => r.live('open_item').filter((x) => x.status === 'open' && x.subject === 'azure-devops/acme/platform/acme-empty');
  assert.deepEqual(open().map((x) => [x.class, x.text]), [['gap', 'The Azure DevOps repository has no branch, so nothing of its code can be read: nobody has pushed a branch to it (it may hold tags).']]);
  assert.match(coverage(r), /azure-devops\/acme\/platform\/acme-empty/);
  assert.match(coverage(r), /The Azure DevOps repository has no branch/);
  assert.doesNotMatch(coverage(r), /\| ado \| [^|]+\| [^|]+\| [a-z]+ \| failed \|/);
  assert.equal(r.live('repo').some((x) => x.id === 'azure-devops/acme/platform/acme-empty'), true, 'the repository is in the graph');
  const text = await r.run(['ingest', 'source', 'ado', '--full']);
  assert.equal(text.code, 0, show(text));
  assert.match(show(text), /^ado: .*, 1 open item$/m);
  assert.doesNotMatch(show(text), /error/);
  pushed = true;
  assert.equal((await r.run(['ingest', 'source', 'ado', '--full'])).code, 0);
  assert.deepEqual(open(), [], 'the warning closes once the repository has a branch');
});

test('a source whose credential cannot be used is reported, not guessed: exit 3 alone, a failed source among all, exit 4 for an untrusted site', async () => {
  const r = rig();
  await ready(r);
  const broken: SourceDeps = { ...r.deps, jira: async () => { throw new JiraError('no_credentials', 'no Jira credential found for this site'); } };
  const one = await r.run(['ingest', 'source', 'jira'], { deps: broken });
  assert.equal(one.code, 3, show(one));
  const all = await r.run(['ingest', 'source', 'all', '--json'], { deps: broken });
  assert.equal(all.code, 1, show(all));
  assert.deepEqual((all.data.skipped as Json[]).map((s) => [s.source, s.kind]), [['jira', 'unavailable'], ['settings', 'unconfigured'], ['openapi', 'unconfigured'], ['sql', 'unconfigured'], ['catalog', 'unconfigured'], ['symbols', 'unconfigured'], ['confluence', 'unconfigured'], ['sharepoint', 'unconfigured'], ['github', 'unconfigured']]);
  const untrusted: SourceDeps = { ...r.deps, jira: async () => { throw new JiraError('not_trusted', 'the Jira site is not trusted yet on this machine, so no credential was read; to allow it run: plangraph setup trust jira:acme.atlassian.net'); } };
  const refused = await r.run(['ingest', 'source', 'jira'], { deps: untrusted });
  assert.equal(refused.code, 4, show(refused));
  assert.match(show(refused), /plangraph setup trust jira:acme\.atlassian\.net/);
});

test('with identity.store_identifiers true the person rows carry the identifiers; switching it off removes them', async () => {
  const r = rig();
  await ready(r, { store_identifiers: true });
  assert.equal((await r.run(['ingest', 'source', 'git'])).code, 0);
  const ana = r.live('person').find((p) => [p.display_name, ...p.aliases].includes('Ana Torres')) as Json;
  assert.ok(ana.identifiers.some((i: Json) => i.id_kind === 'email' && i.value === 'ana.torres@acme.example'));
  r.config({ identity: { domains: ['acme.example'] } });
  assert.equal((await r.run(['ingest', 'source', 'git', '--full'])).code, 0);
  const again = r.live('person').find((p) => [p.display_name, ...p.aliases].includes('Ana Torres')) as Json;
  assert.equal(again.identifiers, undefined, 'switching the policy off removes what was stored');
  const person = fs.readFileSync(path.join(r.dir, 'history', 'person', 'all.jsonl'), 'utf8');
  assert.doesNotMatch(person, /ana\.torres@acme\.example/);
});

test('--json carries the data envelope and `explain` knows the command', async () => {
  const r = rig();
  await ready(r);
  const res = await r.run(['ingest', 'source', 'git', '--json']);
  assert.equal(res.code, 0, show(res));
  assert.deepEqual(Object.keys(res.data as Json).sort(), ['coverage', 'dry_run', 'failed', 'identity', 'missing_units', 'planned', 'refusals', 'refused', 'skipped', 'sources', 'unchanged']);
  const explain = await r.run(['explain', 'ingest', 'source']);
  assert.equal(explain.code, 0, show(explain));
});

test('a bad docs.out is refused before anything is read', async () => {
  const r = rig();
  await ready(r);
  r.config({ docs: { out: '../outside' } });
  const res = await r.run(['ingest', 'source', 'git']);
  assert.equal(res.code, 2, show(res));
  assert.match(res.err.join('\n'), /docs\.out must be a relative path/);
  assert.equal(fs.existsSync(path.join(r.dir, 'history')), false, 'no row was written');
  assert.equal(r.calls.length, 0);
});

test('in a workspace graph (the graph directory is its own repository) the run ends with one local commit, none for a dry run or a rerun that changed nothing', async () => {
  const r = rig();
  await ready(r);
  git(r.dir, 'init', '-q');
  const log = (): string[] => { try { return git(r.dir, 'log', '--format=%s').split('\n').filter(Boolean); } catch { return []; } }; // no commit yet: an empty list
  const before = log().length;
  assert.equal((await r.run(['ingest', 'source', 'git', '--dry-run'])).code, 0);
  assert.equal(log().length, before, 'a dry run commits nothing');
  const res = await r.run(['ingest', 'source', 'git']);
  assert.equal(res.code, 0, show(res));
  assert.match(log()[0] ?? '', /^plangraph: ingest source \(\d+ added, \d+ changed, \d+ gone\)$/);
  assert.equal(log().length, before + 1);
  assert.equal(git(r.dir, 'ls-files', 'cache').trim(), '', 'the cache is not committed');
  assert.match(git(r.dir, 'ls-files', 'history').trim(), /history\/commit_ref\//);
  assert.equal((await r.run(['ingest', 'source', 'git'])).code, 0);
  assert.equal(git(r.dir, 'status', '--porcelain').trim(), '', 'a rerun leaves the work tree as committed');
});
