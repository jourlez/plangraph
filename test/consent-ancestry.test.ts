// S1 of the 2.9.0 code review: an agent unsets CLAUDECODE and runs the gated command under a pseudo-terminal. The CLI reads the parent chain too
// (lib/consent/ancestry.ts), and the hook denies a wrapped gated command with the plain form (a convenience layer). Fake chains, no real processes.
import './helpers/account-home.ts';
import test, { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { hasClaudeAncestor, isClaudeProcess, procfsReader, psReader } from '../lib/consent/ancestry.ts';
import type { ProcInfo, ProcReader } from '../lib/consent/ancestry.ts';
import { consentGate } from '../src/commands/shared.ts';
import { consentHook } from '../src/commands/consent.ts';
import { wrappedGate } from '../lib/consent/classify.ts';
import type { Ctx } from '../src/context.ts';

const chain = (rows: Record<number, ProcInfo>): ProcReader => (pid) => rows[pid] ?? null;
const withClaude = chain({ 500: { ppid: 400, line: '/usr/bin/script script -q /dev/null plangraph' }, 400: { ppid: 300, line: '/bin/zsh -zsh' }, 300: { ppid: 200, line: 'claude claude --resume' }, 200: { ppid: 1, line: 'login -pf user' } });
const without = chain({ 500: { ppid: 400, line: 'node node entry.js' }, 400: { ppid: 300, line: '/bin/zsh -zsh' }, 300: { ppid: 200, line: '/Applications/iTerm.app/Contents/MacOS/iTerm2 iTerm2' }, 200: { ppid: 1, line: 'launchd /sbin/launchd' } });
// the real process.ppid is not in the fake table, so the ctx seam starts the walk at 500 through a reader that maps the real parent to it
const seam = (rows: ProcReader): ProcReader => (pid) => rows(pid === process.ppid ? 500 : pid) === null ? null : rows(pid === process.ppid ? 500 : pid);
const ctxOf = (procs: ProcReader, isTTY = true): Ctx => ({ env: { HOME: '/nonexistent-home' }, cwd: process.cwd(), stdin: { isTTY, read: () => '' }, procs: seam(procs) }) as unknown as Ctx;
const gate = (c: Ctx): boolean => consentGate(c, 'setup trust', 'trust jira:x', undefined);

test('claude ancestor and a terminal on stdin: the gate refuses without a token, even with no marker in the environment', () => {
  assert.throws(() => gate(ctxOf(withClaude)), /needs your approval inside Claude Code/);
});
test('no claude ancestor and a terminal: a person at a terminal is allowed with no token', () => {
  assert.equal(gate(ctxOf(without)), false);
});
test('no terminal and no claude ancestor still refuses (script, CI)', () => {
  assert.throws(() => gate(ctxOf(without, false)), /interactive terminal/);
});
test('an unreadable chain never throws and keeps the terminal path', () => {
  assert.equal(hasClaudeAncestor(() => null, 500), false);
  assert.equal(hasClaudeAncestor(() => { throw new Error('ps gone'); }, 500), false);
  assert.equal(gate(ctxOf(() => { throw new Error('ps gone'); })), false);
  assert.equal(hasClaudeAncestor(chain({ 500: { ppid: 400, line: 'a' } }), 500), false, 'a gap in the chain');
});
test('the walk is bounded and cycle-safe', () => {
  assert.equal(hasClaudeAncestor((pid) => ({ ppid: pid === 3 ? 2 : 3, line: 'x' }), 2), false, 'a cycle');
  let reads = 0;
  assert.equal(hasClaudeAncestor((pid) => { reads++; return { ppid: pid + 1, line: 'x' }; }, 10), false);
  assert.ok(reads <= 32, String(reads));
});
test('the args text of a real process: the VS Code native binary, a path with spaces, and a macOS comm cut to 16 characters', () => {
  assert.equal(isClaudeProcess('/home/user/.vscode/extensions/anthropic.claude-code-2.1.337-darwin-arm64/resources/native-binary/claude -p --model haiku --permission-mode bypassPermissions'), true);
  assert.equal(isClaudeProcess('/home/user/Library/Application Support/Claude/claude-code/2.1.0/claude --output-format stream-json'), true);
  assert.equal(isClaudeProcess('/home/user/. /home/user/.vscode/extensions/x/native-binary/claude -p'), true, 'cut comm, then args');
  assert.equal(isClaudeProcess('/bin/zsh -c source /home/user/.claude/shell-snapshots/snapshot.sh'), false, 'a shell whose script text names .claude');
  assert.equal(isClaudeProcess('/Applications/Visual Studio Code.app/Contents/MacOS/Code'), false);
  assert.equal(isClaudeProcess('python3 -I -c import pty'), false);
});
test('procfsReader reads ppid and the NUL-separated args from a /proc tree: a comm with spaces and parentheses, an unreadable pid', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-proc-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (pid: number, stat: string, args: string[]) => { fs.mkdirSync(path.join(root, String(pid))); fs.writeFileSync(path.join(root, String(pid), 'stat'), stat); fs.writeFileSync(path.join(root, String(pid), 'cmdline'), args.join('\0') + '\0'); };
  put(40, '40 (claude) S 30 40 40 0 -1 4194560', ['/opt/claude/bin/claude', '-p', '--model', 'x']);
  put(41, '41 (my (odd) name) S 40 41 41 0 -1 0', ['node', 'entry.js']);
  assert.deepEqual(procfsReader(40, root), { ppid: 30, line: '/opt/claude/bin/claude -p --model x' });
  assert.deepEqual(procfsReader(41, root), { ppid: 40, line: 'node entry.js' }, 'the ppid is read after the LAST closing parenthesis');
  assert.equal(procfsReader(99, root), null, 'no such process');
  fs.writeFileSync(path.join(root, '40', 'cmdline'), '');
  assert.deepEqual(procfsReader(40, root), { ppid: 30, line: 'claude' }, 'an empty cmdline (a kernel thread or a zombie) falls back to the comm');
  assert.equal(hasClaudeAncestor((pid) => procfsReader(pid, root), 41), true, 'a chain read from /proc finds the claude ancestor');
});
test('what counts as a Claude Code process', () => {
  for (const l of ['claude claude', '/home/user/.local/bin/claude /home/user/.local/bin/claude --x', 'claude-code claude-code', 'node node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js', 'node node /opt/bin/claude']) assert.equal(isClaudeProcess(l), true, l);
  for (const l of ['vim vim claude.md', '/bin/zsh -zsh', 'node node entry.js', 'script script -q /dev/null', '']) assert.equal(isClaudeProcess(l), false, l);
});
test('the real reader reads this very process without throwing (or gives null where ps is missing)', () => {
  const r = psReader(process.pid);
  assert.ok(r === null || (Number.isInteger(r.ppid) && r.line.length > 0));
  assert.doesNotThrow(() => hasClaudeAncestor());
});

type Out = { hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason?: string } };
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'consent-anc-')));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const env = { HOME: home, PLANGRAPH_CONFIG_DIR: path.join(home, 'cfg') };
const raw = (command: string): string => consentHook(JSON.stringify({ session_id: 's', tool_name: 'Bash', tool_input: { command }, cwd: home, permission_mode: 'bypassPermissions' }), env);
const hook = (command: string): Out => JSON.parse(raw(command)) as Out;

test('wrapped gated forms are denied with the plain form', () => {
  const wrapped: [string, RegExp][] = [
    ['env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT script -q /dev/null plangraph setup trust jira:acmework', /plangraph setup trust jira:acmework/],
    ['env -u CLAUDECODE plangraph setup trust jira:acmework', /plangraph setup trust jira:acmework/],
    ['PLANGRAPH_DIR=./x plangraph setup trust jira:acmework', /plangraph setup trust jira:acmework/],
    ['plangraph --json setup trust jira:acmework', /plangraph setup trust jira:acmework/],
    ['node --no-warnings /p/src/entry.js setup trust jira:acmework', /plangraph setup trust jira:acmework/],
    ['env -u CLAUDECODE plangraph setup doctor --fix --alias acme', /plangraph setup doctor --fix --alias acme/],
    ['env -u CLAUDECODE plangraph setup connect github --repo acme/web', /plangraph setup connect/],
  ];
  for (const [cmd, re] of wrapped) {
    const o = hook(cmd).hookSpecificOutput;
    assert.equal(o?.permissionDecision, 'deny', cmd);
    assert.match(o?.permissionDecisionReason ?? '', re, cmd);
  }
});
test('plain forms still attach a token, and text that only mentions the words stays {}', () => {
  assert.equal(hook('plangraph setup trust jira:acmework').hookSpecificOutput?.permissionDecision, 'allow');
  for (const cmd of ['plangraph status', 'plangraph setup doctor', 'env -u CLAUDECODE plangraph setup trust --help', 'plangraph setup trust --help', 'echo plangraph setup trust jira:x',
    "echo 'plangraph setup trust jira:x'", 'git commit -m "plangraph setup trust jira:x"', 'grep -rn "setup trust" docs', 'env FOO=1 plangraph ticket ABC-1', 'script -q /dev/null ls']) {
    assert.equal(raw(cmd), '{}', cmd);
  }
  assert.equal(wrappedGate('plangraph status'), null);
});
