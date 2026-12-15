// `setup connect jira` with a query that holds quotes (beta: project = PRJ AND cf[10099] = "TEAM - Beta Unit"), through the real hook script
// (src/entry.js maintain consent-hook, hook JSON on stdin) and the real shells that run the rewritten command (bash and zsh). Findings of the 2.7.4 test:
//   - an escaped (\"), $'...' or --jql=... query got a dialog but no consent token: the command then refused ("needs your approval ... approving the
//     dialog adds the consent token"), a loop. The hook now DENIES such a command (and --jql=...) with a message that points at --jql-file;
//   - a single-quoted query gets a token that the command accepts, in bash and in zsh, and a token that does not fit says why (expired, used, another
//     command with the digests of both, another folder), never a bare "not valid".
import './helpers/account-home.ts';
import test, { after } from 'node:test';
import { SHELLS } from './helpers/shells.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NO_SHIMS } from './helpers/posix-mode.ts';

const ENTRY = fileURLToPath(new URL('../src/entry.js', import.meta.url)), ACCOUNT_HOME = fileURLToPath(new URL('./helpers/account-home.ts', import.meta.url));
const made: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jql-quotes-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const Q = 'project = PRJ AND cf[10099] = "TEAM - Beta Unit"';
const P = 'plangraph setup connect jira --host acmework.example --alias beta --jql ';
const FORMS: Record<string, string> = {
  single: `${P}'${Q}'`,
  escaped: `${P}"project = PRJ AND cf[10099] = \\"TEAM - Beta Unit\\""`,
  ansic: `${P}$'${Q}'`,
  equals: `plangraph setup connect jira --host acmework.example --alias beta --jql='${Q}'`,
};
type Out = { hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason?: string; updatedInput?: { command?: string } } };

function world() {
  const home = tmp(), repo = tmp(), bin = path.join(home, 'bin');
  fs.mkdirSync(bin); fs.mkdirSync(path.join(home, '.config/plangraph'), { recursive: true });
  fs.writeFileSync(path.join(bin, 'plangraph'), `#!/bin/sh\nexec node --import ${ACCOUNT_HOME} ${ENTRY} "$@"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, CLAUDECODE: '1', CLAUDE_PLUGIN_DATA: path.join(home, 'data'), LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  assert.equal(spawnSync('plangraph', ['setup', 'init'], { cwd: repo, env, encoding: 'utf8' }).status, 0);
  /** the real hook script with realistic hook JSON on stdin */
  const hook = (command: string, mode = 'default'): Out => {
    const r = spawnSync(process.execPath, ['--import', ACCOUNT_HOME, ENTRY, 'maintain', 'consent-hook'], { cwd: repo, env, encoding: 'utf8', input: JSON.stringify({ session_id: 's1', transcript_path: '/x/t.jsonl', cwd: repo, permission_mode: mode, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, description: 'connect Jira' }, tool_use_id: 'toolu_1' }) });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as Out;
  };
  const shell = (sh: string, command: string, cwd = repo) => spawnSync(sh, ['-c', command], { cwd, env, encoding: 'utf8' });
  return { repo, home, env, hook, shell };
}

test('a single-quoted query: the hook asks and attaches a token, and bash and zsh each run the rewritten command once', { skip: NO_SHIMS }, () => {
  for (const sh of SHELLS) {
    const w = world(), o = w.hook(FORMS.single as string).hookSpecificOutput;
    assert.equal(o?.permissionDecision, 'ask'); assert.match(o?.permissionDecisionReason ?? '', /with the query project = PRJ AND cf\[10099\] = "TEAM - Beta Unit"/);
    const cmd = o?.updatedInput?.command ?? '';
    assert.match(cmd, / --consent [0-9a-f]{32}$/);
    const run = w.shell(sh, cmd);
    assert.equal(run.status, 0, `${sh}: ${run.stdout}${run.stderr}`);
    const reg = JSON.parse(fs.readFileSync(path.join(w.home, '.config/plangraph/jira-sites.json'), 'utf8')) as { aliases: { beta: { jql: string } } };
    assert.equal(reg.aliases.beta.jql, Q, `${sh}: the query reached the registry byte for byte`);
    const again = w.shell(sh, cmd);
    assert.equal(again.status, 2); assert.match(again.stderr, /consent token is not valid: it is unknown or was already used/);
  }
});

test('an escaped, $\'..\' or --jql= query is denied by the hook (no dialog that could not work), with a message that points at --jql-file', { skip: NO_SHIMS }, () => {
  const w = world();
  for (const k of ['escaped', 'ansic', 'equals']) {
    const o = w.hook(FORMS[k] as string).hookSpecificOutput;
    assert.equal(o?.permissionDecision, 'deny', k); assert.equal(o?.updatedInput, undefined, k);
    assert.match(o?.permissionDecisionReason ?? '', /^Denied, not asked: .*one-time approval token/, k);
    assert.match(o?.permissionDecisionReason ?? '', /--jql-file FILE/, k);
  }
});

test('each unreadable query form is named: --jql= (separate word), $\'..\' (single quotes), a backslash (none in the query)', { skip: NO_SHIMS }, () => {
  const w = world(), why = (k: string): string => w.hook(FORMS[k] as string).hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.match(why('equals'), /--jql= is not read: --jql takes its value as a separate word, `--jql 'QUERY'` \(single-quoted or double-quoted\)/);
  assert.doesNotMatch(why('equals'), /give each of --host/);
  const dq = w.hook('plangraph setup connect jira --host acmework.example --alias beta --jql="project = PRJ"').hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.match(dq, /--jql= is not read/);
  assert.match(why('ansic'), /\$'\.\.\.' quoting is not read: write the query in single quotes/);
  assert.match(why('escaped'), /a backslash in the query is not read.*write the query in single quotes/);
});

test('--jql-file carries the same query through the hook: asked, one token, both shells', { skip: NO_SHIMS }, () => {
  for (const sh of SHELLS) {
    const w = world();
    fs.writeFileSync(path.join(w.repo, 'q.jql'), `${Q}\n`);
    const o = w.hook('plangraph setup connect jira --host acmework.example --alias beta --jql-file q.jql').hookSpecificOutput;
    assert.equal(o?.permissionDecision, 'ask'); assert.match(o?.permissionDecisionReason ?? '', /cf\[10099\]/);
    const run = w.shell(sh, o?.updatedInput?.command ?? '');
    assert.equal(run.status, 0, `${sh}: ${run.stdout}${run.stderr}`);
  }
});

test('a token that does not fit says why: another query (both digests), another folder (both named), malformed', { skip: NO_SHIMS }, () => {
  const w = world();
  const cmd = (w.hook(FORMS.single as string).hookSpecificOutput?.updatedInput?.command ?? '');
  const token = /--consent ([0-9a-f]{32})$/.exec(cmd)?.[1] as string;
  const other = cmd.replace('cf[10099]', 'cf[10098]');
  const r1 = w.shell('bash', other);
  assert.equal(r1.status, 2); assert.match(r1.stderr, /consent token is not valid: it was approved for another query \(digest [0-9a-f]{8}, this command's is [0-9a-f]{8}\): the query of the command is not the one the dialog showed/);
  assert.doesNotMatch(r1.stderr, new RegExp(token), 'the token is never echoed');
  const elsewhere = tmp(); execFileSync('git', ['init', '-q'], { cwd: elsewhere, env: w.env }); spawnSync('plangraph', ['setup', 'init'], { cwd: elsewhere, env: w.env });
  const cmd2 = w.hook(FORMS.single as string).hookSpecificOutput?.updatedInput?.command ?? '';
  const r2 = w.shell('bash', cmd2, elsewhere);
  assert.equal(r2.status, 2); assert.match(r2.stderr, /consent token is not valid: it was approved for the folder /);
  const r3 = w.shell('bash', `${FORMS.single} --consent ABCDEF`);
  assert.match(r3.stderr, /consent token is not valid: it is not a 32-character lowercase hex token/);
});
