// The deployment unit of the GitHub source (docs/INTEGRATIONS.md): environments, deployments, their statuses and the workflow runs they name, as the same `resource`,
// `deployment`, `pipeline` and `pipeline_run` rows the Azure and Azure DevOps sources write, so `trace ID --deployments` answers for both. Offline: every answer is a fake.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import type { ContextOptions } from '../src/context.ts';
import { proveTrusted, trust } from '../lib/fetch/trust.ts';
import { readHistory } from '../lib/history/index.ts';
import { validateRow } from '../lib/history/validate.ts';
import type { SourceDeps } from '../lib/sources/build.ts';
import { parseSourcesConfig } from '../lib/sources/config.ts';
import { githubSource } from '../lib/sources/github/index.ts';
import { makeGithubGet, nextPage } from '../lib/sources/github/api.ts';
import type { GhGet, GhReply } from '../lib/sources/github/api.ts';
import type { HistoryRowDraft, SourceRun } from '../lib/sources/port.ts';
import { memorySink } from './helpers/memory-sink.ts';
import type { MemorySink } from './helpers/memory-sink.ts';
import { ctxFor } from './helpers/ado-world.ts';
import './helpers/account-home.ts';

const REPO = 'Acme/api', RID = 'github:acme/api', PROD = `${RID}/production`, STAGE = `${RID}/staging`;
const UNIT = { id: 'deployments:Acme/api', label: 'x' };
const SHA = 'a'.repeat(40);
type J = Record<string, unknown>;

const user = (login: string, type = 'User'): J => ({ login, type });
const dep = (id: number, o: J = {}): J => ({ id, sha: SHA, ref: 'main', environment: 'Production', production_environment: true, description: null, payload: { password: 'x' }, creator: user('ana'),
  created_at: `2026-06-${String(id).padStart(2, '0')}T10:00:00Z`, updated_at: `2026-06-${String(id).padStart(2, '0')}T10:05:00Z`, performed_via_github_app: { slug: 'github-actions' }, ...o });
const status = (state: string, at: string, runId?: number): J => ({ state, created_at: at, log_url: runId === undefined ? '' : `https://github.com/${REPO}/actions/runs/${runId}/job/7`, target_url: '' });
const okStatuses = (id: number, runId?: number): J[] => { const day = String(id).padStart(2, '0'); return [status('success', `2026-06-${day}T10:04:00Z`, runId), status('in_progress', `2026-06-${day}T10:01:00Z`, runId)]; };
const runBody = (id: number, o: J = {}): J => ({ id, name: 'Deploy', path: '.github/workflows/deploy.yml', workflow_id: 55, run_number: 12, event: 'push', status: 'completed', conclusion: 'success', head_sha: SHA, head_branch: 'main',
  created_at: `2026-06-${String(id - 900).padStart(2, '0')}T09:59:00Z`, updated_at: `2026-06-${String(id - 900).padStart(2, '0')}T10:06:00Z`, actor: user('bo'), triggering_actor: user('cy'), ...o });

interface World { deployments: J[]; statuses: Record<number, J[]>; environments?: J[]; runs?: Record<number, J>; /** answers by path prefix */ fail?: Record<string, number>; headers?: (p: string) => Record<string, string> }
function fake(w: World): { get: GhGet; calls: string[] } {
  const calls: string[] = [];
  const reply = (status: number, body: unknown, headers: Record<string, string>): GhReply => ({ status, headers: { 'x-ratelimit-remaining': '4000', ...headers }, body });
  return {
    calls,
    get: async (p) => {
      calls.push(p);
      const headers = w.headers?.(p) ?? {};
      for (const [prefix, code] of Object.entries(w.fail ?? {})) if (p.startsWith(`/repos/Acme/api/${prefix}`)) return reply(code, { message: 'no' }, headers);
      const st = /\/deployments\/(\d+)\/statuses\?/.exec(p);
      if (st) return reply(200, w.statuses[Number(st[1])] ?? [], headers);
      if (p.startsWith('/repos/Acme/api/deployments?')) return reply(200, w.deployments, headers);
      if (p.startsWith('/repos/Acme/api/environments?')) return reply(200, { total_count: (w.environments ?? []).length, environments: w.environments ?? [] }, headers);
      const run = /\/actions\/runs\/(\d+)$/.exec(p);
      if (run) { const r = w.runs?.[Number(run[1])]; return r === undefined ? reply(404, { message: 'Not Found' }, headers) : reply(200, r, headers); }
      return reply(404, {}, headers);
    },
  };
}
const source = (get: GhGet, extra: Partial<Parameters<typeof githubSource>[0]> = {}) => githubSource({ repos: [REPO], get: () => get, deployments: true, ...extra });
const load = async (w: World, sink: MemorySink = memorySink(), extra: Partial<Parameters<typeof githubSource>[0]> = {}): Promise<{ run: SourceRun; sink: MemorySink; calls: string[] }> => {
  const f = fake(w), ctx = ctxFor(), run = await source(f.get, extra).load(UNIT, sink, { now: ctx.now, person: (o) => `person:${o.login}` });
  return { run, sink, calls: f.calls };
};
const byId = (sink: MemorySink, kind: string): Map<string, HistoryRowDraft> => new Map(sink.rows(kind).map((r) => [r.id, r]));
const simple = (): World => ({ deployments: [dep(2), dep(1)], statuses: { 2: okStatuses(2, 902), 1: okStatuses(1, 901) }, environments: [{ name: 'Production' }, { name: 'Staging' }], runs: { 901: runBody(901), 902: runBody(902) } });
const itemsOf = (run: SourceRun): string[] => run.openItems.map((i) => `${i.class} ${i.subject}: ${i.text}`);

test('a Link header that names the repository by number is followed, with this repository own path; any other next address is a cut', () => {
  assert.equal(nextPage('<https://api.github.com/repositories/123/pulls?page=2&per_page=100>; rel="next"', REPO, 'pulls'), '/repos/Acme/api/pulls?page=2&per_page=100');
  assert.equal(nextPage('<https://api.github.com/repos/acme/API/deployments?page=2>; rel="next"', REPO, 'deployments'), '/repos/Acme/api/deployments?page=2');
  assert.equal(nextPage(undefined, REPO, 'pulls'), undefined);
  assert.equal(nextPage('<https://api.github.com/repositories/123/issues?page=2>; rel="next"', REPO, 'pulls'), null);
  assert.equal(nextPage('<https://api.github.com/repos/other/repo/pulls?page=2>; rel="next"', REPO, 'pulls'), null);
});

test('pull requests: page two of a numbered Link header is read', async () => {
  const pr = (n: number): J => ({ number: n, title: `t${n}`, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-02T00:00:00Z', state: 'open' });
  const calls: string[] = [], sink = memorySink();
  const get: GhGet = async (p) => { calls.push(p); const two = p.includes('page=2'); return { status: 200, headers: two ? {} : { link: '<https://api.github.com/repositories/9/pulls?per_page=100&page=2>; rel="next"' }, body: [pr(two ? 1 : 2)] }; };
  const run = await source(get).load({ id: 'prs:Acme/api', label: 'x' }, sink, ctxFor());
  assert.equal(calls.length, 2);
  assert.equal(run.fetched, 2);
});

test('plan: a pull request unit and a deployment unit per repository; deployments can be switched off', async () => {
  const get: GhGet = async () => { throw new Error('unused'); };
  assert.deepEqual((await source(get).plan(ctxFor())).map((u) => u.id), ['deployments:Acme/api', 'prs:Acme/api']);
  assert.deepEqual((await githubSource({ repos: [REPO], get: () => get }).plan(ctxFor())).map((u) => u.id), ['prs:Acme/api']);
});

test('environments, deployments, statuses and named runs become the rows the deployment answers read', async () => {
  const { run, sink, calls } = await load(simple());
  assert.deepEqual([run.errors, run.excluded, run.openItems, run.complete], [[], [], [], true]);
  for (const kind of ['repo', 'resource', 'deployment', 'pipeline', 'pipeline_run', 'edge']) for (const r of sink.rows(kind)) assert.equal(validateRow(kind, r, { draft: true }), null, `${kind} ${r.id}`);
  const res = byId(sink, 'resource');
  assert.deepEqual([...res.keys()], [PROD, STAGE]);
  assert.deepEqual([res.get(PROD)?.type, res.get(PROD)?.name, res.get(PROD)?.env, res.get(PROD)?.env_rule], ['github/environment', 'api/Production', 'prod', 'deterministic:github:production_environment']);
  assert.equal(res.get(STAGE)?.env, 'nonprod');
  const d = byId(sink, 'deployment'), two = d.get(`${PROD}@2`) as J;
  assert.deepEqual([two.resource, two.at, two.finished, two.state, two.active, two.commit, two.branch, two.tool, two.author], [PROD, '2026-06-02T10:00:00.000Z', '2026-06-02T10:04:00.000Z', 'success', true, SHA, 'main', 'github-actions', 'person:ana']);
  assert.deepEqual(two.build, { system: 'github', org: 'acme', project: 'api', id: '902' });
  assert.equal((d.get(`${PROD}@1`) as J).active, false, 'a newer success replaces it; GitHub does not mark earlier production deployments itself');
  assert.equal(JSON.stringify(sink.rows('deployment')).includes('password'), false, 'the payload is not stored');
  const r = byId(sink, 'pipeline_run').get(`${RID}/run/902`) as J;
  assert.deepEqual([r.pipeline, r.org, r.build, r.number, r.result, r.commit, r.started, r.finished, r.requested_for], [`${RID}/workflow/55`, 'acme', '902', '12', 'success', SHA, '2026-06-02T09:59:00.000Z', '2026-06-02T10:06:00.000Z', 'person:cy']);
  assert.deepEqual(byId(sink, 'pipeline').get(`${RID}/workflow/55`)?.name, 'Deploy');
  assert.ok(sink.rows('edge').some((e) => e.type === 'deployed_as' && e.from === 'github/acme/api' && e.to === PROD));
  assert.ok(calls.every((c) => /^\/repos\/Acme\/api\/(deployments|deployments\/\d+\/statuses|environments|actions\/runs\/\d+)(\?|$)/.test(c)), calls.join('\n'));
});

test('a second load asks no status or run that is settled, and changes nothing', async () => {
  const sink = memorySink();
  await load(simple(), sink);
  const again = await load(simple(), sink);
  assert.deepEqual(again.run.written.changed + again.run.written.added, 0);
  assert.deepEqual(again.calls.filter((c) => c.includes('/statuses')), ['/repos/Acme/api/deployments/2/statuses?per_page=100'], 'only the live one is asked again');
  assert.equal(again.calls.filter((c) => c.includes('/actions/runs/')).length, 0);
  const full = await load(simple(), sink, { full: true });
  assert.equal(full.calls.filter((c) => c.includes('/statuses')).length, 2);
});

test('which deployment is live: the newest success; a later failure does not replace it; an inactive one is not live', async () => {
  const w: World = { deployments: [dep(3), dep(2), dep(4, { environment: 'Staging', production_environment: false })],
    statuses: { 3: [status('failure', '2026-06-03T10:02:00Z')], 2: okStatuses(2), 4: [status('inactive', '2026-06-05T00:00:00Z'), status('success', '2026-06-04T10:04:00Z')] } };
  const d = byId((await load(w)).sink, 'deployment');
  assert.deepEqual([...d.values()].map((r) => [r.id, r.state, r.active]).sort(), [[`${PROD}@2`, 'success', true], [`${PROD}@3`, 'failure', false], [`${STAGE}@4`, 'success', false]]);
});

test('a creator that is a bot is not a person: it is named as the caller, and the tool is its app', async () => {
  const w: World = { deployments: [dep(1, { creator: user('vercel[bot]', 'Bot'), performed_via_github_app: null, ref: SHA })], statuses: { 1: okStatuses(1) } };
  const r = (await load(w)).sink.rows('deployment')[0] as J;
  assert.equal(r.author, undefined);
  assert.equal(r.branch, undefined, 'a ref that is the commit is not a branch');
  assert.equal(r.tool, 'vercel');
  assert.deepEqual([(r.x as J)['github.bot'], (r.x as J)['github.app']], ['vercel[bot]', undefined]);
});

test('a log address of another repository or another host names no run', async () => {
  const w: World = { deployments: [dep(1), dep(2)], statuses: { 1: [{ state: 'success', created_at: '2026-06-01T10:04:00Z', log_url: 'https://github.com/other/repo/actions/runs/5', target_url: 'https://evil.example/actions/runs/6' }], 2: [] } };
  const { sink, calls } = await load(w);
  assert.equal(sink.rows('deployment').some((r) => r.build !== undefined), false);
  assert.equal(calls.some((c) => c.includes('/actions/runs/')), false);
});

test('a refused read is an open item, never silent; what was read is kept', async () => {
  const no = await load({ ...simple(), fail: { 'deployments?': 403 } });
  assert.match(itemsOf(no.run).join('\n'), /access github:acme\/api: deployment history of Acme\/api: .*403/);
  assert.equal(no.run.complete, false);
  assert.equal(no.sink.rows('deployment').length, 0);
  const st = await load({ ...simple(), fail: { 'deployments/': 404 } });
  assert.match(itemsOf(st.run).join('\n'), /access .*statuses/);
  assert.equal(st.sink.rows('deployment').length, 2);
  assert.ok(st.sink.rows('deployment').every((r) => r.state === undefined && r.active !== true), 'nothing is claimed live without a status');
  const runs = await load({ ...simple(), fail: { 'actions/': 403 } });
  assert.match(itemsOf(runs.run).join('\n'), /access .*workflow runs/);
  assert.equal(runs.calls.filter((c) => c.includes('/actions/')).length, 1, 'one refusal is enough');
  const env = await load({ ...simple(), fail: { 'environments?': 403 } });
  assert.match(itemsOf(env.run).join('\n'), /access .*environments/);
  assert.equal(env.sink.rows('deployment').length, 2);
  const gone = await load({ ...simple(), runs: { 902: runBody(902) } });
  assert.match(itemsOf(gone.run).join('\n'), /gap .*1 workflow run/);
  const broken = await load({ ...simple(), fail: { 'deployments?': 500 } });
  assert.match(broken.run.errors.join('\n'), /500/);
  assert.equal(broken.run.unseen?.({ class: 'access', subject: RID }), true, 'a read that failed closes nothing');
});

test('a cut read is an open item: the cap, a second page of statuses, expired statuses', async () => {
  const cap = await load(simple(), memorySink(), { maxDeployments: 1 });
  assert.match(itemsOf(cap.run).join('\n'), /limit .*only 1 deployment/);
  assert.equal(cap.sink.rows('deployment').length, 1);
  const paged = await load({ ...simple(), headers: (p) => (p.includes('/statuses') ? { link: '<https://api.github.com/repositories/9/deployments/1/statuses?page=2>; rel="next"' } : {}) });
  assert.match(itemsOf(paged.run).join('\n'), /limit .*more than 100 statuses/);
  const old = await load({ deployments: [dep(1, { created_at: '2025-01-01T00:00:00Z' })], statuses: {} });
  assert.match(itemsOf(old.run).join('\n'), /limit .*90 days/);
  assert.equal(old.sink.rows('deployment')[0]?.state, undefined);
  const oldAgain = await load({ deployments: [dep(1, { created_at: '2025-01-01T00:00:00Z' })], statuses: {} }, old.sink);
  assert.equal(oldAgain.calls.filter((c) => c.includes('/statuses')).length, 0, 'expired statuses are not asked again');
  assert.match(itemsOf(oldAgain.run).join('\n'), /90 days/, 'and the item stays');
});

test('the rate limit stops the load, says so, and the next run reads the rest', async () => {
  const sink = memorySink();
  const first = await load({ ...simple(), headers: (p) => (p.includes('/deployments/2/statuses') ? { 'x-ratelimit-remaining': '0' } : {}) }, sink);
  assert.match(first.run.errors.join('\n'), /rate limit used up/);
  assert.equal(itemsOf(first.run).some((i) => i.startsWith('limit ')), true);
  assert.equal(first.calls.some((c) => c.includes('/deployments/1/statuses') || c.includes('/actions/')), false);
  const next = await load(simple(), sink);
  assert.deepEqual(next.run.errors, []);
  assert.equal((byId(sink, 'deployment').get(`${PROD}@1`) as J).state, 'success');
});

test('a live deployment the list no longer reaches stays live until a newer success', async () => {
  const sink = memorySink();
  await load(simple(), sink);
  await load({ ...simple(), deployments: [dep(3, { environment: 'Staging', production_environment: false }), ...simple().deployments], statuses: { 3: okStatuses(3) } }, sink, { maxDeployments: 1 });
  assert.equal((byId(sink, 'deployment').get(`${PROD}@2`) as J).active, true);
});

test('the client allows exactly the four deployment reads beside the pull list, and nothing else', async () => {
  const urls: string[] = [];
  const get = makeGithubGet({ token: () => `unit-${randomUUID()}`, tokenName: 'X', fetch: async (u) => { urls.push(u); return new Response('[]'); } });
  for (const p of ['/repos/Acme/api/deployments?per_page=100', '/repos/Acme/api/deployments/12/statuses?per_page=100', '/repos/Acme/api/environments?per_page=100', '/repos/Acme/api/actions/runs/12']) await get(p);
  assert.equal(urls.length, 4);
  for (const p of ['/repos/Acme/api/deployments/12', '/repos/Acme/api/deployments/x/statuses?a=1', '/repos/Acme/api/actions/runs/12/logs', '/repos/Acme/api/actions/runs?per_page=1', '/repos/Acme/api/actions/secrets?x=1',
    '/repos/Acme/api/environments/prod/secrets?x=1', '/repos/../x/deployments?x=1', '/repos/Acme/api/actions/runs/12?x=1']) await assert.rejects(get(p), /pulls list/, p);
  assert.equal(urls.length, 4);
});

test('settings: deployments and max_deployments', () => {
  const s = parseSourcesConfig({ sources: { github: { repos: [REPO], token_env: 'T', deployments: false, max_deployments: 20 } } });
  assert.deepEqual(s.problems, []);
  assert.deepEqual([s.sources.github?.deployments, s.sources.github?.maxDeployments], [false, 20]);
  const bad = parseSourcesConfig({ sources: { github: { repos: [REPO], token_env: 'T', deployments: 'no', max_deployments: 0 } } });
  assert.equal(bad.problems.length, 2);
});

// ---------------------------------------------------------------- end to end: the same question as for Azure
const made: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-ghd-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const EMPTY_STDIN = { isTTY: false, read: (): string => '', readLine: (): string => '', readTty: (): string => '' };

async function e2e(w: World) {
  const ws = tmp(), env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: tmp(), PLANGRAPH_CONFIG_DIR: tmp(), PLANGRAPH_STRICT_OUT: '1', TZ: 'UTC', LC_ALL: 'C', ACME_READER: `unit-${randomUUID()}` };
  fs.writeFileSync(path.join(ws, '.plangraphrc'), '{}\n');
  trust('github:Acme/api', env);
  const f = fake(w);
  const deps: SourceDeps = { proof: (t) => proveTrusted(t, env), az: () => { throw new Error('unused'); }, jira: async () => { throw new Error('unused'); },
    github: () => async (p) => (p.startsWith('/repos/Acme/api/pulls?') ? { status: 200, headers: {}, body: [] } : f.get(p)) };
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
    const code = await main(argv, { io, env, cwd: ws, makeContext: (c: ContextOptions) => ({ ...makeContext({ stdin: EMPTY_STDIN, ...c, now: () => new Date('2026-06-15T00:00:00Z') }), sourceDeps: deps }) } as never);
    return { code, text: out.join('\n') };
  };
  const dir = path.join(ws, '.plangraph');
  assert.equal((await run(['setup', 'init'])).code, 0);
  const cfg = path.join(dir, 'config.json');
  fs.writeFileSync(cfg, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), sources: { github: { repos: ['Acme/api'], token_env: 'ACME_READER' } } }, null, 2)}\n`);
  return { run, dir };
}

test('trace ID --deployments answers for a GitHub environment: pipeline run, person, manual and app, and the age of the GitHub data', async () => {
  const w = simple();
  w.deployments = [dep(4, { creator: user('vercel[bot]', 'Bot'), performed_via_github_app: null }), dep(3, { performed_via_github_app: null }), ...w.deployments];
  w.statuses[3] = okStatuses(3); w.statuses[4] = okStatuses(4);
  const r = await e2e(w);
  const ingest = await r.run(['ingest', 'source', 'github']);
  assert.equal(ingest.code, 0, ingest.text);
  assert.equal(readHistory(r.dir, 'deployment').length, 4);
  const res = await r.run(['trace', 'api/production', '--deployments']);
  assert.equal(res.code, 0, res.text);
  assert.match(res.text, /deployments of api\/Production: 4 recorded: 2 pipeline, 1 manual, 1 unknown/);
  assert.match(res.text, /by principal vercel\[bot\]: unknown \(made by vercel\[bot\], which names no workflow run\) \[success\] active/);
  assert.match(res.text, /tool not recorded by person:tracker-\w+: manual \(names no workflow run\)/);
  assert.match(res.text, /github-actions by person:tracker-\w+: pipeline Deploy run 12 \(build id\) \[success\]/);
  assert.match(res.text, /refreshed: github 2026-06-15/);
  assert.doesNotMatch(res.text, /azure|ado/);
  const empty = await r.run(['trace', 'api/staging', '--deployments']);
  assert.match(empty.text, /api\/Staging: none recorded/);
});

test('trace --deployments after a refused read names the gap, also when no environment is known', async () => {
  const r = await e2e({ deployments: [], statuses: {}, fail: { 'deployments?': 403, 'environments?': 403 } });
  assert.equal((await r.run(['ingest', 'source', 'github'])).code, 0);
  const res = await r.run(['trace', 'api/production', '--deployments']);
  assert.equal(res.code, 1, res.text);
  assert.match(res.text, /deployment history gap \[access\]: deployment history of Acme\/api: .*403/);
});

test('a status or run answer of the wrong shape is an error, not silence; a second page of deployments is read', async () => {
  const bad = await load({ ...simple(), statuses: { 2: { message: 'x' } as never, 1: okStatuses(1, 901) }, runs: { 901: { message: 'x' } } });
  assert.match(bad.run.errors.join('\n'), /statuses.*not a list/);
  assert.match(bad.run.errors.join('\n'), /workflow run 901.*not a run/);
  assert.equal(bad.run.complete, false);
  const f = fake(simple());
  const get: GhGet = async (p) => {
    if (!p.startsWith('/repos/Acme/api/deployments?')) return f.get(p);
    const two = p.includes('page=2');
    return { status: 200, headers: two ? {} : { link: '<https://api.github.com/repositories/9/deployments?per_page=100&page=2>; rel="next"' }, body: [dep(two ? 1 : 2)] };
  };
  const sink = memorySink();
  await source(get).load(UNIT, sink, ctxFor());
  assert.equal(sink.rows('deployment').length, 2);
});
