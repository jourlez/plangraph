// Wave 8 of the trust boundary (docs/research/2026-12-01-trust-boundary.md):
//   - a child process that carries a credential (`gh`, `op`, `security`, `secret-tool`) gets an environment built by allowlist
//     (lib/childenv.ts), never the ambient one, and `gh` is pinned to github.com;
//   - inside Claude Code a proxy or certificate variable refuses before a credential is read or sent (lib/trustenv.ts interceptProblem);
//     outside it nothing changes;
//   - "inside Claude Code" means CLAUDECODE or CLAUDE_CODE_ENTRYPOINT, not any CLAUDE_CODE_* setting;
//   - no helper runs for a host the client would refuse; the gh path cannot leave the trusted repository; the hook's protected roots use
//     the account home.
// Every test uses temporary directories; the real ~/.config/plangraph is never touched.
import './helpers/account-home.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import { JiraError } from '../lib/jira.ts';
import type { Exec } from '../lib/jira.ts';
import { childEnv } from '../lib/childenv.ts';
import { INTERCEPT_VARS, insideClaudeCode, interceptProblem } from '../lib/trustenv.ts';
import { isTrusted, setAccountHome, trust } from '../lib/fetch/trust.ts';
import { touchesProtectedFile } from '../lib/consent/classify.ts';
import { resolveTenant, tenantCredentials } from '../src/jira-tenant.ts';
import type { JiraSettings } from '../src/jira-tenant.ts';
import { ghRunner } from '../src/fetch-runners.ts';
import { sourceFilesIn } from './helpers/source-files.ts';
import { proofFor } from './helpers/site-proof.ts';
import type { Stdin } from '../src/context.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const made: string[] = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'childenv-'))); made.push(d); return d; };
const posix = process.platform !== 'win32';

const AMBIENT = {
  PATH: '/usr/bin:/bin', HOME: '/home/u', USER: 'u', LOGNAME: 'u', LANG: 'en_US.UTF-8', LC_ALL: 'C', TERM: 'xterm', TMPDIR: '/tmp/x',
  GH_TOKEN: 'gh-token', GITHUB_TOKEN: 'github-token', GH_CONFIG_DIR: '/home/u/ghc', XDG_CONFIG_HOME: '/home/u/xdg', XDG_RUNTIME_DIR: '/run/user/1', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus',
  GH_HOST: 'evil.example', GH_ENTERPRISE_TOKEN: 'ent-token', GITHUB_ENTERPRISE_TOKEN: 'ent-token-2', GH_REPO: 'evil/repo', GH_DEBUG: '1', GIT_SSH_COMMAND: 'x', SSH_AUTH_SOCK: '/tmp/agent',
  OP_SERVICE_ACCOUNT_TOKEN: 'op-sa', OP_SESSION_my: 'op-sess', OP_CONNECT_HOST: 'http://connect', OP_CONNECT_TOKEN: 'op-ct', OP_CONFIG_DIR: '/tmp/opc',
  JIRA_API_TOKEN: 'jira-token', JIRA_EMAIL: 'me@example.invalid', AWS_SECRET_ACCESS_KEY: 'aws', LD_PRELOAD: '/tmp/evil.so', DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib', NODE_OPTIONS: '--require /tmp/evil.js', EMPTY: '',
  HTTPS_PROXY: 'http://proxy:8080', https_proxy: 'http://proxy:8080', HTTP_PROXY: 'http://proxy:8080', ALL_PROXY: 'socks5://proxy', NO_PROXY: 'localhost', NODE_USE_ENV_PROXY: '1',
  NODE_EXTRA_CA_CERTS: '/tmp/ca.pem', SSL_CERT_FILE: '/tmp/ca.pem', SSL_CERT_DIR: '/tmp/ca', CURL_CA_BUNDLE: '/tmp/ca.pem', NODE_TLS_REJECT_UNAUTHORIZED: '0',
};
const BASE = ['HOME', 'LANG', 'LC_ALL', 'LOGNAME', 'PATH', 'TERM', 'TMPDIR', 'USER'];
const SESSION = ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'];
const PROXY = INTERCEPT_VARS.filter((n) => Object.hasOwn(AMBIENT, n));
const keys = (e: Record<string, string>): string[] => Object.keys(e).sort();

// ---------------------------------------------------------------- I1: the environment of a credential-bearing child
test('childEnv: each helper gets the base names and its own sign-in names, nothing else; an empty value is left out', () => {
  const inside = { ...AMBIENT, CLAUDECODE: '1' };
  assert.deepEqual(keys(childEnv('gh', inside)), [...BASE, ...SESSION, 'GH_TOKEN', 'GITHUB_TOKEN'].sort());
  assert.deepEqual(keys(childEnv('op', inside)), [...BASE, ...SESSION, 'OP_CONNECT_HOST', 'OP_CONNECT_TOKEN', 'OP_SERVICE_ACCOUNT_TOKEN', 'OP_SESSION_my'].sort());
  assert.deepEqual(keys(childEnv('security', inside)), BASE);
  assert.deepEqual(keys(childEnv('secret-tool', inside)), [...BASE, ...SESSION].sort());
  assert.deepEqual(keys(childEnv('anything-else', inside)), BASE);
  for (const h of ['gh', 'op', 'security', 'secret-tool', '__proto__', 'constructor']) {
    const e = childEnv(h, inside);
    for (const never of ['GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_REPO', 'JIRA_API_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'SSH_AUTH_SOCK', 'GIT_SSH_COMMAND', 'EMPTY', 'CLAUDECODE', ...PROXY]) assert.equal(Object.hasOwn(e, never), false, `${h}: ${never}`);
    assert.equal(e.PATH, '/usr/bin:/bin');
  }
  assert.notEqual(childEnv('gh', inside), inside, 'a new object');
});

test('childEnv: outside Claude Code the proxy and certificate variables and the helper\'s config directory pass (a corporate proxy is the person\'s own setting); the redirects never do', () => {
  assert.deepEqual(keys(childEnv('gh', AMBIENT)), [...BASE, ...SESSION, 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME', ...PROXY].sort());
  assert.deepEqual(keys(childEnv('security', AMBIENT)), [...BASE, ...PROXY].sort());
  for (const h of ['gh', 'op', 'security', 'secret-tool']) for (const never of ['GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_REPO', 'LD_PRELOAD', 'NODE_OPTIONS', 'JIRA_API_TOKEN']) assert.equal(Object.hasOwn(childEnv(h, AMBIENT), never), false, `${h}: ${never}`);
  for (const cc of [{ CLAUDECODE: '1' }, { CLAUDE_CODE_ENTRYPOINT: 'cli' }]) for (const n of ['GH_CONFIG_DIR', 'XDG_CONFIG_HOME', ...PROXY]) assert.equal(Object.hasOwn(childEnv('gh', { ...AMBIENT, ...cc }), n), false, n);
});

test('the gh runner starts gh with the allowlisted environment and the host fixed to github.com, whatever GH_HOST says', async () => {
  const seen: Array<{ args: string[]; opts: Record<string, unknown> }> = [];
  const exec = (async (_file: string, args: string[], opts: Record<string, unknown>) => { seen.push({ args: [...args], opts }); return { stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' }; }) as never;
  const get = ['api', '--include', '--method', 'GET', '-H', 'Accept: application/json', 'repos/a/b/pulls?per_page=100'];
  assert.equal((await ghRunner(proofFor('github:a/b'), exec, AMBIENT)(get)).code, 0);
  assert.deepEqual(seen[0]?.args, ['api', '--hostname', 'github.com', '--include', '--method', 'GET', '-H', 'Accept: application/json', 'repos/a/b/pulls?per_page=100']);
  const env = seen[0]?.opts.env as Record<string, string>;
  assert.deepEqual(keys(env), keys(childEnv('gh', AMBIENT)));
  for (const never of ['GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_REPO']) assert.equal(Object.hasOwn(env, never), false, never);
  assert.equal(env.GH_TOKEN, 'gh-token'); assert.equal(env.HTTPS_PROXY, 'http://proxy:8080', 'outside Claude Code the proxy still reaches gh');
  // with no environment given the child gets none of the ambient one either
  assert.equal((await ghRunner(proofFor('github:a/b'), exec)(get)).code, 0);
  assert.deepEqual(seen[1]?.opts.env, {});
});

test('inside Claude Code a proxy or certificate variable refuses gh before it starts, naming the variable and not its value; without one gh runs', async () => {
  let ran = 0;
  const exec = (async () => { ran++; return { stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' }; }) as never, get = ['api', '--include', '--method', 'GET', 'repos/a/b/pulls'];
  const clean = { PATH: '/usr/bin', HOME: '/home/u', GH_TOKEN: 't' };
  for (const [name, value] of [['HTTPS_PROXY', 'http://secret-proxy.example:3128'], ['https_proxy', 'http://secret-proxy.example:3128'], ['HTTP_PROXY', 'http://secret-proxy.example'], ['ALL_PROXY', 'socks5://secret-proxy.example'], ['NODE_USE_ENV_PROXY', '1'], ['NODE_EXTRA_CA_CERTS', '/tmp/secret-ca.pem'], ['SSL_CERT_FILE', '/tmp/secret-ca.pem'], ['SSL_CERT_DIR', '/tmp/secret-ca'], ['NODE_TLS_REJECT_UNAUTHORIZED', '0']] as const) {
    for (const cc of [{ CLAUDECODE: '1' }, { CLAUDE_CODE_ENTRYPOINT: 'cli' }]) {
      const r = await ghRunner(proofFor('github:a/b'), exec, { ...clean, ...cc, [name]: value })(get);
      assert.equal(r.code, 126, name); assert.match(r.err, new RegExp(`refused: ${name} is set inside Claude Code and could redirect or intercept the request that carries your credential`));
      assert.ok(!r.err.includes('secret-'), 'the value is never printed');
    }
    assert.equal(ran, 0);
    assert.equal((await ghRunner(proofFor('github:a/b'), exec, { ...clean, [name]: value })(get)).code, 0, `${name} outside Claude Code`);
    ran = 0;
  }
  assert.equal((await ghRunner(proofFor('github:a/b'), exec, { ...clean, CLAUDECODE: '1', NO_PROXY: 'localhost' })(get)).code, 0, 'NO_PROXY alone sends nothing elsewhere');
  assert.equal(interceptProblem({ CLAUDECODE: '1', HTTPS_PROXY: 'x', SSL_CERT_FILE: 'y' }), 'HTTPS_PROXY, SSL_CERT_FILE are set inside Claude Code and could redirect or intercept the request that carries your credential, so no credential was read or sent; unset them for Claude Code, or run this command in your own terminal');
  assert.equal(interceptProblem({ HTTPS_PROXY: 'x' }), null); assert.equal(interceptProblem({ CLAUDECODE: '1', HTTPS_PROXY: '' }), null);
});

test('the gh runner refuses a path that leaves the trusted repository by `..`, `.` or an encoded dot or slash', async () => {
  let ran = 0;
  const run = ghRunner(proofFor('github:a/b'), (async () => { ran++; return { stdout: '', stderr: '' }; }) as never, {});
  for (const p of ['repos/a/b/../../x/y/pulls', 'repos/a/b/..', 'repos/a/b/./../c', 'repos/a/b/%2e%2e/%2e%2e/user', 'repos/a/b/%2E%2E/x', 'repos/a/b/x%2f..%2f..', 'repos/a/b/%5c..', 'repos/a/b/../b/pulls?per_page=1']) {
    const r = await run(['api', '--include', '--method', 'GET', p]);
    assert.equal(r.code, 126, p); assert.match(r.err, /leaves the trusted repository|not plain/, p);
  }
  assert.equal(ran, 0);
  assert.equal((await run(['api', '--include', '--method', 'GET', 'repos/a/b/pulls?state=all&q=..%2e'])).code, 0, 'the query is not a path');
});

/** A fake helper on PATH that records the names of its environment and prints a secret. */
function fakeHelpers(): { bin: string; log: string } {
  const d = tmp(), bin = path.join(d, 'bin'), log = path.join(d, 'env.log');
  fs.mkdirSync(bin);
  for (const h of ['op', 'security', 'secret-tool']) { fs.writeFileSync(path.join(bin, h), `#!/bin/sh\n{ echo "== ${h}"; env | sed 's/=.*//' | sort; } >> '${log}'\necho 'me@example.invalid:helper-secret-token-1'\n`); fs.chmodSync(path.join(bin, h), 0o755); }
  return { bin, log };
}
// Names the child sees that childEnv did not pass: the shell's own (PWD, SHLVL, _, OLDPWD), macOS's (__CF_USER_TEXT_ENCODING), and
// NODE_V8_COVERAGE, which Node's child_process copies from its own process into every child, even with an explicit `env`, when the test run
// itself collects coverage (`node --test --experimental-test-coverage`). The test asserts below that the ambient value never has it.
const ADDED = ['PWD', 'SHLVL', '_', 'OLDPWD', '__CF_USER_TEXT_ENCODING', 'NODE_V8_COVERAGE'];
const helperEnvs = (log: string): Record<string, string[]> => Object.fromEntries(fs.readFileSync(log, 'utf8').split('== ').filter(Boolean).map((b) => { const [h, ...names] = b.trim().split('\n'); return [h as string, names.filter((n) => !ADDED.includes(n))]; }));

test('the real credential helpers (op, then the keychain helper) are started with the allowlisted environment, not the ambient one', { skip: !posix }, async () => {
  const { bin, log } = fakeHelpers();
  const ambient = { ...AMBIENT, PATH: `${bin}:/usr/bin:/bin`, JIRA_OP_REF: 'op://Private/jira/token', JIRA_API_TOKEN: '' };
  assert.equal(Object.hasOwn(childEnv('op', { ...ambient, NODE_V8_COVERAGE: '/tmp/cov' }), 'NODE_V8_COVERAGE'), false, 'the allowlist does not pass NODE_V8_COVERAGE; under coverage Node adds it to the child by itself');
  const t = resolveTenant({ cloud_id: 'cloud-a', jql: 'x' } as JiraSettings, '/work/repo', { ...ambient, PLANGRAPH_CONFIG_DIR: tmp() });
  const c = await tenantCredentials(t, proofFor('jira:cloud-a'), ambient, { platform: 'win32' }); // no exec seam: the real runner (win32: no keychain helper, so op is the source)
  assert.equal(c.source, 'generic:op');
  assert.deepEqual(helperEnvs(log).op, keys(childEnv('op', ambient)));
  for (const never of ['GH_HOST', 'JIRA_OP_REF', 'LD_PRELOAD', 'NODE_OPTIONS', 'AWS_SECRET_ACCESS_KEY', 'GH_TOKEN']) assert.ok(!helperEnvs(log).op?.includes(never), never);
  fs.rmSync(log);
  const { JIRA_OP_REF: _r, ...noOp } = ambient;
  const helper = process.platform === 'darwin' ? 'security' : 'secret-tool';
  const k = await tenantCredentials(t, proofFor('jira:cloud-a'), noOp, { platform: process.platform === 'darwin' ? 'darwin' : 'linux' });
  assert.equal(k.source, 'host cloud-a:keychain');
  assert.deepEqual(helperEnvs(log)[helper], keys(childEnv(helper, noOp)));
});

test('inside Claude Code a proxy or certificate variable refuses the Jira client before any credential is read; outside it the pull works as before', async () => {
  const execCalls: string[] = [], envReads: string[] = [];
  const exec: Exec = async (file) => { execCalls.push(file); throw new Error('none'); };
  const base = { PATH: '/usr/bin', HOME: tmp(), JIRA_EMAIL: 'me@example.invalid', JIRA_API_TOKEN: 'generic-token-0123456789', JIRA_OP_REF: 'op://Private/jira/generic' };
  const watch = (env: Record<string, string>) => new Proxy(env, { get: (o, k) => { if (typeof k === 'string' && /^JIRA_(EMAIL|API_TOKEN|OP_REF)/.test(k)) envReads.push(k); return Reflect.get(o, k); } });
  const t = resolveTenant({ cloud_id: 'cloud-a', jql: 'x' } as JiraSettings, '/work/repo', { ...base, PLANGRAPH_CONFIG_DIR: tmp() });
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']) {
    const env = { ...base, [name]: 'http://secret-proxy.example:3128' };
    await assert.rejects(tenantCredentials(t, proofFor('jira:cloud-a'), watch({ ...env, CLAUDECODE: '1' }), { exec, platform: 'darwin' }),
      (e: unknown) => e instanceof JiraError && e.code === 'bad_config' && e.message.startsWith(`${name} is set inside Claude Code and could redirect or intercept`) && !e.message.includes('secret-proxy'));
    assert.deepEqual([execCalls, envReads], [[], []], `${name}: nothing read`);
    assert.equal((await tenantCredentials(t, proofFor('jira:cloud-a'), env, { exec, platform: 'darwin' })).source, 'generic:env', `${name} outside Claude Code`);
    execCalls.length = 0; envReads.length = 0; // the outside run may ask a helper: that is the point
  }
  await assert.rejects(tenantCredentials(t, null, { ...base, CLAUDECODE: '1', HTTPS_PROXY: 'x' }, { exec }), (e: unknown) => e instanceof JiraError && e.code === 'not_trusted', 'an untrusted site is said first');
});

// ---------------------------------------------------------------- I2: what "inside Claude Code" means
const cliRun = async (argv: string[], cwd: string, env: Record<string, string>, stdin: Stdin) => {
  const out: string[] = [], err: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) };
  const code = await main(argv, { io, env, cwd, makeContext: (o) => makeContext({ ...o, stdin }) });
  return { code, text: [...out, ...err].join('\n') };
};

test('inside Claude Code means CLAUDECODE or CLAUDE_CODE_ENTRYPOINT; a CLAUDE_CODE_* setting in a profile or in CI does not change plangraph', async () => {
  for (const yes of [{ CLAUDECODE: '1' }, { CLAUDE_CODE_ENTRYPOINT: 'cli' }, { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }]) assert.equal(insideClaudeCode(yes), true, JSON.stringify(yes));
  const settings = { CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000', CLAUDE_CODE_SSE_PORT: '1', CLAUDE_CODE_OAUTH_TOKEN: 'x', CLAUDE_CONFIG_DIR: '/x', CLAUDE_PLUGIN_DATA: '/y' };
  for (const [k, v] of Object.entries(settings)) assert.equal(insideClaudeCode({ [k]: v }), false, k);
  assert.equal(insideClaudeCode(settings), false);
  for (const no of [{}, { CLAUDECODE: '' }, { CLAUDE_CODE_ENTRYPOINT: '' }, { CLAUDECODE: undefined }]) assert.equal(insideClaudeCode(no), false, JSON.stringify(no));
  // behaviour: with such settings a CI job keeps PLANGRAPH_ALLOWED_SITES, its own config directory, its proxy, and a terminal stays a terminal
  const h = tmp(), cfg = path.join(h, 'ci-config'), env = { PATH: process.env.PATH ?? '', HOME: h, PLANGRAPH_CONFIG_DIR: cfg, ...settings, CLAUDE_PLUGIN_DATA: path.join(h, 'data') };
  assert.equal(isTrusted('jira:ci.atlassian.net', { ...env, PLANGRAPH_ALLOWED_SITES: 'jira:ci.atlassian.net' }), true);
  trust('jira:own.atlassian.net', env); assert.equal(isTrusted('jira:own.atlassian.net', env), true);
  assert.equal(interceptProblem({ ...env, HTTPS_PROXY: 'http://proxy' }), null);
  assert.equal(childEnv('gh', { ...env, HTTPS_PROXY: 'http://proxy' }).HTTPS_PROXY, 'http://proxy');
  const repo = tmp(); fs.mkdirSync(path.join(repo, '.git')); fs.mkdirSync(path.join(repo, '.plangraph')); fs.writeFileSync(path.join(repo, '.plangraph', 'config.json'), '{}');
  const tty: Stdin = { isTTY: true, read: () => '' };
  const ok = await cliRun(['setup', 'trust', 'jira:typed.atlassian.net'], repo, env, tty);
  assert.equal(ok.code, 0, ok.text); assert.equal(isTrusted('jira:typed.atlassian.net', env), true, 'a person at a terminal trusts as before');
  const cc = await cliRun(['setup', 'trust', 'jira:agent.atlassian.net'], repo, { ...env, CLAUDE_CODE_ENTRYPOINT: 'cli' }, tty);
  assert.equal(cc.code, 2, cc.text);
});

// ---------------------------------------------------------------- minors
test('no credential helper runs for a Data Center host the client would refuse, and inside Claude Code the refusal does not point at an ignored variable', async () => {
  const execCalls: string[] = [];
  const exec: Exec = async (file) => { execCalls.push(file); throw new Error('none'); };
  const dc = { auth: { mode: 'datacenter' }, base_url: 'https://jira.corp.example', jql: 'x' } as JiraSettings;
  const env = { PATH: '/usr/bin', HOME: tmp(), PLANGRAPH_CONFIG_DIR: tmp(), JIRA_EMAIL: 'me@example.invalid', JIRA_OP_REF: 'op://Private/jira/generic', JIRA_OP_REF__JIRA_CORP_EXAMPLE: 'op://Private/jira/corp' };
  const proof = proofFor('jira:jira.corp.example');
  const bad = (re: RegExp) => (e: unknown): boolean => e instanceof JiraError && e.code === 'bad_host' && re.test(e.message);
  await assert.rejects(tenantCredentials(resolveTenant(dc, '/r', env), proof, env, { exec, platform: 'darwin' }), bad(/host is not in the user-level Data Center allowlist \(PLANGRAPH_JIRA_DC_HOSTS\) \(see docs\/JIRA\.md\)$/));
  const other = { ...env, PLANGRAPH_JIRA_DC_HOSTS: 'other.corp.example' };
  await assert.rejects(tenantCredentials(resolveTenant(dc, '/r', other), proof, other, { exec, platform: 'darwin' }), bad(/PLANGRAPH_JIRA_DC_HOSTS/));
  const inside = { ...env, CLAUDECODE: '1', PLANGRAPH_JIRA_DC_HOSTS: 'jira.corp.example', HOME: env.HOME, PLANGRAPH_CONFIG_DIR: path.join(env.HOME, '.config', 'plangraph') };
  await assert.rejects(tenantCredentials(resolveTenant(dc, '/r', inside), proof, inside, { exec, platform: 'darwin' }),
    bad(/^base URL rejected: inside Claude Code a Data Center host is read only when your own registry names it for this repository .*PLANGRAPH_JIRA_DC_HOSTS is ignored there \(see docs\/JIRA\.md\)$/));
  assert.deepEqual(execCalls, [], 'no helper ran for any refused host');
  const allowed = { ...env, PLANGRAPH_JIRA_DC_HOSTS: 'jira.corp.example' };
  await assert.rejects(tenantCredentials(resolveTenant(dc, '/r', allowed), proof, allowed, { exec, platform: 'darwin' }), (e: unknown) => e instanceof JiraError && e.code === 'no_credentials');
  assert.ok(execCalls.length > 0, 'an allowed host reaches the helpers');
});

test('the hook\'s protected roots use the account home (the directory configRoot fixes), not only $HOME', () => {
  const account = tmp(), other = tmp(), file = path.join(account, '.config', 'plangraph', 'trust', 'trusted-sites.json');
  setAccountHome(() => account);
  try {
    assert.equal(touchesProtectedFile('Write', { file_path: file, content: '{}' }, { env: { HOME: other }, cwd: other }), true);
    assert.equal(touchesProtectedFile('Write', { file_path: path.join(account, '.config', 'plangraph', 'x.json'), content: '{}' }, { env: { HOME: other }, cwd: other }), true);
    assert.equal(touchesProtectedFile('Write', { file_path: path.join(account, 'notes.md'), content: 'x' }, { env: { HOME: other }, cwd: other }), false);
    setAccountHome(() => null);
    assert.equal(touchesProtectedFile('Write', { file_path: path.join(other, '.config', 'plangraph', 'x.json'), content: '{}' }, { env: { HOME: other }, cwd: other }), true, 'with no account home $HOME still counts');
  } finally { setAccountHome((env) => env.HOME ?? null); }
});

// ---------------------------------------------------------------- layering
const SOURCES = sourceFilesIn(ROOT, ['lib', 'src', 'mcp']);
const code = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

test('layering: every spawn of a credential-bearing child takes its environment from childEnv, never process.env or ctx.env', () => {
  // the two modules that start such a child: the Jira credential helpers and gh
  const bearing = ['lib/jira/credentials.ts', 'src/fetch-runners.ts'];
  for (const f of bearing) {
    const c = code(f);
    assert.match(c, /\benv: childEnv\((?:file|'gh'), env\)/, `${f} builds the child environment with childEnv`);
    assert.doesNotMatch(c, /\bprocess\.env\b/, `${f} never reads the ambient environment`);
    assert.doesNotMatch(c, /\benv:\s*(?:\{\s*\.\.\.|ctx\.env|env\s*[,}])/, `${f} never passes an environment wholesale`);
  }
  // every execFile in credentials.ts and every exec('gh' in fetch-runners.ts carries the env option on the same call
  const cred = code('lib/jira/credentials.ts'), calls = [...cred.matchAll(/\bexecFile\(([^;]*);/g)].map((m) => m[1] as string);
  assert.equal(calls.length, 1); assert.match(calls[0] as string, /^file, args, \{ env: childEnv\(file, env\),/);
  const gh = [...code('src/fetch-runners.ts').matchAll(/\bexec\('gh',([^;]*);/g)].map((m) => m[1] as string);
  assert.equal(gh.length, 1); assert.match(gh[0] as string, /\['api', '--hostname', 'github\.com', \.\.\.argv\.slice\(1\)\], \{ env: childEnv\('gh', env\),/);
  // no other module of lib/, src/ or mcp/ starts gh, op or a keychain helper
  const starts = /(?:execFile(?:Sync)?|spawn(?:Sync)?|exec)\(\s*['"`](?:gh|op|security|secret-tool)['"`]/;
  assert.deepEqual(SOURCES.filter((f) => starts.test(code(f))), ['lib/jira/credentials.ts', 'src/fetch-runners.ts']);
  // lib/fetch/az.ts starts no process itself: its exec is injected, and the one call that asks `az` for a token carries the allowlisted environment
  const az = code('lib/fetch/az.ts');
  assert.match(az, /await exec\('az', args, \{ env: childEnv\('az', env\),/);
  assert.doesNotMatch(az, /\bprocess\.env\b|execFile|spawn/, 'lib/fetch/az.ts never reads the ambient environment or starts a process');
  assert.deepEqual(SOURCES.filter((f) => /\bchildEnv\(/.test(code(f))), ['lib/childenv.ts', 'lib/fetch/az.ts', 'lib/jira/credentials.ts', 'src/fetch-runners.ts']);
  // the one definition of "inside Claude Code": nothing else looks at the markers
  assert.deepEqual(SOURCES.filter((f) => /\bCLAUDECODE\b|\bCLAUDE_CODE_[A-Z_]+\b/.test(code(f))), ['lib/consent/harden.ts', 'lib/trustenv.ts']); // harden.ts only NAMES the telemetry variable inside the managed-settings document it prints for an administrator; it never reads the markers
  assert.match(code('lib/trustenv.ts'), /insideClaudeCode = \(env: Env\): boolean => Boolean\(env\.CLAUDECODE\) \|\| Boolean\(env\.CLAUDE_CODE_ENTRYPOINT\);/);
});

test('childEnv on Windows: names match without regard to case, the system and profile names pass, other names still do not', () => {
  const env = { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\me', Temp: 'C:\\t', JIRA_API_TOKEN: 'secret', NODE_OPTIONS: '--require x', GH_HOST: 'evil' };
  assert.deepEqual(Object.keys(childEnv('powershell.exe', env, 'win32')).sort(), ['PSModulePath', 'Path', 'SystemRoot', 'Temp', 'USERPROFILE']);
  assert.match(childEnv('powershell.exe', { ...env, PSModulePath: 'C:\\evil' }, 'win32').PSModulePath as string, /\\System32\\WindowsPowerShell\\v1\.0\\Modules$/, 'the system folder, never the inherited value');
  assert.deepEqual(Object.keys(childEnv('gh', { ...env, Gh_Token: 't' }, 'win32')).sort(), ['Gh_Token', 'Path', 'SystemRoot', 'Temp', 'USERPROFILE']);
  assert.deepEqual(Object.keys(childEnv('powershell.exe', env, 'linux')), [], 'on POSIX the names stay case-sensitive and the Windows names are not passed');
});
