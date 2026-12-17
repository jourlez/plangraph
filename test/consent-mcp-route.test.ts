// The sandbox-safe CLI path (src/commands/shared.ts GateRoute, routeText, tokenApprover, promptApprover): when a gated command cannot spend its consent
// token because the token directory is not writable here (a Bash sandbox: EPERM, EACCES, EROFS), or gets no token inside Claude Code, the refusal names
// the plangraph MCP tool that does the same work behind Claude Code's own prompt, with the exact input, and the exact command for a plain terminal.
// The token path itself is unchanged (test/consent-token*.test.ts). Every HOME is temporary (test/helpers/account-home.ts).
import './helpers/account-home.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import { consentAction, consentDir, mintConsentToken } from '../lib/consent/token.ts';
import { PLUGIN_TOOL_PREFIX, promptApprover, routeText, shellWord, tokenApprover } from '../src/commands/shared.ts';
import { isTrusted } from '../lib/fetch/trust.ts';
import { writeAliasEntry } from '../src/jira-tenant.ts';
import { NO_POSIX } from './helpers/posix-mode.ts';

const made: string[] = [];
after(() => { for (const d of made) { try { fs.chmodSync(d, 0o700); } catch { /* gone */ } fs.rmSync(d, { recursive: true, force: true }); } });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'consent-route-'))); made.push(d); return d; };
function repo(): string {
  const d = tmp();
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: d, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).status, 0);
  fs.mkdirSync(path.join(d, '.plangraph')); fs.writeFileSync(path.join(d, '.plangraph', 'config.json'), '{}\n');
  return d;
}
const inside = (): Record<string, string> => { const h = tmp(); return { PATH: process.env.PATH as string, HOME: h, PLANGRAPH_CONFIG_DIR: path.join(h, '.config', 'plangraph'), CLAUDECODE: '1' }; };
async function run(argv: string[], env: Record<string, string>, cwd: string) {
  const out: string[] = [], err: string[] = [];
  const code = await main(argv, { io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) }, env, cwd, makeContext: (o) => makeContext({ ...o, stdin: { isTTY: false, read: () => '' } }) });
  return { code, text: [...out, ...err].join('\n') };
}

test('routeText and shellWord: the tool by its plugin name, the input as JSON, a plain-terminal command with shell-safe words', () => {
  assert.equal(PLUGIN_TOOL_PREFIX, 'mcp__plugin_plangraph_plangraph__'); // mcp: "mcp__plugin_<plugin-name>_<server-name>__<tool-name>"
  const t = routeText({ tool: 'trust_site', input: { site: 'jira:acme.atlassian.net' }, terminal: 'plangraph setup trust jira:acme.atlassian.net' });
  assert.equal(t, 'use the MCP tool mcp__plugin_plangraph_plangraph__trust_site {"site":"jira:acme.atlassian.net"} (it asks you each call and works in the sandbox) or, in a terminal outside Claude Code, plangraph setup trust jira:acme.atlassian.net');
  assert.match(routeText({ tool: 'init_workspace', input: { folder: '/r' }, terminal: 'x' }), /\{"folder":"<absolute path of this repository>"\}/, 'the error printer shows the repository as ., so the folder is a placeholder');
  assert.equal(shellWord('jira:acme.atlassian.net'), 'jira:acme.atlassian.net');
  assert.equal(shellWord('project = "A"'), `'project = "A"'`);
  assert.equal(shellWord("it's"), `'it'\\''s'`);
  assert.equal(shellWord('$(rm -rf ~)'), `'$(rm -rf ~)'`);
});

test('a token directory the sandbox will not let the CLI write: the refusal names trust_site with the site and the terminal command; nothing is trusted, the token is never printed', { skip: NO_POSIX || process.getuid?.() === 0 }, async () => {
  const root = repo(), env = inside();
  const token = mintConsentToken(env, { binding: { action: consentAction('trust', 'jira:acme.atlassian.net'), cwd: root } });
  fs.chmodSync(consentDir(env), 0o500); // the claim (a rename) fails with EACCES, as a sandbox denyWrite does with EPERM
  try {
    const r = await run(['setup', 'trust', 'jira:acme.atlassian.net', '--consent', token], env, root);
    assert.equal(r.code, 2);
    assert.match(r.text, /^error: setup trust: the consent token directory is not writable here \(EACCES, a sandbox\): use the MCP tool mcp__plugin_plangraph_plangraph__trust_site \{"site":"jira:acme\.atlassian\.net"\}/);
    assert.match(r.text, /or, in a terminal outside Claude Code, plangraph setup trust jira:acme\.atlassian\.net\. Nothing was written/);
    assert.doesNotMatch(r.text, /run the command again and approve the dialog/, 'no dialog loop is suggested where no token can ever be spent');
    assert.ok(!r.text.includes(token));
  } finally { fs.chmodSync(consentDir(env), 0o700); }
  assert.equal(isTrusted('jira:acme.atlassian.net', env), false);
});

test('no token inside Claude Code: each gated command keeps its message and adds its MCP tool, input and terminal command', async () => {
  const root = repo(), env = inside();
  writeAliasEntry('acme', { auth: { mode: 'site-token' }, base_url: 'https://acme.atlassian.net', jql: 'project = A' } as never, root, env);
  const cases: Array<[string[], RegExp[]]> = [
    [['setup', 'trust', 'github:acme/widgets'], [/trust_site \{"site":"github:acme\/widgets"\}/, /terminal outside Claude Code, plangraph setup trust github:acme\/widgets\. Or ask Claude to run it as one plain command so the dialog appears \(a ! command gets none\)\. Nothing was written/]],
    [['setup', 'connect', 'jira', '--host', 'Acme.atlassian.net', '--alias', 'acme', '--jql', 'project = "ABC"'], [/connect_site \{"site":"jira:acme\.atlassian\.net","folder":"<absolute path of this repository>","alias":"acme","jql":"project = \\"ABC\\""\}/, /or, in a terminal outside Claude Code, plangraph setup connect jira --host Acme\.atlassian\.net/]], // an error line stops at 400 characters (src/errors.ts): the tool and its input come first
    [['setup', 'connect', 'ado', '--org', 'acme-org'], [/connect_site \{"site":"ado:acme-org","folder":"<absolute path of this repository>"\}/, /plangraph setup connect ado --org acme-org\. Or ask/]],
    [['setup', 'doctor', '--fix', '--alias', 'acme'], [/approve_alias \{"alias":"acme","folder":"<absolute path of this repository>"\}/, /plangraph setup doctor --fix --alias acme\. Or ask/]],
    [['setup', 'harden', '--apply'], [/apply_hardening \{"settings_file":"[^"]+settings\.json"\}/, /plangraph setup harden --apply\. Or ask/]],
  ];
  for (const [argv, res] of cases) {
    const r = await run(argv, env, root);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.text, /needs your approval inside Claude Code: use the MCP tool mcp__plugin_plangraph_plangraph__/, argv.join(' '));
    for (const re of res) assert.match(r.text, re, `${argv.join(' ')}\n${r.text}`);
  }
  assert.equal(isTrusted('github:acme/widgets', env), false);
});

test('the token path still works for a terminal outside Claude Code: tokenApprover returns false there, so the command\'s own terminal path runs', () => {
  const env = { PATH: process.env.PATH as string, HOME: tmp() };
  const ctx = { root: tmp(), cwd: tmp(), env, stdin: { isTTY: true, read: () => '' }, procs: () => [] } as never;
  assert.equal(tokenApprover(ctx, undefined)('setup trust', 'trust jira:x'), false);
});

test('promptApprover: the action the command computes must be the one approved; inside Claude Code a moved config directory is refused first', () => {
  const env = inside();
  const ctx = { root: tmp(), cwd: tmp(), env } as never;
  assert.equal(promptApprover(ctx, 'trust jira:acme.atlassian.net')('setup trust', 'trust jira:acme.atlassian.net'), true);
  assert.throws(() => promptApprover(ctx, 'trust jira:acme.atlassian.net')('setup trust', 'trust jira:evil.example'), (e: Error & { exitCode?: number }) => e.exitCode === 2 && /would do something other than what was approved/.test(e.message));
  const moved = { root: tmp(), cwd: tmp(), env: { ...env, PLANGRAPH_CONFIG_DIR: path.join(tmp(), 'x') } } as never;
  assert.throws(() => promptApprover(moved, 'trust jira:a')('setup trust', 'trust jira:a'), /trust files only in/);
});
