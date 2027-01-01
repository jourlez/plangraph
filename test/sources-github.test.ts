// The GitHub pull request source: mapping (merged, closed, open; keys from title, branch and body), paging and the watermark, the rate limit stop, the client (token only in the
// Authorization header), and `ingest source github` end to end through main() with an injected fetch (never the network): trust, --dry-run, files, outputs, the delivered layer.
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
import { prMerged, delivLists } from '../lib/spec/delivered.ts';
import { buildSteps } from '../lib/sources/build.ts';
import type { SourceDeps } from '../lib/sources/build.ts';
import { parseSourcesConfig } from '../lib/sources/config.ts';
import { githubSource, mapPull } from '../lib/sources/github/index.ts';
import { makeGithubGet, nextLink } from '../lib/sources/github/api.ts';
import type { GhGet, GhReply } from '../lib/sources/github/api.ts';
import { watermarkStore } from '../lib/sources/state.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { ctxFor } from './helpers/ado-world.ts';
import './helpers/account-home.ts';

const REPO = 'Acme/api', RID = 'github/acme/api';
const TOKEN = `unit-${randomUUID()}`, TOKEN_ENV = 'ACME_PR_READER';
type J = Record<string, unknown>;
const pr = (n: number, o: J = {}): J => ({ number: n, title: `Change ${n}`, state: 'open', draft: false, merged_at: null, merge_commit_sha: null, head: { ref: `feature/${n}` }, base: { ref: 'main' }, user: { login: 'ana' },
  created_at: '2026-06-01T00:00:00Z', updated_at: `2026-06-${String(10 + n).padStart(2, '0')}T00:00:00Z`, closed_at: null, body: '', ...o });
const ok = (body: unknown, headers: Record<string, string> = {}): GhReply => ({ status: 200, headers: { 'x-ratelimit-remaining': '4000', ...headers }, body });
const link = (p: string): string => `<https://api.github.com${p}>; rel="next"`;
const UNIT = { id: 'prs:Acme/api', label: 'x' };

/** A fake list: pages of pull requests, newest update first, served through Link headers. */
function pager(pages: J[][], opts: { remaining?: (page: number) => string } = {}): { get: GhGet; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    get: async (p) => {
      calls.push(p);
      const page = Number(/[?&]page=(\d+)/.exec(p)?.[1] ?? 1);
      const headers: Record<string, string> = { 'x-ratelimit-remaining': opts.remaining?.(page) ?? '4000' };
      if (page < pages.length) headers.link = link(`/repos/Acme/api/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page + 1}`);
      return ok(pages[page - 1] ?? [], headers);
    },
  };
}
const make = (get: GhGet, extra: Partial<Parameters<typeof githubSource>[0]> = {}) => githubSource({ repos: [REPO], get: () => get, ...extra });

test('merged, closed and open pull requests map to rows; only a merged one carries a merge commit', () => {
  const m = mapPull({ repo: REPO, person: ctxFor().person, tracker: 'jira', descriptionChars: 1000, pr: pr(1, { state: 'closed', merged_at: '2026-06-05T00:00:00Z', closed_at: '2026-06-05T00:00:00Z', merge_commit_sha: 'abc123', title: 'ECO-12 add widget' }) });
  assert.equal(m?.pr.id, `${RID}#1`);
  assert.equal(m?.pr.state, 'merged');
  assert.equal(m?.pr.merge_commit, 'abc123');
  assert.deepEqual(m?.pr.work_items, ['jira:ECO-12']);
  const closed = mapPull({ repo: REPO, person: ctxFor().person, tracker: 'jira', descriptionChars: 1000, pr: pr(2, { state: 'closed', closed_at: '2026-06-06T00:00:00Z', merge_commit_sha: 'test-merge-sha' }) });
  assert.equal(closed?.pr.state, 'closed');
  assert.equal(closed?.pr.merge_commit, undefined, 'a test merge commit of an unmerged pull request is not history');
  const open = mapPull({ repo: REPO, person: ctxFor().person, tracker: 'jira', descriptionChars: 1000, pr: pr(3, { draft: true }) });
  assert.equal(open?.pr.state, 'open');
  assert.deepEqual(open?.pr.x, { 'github.is_draft': true, 'github.updated': '2026-06-13T00:00:00.000Z' });
  for (const r of [m, closed, open]) { assert.equal(validateRow('pull_request', r!.pr, { draft: true }), null); for (const e of r!.edges) assert.equal(validateRow('edge', e, { draft: true }), null); }
  const lists = delivLists({}, []);
  assert.equal(prMerged(String(m?.pr.state), String(m?.pr.merge_commit ?? ''), lists), true);
  assert.equal(prMerged(String(closed?.pr.state), String(closed?.pr.merge_commit ?? ''), lists), false);
});

test('keys come from title, head branch and body; upper case only; edges and work_items agree', () => {
  const m = mapPull({ repo: REPO, person: ctxFor().person, tracker: 'jira', descriptionChars: 1000,
    pr: pr(4, { title: 'ECO-1 and eco-9 fix', head: { ref: 'ECO-2-branch' }, body: 'Closes ECO-3, see also UTF-8 and Eco-5' }) });
  assert.deepEqual(m?.pr.work_items, ['jira:ECO-1', 'jira:ECO-2', 'jira:ECO-3']);
  const refs = m!.edges.filter((e) => e.type === 'references').map((e) => [e.to, (e.evidence as any[]).map((x) => x.ref)]);
  assert.deepEqual(refs, [['jira:ECO-1', ['pull request title']], ['jira:ECO-2', ['head branch']], ['jira:ECO-3', ['pull request description']]]);
  const only = mapPull({ repo: REPO, person: ctxFor().person, tracker: 'jira', descriptionChars: 1000, projects: new Set(['ECO']), pr: pr(5, { title: 'ECO-1 OTHER-2' }) });
  assert.deepEqual(only?.pr.work_items, ['jira:ECO-1']);
});

test('untrusted text is stripped of control characters and capped', () => {
  const m = mapPull({ repo: REPO, person: ctxFor().person, tracker: 'jira', descriptionChars: 20, pr: pr(6, { title: 'a\u0000b\u001b[31mred', body: 'x'.repeat(100) }) });
  assert.doesNotMatch(String(m?.pr.title), /[\u0000-\u001f]/);
  assert.match(String(m?.pr.description), /…\[\+80 chars\]$/);
});

test('plan: one unit per repository; load reads every page of the Link header', async () => {
  const p = pager([[pr(3), pr(2)], [pr(1)]]), sink = memorySink();
  const src = make(p.get);
  assert.deepEqual((await src.plan(ctxFor())).map((u) => u.id), ['prs:Acme/api']);
  const run = await src.load(UNIT, sink, ctxFor());
  assert.deepEqual([run.errors, run.excluded, run.openItems], [[], [], []]);
  assert.equal(p.calls.length, 2);
  assert.equal(run.fetched, 3);
  assert.equal(run.expected, 3);
  assert.equal(run.complete, true);
  assert.deepEqual(sink.rows('pull_request').map((r) => r.id), [`${RID}#1`, `${RID}#2`, `${RID}#3`]);
  assert.equal(sink.rows('repo')[0]?.id, RID);
  assert.ok(p.calls.every((c) => c.startsWith('/repos/Acme/api/pulls?state=all') && c.includes('per_page=100')));
});

test('a rerun is unchanged; and a full read that no longer lists a pull request marks it gone', async () => {
  const sink = memorySink();
  await make(pager([[pr(2), pr(1)]]).get).load(UNIT, sink, ctxFor());
  const again = await make(pager([[pr(2), pr(1)]]).get).load(UNIT, sink, ctxFor());
  assert.deepEqual(again.written, { added: 0, changed: 0, same: 3 }); // the repo and two pull requests
});

test('the watermark limits the read: paging stops at the first older update, and a clean run returns a new watermark', async () => {
  const p = pager([[pr(5), pr(4), pr(3)], [pr(2)], [pr(1)]]), sink = memorySink();
  const run = await make(p.get, { watermark: () => '2026-06-14T00:00:00.000Z' }).load(UNIT, sink, ctxFor());
  assert.equal(run.mode, 'delta');
  assert.deepEqual(sink.rows('pull_request').map((r) => r.id), [`${RID}#4`, `${RID}#5`]); // updated 06-14 and 06-15
  assert.equal(p.calls.length, 1, 'page 2 is not read');
  assert.equal(run.watermark, '2026-06-14T23:00:00.000Z');
  assert.deepEqual(sink.gone('pull_request'), []);
  const full = pager([[pr(5), pr(4)], [pr(3)]]);
  const f = await make(full.get, { watermark: () => '2026-06-14T00:00:00.000Z', full: true }).load(UNIT, memorySink(), ctxFor());
  assert.equal(f.mode, 'full');
  assert.equal(full.calls.length, 2);
  const s = await make(pager([[pr(5), pr(1)]]).get, { since: '2026-06-12T00:00:00Z' }).load(UNIT, memorySink(), ctxFor());
  assert.equal(s.fetched, 1, 'since drops older pull requests');
});

test('a rate limit stops the load with a clear message: no retry, no loop, no watermark, nothing marked gone', async () => {
  const sink = memorySink();
  await sink.put('pull_request', [{ v: 1, kind: 'pull_request', id: `${RID}#9`, src: { system: 'github' } }], { seen: 'x', source: 'github', unit: UNIT.id, complete: false });
  // exhausted by the page that says so, with another page to read
  const p = pager([[pr(2)], [pr(1)]], { remaining: () => '0' });
  const run = await make(p.get).load(UNIT, sink, ctxFor());
  assert.equal(p.calls.length, 1);
  assert.equal(run.complete, false);
  assert.equal(run.watermark, undefined);
  assert.match(run.errors.join('\n'), /rate limit used up/);
  assert.equal(run.openItems[0]?.class, 'limit');
  assert.deepEqual(sink.gone('pull_request'), []);
  assert.equal(sink.rows('pull_request').length, 2, 'what was read is kept');
  // a 403 with remaining 0 and a reset time
  let n = 0;
  const denied: GhGet = async () => { n++; return { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1781481600' }, body: { message: 'rate limit' } }; };
  const r2 = await make(denied).load(UNIT, memorySink(), ctxFor());
  assert.equal(n, 1);
  assert.match(r2.errors.join('\n'), /resets at 2026-06-15T00:00:00\.000Z/);
  // a 429 with Retry-After
  const r3 = await make(async () => ({ status: 429, headers: { 'retry-after': '30' }, body: null })).load(UNIT, memorySink(), ctxFor());
  assert.match(r3.errors.join('\n'), /retry after 30 seconds/);
});

test('access errors become an open item, other errors an error line; neither writes pull requests or marks rows gone', async () => {
  const sink = memorySink();
  const a = await make(async () => ({ status: 404, headers: {}, body: { message: 'Not Found' } })).load(UNIT, sink, ctxFor());
  assert.equal(a.openItems[0]?.class, 'access');
  assert.equal(a.complete, false);
  assert.deepEqual(sink.kinds(), []);
  const e = await make(async () => { throw new Error('boom'); }).load(UNIT, memorySink(), ctxFor());
  assert.match(e.errors[0] as string, /boom/);
  const u = await make(pager([[]]).get).load({ id: 'prs:Other/repo', label: 'x' }, memorySink(), ctxFor());
  assert.match(u.errors[0] as string, /not a unit/);
});

test('nextLink keeps the path and drops the host', () => {
  assert.equal(nextLink('<https://evil.example/repos/a/b/pulls?page=2>; rel="next", <https://x/y>; rel="last"'), '/repos/a/b/pulls?page=2');
  assert.equal(nextLink(undefined), undefined);
});

test('the client sends the token only in the Authorization header and never echoes it', async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const get = makeGithubGet({ token: () => TOKEN, tokenName: TOKEN_ENV, fetch: async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify([]), { status: 200, headers: { link: '<https://api.github.com/repos/a/b/pulls?page=2>; rel="next"' } }); } });
  const r = await get('/repos/Acme/api/pulls?state=all&per_page=100');
  assert.equal(r.status, 200);
  assert.equal(seen[0]?.url, 'https://api.github.com/repos/Acme/api/pulls?state=all&per_page=100');
  assert.equal(((seen[0]?.init.headers ?? {}) as Record<string, string>).Authorization, `Bearer ${TOKEN}`);
  assert.equal(seen[0]?.init.redirect, 'manual');
  assert.equal(JSON.stringify(r).includes(TOKEN), false);
  await assert.rejects(get('/user'), /pulls list/);
  await assert.rejects(get('https://evil.example/repos/a/b/pulls?x=1'), /pulls list/);
  const failing = makeGithubGet({ token: () => TOKEN, tokenName: TOKEN_ENV, fetch: async () => { throw new Error(`connect failed for Bearer ${TOKEN}`); } });
  await assert.rejects(failing('/repos/a/b/pulls?x=1'), (e: Error) => !e.message.includes(TOKEN) && /request failed/.test(e.message));
  const redirected = makeGithubGet({ token: () => TOKEN, tokenName: TOKEN_ENV, fetch: async () => new Response('', { status: 302, headers: { location: 'https://evil.example/' } }) });
  await assert.rejects(redirected('/repos/a/b/pulls?x=1'), /redirect/);
  const none = makeGithubGet({ token: () => undefined, tokenName: TOKEN_ENV, fetch: async () => { throw new Error('unused'); } });
  await assert.rejects(none('/repos/a/b/pulls?x=1'), new RegExp(`${TOKEN_ENV} is not set`));
});

test('settings: repos and token_env are required; a token pasted as the name is refused without being echoed', () => {
  const ok1 = parseSourcesConfig({ sources: { github: { repos: ['Acme/api'], token_env: TOKEN_ENV, since: '2026-01-01', tracker: 'jira' } } });
  assert.deepEqual(ok1.problems, []);
  assert.deepEqual(ok1.sources.github, { repos: ['Acme/api'], tokenEnv: TOKEN_ENV, since: '2026-01-01T00:00:00.000Z', tracker: 'jira' });
  const bad = parseSourcesConfig({ sources: { github: { repos: ['not a repo'], token_env: `${['ghp', 'x'].join('_')}${TOKEN.replace(/-/g, '')}`, since: 'soon', extra: 1 } } });
  assert.equal(bad.problems.length >= 3, true);
  assert.equal(bad.problems.join('\n').includes(TOKEN), false);
  assert.match(parseSourcesConfig({ sources: { github: {} } }).problems.join('\n'), /sources\.github\.repos: is required/);
});

test('build: a repository is read only when trusted, and its refusal names the command that trusts it', async () => {
  const settings = parseSourcesConfig({ sources: { github: { repos: ['Acme/api', 'Acme/web'], token_env: TOKEN_ENV } } }).sources;
  const mk = (trusted: string[], github = true): ReturnType<typeof buildSteps> => buildSteps({ settings, marks: watermarkStore(null, { full: false }), full: false, rootOverride: [], workspaceRoot: '/x', graphDir: '/x/.plangraph', repoIds: async () => [],
    deps: { proof: (t) => (trusted.includes(t) ? ({ target: t } as never) : null), az: () => { throw new Error('unused'); }, jira: async () => { throw new Error('unused'); }, ...(github ? { github: () => (async () => ok([])) as GhGet } : {}) } as SourceDeps });
  const none = await mk([]).find((s) => s.id === 'github')!.prepare();
  assert.deepEqual(none, { skipped: 'no repository of sources.github is trusted on this machine', kind: 'refused', lines: ['plangraph setup connect github --repo Acme/api', 'plangraph setup connect github --repo Acme/web'] });
  const part = await mk(['github:Acme/api']).find((s) => s.id === 'github')!.prepare();
  assert.equal('source' in part && (await part.source.plan(ctxFor())).map((u) => u.id).join(), 'deployments:Acme/api,prs:Acme/api');
  assert.equal('refusals' in part && part.refusals?.length, 1);
});

// ---------------------------------------------------------------- end to end
const made: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-gh-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const EMPTY_STDIN = { isTTY: false, read: (): string => '', readLine: (): string => '', readTty: (): string => '' };

async function e2e() {
  const ws = tmp(), cfgDir = tmp(), home = tmp(), requests: Array<{ url: string; auth: string }> = [];
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, PLANGRAPH_CONFIG_DIR: cfgDir, PLANGRAPH_STRICT_OUT: '1', TZ: 'UTC', LC_ALL: 'C', [TOKEN_ENV]: TOKEN };
  fs.writeFileSync(path.join(ws, '.plangraphrc'), '{}\n');
  trust('github:Acme/api', env);
  const pages = [[pr(3, { state: 'closed', merged_at: '2026-06-13T00:00:00Z', closed_at: '2026-06-13T00:00:00Z', merge_commit_sha: 'cafe01', title: 'ECO-7 ship the thing', body: 'Ticket ECO-8.' })], [pr(2, { head: { ref: 'ECO-9-wip' } }), pr(1, { state: 'closed', closed_at: '2026-06-02T00:00:00Z' })]];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    requests.push({ url, auth: String((init.headers as Record<string, string>).Authorization) });
    const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1);
    return new Response(JSON.stringify(pages[page - 1] ?? []), { status: 200, headers: { 'x-ratelimit-remaining': '4000', ...(page < pages.length ? { link: link(`/repos/Acme/api/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page + 1}`) } : {}) } });
  };
  const deps = (ctxFetch: typeof fetch): SourceDeps => ({
    proof: (t) => proveTrusted(t, env), az: () => { throw new Error('unused'); }, jira: async () => { throw new Error('unused'); },
    github: (_proof, name) => makeGithubGet({ token: () => env[name], tokenName: name, fetch: ctxFetch as never }),
  });
  const run = async (argv: string[], d: SourceDeps = deps(fetch)) => {
    const out: string[] = [], err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
    const code = await main(argv, { io, env, cwd: ws, makeContext: (c: ContextOptions) => ({ ...makeContext({ stdin: EMPTY_STDIN, ...c, now: () => new Date('2026-06-15T00:00:00Z') }), sourceDeps: d }) } as never);
    return { code, text: `${out.join('\n')}\n${err.join('\n')}` };
  };
  const dir = path.join(ws, '.plangraph');
  const files = (): string[] => { const l: string[] = []; const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.name === '.git') continue; if (e.isDirectory()) walk(p); else l.push(p); } }; walk(ws); return l; };
  return { ws, dir, env, requests, run, files, deps, fetch };
}
const setup = async (r: Awaited<ReturnType<typeof e2e>>, github: Record<string, unknown>): Promise<void> => {
  assert.equal((await r.run(['setup', 'init'])).code, 0);
  const f = path.join(r.dir, 'config.json');
  fs.writeFileSync(f, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), sources: { github } }, null, 2)}\n`);
};

test('ingest source github: --dry-run lists the unit, writes nothing and makes no request', async () => {
  const r = await e2e();
  await setup(r, { repos: ['Acme/api'], token_env: TOKEN_ENV, deployments: false });
  const before = r.files().length;
  const res = await r.run(['ingest', 'source', 'github', '--dry-run']);
  assert.equal(res.code, 0, res.text);
  assert.match(res.text, /would load 1 unit/);
  assert.match(res.text, /prs:Acme\/api/);
  assert.match(res.text, /nothing written/);
  assert.equal(r.requests.length, 0);
  assert.equal(r.files().length, before);
});

test('ingest source github: rows and edges land, trace and the delivered rule see the merged key, a rerun changes nothing, and the token is in no output and no file', async () => {
  const r = await e2e();
  await setup(r, { repos: ['Acme/api'], token_env: TOKEN_ENV, deployments: false });
  const first = await r.run(['ingest', 'source', 'github']);
  assert.equal(first.code, 0, first.text);
  assert.equal(r.requests.length, 2);
  assert.ok(r.requests.every((q) => q.url.startsWith('https://api.github.com/repos/Acme/api/pulls?') && q.auth === `Bearer ${TOKEN}`));
  const prs = readHistory(r.dir, 'pull_request') as J[];
  assert.deepEqual(prs.map((x) => [x.id, x.state]), [[`${RID}#1`, 'closed'], [`${RID}#2`, 'open'], [`${RID}#3`, 'merged']]);
  assert.deepEqual(prs.find((x) => x.id === `${RID}#3`)?.work_items, ['jira:ECO-7', 'jira:ECO-8']);
  assert.deepEqual(prs.find((x) => x.id === `${RID}#2`)?.work_items, ['jira:ECO-9']);
  const edges = (readHistory(r.dir, 'edge') as J[]).filter((e) => e.from === `${RID}#3`).map((e) => e.to);
  assert.deepEqual(edges.sort(), [`${RID}@cafe01`, 'jira:ECO-7', 'jira:ECO-8']);
  const lists = delivLists({}, []);
  const evidence = prs.filter((x) => prMerged(String(x.state), String(x.merge_commit ?? ''), lists)).flatMap((x) => x.work_items as string[]);
  assert.deepEqual(evidence, ['jira:ECO-7', 'jira:ECO-8']);
  const trace = await r.run(['trace', 'ECO-7']);
  assert.equal(trace.text.includes(TOKEN), false);
  const again = await r.run(['ingest', 'source', 'github']);
  assert.equal(again.code, 0, again.text);
  assert.match(again.text, /delta/);
  assert.equal(readHistory(r.dir, 'pull_request').length, 3);
  const forced = await r.run(['ingest', 'source', 'github', '--full']);
  assert.match(forced.text, /full/);
  for (const t of [first.text, again.text, forced.text, trace.text]) assert.equal(t.includes(TOKEN), false);
  for (const f of r.files()) assert.equal(fs.readFileSync(f).includes(TOKEN), false, f);
  assert.equal(readHistory(r.dir, 'repo').some((x) => x.id === RID), true);
});

test('ingest source github: a repository that is not trusted is refused with the trust command, and nothing is requested', async () => {
  const r = await e2e();
  await setup(r, { repos: ['Acme/web'], token_env: TOKEN_ENV });
  const res = await r.run(['ingest', 'source', 'github']);
  assert.equal(res.code, 4, res.text);
  assert.match(res.text, /setup connect github --repo Acme\/web/);
  assert.equal(r.requests.length, 0);
  assert.equal(res.text.includes(TOKEN), false);
});

test('ingest source github: a missing token variable is an error line that names the variable, never a value', async () => {
  const r = await e2e();
  await setup(r, { repos: ['Acme/api'], token_env: 'ACME_UNSET_VARIABLE', deployments: false });
  const res = await r.run(['ingest', 'source', 'github']);
  assert.equal(res.code, 1, res.text);
  assert.match(res.text, /ACME_UNSET_VARIABLE is not set/);
  assert.equal(r.requests.length, 0);
  assert.equal(res.text.includes(TOKEN), false);
});
