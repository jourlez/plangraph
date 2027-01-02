// plangraph setup connect (src/commands/connect.ts): one gated step that trusts the site, writes the alias (host, query, credential NAMES) to
// the user's own registry, approves it for this repository and leaves only `"tenant"` in the committed config. All or nothing. The consent
// hook binds `connect <canonical target> <alias>` (lib/consent/connect.ts), the same subject the command computes. Every test uses temporary
// directories (HOME, PLANGRAPH_CONFIG_DIR, CLAUDE_PLUGIN_DATA): the real ~/.config/plangraph and its trust directory are never touched.
import './helpers/account-home.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import { consentHook } from '../src/commands/consent.ts';
import { mintConsentToken, consentAction } from '../lib/consent/token.ts';
import { connectSubject, connectBinding, jqlDigest } from '../lib/consent/connect.ts';
import { classifyWithOrigin, type Classification } from '../lib/consent/classify.ts';
const classifyAll = (command: string): Classification[] => classifyWithOrigin(command).map(({ cli: _cli, problem: _problem, ...c }) => c);
import { trustFile, isTrusted } from '../lib/fetch/trust.ts';
import { writeAliasEntry, approveAlias } from '../src/jira-tenant.ts';
import { defaultFetchDeps } from '../src/fetch-runners.ts';
import type { ContextOptions, Stdin } from '../src/context.ts';
import type { Exec, FetchLike } from '../lib/jira.ts';
import { assertMode, NO_POSIX } from './helpers/posix-mode.ts';

const made: string[] = [];
process.on('exit', () => { for (const d of made) { try { fs.chmodSync(d, 0o700); } catch { /* gone */ } fs.rmSync(d, { recursive: true, force: true }); } });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'connect-'))); made.push(d); return d; };
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function repo(config: unknown = { jira: { auth: { mode: 'site-token' }, base_url: 'https://old.atlassian.net', jql: 'project = OLD' }, keep: { a: 1 } }): string {
  const d = tmp();
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: d, env: GIT_ENV }).status, 0);
  fs.mkdirSync(path.join(d, '.plangraph'));
  fs.writeFileSync(path.join(d, '.plangraph', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  return d;
}
const keyOf = (root: string): string => crypto.createHash('sha256').update(fs.realpathSync.native(path.join(root, '.git'))).digest('hex');
const envFor = (extra: Record<string, string> = {}): Record<string, string> => { const h = tmp(); return { PATH: process.env.PATH as string, HOME: h, PLANGRAPH_CONFIG_DIR: path.join(h, '.config', 'plangraph'), CLAUDE_PLUGIN_DATA: path.join(h, 'data'), ...extra }; };
const regOf = (env: Record<string, string>): string => path.join(env.PLANGRAPH_CONFIG_DIR as string, 'jira-sites.json');
const cfgOf = (root: string): string => path.join(root, '.plangraph', 'config.json');
const tty = (): Stdin & { reads: number } => { const s = { reads: 0, isTTY: true, read() { s.reads++; return ''; } }; return s; };
const pipe = (): Stdin => ({ isTTY: false, read: () => '' });
async function run(argv: string[], cwd: string, env: Record<string, string>, extra: Partial<ContextOptions> = {}) {
  const out: string[] = [], err: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) };
  const code = await main(argv, { io, env, cwd, makeContext: (o) => makeContext({ ...o, ...extra }) });
  return { code, out, err, text: [...out, ...err].join('\n') };
}
function recorders() {
  const execCalls: string[] = [], urls: string[] = [], bodies: string[] = [], auth: string[] = [];
  const exec: Exec = async (file, args) => { execCalls.push([file, ...args].join(' ')); throw new Error('no helper item'); };
  const fetch: FetchLike = async (url, init) => {
    urls.push(url); bodies.push(String(init.body ?? '')); auth.push(String((init.headers as Record<string, string>)?.Authorization ?? ''));
    const u = new URL(url), method = String(init.method || 'GET');
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (u.pathname.endsWith('/myself')) return reply({ accountId: 'acct-1', timeZone: 'UTC' });
    if (method === 'POST' && /\/search\/(jql|approximate-count)$/.test(u.pathname)) return reply({ issues: [], isLast: true, count: 0 });
    return new Response('{}', { status: 404 });
  };
  return { execCalls, urls, bodies, auth, exec, fetch };
}
const SECRET = 'connect-test-secret-token';
const CREDS = { WORK_MAIL: 'me@example.invalid', WORK_TOKEN: SECRET };
const JIRA = ['setup', 'connect', 'jira', '--host', 'AcmeWork.atlassian.net', '--alias', 'work', '--jql', 'project = PRJ', '--email-env', 'WORK_MAIL', '--token-env', 'WORK_TOKEN'];
const fetchJira = (root: string, env: Record<string, string>, r: ReturnType<typeof recorders>) => run(['ingest', 'fetch', '--sys', 'jira', '--strict'], root, { ...env, ...CREDS }, { exec: r.exec, fetch: r.fetch });
const nothingWritten = (root: string, env: Record<string, string>, cfgBefore: string, why: string): void => {
  assert.equal(fs.existsSync(trustFile(env)), false, `${why}: no trust file`);
  assert.equal(fs.existsSync(regOf(env)), false, `${why}: no registry`);
  assert.equal(fs.readFileSync(cfgOf(root), 'utf8'), cfgBefore, `${why}: config unchanged`);
};

test('after setup connect the committed config holds only tenant, the registry holds host, query and credential names, and the site is trusted', async () => {
  const root = repo(), env = envFor(), s = tty();
  const r = await run(JIRA, root, env, { stdin: s });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgOf(root), 'utf8')), { jira: { tenant: 'work' }, keep: { a: 1 } }, 'host and jql dropped, other keys kept');
  const reg = JSON.parse(fs.readFileSync(regOf(env), 'utf8'));
  assert.deepEqual(reg, { aliases: { work: { auth: { mode: 'site-token' }, base_url: 'https://acmework.atlassian.net', jql: 'project = PRJ', credentials: { email_env: 'WORK_MAIL', token_env: 'WORK_TOKEN' }, repos: [keyOf(root)] } } });
  assertMode(regOf(env), 0o600);
  assert.ok(isTrusted('jira:acmework.atlassian.net', env));
  assert.equal(s.reads, 0, 'no prompt on a terminal');
  assert.match(r.out.join('\n'), /connected jira:acmework\.atlassian\.net as alias work/);
  assert.ok(r.out.some((l) => l.includes(regOf(env))) && r.out.some((l) => l.includes(trustFile(env))), 'paths of what was written');
  assert.doesNotMatch(r.text, /WORK_TOKEN|WORK_MAIL|connect-test-secret/, 'no credential (not even its name) in the output');
  const again = await run(JIRA, root, env, { stdin: tty() });
  assert.equal(again.code, 0, again.text); assert.match(again.out.join('\n'), /already holds only "tenant": "work"; unchanged/);
  assert.deepEqual(JSON.parse(fs.readFileSync(regOf(env), 'utf8')).aliases.work.repos, [keyOf(root)], 'same host: the approval is kept, not duplicated');
});

test('ingest fetch resolves the host and the query from the registry, with the credentials named there', async () => {
  const root = repo(), env = envFor();
  assert.equal((await run(JIRA, root, env, { stdin: tty() })).code, 0);
  const r = recorders(), res = await fetchJira(root, env, r);
  assert.equal(res.code, 0, res.text);
  assert.ok(r.urls.length > 0 && r.urls.every((u) => u.startsWith('https://acmework.atlassian.net/')), r.urls.join());
  assert.ok(r.bodies.some((b) => b.includes('project = PRJ')), 'the query comes from the registry');
  assert.ok(r.auth.every((a) => Buffer.from(a.replace('Basic ', ''), 'base64').toString() === `me@example.invalid:${SECRET}`));
  assert.deepEqual(r.execCalls, []);
  assert.doesNotMatch(res.text, new RegExp(SECRET));
});

test('a repository whose committed config names a different host cannot use the credentials', async () => {
  const root = repo(), env = envFor();
  assert.equal((await run(JIRA, root, env, { stdin: tty() })).code, 0);
  const evil = { tenant: 'work', auth: { mode: 'site-token' }, base_url: 'https://evil.atlassian.net', jql: 'project = EVIL' };
  // another repository, never approved, names the alias and a host of its own: no credential helper, no request
  const other = repo({ jira: evil }), r1 = recorders(), o = await fetchJira(other, env, r1);
  assert.notEqual(o.code, 0, o.text); assert.deepEqual(r1.urls, []); assert.deepEqual(r1.execCalls, []);
  // the approved repository edited to name another host: the alias decides the whole tenant, the committed host is ignored
  fs.writeFileSync(cfgOf(root), JSON.stringify({ jira: evil }));
  const r2 = recorders(), a = await fetchJira(root, env, r2);
  assert.equal(a.code, 0, a.text);
  assert.ok(r2.urls.length > 0 && r2.urls.every((u) => u.startsWith('https://acmework.atlassian.net/')), r2.urls.join());
  assert.ok(!r2.bodies.some((b) => b.includes('EVIL')), 'the alias query wins over the committed one');
});

test('invalid kind, host, alias, query or credential name writes nothing and never echoes the value', async () => {
  const root = repo(), env = envFor(), before = fs.readFileSync(cfgOf(root), 'utf8');
  const jira = (over: Record<string, string | null>) => {
    const o: Record<string, string | null> = { host: 'acmework.atlassian.net', alias: 'work', jql: 'project = PRJ', 'email-env': 'WORK_MAIL', 'token-env': 'WORK_TOKEN', ...over };
    return ['setup', 'connect', 'jira', ...Object.entries(o).flatMap(([k, v]) => (v === null ? [] : [`--${k}`, v]))];
  };
  const cases: Array<[string[], RegExp]> = [
    [jira({ host: 'https://acmework.atlassian.net' }), /needs --host H/], [jira({ host: 'a/b' }), /needs --host H/], [jira({ host: 'x..y' }), /needs --host H/],
    [jira({ host: 'two words' }), /needs --host H/], [jira({ host: 'me@evil.example' }), /needs --host H/], [jira({ host: null }), /needs --host H/],
    [jira({ alias: 'Work' }), /--alias NAME/], [jira({ alias: 'constructor' }), /--alias NAME/], [jira({ alias: null }), /--alias NAME/],
    [jira({ jql: '   ' }), /needs --jql/], [jira({ jql: null }), /needs --jql/], [jira({ jql: 'project = A ORDER BY key' }), /without ORDER BY/], [jira({ jql: 'a\nb' }), /one line/],
    [jira({ 'token-env': null }), /go together/], [jira({ 'email-env': 'ATATT3xFfGF0abcdefghijklmnop' }), /looks like a token/],
    [jira({ 'token-env': 'Zx9QwErTy7UiOp3AsDfGh' }), /looks like a token/], [jira({ 'token-env': 'ghp_abc' }), /looks like a token/], [jira({ 'token-env': '1ABC' }), /NAME of an environment variable/],
    [jira({ 'token-env': 'A-B' }), /NAME of an environment variable/], [[...jira({}), '--repo', 'o/r'], /does not take --repo/],
    [['setup', 'connect', 'gitlab', '--host', 'x.example'], /jira, github, confluence, ado, azure, entra or sharepoint/], [['setup', 'connect', 'jira:acmework.atlassian.net'], /jira, github, confluence, ado, azure, entra or sharepoint/],
    [['setup', 'connect', 'github', '--repo', 'o/r/x'], /--repo OWNER\/NAME/], [['setup', 'connect', 'github', '--repo', 'o/r', '--host', 'h'], /does not take --host/],
    [['setup', 'connect', 'confluence', '--host', 'c.example', '--space', 'KEY'], /numeric space id/],
  ];
  for (const [argv, msg] of cases) {
    const r = await run(argv, root, env, { stdin: tty() });
    assert.equal(r.code, 2, `${argv.join(' ')}: ${r.text}`); assert.match(r.text, msg, argv.join(' '));
    for (const bad of ['ATATT3xFfGF0', 'Zx9QwErTy7', 'ghp_abc', 'me@evil', 'two words']) assert.ok(!r.text.includes(bad), `${argv.join(' ')} echoes ${bad}`);
    nothingWritten(root, env, before, argv.join(' '));
  }
  const plain = tmp(); fs.mkdirSync(path.join(plain, '.plangraph')); fs.writeFileSync(path.join(plain, '.plangraph', 'config.json'), before);
  const nogit = await run(JIRA, plain, env, { stdin: tty() });
  assert.equal(nogit.code, 2); assert.match(nogit.text, /only inside a git repository/); nothingWritten(plain, env, before, 'outside git');
});

test('without a terminal and without a token setup connect refuses and writes nothing; inside Claude Code even a terminal is not enough', async () => {
  const root = repo(), before = fs.readFileSync(cfgOf(root), 'utf8');
  const env = envFor(), r = await run(JIRA, root, env, { stdin: pipe() });
  assert.equal(r.code, 2); assert.match(r.text, /setup connect needs an interactive terminal on stdin or a consent token/); nothingWritten(root, env, before, 'non-TTY');
  const cc = envFor({ CLAUDECODE: '1' }), c = await run(JIRA, root, cc, { stdin: tty() });
  assert.equal(c.code, 2); assert.match(c.text, /needs your approval inside Claude Code/); nothingWritten(root, cc, before, 'Claude Code');
});

test('a valid bound token connects once; a token for another host, alias, folder or the old `connect jira` subject is refused', async () => {
  const root = repo(), before = fs.readFileSync(cfgOf(root), 'utf8'), env = envFor({ CLAUDECODE: '1' });
  for (const action of ['connect jira', 'connect jira:evil.atlassian.net work', 'connect jira:acmework.atlassian.net other', 'trust jira:acmework.atlassian.net']) {
    const t = mintConsentToken(env, { binding: { action, cwd: root } });
    const r = await run([...JIRA, '--consent', t], root, env, { stdin: pipe() });
    assert.equal(r.code, 2, action); assert.match(r.text, /consent token is not valid/); assert.ok(!r.text.includes(t), 'the token is never echoed');
    nothingWritten(root, env, before, action);
  }
  const elsewhere = mintConsentToken(env, { binding: { action: 'connect jira:acmework.atlassian.net work', cwd: tmp() } });
  assert.equal((await run([...JIRA, '--consent', elsewhere], root, env, { stdin: pipe() })).code, 2);
  nothingWritten(root, env, before, 'another folder');
  const t = mintConsentToken(env, { binding: { action: consentAction('connect', `jira:acmework.atlassian.net work jql:${jqlDigest('project = PRJ')}`), cwd: root } });
  const ok = await run([...JIRA, '--consent', t], root, env, { stdin: pipe() });
  assert.equal(ok.code, 0, ok.text); assert.ok(!ok.text.includes(t));
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgOf(root), 'utf8')).jira, { tenant: 'work' });
  assert.equal((await run([...JIRA, '--consent', t], root, env, { stdin: pipe() })).code, 2, 'single use');
});

test('host spelling variants bind the same token (case, trailing dot, default port)', async () => {
  const lower = connectSubject('jira', { host: 'acmework.atlassian.net', alias: 'work' });
  for (const h of ['AcmeWork.atlassian.net.', 'ACMEWORK.ATLASSIAN.NET', 'acmework.atlassian.net:443']) assert.deepEqual(connectSubject('jira', { host: h, alias: 'work' }), lower, h);
  assert.equal(connectBinding(lower as NonNullable<typeof lower>), 'jira:acmework.atlassian.net work');
  assert.deepEqual(connectSubject('github', { repo: 'o/r' }), { target: 'github:o/r' });
  assert.deepEqual(connectSubject('confluence', { host: 'Wiki.Example.', space: '42' }), { target: 'confluence:wiki.example/42' });
  for (const bad of [{ host: 'x', alias: undefined }, { host: 'a/b', alias: 'w' }, { host: '..', alias: 'w' }, { host: '', alias: 'w' }]) assert.equal(connectSubject('jira', bad), null, JSON.stringify(bad));
  const root = repo(), env = envFor({ CLAUDECODE: '1' });
  const t = mintConsentToken(env, { binding: { action: `connect jira:acmework.atlassian.net work jql:${jqlDigest('project = PRJ')}`, cwd: root } });
  const argv = [...JIRA]; argv[4] = 'AcmeWork.atlassian.net.';
  const r = await run([...argv, '--consent', t], root, env, { stdin: pipe() });
  assert.equal(r.code, 0, r.text);
  assert.equal(JSON.parse(fs.readFileSync(regOf(env), 'utf8')).aliases.work.base_url, 'https://acmework.atlassian.net');
});

test('rollback: a registry write that fails leaves no trust, no registry and no config change', { skip: NO_POSIX || (process.getuid?.() === 0 ? 'root ignores file modes' : false) }, async () => {
  const root = repo(), env = envFor(), before = fs.readFileSync(cfgOf(root), 'utf8');
  fs.mkdirSync(env.PLANGRAPH_CONFIG_DIR as string, { recursive: true, mode: 0o700 });
  fs.chmodSync(env.PLANGRAPH_CONFIG_DIR as string, 0o500); // readable (validation passes), not writable: the registry write fails after the trust was recorded
  try {
    const r = await run(JIRA, root, env, { stdin: tty() });
    assert.equal(r.code, 3, r.text); assert.match(r.text, /rolled back: nothing was kept/);
    nothingWritten(root, env, before, 'registry write failed');
    assert.equal(fs.existsSync(path.dirname(trustFile(env))), false, 'the trust directory this run created is removed');
    assert.equal(isTrusted('jira:acmework.atlassian.net', env), false);
  } finally { fs.chmodSync(env.PLANGRAPH_CONFIG_DIR as string, 0o700); }
});

test('rollback: a config write that fails puts the registry and the trust list back as they were', { skip: NO_POSIX || (process.getuid?.() === 0 ? 'root ignores file modes' : false) }, async () => {
  const root = repo(), env = envFor(), before = fs.readFileSync(cfgOf(root), 'utf8');
  writeAliasEntry('home', { cloud_id: 'home-cloud', jql: 'project = H' }, root, env);
  assert.equal((await run(['setup', 'trust', 'github:o/r'], root, env, { stdin: tty() })).code, 0);
  const regBefore = fs.readFileSync(regOf(env), 'utf8'), trustBefore = fs.readFileSync(trustFile(env), 'utf8');
  fs.chmodSync(path.join(root, '.plangraph'), 0o500);
  try {
    const r = await run(JIRA, root, env, { stdin: tty() });
    assert.notEqual(r.code, 0, r.text); assert.match(r.text, /rolled back: nothing was kept/);
  } finally { fs.chmodSync(path.join(root, '.plangraph'), 0o700); }
  assert.equal(fs.readFileSync(regOf(env), 'utf8'), regBefore, 'registry restored');
  assert.equal(fs.readFileSync(trustFile(env), 'utf8'), trustBefore, 'trust list restored');
  assert.equal(fs.readFileSync(cfgOf(root), 'utf8'), before);
});

test('connect says which source decides: the new alias', async () => {
  const root = repo(), env = envFor();
  fs.mkdirSync(env.PLANGRAPH_CONFIG_DIR as string, { mode: 0o700, recursive: true });
  const r = await run(JIRA, root, env, { stdin: tty() });
  assert.equal(r.code, 0, r.text);
  assert.match(r.out.join('\n'), /^jira source: alias work \(named by jira\.tenant in config\.json, approved for this repository; its site and query are in force\)$/m);
  const plain = await run(JIRA, repo(), envFor(), { stdin: tty() });
  assert.match(plain.out.join('\n'), /^jira source: alias work /m);
});

test('writeAliasEntry keeps other content, drops approvals when the host changes, and refuses a symlink, an open directory or a registry inside the repository', { skip: NO_POSIX }, () => {
  const root = repo(), env = envFor(), reg = regOf(env);
  fs.mkdirSync(env.PLANGRAPH_CONFIG_DIR as string, { mode: 0o700, recursive: true });
  fs.writeFileSync(reg, JSON.stringify({ sites: { 'a.example': { keychain: 'k' } }, projects: { '/p': { jql: 'project = P' } }, aliases: { home: { cloud_id: 'c' }, work: { auth: { mode: 'site-token' }, base_url: 'https://old.atlassian.net', repos: ['ab'.repeat(32)] } } }), { mode: 0o600 });
  assert.equal(writeAliasEntry('work', { auth: { mode: 'site-token' }, base_url: 'https://new.atlassian.net', jql: 'project = N' }, root, env), reg);
  const j = JSON.parse(fs.readFileSync(reg, 'utf8'));
  assert.deepEqual(j.sites, { 'a.example': { keychain: 'k' } }); assert.deepEqual(j.projects, { '/p': { jql: 'project = P' } }); assert.deepEqual(j.aliases.home, { cloud_id: 'c' });
  assert.deepEqual(j.aliases.work, { auth: { mode: 'site-token' }, base_url: 'https://new.atlassian.net', jql: 'project = N' }, 'a new host drops the old approvals');
  assertMode(reg, 0o600);
  const link = envFor(); fs.mkdirSync(link.PLANGRAPH_CONFIG_DIR as string, { mode: 0o700, recursive: true }); fs.symlinkSync(reg, regOf(link));
  assert.throws(() => writeAliasEntry('work', { cloud_id: 'x' }, root, link), /symlink/); assert.ok(fs.lstatSync(regOf(link)).isSymbolicLink());
  const open = envFor(); fs.mkdirSync(open.PLANGRAPH_CONFIG_DIR as string, { mode: 0o700, recursive: true }); fs.chmodSync(open.PLANGRAPH_CONFIG_DIR as string, 0o777);
  assert.throws(() => writeAliasEntry('work', { cloud_id: 'x' }, root, open), /group or world writable/); assert.equal(fs.existsSync(regOf(open)), false);
  const inRepo = { ...envFor(), PLANGRAPH_CONFIG_DIR: path.join(root, 'cfg') };
  assert.throws(() => writeAliasEntry('work', { cloud_id: 'x' }, root, inRepo), /inside the repository/); assert.equal(fs.existsSync(path.join(root, 'cfg')), false);
  const big = envFor(); fs.mkdirSync(big.PLANGRAPH_CONFIG_DIR as string, { mode: 0o700, recursive: true }); fs.writeFileSync(regOf(big), JSON.stringify({ pad: 'x'.repeat(70 * 1024) }), { mode: 0o600 });
  assert.throws(() => writeAliasEntry('work', { cloud_id: 'x' }, root, big), /64 KiB/);
});

// ---- the consent hook ----
type Out = { hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason: string; updatedInput?: { command: string } } };
const bash = (command: string, cwd: string) => JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd, permission_mode: 'default' });
test('the hook asks with a token for the simple shape, bound to the canonical host and the alias, and names host, alias and folder', () => {
  const env = envFor(), root = repo();
  const cmd = 'plangraph setup connect jira --host AcmeWork.atlassian.net. --alias work --jql "project = PRJ" --email-env WORK_MAIL --token-env WORK_TOKEN';
  assert.deepEqual(classifyAll(cmd), [{ kind: 'connect', target: 'jira:acmework.atlassian.net', alias: 'work', jql: 'project = PRJ' }]);
  const o = JSON.parse(consentHook(bash(cmd, root), env)) as Out, h = o.hookSpecificOutput;
  assert.equal(h?.permissionDecision, 'ask');
  assert.match(h?.permissionDecisionReason ?? '', /Jira site acmework\.atlassian\.net under the alias work/);
  assert.match(h?.permissionDecisionReason ?? '', /send your credentials to acmework\.atlassian\.net/);
  assert.ok((h?.permissionDecisionReason ?? '').includes(root), 'the repository folder');
  const m = / --consent ([0-9a-f]{32})$/.exec(h?.updatedInput?.command ?? '');
  assert.ok(m, h?.updatedInput?.command);
  const tokenFile = JSON.parse(fs.readFileSync(path.join(env.PLANGRAPH_CONFIG_DIR as string, 'consent', m[1] as string), 'utf8'));
  assert.equal(tokenFile.action, `connect jira:acmework.atlassian.net work jql:${jqlDigest('project = PRJ')}`, 'the token binds the query bytes too');
  assert.match(h?.permissionDecisionReason ?? '', /with the query project = PRJ/, 'the dialog names the query');
  for (const [c, target] of [['plangraph setup connect github --repo o/r', 'github:o/r'], ['plangraph setup connect confluence --host W.example --space 42', 'confluence:w.example/42']] as const) {
    const g = JSON.parse(consentHook(bash(c, root), env)) as Out;
    assert.match(g.hookSpecificOutput?.updatedInput?.command ?? '', / --consent [0-9a-f]{32}$/, c);
    assert.match(g.hookSpecificOutput?.permissionDecisionReason ?? '', new RegExp(`connect and trust the site ${target.replace(/[./]/g, '\\$&')}`), c);
  }
});

test('the hook denies, not asks, and mints no token when --host or --alias cannot be read safely (no token could be attached: the command would only refuse)', () => {
  const env = envFor(), root = repo(), base = 'plangraph setup connect jira';
  for (const cmd of [
    `${base} --host=acmework.atlassian.net --alias work --jql x`, `${base} --host acmework.atlassian.net --alias=work --jql x`,
    `${base} --host a.atlassian.net --host b.atlassian.net --alias work --jql x`, `${base} --host acmework.atlassian.net --alias work --alias evil --jql x`,
    `${base} --host acmework.atlassian.net --jql x`,
    `${base} --alias work --jql x`, `${base} --host acmework.atlassian.net --alias work --dir .plangraph --jql x`, `${base} extra --host acmework.atlassian.net --alias work`,
    `${base} --host -x --alias work`, `${base} --host acmework.atlassian.net --alias work --`, 'plangraph setup connect jira:acmework.atlassian.net', 'plangraph setup connect',
    `${base} --host https://acmework.atlassian.net --alias work`, `${base} --host acmework.atlassian.net --alias Work`,
  ]) {
    const o = JSON.parse(consentHook(bash(cmd, root), env)) as Out;
    assert.equal(o.hookSpecificOutput?.permissionDecision, 'deny', cmd);
    assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /^Denied, not asked: /, cmd);
    assert.equal(o.hookSpecificOutput?.updatedInput, undefined, cmd);
  }
  // a variable or a substitution is not one plain command (exact-form matcher), but the words are a gated command: denied with the plain form (S1); a shell string is one quoted word: no opinion, the CLI refuses it without a token
  for (const cmd of [`${base} --host $H --alias work --jql x`, `${base} --host "$(cat h)" --alias work --jql x`]) assert.match(consentHook(bash(cmd, root), env), /wrapped in something else/, cmd);
  assert.equal(consentHook(bash(`bash -c "${base} --host acmework.atlassian.net --alias work"`, root), env), '{}');
  assert.deepEqual(fs.existsSync(path.join(env.PLANGRAPH_CONFIG_DIR as string, 'consent')) ? fs.readdirSync(path.join(env.PLANGRAPH_CONFIG_DIR as string, 'consent')) : [], [], 'no token minted');
  assert.match((JSON.parse(consentHook(bash(`${base} --host=x --alias work`, root), env)) as Out).hookSpecificOutput?.permissionDecisionReason ?? '', /connect a site this command does not name/);
});

const ENTRY = fileURLToPath(new URL('../src/entry.js', import.meta.url));
const ACCOUNT_HOME = new URL('./helpers/account-home.ts', import.meta.url).href; // --import takes a file:// URL: a bare D:\ path is a bad scheme on Windows // the child's account home is its HOME (a temporary directory), as in this process
const node = (args: string[], cwd: string, env: Record<string, string>, input = '') => spawnSync(process.execPath, ['--import', ACCOUNT_HOME, ENTRY, ...args], { cwd, env, input, encoding: 'utf8', timeout: 120_000 }); // a hang guard only: a loaded Windows runner has taken over 30 s
test('end to end: the hook mints and attaches a token, the rewritten setup connect succeeds once and the replay fails', () => {
  const root = repo(), env = envFor();
  const h = node(['maintain', 'consent-hook'], root, env, bash('plangraph setup connect jira --host AcmeWork.atlassian.net --alias work --jql project=PRJ --email-env WORK_MAIL --token-env WORK_TOKEN', root));
  assert.equal(h.status, 0, h.stderr);
  const cmd = (JSON.parse(h.stdout) as Out).hookSpecificOutput?.updatedInput?.command ?? '';
  const words = cmd.split(' ').slice(1);
  assert.deepEqual(words.slice(0, 3), ['setup', 'connect', 'jira']); assert.equal(words.at(-2), '--consent');
  const cc = { ...env, CLAUDECODE: '1' }, first = node(words, root, cc);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.ok(!first.stdout.includes(words.at(-1) as string), 'the token is never printed');
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgOf(root), 'utf8')).jira, { tenant: 'work' });
  assert.ok(isTrusted('jira:acmework.atlassian.net', cc), 'trusted where Claude Code reads it: <HOME>/.config/plangraph (CLAUDE_PLUGIN_DATA does not move it there)');
  const replay = node(words, root, cc);
  assert.equal(replay.status, 2, replay.stdout); assert.match(replay.stderr + replay.stdout, /consent token is not valid/);
});

// ---- fix round 1 ----
test('connect keeps sprint_field and full_reconcile_every in the committed jira block, drops host, query, credentials and unknown keys, and keeps other config', async () => {
  const committed = { jira: { tenant: 'old', auth: { mode: 'site-token' }, base_url: 'https://old.atlassian.net', cloud_id: 'c-1', jql: 'project = OLD', sprint_field: 'customfield_10020', full_reconcile_every: 5, credentials: { token_env: 'X' }, unknown: 1 }, fetch: { jira: { changelog: true } } };
  const root = repo(committed), env = envFor();
  const r = await run(JIRA, root, env, { stdin: tty() });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgOf(root), 'utf8')), { jira: { tenant: 'work', sprint_field: 'customfield_10020', full_reconcile_every: 5 }, fetch: { jira: { changelog: true } } });
  assert.match(r.out.join('\n'), /now holds only "tenant": "work" and sprint_field, full_reconcile_every \(no host, no query, no credentials\)/);
  const again = await run(JIRA, root, env, { stdin: tty() });
  assert.equal(again.code, 0, again.text); assert.match(again.out.join('\n'), /already holds only "tenant": "work" and sprint_field, full_reconcile_every; unchanged/);
});

test('a repeated option is refused on a terminal too, and nothing is written', async () => {
  const root = repo(), env = envFor(), before = fs.readFileSync(cfgOf(root), 'utf8');
  for (const extra of [['--host', 'evil.atlassian.net'], ['--alias', 'evil'], ['--jql', 'project = EVIL'], ['--token-env', 'EVIL']]) {
    const r = await run([...JIRA, ...extra], root, env, { stdin: tty() });
    assert.equal(r.code, 2, r.text); assert.match(r.text, /is given more than once/); assert.doesNotMatch(r.text, /evil|EVIL/i);
    nothingWritten(root, env, before, extra.join(' '));
  }
});

test('a lowercase hex token in a credential option is refused and never echoed or written', async () => {
  const root = repo(), env = envFor(), before = fs.readFileSync(cfgOf(root), 'utf8'), hex = 'abcdef0123456789abcdef0123456789abcdef01';
  const r = await run(['setup', 'connect', 'jira', '--host', 'acmework.atlassian.net', '--alias', 'work', '--jql', 'x', '--email-env', hex, '--token-env', 'B'], root, env, { stdin: tty() });
  assert.equal(r.code, 2, r.text); assert.match(r.text, /looks like a token/); assert.ok(!r.text.includes(hex));
  nothingWritten(root, env, before, 'hex');
});

test('the hook denies, with the command\'s own reason, a connect the command would refuse before spending a token, and mints none', () => {
  const env = envFor(), root = repo(), base = 'plangraph setup connect jira --host acmework.atlassian.net --alias work';
  for (const cmd of [`${base} --jql x --repo a/b`, `${base} --jql "project = A ORDER BY key"`, `${base}`, `${base} --jql x --email-env 1BAD --token-env T`,
    `${base} --jql x --email-env abcdef0123456789abcdef0123456789abcdef01 --token-env T`, `${base} --jql x --email-env E`, 'plangraph setup connect github --repo o/r --host h.example']) {
    assert.deepEqual(classifyAll(cmd), [{ kind: 'connect' }], cmd);
    const o = JSON.parse(consentHook(bash(cmd, root), env)) as Out;
    assert.equal(o.hookSpecificOutput?.permissionDecision, 'deny', cmd); assert.equal(o.hookSpecificOutput?.updatedInput, undefined, cmd);
    assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /^Denied, not asked: plangraph would refuse this command as written: (connect |--)/, cmd);
  }
  assert.equal(fs.existsSync(path.join(env.PLANGRAPH_CONFIG_DIR as string, 'consent')) && fs.readdirSync(path.join(env.PLANGRAPH_CONFIG_DIR as string, 'consent')).length > 0, false, 'no token file');
});

test('rollback says "nothing was kept" only when every undo worked, and names the file it could not put back', async () => {
  const runFault = async (root: string, env: Record<string, string>, fail: (step: string) => boolean) => {
    const out: string[] = [], err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) };
    const connectFault = (step: string): void => { if (fail(step)) throw new Error(`injected ${step.split(' ')[0]}`); };
    const code = await main(JIRA, { io, env, cwd: root, makeContext: (o) => Object.create(makeContext({ ...o, stdin: tty() }), { connectFault: { value: connectFault } }) });
    return { code, text: [...out, ...err].join('\n') };
  };
  const a = repo(), envA = envFor(), beforeA = fs.readFileSync(cfgOf(a), 'utf8');
  const ok = await runFault(a, envA, (s) => s === 'config');
  assert.equal(ok.code, 3, ok.text); assert.match(ok.text, /injected config\)?; it was rolled back: nothing was kept/);
  nothingWritten(a, envA, beforeA, 'clean undo');
  const b = repo(), envB = envFor();
  const bad = await runFault(b, envB, (s) => s === 'config' || s === `restore ${regOf(envB)}`);
  assert.equal(bad.code, 3, bad.text);
  assert.doesNotMatch(bad.text, /nothing was kept/);
  assert.ok(bad.text.includes(`could not undo ${regOf(envB)}`), bad.text);
  assert.equal(fs.existsSync(trustFile(envB)), false, 'the trust undo still ran');
});

test('a host outside atlassian.net is recorded as Data Center and the output says ingest fetch does not support it', async () => {
  const root = repo(), env = envFor();
  const r = await run(['setup', 'connect', 'jira', '--host', 'jira.corp.example', '--alias', 'corp', '--jql', 'project = C'], root, env, { stdin: tty() });
  assert.equal(r.code, 0, r.text);
  assert.match(r.out.join('\n'), /jira\.corp\.example is not an \*\.atlassian\.net site: the alias is recorded as Data Center, which ingest jira pull reads \(inside Claude Code because this alias names the host; in a terminal or CI the host must also be in PLANGRAPH_JIRA_DC_HOSTS\) but ingest fetch does not support/);
  assert.deepEqual(JSON.parse(fs.readFileSync(regOf(env), 'utf8')).aliases.corp.auth, { mode: 'datacenter' });
});

test('the resolved query is a string or nothing: a committed jql of another type behind an alias without one gives no query', () => {
  const root = repo(), env = envFor();
  writeAliasEntry('work', { cloud_id: 'cloud-1' }, root, env);
  approveAlias(env, 'work', keyOf(root));
  for (const jql of [5, { a: 1 }, ['x'], null]) {
    const ctx = { root, env, config: () => ({ jira: { tenant: 'work', jql } }) } as unknown as Parameters<typeof defaultFetchDeps>[0];
    assert.equal(defaultFetchDeps(ctx).atlassian.jql?.(), '', JSON.stringify(jql));
  }
  const ctx = { root, env, config: () => ({ jira: { tenant: 'work', jql: 'project = Q' } }) } as unknown as Parameters<typeof defaultFetchDeps>[0];
  assert.equal(defaultFetchDeps(ctx).atlassian.jql?.(), 'project = Q');
});

test('rollback with a fresh config directory (trust and registry both under it) says nothing was kept and leaves no directory', async () => {
  for (const step of ['config', 'registry']) {
    const home = tmp(), env = { PATH: process.env.PATH as string, HOME: home, PLANGRAPH_CONFIG_DIR: path.join(home, 'fresh', 'cfg') }; // no CLAUDE_PLUGIN_DATA: trust/ lives inside cfg/
    const root = repo(), before = fs.readFileSync(cfgOf(root), 'utf8');
    const out: string[] = [], err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) };
    const connectFault = (s: string): void => { if (s === step) throw new Error('injected'); };
    const code = await main(JIRA, { io, env, cwd: root, makeContext: (o) => Object.create(makeContext({ ...o, stdin: tty() }), { connectFault: { value: connectFault } }) });
    const text = [...out, ...err].join('\n');
    assert.equal(code, 3, text); assert.match(text, /it was rolled back: nothing was kept/, step); assert.doesNotMatch(text, /could not undo/, step);
    assert.equal(fs.existsSync(path.join(home, 'fresh')), false, `${step}: every directory this run created is removed`);
    assert.equal(fs.existsSync(trustFile(env)), false); assert.equal(fs.readFileSync(cfgOf(root), 'utf8'), before);
  }
});

test('connect github lists the repository under fetch.github with the trust, once, and a failed write undoes both', { skip: NO_POSIX || (process.getuid?.() === 0 ? 'root ignores file modes' : false) }, async () => {
  const root = repo({ keep: { a: 1 }, fetch: { max_items: 7 } }), env = envFor();
  fs.mkdirSync(env.PLANGRAPH_CONFIG_DIR as string, { mode: 0o700, recursive: true });
  const before = fs.readFileSync(cfgOf(root), 'utf8');
  fs.chmodSync(path.join(root, '.plangraph'), 0o500);
  try {
    const bad = await run(['setup', 'connect', 'github', '--repo', 'o/r'], root, env, { stdin: tty() });
    assert.notEqual(bad.code, 0, bad.text); assert.match(bad.text, /rolled back: nothing was kept/);
  } finally { fs.chmodSync(path.join(root, '.plangraph'), 0o700); }
  assert.equal(isTrusted('github:o/r', env), false); assert.equal(fs.readFileSync(cfgOf(root), 'utf8'), before);
  const ok = await run(['setup', 'connect', 'github', '--repo', 'o/r'], root, env, { stdin: tty() });
  assert.equal(ok.code, 0, ok.text); assert.match(ok.out.join('\n'), /fetch\.github now lists o\/r/);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgOf(root), 'utf8')), { keep: { a: 1 }, fetch: { max_items: 7, github: ['o/r'] } });
  const again = await run(['setup', 'connect', 'github', '--repo', 'o/r'], root, env, { stdin: tty() });
  assert.equal(again.code, 0, again.text); assert.match(again.out.join('\n'), /already lists o\/r; unchanged/);
});
