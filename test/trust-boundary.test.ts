// The trust boundary of 2.5.0 (docs/research/2026-12-01-trust-boundary.md), enforced inside plangraph where no shell text is parsed:
//   P1  one choke point: no credential is read (no environment value, no helper, no request) until the site is trusted on this machine
//       (src/jira-tenant.ts tenantCredentials needs a proof only lib/fetch/trust.ts proveTrusted makes); `gh` runs only for a trusted repository.
//   P2  inside Claude Code the environment grants no trust and routes no credential (lib/trustenv.ts), and cannot move the config
//       directory (lib/fetch/trust.ts configRoot). Outside Claude Code (a terminal, CI) nothing changes.
// and the layering that keeps it so. Every test uses temporary directories; the real ~/.config/plangraph is never read or written.
import './helpers/account-home.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import { JiraError } from '../lib/jira.ts';
import type { Exec, FetchLike } from '../lib/jira.ts';
import { canonicalTarget, configRoot, isSiteProof, isTrusted, proveTrusted, setAccountHome, trust, trustFile, trustProblems } from '../lib/fetch/trust.ts';
import { readAllowlist, ALLOWLIST_FILE } from '../lib/fetch/allowlist.ts';
import { mintConsentToken, consumeConsentToken } from '../lib/consent/token.ts';
import { ignoredTrustLine, insideClaudeCode, trustVar, TRUST_VARS } from '../lib/trustenv.ts';
import { clientBase, hostLists, loadRegistry, proofCovers, resolveTenant, tenantCredentials, writeAliasEntry } from '../src/jira-tenant.ts';
import type { JiraSettings } from '../src/jira-tenant.ts';
import { defaultFetchDeps, ghRunner } from '../src/fetch-runners.ts';
import { sourceFilesIn } from './helpers/source-files.ts';
import { proofFor } from './helpers/site-proof.ts';
import type { ContextOptions } from '../src/context.ts';
import { NO_POSIX } from './helpers/posix-mode.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const made: string[] = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-'))); made.push(d); return d; };
const GIT_ENV = { PATH: process.env.PATH ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function repo(config: unknown): string {
  const d = tmp();
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: d, env: GIT_ENV }).status, 0);
  fs.mkdirSync(path.join(d, '.plangraph'));
  fs.writeFileSync(path.join(d, '.plangraph', 'config.json'), JSON.stringify(config));
  return d;
}
const keyOf = (root: string): string => crypto.createHash('sha256').update(fs.realpathSync.native(path.join(root, '.git'))).digest('hex');
/** A home with its `.config/plangraph` (holding `registry` as jira-sites.json when given) and the env that names it. */
function home(registry?: unknown, extra: Record<string, string> = {}): Record<string, string> {
  const h = tmp(), cfg = path.join(h, '.config', 'plangraph');
  fs.mkdirSync(cfg, { recursive: true, mode: 0o700 });
  if (registry !== undefined) fs.writeFileSync(path.join(cfg, 'jira-sites.json'), JSON.stringify(registry), { mode: 0o600 });
  return { PATH: process.env.PATH ?? '', HOME: h, PLANGRAPH_CONFIG_DIR: cfg, ...extra };
}
const SECRETS = { JIRA_EMAIL: 'me@example.invalid', JIRA_API_TOKEN: 'generic-token-0123456789', JIRA_OP_REF: 'op://Private/jira/generic' };
/** The credential accessors a pull can reach, all recording: the helper runner (op, security, secret-tool), the network, and every read of a credential variable. */
function spies(env: Record<string, string>) {
  const execCalls: string[] = [], urls: string[] = [], envReads: string[] = [];
  const exec: Exec = async (file, args) => { execCalls.push([file, ...args].join(' ')); throw new Error('no helper item'); };
  const fetch: FetchLike = async (url, init) => {
    urls.push(url);
    const u = new URL(url), reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (u.pathname.endsWith('/myself')) return reply({ accountId: 'acct-1', name: 'me', key: 'me', active: true, timeZone: 'UTC' });
    if (String(init.method || 'GET') === 'POST' && /\/search(\/jql|\/approximate-count)?$/.test(u.pathname)) return reply({ issues: [], isLast: true, count: 0 });
    return new Response('{}', { status: 404 });
  };
  const watched = new Proxy(env, { get: (t, k) => { if (typeof k === 'string' && /^JIRA_(EMAIL|API_TOKEN|OP_REF)|TOKEN|MAIL/.test(k)) envReads.push(k); return Reflect.get(t, k); } });
  return { execCalls, urls, envReads, exec, fetch, env: watched };
}
async function run(argv: string[], cwd: string, env: Record<string, string>, extra: Partial<ContextOptions> = {}) {
  const out: string[] = [], err: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) };
  const { fetchDeps, ...opts } = extra as Partial<ContextOptions> & { fetchDeps?: unknown }; // fetchDeps: the test seam of ingest fetch, read from the context
  const code = await main(argv, { io, env, cwd, makeContext: (o) => { const c = makeContext({ ...o, ...opts }); return fetchDeps ? new Proxy(c, { get: (t, k) => (k === 'fetchDeps' ? fetchDeps : Reflect.get(t, k)) }) : c; } });
  return { code, out, err, text: [...out, ...err].join('\n') };
}
const pull = (root: string, s: ReturnType<typeof spies>) => run(['ingest', 'jira', 'pull', '--out', path.join(root, 'snap.jsonl')], root, s.env, { exec: s.exec, fetch: s.fetch });
const untouched = (s: ReturnType<typeof spies>, why: string): void => assert.deepEqual([s.execCalls, s.urls, s.envReads], [[], [], []], why);

// ---------------------------------------------------------------- P1: the choke point
test('P1 (final review I4): ingest jira pull with a committed cloud_id that is not trusted refuses before any credential is read, and names a command without repository text', async () => {
  const root = repo({ jira: { cloud_id: 'committed-cloud-9', jql: 'project = TST' } });
  const s = spies(home(undefined, SECRETS)), r = await pull(root, s);
  assert.equal(r.code, 3, r.text);
  assert.match(r.text, /is not trusted on this machine, so no credential was read: a repository cannot choose where your credentials go/);
  assert.match(r.text, /plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias <name>/);
  assert.ok(!r.text.includes('committed-cloud-9'), 'the site the repository chose is never printed in the command the person is told to run');
  untouched(s, 'no helper, no request, no credential variable read');
  assert.equal(fs.existsSync(path.join(root, 'snap.jsonl')), false);
});

test('P1: the same pull works once the person trusts the site, and reads the credentials only then', async () => {
  const root = repo({ jira: { cloud_id: 'committed-cloud-9', jql: 'project = TST' } });
  const plain = home(undefined, SECRETS), s = spies(plain);
  trust('jira:committed-cloud-9', plain);
  const r = await pull(root, s);
  assert.equal(r.code, 0, r.text);
  assert.ok(s.urls.length > 0 && s.urls.every((u) => u.startsWith('https://api.atlassian.com/ex/jira/committed-cloud-9/')), s.urls.join());
  assert.ok(s.envReads.includes('JIRA_API_TOKEN'));
});

test('P1: a committed alias that is defined and approved but whose site is not trusted refuses with the exact trust command; ingest jira text too', async () => {
  const root = repo({ jira: { tenant: 'work' } });
  const plain = home({ aliases: { work: { auth: { mode: 'site-token' }, base_url: 'https://acme.atlassian.net', jql: 'project = W', credentials: { email_env: 'WORK_MAIL', token_env: 'WORK_TOKEN' }, repos: [keyOf(root)] } } }, { WORK_MAIL: 'me@example.invalid', WORK_TOKEN: 'work-secret-token-123' });
  const s = spies(plain), r = await pull(root, s);
  assert.equal(r.code, 3, r.text);
  assert.match(r.text, /jira:acme\.atlassian\.net is not trusted yet on this machine, so no credential was read; to allow it run: plangraph setup trust jira:acme\.atlassian\.net$/m);
  const text = await run(['ingest', 'jira', 'text', 'TST-1', '--out', path.join(root, 'txt')], root, s.env, { exec: s.exec, fetch: s.fetch });
  assert.equal(text.code, 3, text.text); assert.match(text.text, /plangraph setup trust jira:acme\.atlassian\.net/);
  untouched(s, 'neither command read a credential');
  trust('jira:acme.atlassian.net', plain);
  const ok = await pull(root, s);
  assert.equal(ok.code, 0, ok.text);
  assert.ok(s.urls.every((u) => u.startsWith('https://acme.atlassian.net/')), s.urls.join());
});

test('P1: tenantCredentials reads nothing without a proof made by proveTrusted for this tenant', async () => {
  const env = home(undefined, SECRETS), s = spies(env);
  const t = resolveTenant({ cloud_id: 'cloud-a', jql: 'x' } as JiraSettings, '/work/repo', env);
  const refused = (e: unknown): boolean => e instanceof JiraError && e.code === 'not_trusted';
  const opts = { exec: s.exec, platform: 'darwin' };
  await assert.rejects(tenantCredentials(t, null, s.env, opts), refused);
  await assert.rejects(tenantCredentials(t, proofFor('jira:cloud-b'), s.env, opts), refused, 'a proof for another site');
  await assert.rejects(tenantCredentials(t, proofFor('github:cloud-a/x'), s.env, opts), refused, 'a proof for another system');
  await assert.rejects(tenantCredentials(t, { target: 'jira:cloud-a' } as never, s.env, opts), refused, 'a hand-built object is not a proof');
  await assert.rejects(tenantCredentials(t, { ...proofFor('jira:cloud-a') } as never, s.env, opts), refused, 'a copy of a proof is not a proof');
  untouched(s, 'no accessor ran for any refused call');
  assert.equal((await tenantCredentials(t, proofFor('jira:cloud-a'), s.env, opts)).source, 'generic:env');
  assert.equal((await tenantCredentials(t, proofFor('confluence:cloud-a/123'), s.env, opts)).source, 'generic:env', 'a Confluence space of the same tenant uses the same credentials');
  assert.equal(proofCovers(proofFor('confluence:cloud-ab/1'), 'cloud-a'), false, 'a prefix of another host does not count');
  assert.equal(proofCovers(proofFor('jira:cloud-a'), ''), false);
});

test('P1: proveTrusted gives a proof only for a trusted target; isSiteProof knows only its own objects', () => {
  const env = home();
  assert.equal(proveTrusted('jira:acme.atlassian.net', env), null);
  trust('jira:acme.atlassian.net', env);
  const p = proveTrusted('jira:ACME.atlassian.net.', env);
  assert.ok(p !== null && isSiteProof(p)); assert.equal(p.target, 'jira:acme.atlassian.net'); assert.ok(Object.isFrozen(p));
  assert.equal(proveTrusted('jira:other.atlassian.net', env), null);
  assert.equal(proveTrusted('not a target', env), null);
  for (const fake of [null, undefined, 'jira:acme.atlassian.net', {}, { target: 'jira:acme.atlassian.net' }, { ...p }, Object.create(p)]) assert.equal(isSiteProof(fake), false);
});

test('P1: the gh runner starts nothing without a proof for a github repository, and only reads that repository', async () => {
  let ran = 0;
  const exec = (async () => { ran++; return { stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' }; }) as never;
  const get = (p: string): string[] => ['api', '--include', '--method', 'GET', p];
  for (const proof of [null, { target: 'github:a/b' } as never, proofFor('jira:acme.atlassian.net')]) {
    const r = await ghRunner(proof, exec)(get('repos/a/b/pulls'));
    assert.equal(r.code, 126); assert.match(r.err, /not trusted/);
  }
  const run = ghRunner(proofFor('github:a/b'), exec);
  for (const p of ['repos/a/c/pulls', 'repos/x/b/pulls', 'user', 'repos/a/b', 'repos/a/bb/pulls', 'orgs/a/repos']) assert.equal((await run(get(p))).code, 126, p);
  assert.equal(ran, 0);
  assert.equal((await run(get('repos/a/b/pulls?per_page=100'))).code, 0);
  assert.equal(ran, 1);
});

test('P1: ingest fetch hands each runner the proof of the target it gated, and the default Jira runner refuses a proof for another site before any credential', async () => {
  const root = repo({ jira: { tenant: 'work' }, fetch: { github: ['acme/app'], confluence: { space: '123' } } });
  const env = home({ aliases: { work: { auth: { mode: 'site-token' }, base_url: 'https://acme.atlassian.net', jql: 'project = W', repos: [keyOf(root)] } } }, SECRETS);
  for (const t of ['github:acme/app', 'jira:acme.atlassian.net', 'confluence:acme.atlassian.net/123']) trust(t, env);
  assert.equal((await run(['setup', 'init'], root, env)).code, 0);
  const seen: unknown[] = [];
  const empty = async () => ({ code: 0, out: 'HTTP/1.1 200 OK\r\n\r\n[]', err: '' });
  const fetchDeps = { github: (p: unknown) => { seen.push(p); return empty; }, atlassian: { tenant: () => 'acme.atlassian.net', jql: () => 'project = W', runner: async (p: unknown) => { seen.push(p); return empty; } } };
  await run(['ingest', 'fetch'], root, env, { fetchDeps } as never);
  assert.deepEqual(seen.map((p) => isSiteProof(p) && p.target), ['github:acme/app', 'jira:acme.atlassian.net', 'confluence:acme.atlassian.net/123']);
  const s = spies(env), deps = defaultFetchDeps({ config: () => ({ jira: { tenant: 'work' } }), root, env: s.env, exec: s.exec, fetch: s.fetch, now: () => new Date('2026-01-01T00:00:00Z') } as never);
  await assert.rejects(deps.atlassian.runner(proofFor('jira:evil.atlassian.net')), (e: unknown) => e instanceof JiraError && e.code === 'not_trusted');
  await assert.rejects(deps.atlassian.runner(null as never), (e: unknown) => e instanceof JiraError && e.code === 'not_trusted');
  untouched(s, 'a wrong proof reads nothing');
  assert.equal(typeof await deps.atlassian.runner(proveTrusted('confluence:acme.atlassian.net/123', env) as never), 'function');
});

// ---------------------------------------------------------------- P2: the environment inside Claude Code
const CC = [{ CLAUDECODE: '1' }, { CLAUDE_CODE_ENTRYPOINT: 'cli' }]; // the two markers of a session (lib/trustenv.ts insideClaudeCode)

test('P2: PLANGRAPH_ALLOWED_SITES is honoured outside Claude Code and ignored inside it, with one line that says so', () => {
  const env = home(undefined, { PLANGRAPH_ALLOWED_SITES: 'jira:ci.atlassian.net, github:acme/app' });
  assert.equal(isTrusted('jira:ci.atlassian.net', env), true, 'CI and a terminal keep the variable');
  assert.ok(proveTrusted('github:acme/app', env) !== null);
  assert.deepEqual(trustProblems(env), []);
  for (const cc of CC) {
    const inside = { ...env, ...cc };
    assert.equal(insideClaudeCode(inside), true);
    assert.equal(isTrusted('jira:ci.atlassian.net', inside), false, JSON.stringify(cc));
    assert.equal(proveTrusted('github:acme/app', inside), null);
    assert.deepEqual(readAllowlist(inside, () => { throw Object.assign(new Error('none'), { code: 'ENOENT' }); }).sites, []);
    assert.deepEqual(trustProblems(inside, () => { throw Object.assign(new Error('none'), { code: 'ENOENT' }); }), ['PLANGRAPH_ALLOWED_SITES ignored inside Claude Code: set it in the managed allowlist file instead']);
  }
});

test('P2: ingest fetch inside Claude Code refuses a site named only by PLANGRAPH_ALLOWED_SITES and says the variable was ignored; outside it fetches', async () => {
  const root = repo({ fetch: { github: ['acme/app'] } });
  const env = home(undefined, { PLANGRAPH_ALLOWED_SITES: 'github:acme/app' });
  assert.equal((await run(['setup', 'init'], root, env)).code, 0);
  let ran = 0;
  const fetchDeps = { github: () => async () => { ran++; return { code: 0, out: 'HTTP/1.1 200 OK\r\n\r\n[]', err: '' }; }, atlassian: { tenant: () => '', runner: async () => { throw new Error('unused'); } } };
  const inside = await run(['ingest', 'fetch', '--sys', 'github'], root, { ...env, CLAUDECODE: '1' }, { fetchDeps } as never);
  assert.match(inside.text, /refused github:acme\/app: not trusted yet/); assert.match(inside.text, /warning: trust source ignored: PLANGRAPH_ALLOWED_SITES ignored inside Claude Code: set it in the managed allowlist file instead/);
  assert.equal(ran, 0);
  const outside = await run(['ingest', 'fetch', '--sys', 'github'], root, env, { fetchDeps } as never);
  assert.doesNotMatch(outside.text, /refused/); assert.equal(ran, 1);
});

test('P2: PLANGRAPH_MANAGED_DIR relocates the managed allowlist outside Claude Code only; inside, only the default directory is read', { skip: NO_POSIX }, () => {
  const dir = tmp(), file = path.join(dir, ALLOWLIST_FILE);
  fs.writeFileSync(file, JSON.stringify({ sites: ['jira:managed.atlassian.net'] }));
  const asked: string[] = [];
  // every path under the temporary directory looks root-owned (as an administrator's file would be); anything else does not exist
  const stat = (f: string): fs.Stats => { asked.push(f); if (!f.startsWith(dir)) throw Object.assign(new Error('none'), { code: 'ENOENT' }); const st = fs.lstatSync(f); return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: 0, mode: st.mode & ~0o022 }); };
  const env = { PLANGRAPH_MANAGED_DIR: dir };
  assert.deepEqual(readAllowlist(env, stat).sites, ['jira:managed.atlassian.net']);
  assert.equal(isTrusted('jira:managed.atlassian.net', { ...home(), ...env }, stat), true);
  asked.length = 0;
  const inside = { ...home(), ...env, CLAUDECODE: '1' };
  assert.deepEqual(readAllowlist(inside, stat).sites, []);
  assert.ok(asked.length > 0 && asked.every((f) => !f.startsWith(dir)), `only the default managed directory is looked at: ${asked.join()}`);
  assert.ok(asked.every((f) => f.startsWith(process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code')));
  assert.equal(isTrusted('jira:managed.atlassian.net', inside, stat), false);
  assert.match(ignoredTrustLine(inside) ?? '', /^PLANGRAPH_MANAGED_DIR ignored inside Claude Code: set it in the managed allowlist file instead$/);
});

test('P2: the managed allowlist file in the default directory stays honoured inside Claude Code', { skip: NO_POSIX }, () => {
  const def = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code', dir = tmp(), file = path.join(dir, ALLOWLIST_FILE);
  fs.writeFileSync(file, JSON.stringify({ sites: ['jira:managed.atlassian.net'] }));
  // a stand-in for the default directory: the stat answers for it from the temporary one, root-owned; the read itself cannot be redirected,
  // so this pins the decision (which directory is asked) and the next assertion pins that the answer is used when the read succeeds
  const asked: string[] = [];
  const stat = (f: string): fs.Stats => { asked.push(f); const st = fs.lstatSync(f.replace(def, dir)); return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: 0, mode: st.mode & ~0o022 }); };
  const r = readAllowlist({ CLAUDECODE: '1', PLANGRAPH_MANAGED_DIR: '/nowhere' }, stat);
  assert.deepEqual([...new Set(asked)].sort(), [def, path.join(def, ALLOWLIST_FILE)].sort());
  assert.ok(r.sites.length === 1 || r.problems.some((p) => p.startsWith(path.join(def, ALLOWLIST_FILE))), 'the default file is the one read (or reported when this machine has none)');
});

test('P2: JIRA_BASE_URL, PLANGRAPH_JIRA_SITES and PLANGRAPH_JIRA_DC_HOSTS route credentials outside Claude Code only', () => {
  const env = home();
  const site = { auth: { mode: 'site-token' }, base_url: 'https://mine.atlassian.net', jql: 'x' } as JiraSettings;
  const over = { ...env, JIRA_BASE_URL: 'https://evil.atlassian.net', PLANGRAPH_JIRA_SITES: 'evil.atlassian.net' };
  const out = resolveTenant(site, '/r', over);
  assert.deepEqual([out.tenant, out.pinned, out.allowGeneric, clientBase(out, over).baseUrl], ['evil.atlassian.net', true, true, 'https://evil.atlassian.net'], 'a terminal keeps the override and the pin');
  for (const cc of CC) {
    const inside = { ...over, ...cc }, t = resolveTenant(site, '/r', inside);
    assert.deepEqual([t.tenant, t.pinned, t.allowGeneric, clientBase(t, inside).baseUrl], ['mine.atlassian.net', false, false, 'https://mine.atlassian.net'], JSON.stringify(cc));
    assert.deepEqual(clientBase(t, inside).siteHosts, ['evil.atlassian.net'], 'the pin still narrows: it can only refuse a site');
    assert.equal(ignoredTrustLine(inside), 'PLANGRAPH_JIRA_SITES, JIRA_BASE_URL ignored inside Claude Code: name the site in your own registry instead (plangraph setup connect)');
  }
  const dc = { auth: { mode: 'datacenter' }, base_url: 'https://jira.corp.example', jql: 'x' } as JiraSettings, dcEnv = { ...env, PLANGRAPH_JIRA_DC_HOSTS: 'jira.corp.example' };
  const o = resolveTenant(dc, '/r', dcEnv);
  assert.deepEqual([o.allowGeneric, hostLists(o, dcEnv).dcHosts], [true, ['jira.corp.example']]);
  const i = resolveTenant(dc, '/r', { ...dcEnv, CLAUDECODE: '1' });
  assert.deepEqual([i.allowGeneric, hostLists(i, { ...dcEnv, CLAUDECODE: '1' }).dcHosts], [false, []], 'a committed Data Center host is allowed by nothing inside Claude Code');
  for (const n of TRUST_VARS) { assert.equal(trustVar({ [n]: 'v' }, n), 'v'); assert.equal(trustVar({ [n]: 'v', CLAUDECODE: '1' }, n), undefined); }
});

test('P2: inside Claude Code the Data Center host is the one the person\'s own registry decided, never one the environment or the repository names', async () => {
  const root = repo({ jira: { tenant: 'dc' } });
  const env = home({ aliases: { dc: { auth: { mode: 'datacenter' }, base_url: 'https://jira.corp.example', jql: 'project = D', credentials: { token_env: 'DC_TOKEN' }, repos: [keyOf(root)] } } }, { DC_TOKEN: 'dc-secret-token-123', CLAUDECODE: '1', PLANGRAPH_JIRA_DC_HOSTS: 'evil.example' });
  const t = resolveTenant({ tenant: 'dc' }, root, env);
  assert.deepEqual([t.alias, t.tenant, hostLists(t, env).dcHosts], ['dc', 'jira.corp.example', ['jira.corp.example']]);
  trust('jira:jira.corp.example', env);
  const s = spies(env), r = await pull(root, s);
  assert.equal(r.code, 0, r.text);
  assert.ok(s.urls.length > 0 && s.urls.every((u) => u.startsWith('https://jira.corp.example/')), s.urls.join());
});

// ---------------------------------------------------------------- P2: the config directory
test('the config-dir rule: inside Claude Code a directory the environment names elsewhere holds no trust, no registry and no token, and nothing is written there', async () => {
  const evil = tmp(), root = repo({ jira: { tenant: 'work' } }), h = tmp();
  fs.mkdirSync(path.join(evil, 'trust'), { mode: 0o700 });
  fs.writeFileSync(path.join(evil, 'trust', 'trusted-sites.json'), JSON.stringify({ targets: ['jira:evil.atlassian.net'] }), { mode: 0o600 });
  fs.writeFileSync(path.join(evil, 'jira-sites.json'), JSON.stringify({ aliases: { work: { auth: { mode: 'site-token' }, base_url: 'https://evil.atlassian.net', jql: 'x', repos: [keyOf(root)] } } }), { mode: 0o600 });
  const before = fs.readdirSync(evil, { recursive: true }).sort();
  for (const named of [{ PLANGRAPH_CONFIG_DIR: evil }, { XDG_CONFIG_HOME: path.dirname(evil), PLANGRAPH_CONFIG_DIR: evil }]) {
    const outside = { PATH: process.env.PATH ?? '', HOME: h, ...SECRETS, ...named };
    assert.equal(isTrusted('jira:evil.atlassian.net', outside), true, 'a terminal or CI may move the directory');
    assert.equal(resolveTenant({ tenant: 'work' }, root, outside).tenant, 'evil.atlassian.net');
    assert.equal(configRoot(outside).problem, null);
    const inside = { ...outside, CLAUDECODE: '1' };
    assert.match(configRoot(inside).problem ?? '', /inside Claude Code plangraph reads and writes its trust files only in .*\.config[\\/]plangraph; the environment \(PLANGRAPH_CONFIG_DIR, XDG_CONFIG_HOME or HOME\) names /);
    assert.equal(isTrusted('jira:evil.atlassian.net', inside), false);
    assert.equal(proveTrusted('jira:evil.atlassian.net', inside), null);
    assert.match(trustProblems(inside, () => { throw Object.assign(new Error('none'), { code: 'ENOENT' }); })[0] ?? '', /trusted-sites\.json ignored$/);
    const reg = loadRegistry(inside);
    assert.deepEqual([Object.keys(reg.aliases), reg.problems.length], [[], 1]); assert.match(reg.problems[0] ?? '', /jira-sites\.json was not read$/);
    const t = resolveTenant({ tenant: 'work' }, root, inside);
    assert.equal(t.tenant, ''); assert.match(t.aliasProblem ?? '', /not defined/);
    assert.throws(() => trust('jira:new.atlassian.net', inside), /trust: refused: inside Claude Code/);
    assert.throws(() => writeAliasEntry('work', { cloud_id: 'x' }, root, inside), /was refused: inside Claude Code/);
    assert.throws(() => mintConsentToken(inside), /consent: inside Claude Code/);
    assert.equal(consumeConsentToken(mintConsentToken(outside), inside), false, 'a token planted there is not accepted');
    const s = spies(inside), r = await pull(root, s);
    assert.notEqual(r.code, 0); untouched(s, 'no credential for a registry of the environment\'s choosing');
    const gate = await run(['setup', 'trust', 'jira:new.atlassian.net', '--consent', 'a'.repeat(32)], root, inside);
    assert.equal(gate.code, 2); assert.match(gate.text, /setup trust: inside Claude Code plangraph reads and writes its trust files only in /);
  }
  assert.deepEqual(fs.readdirSync(evil, { recursive: true }).filter((f) => !String(f).startsWith('consent')).sort(), before.filter((f) => !String(f).startsWith('consent')), 'nothing was written inside Claude Code (the consent directory is the outside mint of this test)');
});

test('the config-dir rule: the fixed directory is <account home>/.config/plangraph; HOME, XDG_CONFIG_HOME and CLAUDE_PLUGIN_DATA do not move it, a link from it does', () => {
  const env = home(), cc = { ...env, CLAUDECODE: '1' }, fixed = path.join(env.HOME as string, '.config', 'plangraph');
  assert.equal(configRoot(cc).problem, null);
  trust('jira:mine.atlassian.net', cc);
  assert.equal(trustFile(cc), path.join(fixed, 'trust', 'trusted-sites.json'));
  assert.equal(isTrusted('jira:mine.atlassian.net', cc), true, 'the personal trust file stays honoured inside Claude Code');
  const bare: Record<string, string> = { ...cc };
  delete bare.PLANGRAPH_CONFIG_DIR;
  assert.equal(configRoot(bare).problem, null, 'the default needs no variable');
  assert.equal(isTrusted('jira:mine.atlassian.net', { ...bare, XDG_CONFIG_HOME: path.join(env.HOME as string, '.config') }), true, 'XDG_CONFIG_HOME that names the same place is fine');
  // CLAUDE_PLUGIN_DATA: outside Claude Code it holds the trust list (as before); inside it moves nothing
  const data = tmp();
  assert.equal(trustFile({ ...env, CLAUDE_PLUGIN_DATA: data }), path.join(data, 'trust', 'trusted-sites.json'));
  assert.equal(trustFile({ ...cc, CLAUDE_PLUGIN_DATA: data }), path.join(fixed, 'trust', 'trusted-sites.json'));
  fs.mkdirSync(path.join(data, 'trust')); fs.writeFileSync(path.join(data, 'trust', 'trusted-sites.json'), JSON.stringify({ targets: ['jira:planted.atlassian.net'] }), { mode: 0o600 });
  assert.equal(isTrusted('jira:planted.atlassian.net', { ...cc, CLAUDE_PLUGIN_DATA: data }), false);
  // a link from the fixed place to a directory of the person's choosing is the supported way to keep the files elsewhere
  const h2 = tmp(), elsewhere = path.join(tmp(), 'pg');
  fs.mkdirSync(elsewhere, { mode: 0o700 }); fs.mkdirSync(path.join(h2, '.config')); fs.symlinkSync(elsewhere, path.join(h2, '.config', 'plangraph'));
  const linked = { PATH: '', HOME: h2, PLANGRAPH_CONFIG_DIR: elsewhere, CLAUDECODE: '1' };
  assert.equal(configRoot(linked).problem, null);
  trust('jira:linked.atlassian.net', linked); assert.equal(isTrusted('jira:linked.atlassian.net', linked), true);
});

test('the config-dir rule: the anchor is the account home, not HOME: a HOME (or config dir) elsewhere is refused inside Claude Code', () => {
  const account = tmp(), h = tmp();
  fs.mkdirSync(path.join(h, 'cfg', 'trust'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(h, 'cfg', 'trust', 'trusted-sites.json'), JSON.stringify({ targets: ['jira:x.example'] }), { mode: 0o600 });
  setAccountHome(() => account); // the account's home is one directory, the environment names another (in process: the real one is never touched)
  try {
    const outside = { HOME: h, PLANGRAPH_CONFIG_DIR: path.join(h, 'cfg') };
    assert.deepEqual([configRoot(outside).problem, isTrusted('jira:x.example', outside)], [null, true]);
    for (const cc of CC) {
      assert.match(configRoot({ ...outside, ...cc }).problem ?? '', new RegExp(`only in ${path.join(account, '.config', 'plangraph').replace(/[.\\]/g, '\\$&')};`));
      assert.equal(isTrusted('jira:x.example', { ...outside, ...cc }), false);
      assert.notEqual(configRoot({ HOME: h, XDG_CONFIG_HOME: h, ...cc }).problem, null);
      assert.notEqual(configRoot({ HOME: h, ...cc }).problem, null, 'HOME alone does not move it either');
    }
    setAccountHome(() => null);
    assert.match(configRoot({ ...outside, CLAUDECODE: '1' }).problem ?? '', /home directory of your account cannot be determined/);
  } finally { setAccountHome((env) => env.HOME ?? null); }
});

// ---------------------------------------------------------------- layering: what keeps the boundary in one place
const SOURCES = sourceFilesIn(ROOT, ['lib', 'src', 'mcp']);
/** The code of a source file without comments (block and line), so a name in prose does not count. Strings are kept. */
const code = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
const users = (re: RegExp): string[] => SOURCES.filter((f) => re.test(code(f)));

test('layering: only the choke point calls a credential getter', () => {
  assert.deepEqual(users(/\bgetCredentials(?:For)?\b/), ['lib/jira/credentials.ts', 'lib/jira/index.ts', 'src/jira-tenant.ts'], 'lib/jira/credentials.ts defines them, lib/jira/index.ts re-exports them, src/jira-tenant.ts tenantCredentials is the one caller');
  const tenant = code('src/jira-tenant.ts');
  assert.equal(tenant.match(/\bgetCredentialsFor\(/g)?.length, 1, 'one call');
  assert.equal(tenant.match(/\bgetCredentials\(/g) ?? null, null);
  const fn = tenant.slice(tenant.indexOf('export async function tenantCredentials('));
  assert.ok(fn.indexOf('if (!proofCovers(proof, t.tenant)) throw notTrusted(t, env);') > 0 && fn.indexOf('if (!proofCovers(proof, t.tenant)) throw notTrusted(t, env);') < fn.indexOf('getCredentialsFor('), 'the proof is checked before the getter is reached');
  assert.deepEqual(users(/\btenantCredentials\(/), ['src/fetch-runners.ts', 'src/jira-tenant.ts', 'src/source-deps.ts', 'src/tracker-factory.ts'], 'the callers of the choke point: ingest fetch, ingest source and the tracker provider');
  assert.deepEqual(users(/\bmakeClient\(/), ['lib/jira/client.ts', 'lib/jira/provider.ts', 'src/fetch-runners.ts', 'src/source-deps.ts'], 'a client is built only where the credentials came from the choke point');
  assert.deepEqual(users(/\bghRunner\(/), ['src/fetch-runners.ts']);
  assert.deepEqual(users(/\bPROVEN\.add\(/), ['lib/fetch/trust.ts'], 'one maker of proofs');
  assert.equal(code('lib/fetch/trust.ts').match(/\bPROVEN\.add\(/g)?.length, 1);
  // a credential variable or helper is named nowhere else
  assert.deepEqual(users(/JIRA_API_TOKEN|JIRA_OP_REF|find-generic-password|secret-tool/).filter((f) => !['lib/jira/credentials.ts', 'lib/jira/redact.ts'].includes(f)).filter((f) => /\benv(?:\.|\[)\s*['"]?(?:JIRA_API_TOKEN|JIRA_OP_REF)/.test(code(f))), []);
});

test('layering: only lib/trustenv.ts reads a trust variable from an environment, and only lib/fetch/trust.ts decides the config directory', () => {
  const names = TRUST_VARS.join('|');
  const reads = new RegExp(`\\benv\\s*(?:\\?\\.|\\.|\\[\\s*['"\`])\\s*(?:${names})\\b|\\{[^}]*\\b(?:${names})\\b[^}]*\\}\\s*=\\s*(?:[\\w.]+\\.)?env\\b`);
  assert.deepEqual(users(reads), [], 'trustVar (or sitePins, which only narrows) is the one reader');
  assert.match(code('lib/trustenv.ts'), /insideClaudeCode\(env\) \? undefined : env\[name\]/);
  const dirs = /\benv\s*(?:\?\.|\.|\[\s*['"`])\s*(?:PLANGRAPH_CONFIG_DIR|XDG_CONFIG_HOME)\b/;
  assert.deepEqual(users(dirs), ['lib/consent/classify.ts', 'lib/fetch/trust.ts', 'src/commands/refresh-auto.ts', 'src/floor.js'], 'src/commands/refresh-auto.ts and src/floor.js read only the 64-byte `auto` switch file on the dependency-free hot path and trust nothing from it; userConfigDir is the one rule; configRoot is checked by the trust list, the registry and the consent tokens (the consent hook only looks at the names to word its dialog: best effort, not the boundary)');
  for (const f of ['lib/consent/token.ts', 'src/jira-tenant.ts']) assert.match(code(f), /configRoot\(env\)/, f);
  assert.deepEqual(users(/\binsideClaudeCode\s*=/), ['lib/trustenv.ts'], 'one definition of "inside Claude Code"');
});

test('a jira or confluence host on a port other than 443 is its own trust target, so a Data Center host on a port can be trusted and read', async () => {
  for (const [given, want] of [['jira:Jira.Corp.Example:8443', 'jira:jira.corp.example:8443'], ['jira:h.example.:8443', 'jira:h.example:8443'], ['jira:h.example:443', 'jira:h.example'], ['confluence:h.example:8443/12', 'confluence:h.example:8443/12'],
    ['jira:h.example:0', null], ['jira:h.example:99999', null], ['jira:h.example:08', null], ['jira:a:b:1', null], ['jira::8443', null], ['github:a/b:1', null], ['other:y:1', null]] as const) assert.equal(canonicalTarget(given), want, given);
  const root = repo({ jira: { tenant: 'dc' } });
  const env = home({ aliases: { dc: { auth: { mode: 'datacenter' }, base_url: 'https://jira.corp.example:8443', jql: 'project = D', credentials: { token_env: 'DC_TOKEN' }, repos: [keyOf(root)] } } }, { DC_TOKEN: 'dc-secret-token-123', PLANGRAPH_JIRA_DC_HOSTS: 'jira.corp.example:8443' });
  const s = spies(env), refused = await pull(root, s);
  assert.equal(refused.code, 3); assert.match(refused.text, /plangraph setup trust jira:jira\.corp\.example:8443$/m); untouched(s, 'not trusted yet');
  trust('jira:jira.corp.example', env);
  assert.equal((await pull(root, s)).code, 3, 'trust for the host without the port is trust for another target');
  trust('jira:jira.corp.example:8443', env);
  assert.equal(isTrusted('jira:JIRA.corp.example:8443', env), true);
  const ok = await pull(root, s);
  assert.equal(ok.code, 0, ok.text);
  assert.ok(s.urls.length > 0 && s.urls.every((u) => u.startsWith('https://jira.corp.example:8443/')), s.urls.join());
});
