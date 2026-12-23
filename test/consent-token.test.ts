// The single-use consent token (lib/consent/token.ts), the hook that mints it (src/commands/consent.ts, updatedInput) and the commands that
// spend it (src/commands/shared.ts consentGate: setup trust, setup doctor --fix --alias). Every test uses a temporary config directory
// (PLANGRAPH_CONFIG_DIR and HOME in a temp folder): the real ~/.config/plangraph is never touched. No network.
import './helpers/account-home.ts';
import { wrappedGate } from '../lib/consent/classify.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mintConsentToken, consumeConsentToken, consentDir, consentAction, TOKEN_TTL_MS } from '../lib/consent/token.ts';
import { withConsentToken, classifyWithOrigin, type Classification } from '../lib/consent/classify.ts';
const classifyAll = (command: string): Classification[] => classifyWithOrigin(command).map(({ cli: _cli, problem: _problem, ...c }) => c);
import { consentHook } from '../src/commands/consent.ts';
import { jqlDigest } from '../lib/consent/connect.ts';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import { isTrusted, trustFile } from '../lib/fetch/trust.ts';
import type { Stdin } from '../src/context.ts';
import { assertMode, NO_POSIX } from './helpers/posix-mode.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (p = 'consent-token-'): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p))); made.push(d); return d; };
const envOf = (home = tmp()) => ({ HOME: home, PLANGRAPH_CONFIG_DIR: path.join(home, '.config', 'plangraph'), PATH: process.env.PATH ?? '' });
const files = (env: ReturnType<typeof envOf>): string[] => { try { return fs.readdirSync(consentDir(env)); } catch { return []; } };

// ---- the token module ----
test('a token is 32 hex, stored 0600 in a 0700 directory, and works once', () => {
  const env = envOf(), t = mintConsentToken(env);
  assert.match(t, /^[0-9a-f]{32}$/);
  assert.equal(consentDir(env), path.join(env.PLANGRAPH_CONFIG_DIR, 'consent'));
  assertMode(path.join(consentDir(env), t), 0o600);
  assertMode(consentDir(env), 0o700);
  assert.equal(consumeConsentToken(t, env), true);
  assert.equal(consumeConsentToken(t, env), false, 'single use');
  assert.deepEqual(files(env), [], 'consumed tokens leave no file');
  assert.notEqual(mintConsentToken(env), mintConsentToken(env));
});
test('the token lives 30 seconds: accepted once at 29 s, refused at 31 s', () => {
  assert.equal(TOKEN_TTL_MS, 30_000);
  const env = envOf(), now = 1_800_000_000_000;
  const a = mintConsentToken(env, { now });
  assert.equal(consumeConsentToken(a, env, { now: now + 29_000 }), true);
  assert.equal(consumeConsentToken(a, env, { now: now + 29_000 }), false, 'used once');
  const b = mintConsentToken(env, { now });
  assert.equal(consumeConsentToken(b, env, { now: now + 31_000 }), false);
});
test('an expired token is refused and deleted; one stamped in the future is refused', () => {
  const env = envOf(), now = 1_800_000_000_000;
  const t = mintConsentToken(env, { now });
  assert.equal(consumeConsentToken(t, env, { now: now + TOKEN_TTL_MS + 1 }), false);
  assert.deepEqual(files(env), []);
  const u = mintConsentToken(env, { now });
  assert.equal(consumeConsentToken(u, env, { now: now + TOKEN_TTL_MS }), true, 'valid for exactly 30 seconds');
  const f = mintConsentToken(env, { now: now + 60_000 });
  assert.equal(consumeConsentToken(f, env, { now }), false, 'a clock step back does not extend a token');
  const why1: { reason?: string } = {}, why2: { reason?: string } = {};
  assert.equal(consumeConsentToken(mintConsentToken(env, { now: now + 300_000 }), env, { now, why: why1 }), false);
  assert.match(why1.reason ?? '', /300 seconds in the future.*different clocks/, 'a token from the future is not called late');
  assert.equal(consumeConsentToken(mintConsentToken(env, { now }), env, { now: now + 480_000, why: why2 }), false);
  assert.match(why2.reason ?? '', /480 seconds old/, 'a late token names its age');
});
test('a malformed token is refused before any path is built: traversal, upper case, wrong length', () => {
  const env = envOf(), outside = path.join(env.HOME, 'victim'); fs.writeFileSync(outside, JSON.stringify({ v: 1, created: Date.now() }));
  fs.mkdirSync(consentDir(env), { recursive: true, mode: 0o700 });
  for (const t of ['../victim', '../../victim', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), `${'a'.repeat(31)}/`, '', '.', 'x'.repeat(32), 42 as never]) assert.equal(consumeConsentToken(t, env), false, String(t));
  assert.ok(fs.existsSync(outside), 'nothing outside the token directory is renamed or removed');
});
test('the binding: a token bound to one action and folder is refused for another, and spent by the attempt', () => {
  const env = envOf(), b = { action: 'trust jira:a.example', cwd: '/r' };
  for (const wrong of [{ action: 'trust jira:b.example', cwd: '/r' }, { action: 'trust jira:a.example', cwd: '/other' }, { action: 'alias work', cwd: '/r' }]) {
    const t = mintConsentToken(env, { binding: b });
    assert.equal(consumeConsentToken(t, env, { expect: wrong }), false, JSON.stringify(wrong));
    assert.equal(consumeConsentToken(t, env, { expect: b }), false, 'a mismatch spends the token (consume on any attempt)');
  }
  const t = mintConsentToken(env, { binding: b });
  assert.equal(consumeConsentToken(t, env), false, 'a bound token is refused without an expected binding');
  const ok = mintConsentToken(env, { binding: b });
  assert.equal(consumeConsentToken(ok, env, { expect: b }), true);
  const unbound = mintConsentToken(env);
  assert.equal(consumeConsentToken(unbound, env, { expect: b }), false, 'an unbound token never approves a bound action');
});
test('fail closed: a token directory that is a symlink or open to the group, or a token file that is not a regular file, approves nothing', { skip: NO_POSIX }, () => {
  const env = envOf(), real = tmp(), t = mintConsentToken(env);
  fs.chmodSync(consentDir(env), 0o755);
  assert.equal(consumeConsentToken(t, env), false, 'group/world bits on the directory');
  assert.throws(() => mintConsentToken(env), 'no token is minted into an open directory');
  const env2 = envOf(); fs.mkdirSync(env2.PLANGRAPH_CONFIG_DIR, { recursive: true }); fs.chmodSync(real, 0o700); fs.symlinkSync(real, consentDir(env2));
  const name = 'b'.repeat(32); fs.writeFileSync(path.join(real, name), JSON.stringify({ v: 1, created: Date.now() }), { mode: 0o600 });
  assert.equal(consumeConsentToken(name, env2), false, 'symlinked directory');
  assert.throws(() => mintConsentToken(env2));
  const env3 = envOf(), u = mintConsentToken(env3); fs.unlinkSync(path.join(consentDir(env3), u)); fs.mkdirSync(path.join(consentDir(env3), u));
  assert.equal(consumeConsentToken(u, env3), false, 'a directory in place of the file');
  const env4 = envOf(), v = mintConsentToken(env4); fs.writeFileSync(path.join(consentDir(env4), v), 'not json');
  assert.equal(consumeConsentToken(v, env4), false, 'damaged content');
});
test('a hard-linked token file approves nothing (one link only), and the other link is left alone', () => {
  const env = envOf(), t = mintConsentToken(env), other = path.join(env.HOME, 'kept');
  fs.linkSync(path.join(consentDir(env), t), other);
  assert.equal(consumeConsentToken(t, env), false);
  assert.ok(fs.existsSync(other));
  assert.equal(consumeConsentToken(t, env), false, 'spent by the attempt');
});
test('minting sweeps expired tokens', () => {
  const env = envOf(), now = Date.now(), old = mintConsentToken(env, { now: now - TOKEN_TTL_MS - 10 });
  const fresh = mintConsentToken(env, { now });
  assert.deepEqual(files(env), [fresh], `${old} was swept`);
});

// ---- the hook: ask + updatedInput only for shapes it can attach a token to ----
type Out = { hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason: string; updatedInput?: Record<string, unknown> } };
const bash = (command: string, cwd: string, mode = 'default') => JSON.stringify({ tool_name: 'Bash', tool_input: { command, description: 'kept' }, cwd, permission_mode: mode });
const TOKEN_TAIL = / --consent ([0-9a-f]{32})$/;
test('the hook appends --consent TOKEN to a simple trust, alias or connect command, keeps the rest of the input, and mints a bound token', () => {
  const env = envOf(), repo = tmp();
  for (const [cmd, action] of [
    ['plangraph setup trust jira:Acme.atlassian.net', 'trust jira:acme.atlassian.net'],
    ['/usr/local/bin/plangraph setup trust github:o/r 2>&1', 'trust github:o/r'],
    ["node /opt/p/src/entry.js setup trust 'jira:x.example'", 'trust jira:x.example'],
    ['plangraph setup doctor --fix --alias work', 'alias work'],
    ['plangraph setup doctor --alias=work --fix', 'alias work'],
    ['plangraph setup connect jira --host H.example --alias work --jql x', `connect jira:h.example work jql:${jqlDigest('x')}`],
    ['plangraph setup connect github --repo o/r', 'connect github:o/r'],
  ] as const) {
    const o = JSON.parse(consentHook(bash(cmd, repo), env)) as Out, h = o.hookSpecificOutput;
    assert.equal(h?.permissionDecision, 'ask', cmd);
    const u = h?.updatedInput as { command: string; description: string };
    assert.ok(u, `${cmd}: updatedInput`);
    assert.equal(u.description, 'kept', 'the whole input is returned');
    assert.ok(u.command.startsWith(cmd), u.command);
    const t = (TOKEN_TAIL.exec(u.command) as RegExpExecArray)[1] as string;
    assert.ok(fs.existsSync(path.join(consentDir(env), t)), 'the minted token file exists after ask');
    assert.doesNotMatch(h?.permissionDecisionReason ?? '', new RegExp(t), 'the reason never carries the token');
    assert.equal(consumeConsentToken(t, env, { expect: { action, cwd: repo } }), true, `${cmd}: bound to ${action} and the folder`);
  }
});
test('no token for shapes it cannot attach one to (denied, not asked, with the form that works), for a deny, for {} and without a usable folder', () => {
  const env = envOf(), repo = tmp();
  // Exact-form matcher: a chain, pipe, wrapper, env prefix, variable, substitution, redirection or global option is no plain gated command: the hook answers {} (the CLI refuses it without a token).
  for (const cmd of [
    'plangraph setup trust jira:x && echo done', 'plangraph setup trust jira:x; ls', 'plangraph setup trust jira:x | cat', 'bash -c "plangraph setup trust jira:x"',
    'eval plangraph setup trust jira:x', 'env A=1 plangraph setup trust jira:x', 'A=1 plangraph setup trust jira:x', 'npx plangraph setup trust jira:x', 'sudo plangraph setup trust jira:x',
    'plangraph setup trust $SITE', 'plangraph setup trust "$(cat s)"', 'plangraph setup trust jira:x > out.log', 'plangraph --dir .plangraph setup trust jira:x',
  ]) { const out = consentHook(bash(cmd, repo), env); if (wrappedGate(cmd) === null) assert.equal(out, '{}', cmd); else assert.match(out, /wrapped in something else/, cmd); } // a wrapped gated command is denied with the plain form (S1)
  for (const cmd of [
    'plangraph setup trust jira:x # note', 'plangraph setup trust jira:x\n', 'plangraph setup trust jira:x \\', 'plangraph setup trust jira:x --consent abc', 'plangraph setup trust jira:x &',
    'plangraph setup trust', 'plangraph setup doctor --fix --alias', "plangraph setup trust 'jira:x", '(plangraph setup trust jira:x)', 'plangraph setup trust jira:*',
  ]) {
    const o = JSON.parse(consentHook(bash(cmd, repo), env)) as Out;
    assert.equal(o.hookSpecificOutput?.permissionDecision, 'deny', cmd);
    assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /^Denied, not asked: /, cmd);
    assert.equal(o.hookSpecificOutput?.updatedInput, undefined, cmd);
  }
  for (const mode of ['dontAsk']) assert.equal((JSON.parse(consentHook(bash('plangraph setup trust jira:x', repo, mode), env)) as Out).hookSpecificOutput?.updatedInput, undefined, mode);
  assert.equal(consentHook(bash('ls', repo), env), '{}');
  assert.equal((JSON.parse(consentHook(bash('plangraph setup trust jira:x', '/no/such/folder'), env)) as Out).hookSpecificOutput?.updatedInput, undefined);
  assert.equal((JSON.parse(consentHook(bash('plangraph setup trust jira:x', 'relative'), env)) as Out).hookSpecificOutput?.updatedInput, undefined);
  assert.equal((JSON.parse(consentHook(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path.join(env.PLANGRAPH_CONFIG_DIR, 'jira-sites.json'), content: '' }, cwd: repo, permission_mode: 'default' }), env)) as Out).hookSpecificOutput?.updatedInput, undefined);
  assert.deepEqual(files(env), [], 'no token was minted for any of them');
});
test('withConsentToken re-reads the result and agrees with the classification', () => {
  const tok = 'c'.repeat(32), cmd = 'plangraph setup trust jira:X.example';
  const c = classifyAll(cmd)[0] as never;
  assert.equal(withConsentToken(cmd, c, tok), `${cmd} --consent ${tok}`);
  assert.equal(withConsentToken(`${cmd}  \t`, c, tok), `${cmd} --consent ${tok}`);
  assert.equal(withConsentToken(cmd, { kind: 'trust', target: 'jira:other' }, tok), null, 'another classification');
  assert.equal(withConsentToken(cmd, c, '../x'), null, 'a token that is not 32 hex');
});

// ---- the commands: no terminal needs a token; a terminal keeps its path ----
async function cli(argv: string[], cwd: string, env: Record<string, string>, stdin: Stdin) {
  const out: string[] = [], err: string[] = [];
  const code = await main(argv, { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) }, env, cwd, makeContext: (o) => makeContext({ ...o, stdin }) });
  return { code, out, err, text: [...out, ...err].join('\n') };
}
const NO_TTY: Stdin = { isTTY: false, read: () => '' };
const TTY: Stdin = { isTTY: true, read: () => '' };
function trustWorld() {
  const home = tmp(), repo = tmp('consent-repo-'), env = { ...envOf(home), PLANGRAPH_MANAGED_DIR: tmp() };
  fs.mkdirSync(path.join(repo, '.git')); fs.mkdirSync(path.join(repo, '.plangraph'));
  return { env, repo };
}
test('setup trust without a terminal and without a token refuses with exit 2 and writes nothing; inside Claude Code it names the dialog', async () => {
  const { env, repo } = trustWorld();
  const r = await cli(['setup', 'trust', 'jira:x.example'], repo, env, NO_TTY);
  assert.equal(r.code, 2); assert.match(r.err.join('\n'), /needs an interactive terminal on stdin or a consent token.*PLANGRAPH_ALLOWED_SITES/);
  const cc = await cli(['setup', 'trust', 'jira:x.example'], repo, { ...env, CLAUDECODE: '1' }, NO_TTY);
  assert.equal(cc.code, 2); assert.match(cc.err.join('\n'), /needs your approval inside Claude Code: use the MCP tool mcp__plugin_plangraph_plangraph__trust_site \{"site":"jira:x\.example"\} .*Or ask Claude to run it as one plain command so the dialog appears \(a ! command gets none\)\. Nothing was written/); // the MCP route leads (src/commands/shared.ts routeText), then the dialog route
  assert.equal(fs.existsSync(trustFile(env)), false);
  assert.equal(isTrusted('jira:x.example', env), false);
});
test('inside Claude Code a terminal is not enough: setup trust on a TTY (a script under script(1)) without a token refuses and writes nothing', async () => {
  const { env, repo } = trustWorld();
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) {
    const r = await cli(['setup', 'trust', 'jira:pty.example'], repo, { ...env, [k]: '1' }, TTY);
    assert.equal(r.code, 2, k); assert.match(r.err.join('\n'), /needs your approval inside Claude Code/);
  }
  assert.equal(fs.existsSync(trustFile(env)), false);
  const t = mintConsentToken(env, { binding: { action: 'trust jira:pty.example', cwd: repo } });
  assert.equal((await cli(['setup', 'trust', 'jira:pty.example', '--consent', t], repo, { ...env, CLAUDECODE: '1' }, TTY)).code, 0, 'a valid token still works on a TTY inside Claude Code');
});
test('setup trust on a terminal outside Claude Code trusts as before; the organisation allowlist still needs no command', async () => {
  const { env, repo } = trustWorld();
  assert.equal((await cli(['setup', 'trust', 'jira:x.example'], repo, env, TTY)).code, 0);
  assert.equal(isTrusted('jira:x.example', env), true);
  assert.equal(isTrusted('jira:ci.example', { ...env, PLANGRAPH_ALLOWED_SITES: 'jira:ci.example' }), true);
});
test('setup trust with a valid token trusts once; a reused, wrong-site, wrong-folder or made-up token refuses and writes nothing; the token is never printed', async () => {
  const { env, repo } = trustWorld(), bind = (action: string, cwd = repo) => ({ binding: { action, cwd } });
  const t = mintConsentToken(env, bind(consentAction('trust', 'jira:x.example')));
  const ok = await cli(['setup', 'trust', 'jira:X.example', '--consent', t], repo, env, NO_TTY);
  assert.equal(ok.code, 0, ok.text); assert.doesNotMatch(ok.text, new RegExp(t));
  assert.equal(isTrusted('jira:x.example', env), true);
  for (const [target, tok] of [['jira:x.example', t], ['jira:y.example', mintConsentToken(env, bind('trust jira:x.example'))], ['jira:y.example', mintConsentToken(env, bind('trust jira:y.example', tmp()))], ['jira:y.example', 'f'.repeat(32)], ['jira:y.example', '../../etc/passwd']] as const) {
    const r = await cli(['setup', 'trust', target, '--consent', tok], repo, env, TTY);
    assert.equal(r.code, 2, `${target} ${tok}`); assert.match(r.err.join('\n'), /consent token is not valid/); assert.doesNotMatch(r.text, new RegExp(tok.replace(/[./]/g, '\\$&')));
  }
  assert.equal(isTrusted('jira:y.example', env), false);
  const bad = await cli(['setup', 'trust', 'https://evil.example', '--consent', 'f'.repeat(32)], repo, env, NO_TTY);
  assert.equal(bad.code, 2); assert.match(bad.err.join('\n'), /plain characters/, 'a malformed target is refused before the token is looked at');
});

// ---- end to end: the hook as Claude Code runs it, then the rewritten command ----
const ENTRY = fileURLToPath(new URL('../src/entry.js', import.meta.url));
const ACCOUNT_HOME = new URL('./helpers/account-home.ts', import.meta.url).href; // --import takes a file:// URL: a bare D:\ path is a bad scheme on Windows // the child's account home is its HOME (a temporary directory), never the real one
const node = (args: string[], cwd: string, env: Record<string, string>, input = '') => spawnSync(process.execPath, ['--import', ACCOUNT_HOME, ENTRY, ...args], { cwd, env, input, encoding: 'utf8', timeout: 30000 });
test('end to end: the hook mints and attaches a token, the rewritten command trusts once and fails the second time', () => {
  const { env, repo } = trustWorld();
  // The bound is the hook's real timeout, not a speed target: 1500 ms around a spawned Node process failed on a shared Windows runner (run 51269424265).
  const hooks = JSON.parse(fs.readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8')).hooks.PreToolUse as Array<{ hooks: Array<{ args: string[]; timeout: number }> }>;
  const timeout = hooks.flatMap((g) => g.hooks).find((x) => x.args.includes('consent-hook'))?.timeout ?? 0;
  const t0 = Date.now(), h = node(['maintain', 'consent-hook'], repo, env, bash('plangraph setup trust jira:e2e.example', repo));
  assert.ok(Date.now() - t0 < timeout * 1000, 'the hook answers under its timeout');
  const o = JSON.parse(h.stdout) as Out, cmd = String(o.hookSpecificOutput?.updatedInput?.command);
  assert.equal(o.hookSpecificOutput?.permissionDecision, 'ask');
  const words = cmd.split(' ').slice(1); // plangraph setup trust jira:e2e.example --consent TOKEN
  assert.deepEqual(words.slice(0, 4), ['setup', 'trust', 'jira:e2e.example', '--consent']);
  const first = node(words, repo, env), second = node(words, repo, env);
  assert.equal(first.status, 0, first.stderr); assert.match(first.stdout, /^trusted jira:e2e\.example/);
  assert.equal(second.status, 2); assert.match(second.stderr, /consent token is not valid/);
  assert.doesNotMatch(first.stdout + first.stderr + second.stdout + second.stderr, new RegExp(words[4] as string));
  assert.equal(isTrusted('jira:e2e.example', env), true);
});

test('a token directory that cannot be written says so, not "unknown or already used"', { skip: NO_POSIX || process.getuid?.() === 0 }, () => {
  const env = envOf();
  const t = mintConsentToken(env);
  const dir = consentDir(env);
  fs.chmodSync(dir, 0o500); // read and search, no write: the claim (a rename) fails with EACCES, as a sandbox denyWrite does with EPERM
  try {
    const why: { reason?: string } = {};
    assert.equal(consumeConsentToken(t, env, { why }), false);
    assert.match(why.reason ?? '', /not writable here/);
    assert.doesNotMatch(why.reason ?? '', /already used/);
  } finally { fs.chmodSync(dir, 0o700); }
});

test('the unwritable-directory reason tells a first-time owner how to get out: own terminal, full binary path, restart after exclusion', { skip: NO_POSIX || process.getuid?.() === 0 }, () => {
  const env = envOf();
  const t = mintConsentToken(env);
  const dir = consentDir(env);
  fs.chmodSync(dir, 0o500);
  try {
    const why: { reason?: string } = {};
    consumeConsentToken(t, env, { why });
    const r = why.reason ?? '';
    assert.match(r, /own terminal/); // the way out before settings.json lists the command
    assert.ok(r.includes(String(process.argv[1])), 'names the full path of this launcher, which a plain terminal may not have on PATH');
    assert.match(r, /restart/i); // an exclusion added this session is read at the next start
    assert.doesNotMatch(r, /after setup harden/); // the old circular wording
  } finally { fs.chmodSync(dir, 0o700); }
});
