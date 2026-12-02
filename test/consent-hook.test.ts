// `maintain consent-hook`: the PreToolUse hook that makes Claude Code show its own permission dialog before trust is granted, an alias is
// approved, a site is connected or the trust files are edited. Output shape (hooks reference, docs/research/2026-12-01-consent-gate-spike.md):
// { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" | "deny", permissionDecisionReason } }, or {} to stay out of the way.
// Review Focus 3: a permission mode that cannot ask (bypassPermissions, or none named) gets a deny with an instruction, never a silent allow.
// Fail closed: input that cannot be read is denied with a reason.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consentHook } from '../src/commands/consent.ts';
import { run, cleanup, tmp } from './helpers/hook-world.ts';

after(cleanup);
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'consent-hook-')));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const env = { HOME: home, PLANGRAPH_CONFIG_DIR: path.join(home, 'cfg') };
const NO_MODE = Symbol('no mode');
const bash = (command: string, mode: string | typeof NO_MODE = 'default', cwd = '/work/acme-repo') =>
  JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...(mode === NO_MODE ? {} : { permission_mode: mode }) });
type Out = { hookSpecificOutput?: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
const decide = (stdin: string): Out => JSON.parse(consentHook(stdin, env)) as Out;
const decision = (o: Out) => { assert.equal(o.hookSpecificOutput?.hookEventName, 'PreToolUse'); return o.hookSpecificOutput?.permissionDecision; };

test('a trust command asks, and the reason names the site, the folder and the credentials', () => {
  const o = decide(bash('plangraph setup trust jira:EcoWork.atlassian.net'));
  assert.equal(decision(o), 'ask');
  const r = o.hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.match(r, /jira:ecowork\.atlassian\.net/, 'the canonical site');
  assert.match(r, /\/work\/acme-repo/, 'the repository folder');
  assert.match(r, /credentials/);
  assert.match(r, /send/);
});

test('every permission mode that asks gets the dialog', () => {
  for (const m of ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk']) assert.equal(decision(decide(bash('plangraph setup trust jira:x', m))), 'ask', m);
});

test('bypassPermissions, no mode and an unknown mode deny with the instruction', () => {
  for (const m of ['bypassPermissions', NO_MODE, 'yolo', ''] as const) {
    const o = decide(bash('plangraph setup trust jira:x', m));
    assert.equal(decision(o), 'deny', String(m));
    assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /switch to a mode that asks, then retry/);
  }
});

test('alias approval and connect ask too', () => {
  const a = decide(bash('plangraph setup doctor --fix --alias acme'));
  assert.equal(decision(a), 'ask'); assert.match(a.hookSpecificOutput?.permissionDecisionReason ?? '', /alias acme/);
  assert.match(a.hookSpecificOutput?.permissionDecisionReason ?? '', /\/work\/acme-repo/);
  const c = decide(bash('plangraph setup connect jira:acme.atlassian.net'));
  assert.equal(decision(c), 'ask'); assert.match(c.hookSpecificOutput?.permissionDecisionReason ?? '', /jira:acme\.atlassian\.net/);
});

test('two gated commands in one call are denied: one at a time', () => {
  const o = decide(bash('plangraph setup trust jira:a && plangraph setup trust jira:b'));
  assert.equal(decision(o), 'deny'); assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /one at a time/);
});

test('a Write into the trust directory asks; bypass denies it', () => {
  const w = (mode?: string) => JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path.join(home, '.config/plangraph/trust/x.json'), content: '{}' }, cwd: '/work/r', ...(mode ? { permission_mode: mode } : {}) });
  const o = decide(w('acceptEdits'));
  assert.equal(decision(o), 'ask'); assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /trust/);
  assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /\/work\/r/);
  assert.equal(decision(decide(w('bypassPermissions'))), 'deny');
  assert.equal(decision(decide(w())), 'deny');
  assert.equal(decision(decide(bash(`echo x > ${path.join(home, 'cfg', 'jira-sites.json')}`))), 'ask', 'shell redirection');
});

test('ordinary tool calls get an empty object, in every mode', () => {
  assert.equal(consentHook(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/cfg/jira-sites.json' }, cwd: '/w', permission_mode: 'default' }), env), '{}');
  assert.equal(consentHook(bash('plangraph status'), env), '{}');
  assert.equal(consentHook(bash('npm test', 'bypassPermissions'), env), '{}');
  assert.equal(consentHook(bash('echo "setup trust x"', NO_MODE), env), '{}');
  assert.equal(consentHook(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: '/work/r/a.ts', content: '' }, cwd: '/work/r', permission_mode: 'default' }), env), '{}');
});

test('fail closed: input that cannot be read is denied with a reason', () => {
  for (const bad of ['', 'not json', '[]', 'null', JSON.stringify({ tool_input: {} }), JSON.stringify({ tool_name: 'Bash', tool_input: { command: 1 } }), JSON.stringify({ tool_name: 'Write', tool_input: {} })]) {
    const o = JSON.parse(consentHook(bad, env)) as Out;
    assert.equal(decision(o), 'deny', bad);
    assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /could not read/);
  }
});

test('the reason never carries a line break or an angle bracket from the input', () => {
  const o = decide(bash('plangraph setup trust jira:x', 'default', '/work/a\nb<script>'));
  const r = o.hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.doesNotMatch(r, /[\n<>]/);
});

test('the command prints one JSON line and exits 0, outside any plan directory', async () => {
  const dir = tmp();
  const r = await run(dir, ['maintain', 'consent-hook'], { stdin: bash('plangraph setup trust jira:x', 'default', dir) });
  assert.equal(r.code, 0); assert.deepEqual(r.err, []);
  assert.equal(r.out.length, 1);
  assert.equal(decision(JSON.parse(r.out[0] as string) as Out), 'ask');
  const n = await run(dir, ['maintain', 'consent-hook'], { stdin: bash('ls') });
  assert.deepEqual(n, { code: 0, out: ['{}'], err: [] });
  const bad = await run(dir, ['maintain', 'consent-hook'], { stdin: 'garbage' });
  assert.equal(bad.code, 0); assert.equal(decision(JSON.parse(bad.out[0] as string) as Out), 'deny');
  const opt = await run(dir, ['maintain', 'consent-hook', '--bogus'], { stdin: bash('ls') });
  assert.equal(opt.code, 0, 'an error before the hook runs still answers'); assert.equal(decision(JSON.parse(opt.out.at(-1) as string) as Out), 'deny');
});

test('hooks/hooks.json registers the PreToolUse hook on Bash, Write, Edit and NotebookEdit', () => {
  const j = JSON.parse(fs.readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8')) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; args: string[]; timeout: number }> }>> };
  const pre = j.hooks.PreToolUse ?? [];
  assert.equal(pre.length, 1);
  assert.equal(pre[0]?.matcher, 'Bash|Write|Edit|NotebookEdit');
  assert.deepEqual(pre[0]?.hooks, [{ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/src/entry.js', 'maintain', 'consent-hook'], timeout: 5 }]);
});

test('the reason says so when the command names no site or alias, and when the hook names no folder', () => {
  const reason = (s: string) => decide(s).hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.match(reason(bash('echo jira:x | xargs plangraph setup trust')), /a site this command does not name/);
  assert.match(reason(bash('plangraph setup connect')), /connect a site this command does not name/);
  assert.match(reason(bash('plangraph setup doctor --fix --alias')), /alias \(no name given\)/);
  assert.match(reason(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'plangraph setup trust jira:x' }, permission_mode: 'default' })), /an unknown folder/);
  assert.match(reason(JSON.stringify({ tool_name: 'NotebookEdit', tool_input: { notebook_path: path.join(home, 'cfg', 'trust', 'n.ipynb') }, cwd: 'relative', permission_mode: 'default' })), /NotebookEdit call writes/);
  assert.equal(decision(decide(JSON.stringify({ tool_name: 'Bash', tool_input: 'ls', permission_mode: 'default' }))), 'deny', 'tool_input not an object');
  assert.equal(decision(decide(JSON.stringify({ tool_name: 'NotebookEdit', tool_input: {}, permission_mode: 'default' }))), 'deny', 'no notebook_path');
});

test('a terminal on stdin is read as no input: deny', async () => {
  const { makeContext } = await import('../src/context.ts');
  const { commands } = await import('../src/commands/consent.ts');
  const out: string[] = [];
  const ctx = makeContext({ cwd: tmp(), env, io: { out: () => {}, err: () => {}, raw: (s: string) => out.push(s) } as never, stdin: { isTTY: true, read: () => { throw new Error('not read'); } } });
  assert.equal(await commands['maintain consent-hook']?.run(ctx as never, { values: {}, positionals: [] }), 0);
  assert.equal(decision(JSON.parse(out[0] as string) as Out), 'deny');
  const thrown: string[] = [];
  const ctx2 = makeContext({ cwd: tmp(), env, io: { out: () => {}, err: () => {}, raw: (s: string) => thrown.push(s) } as never, stdin: { isTTY: false, read: () => { throw new Error('too large'); } } });
  await commands['maintain consent-hook']?.run(ctx2 as never, { values: {}, positionals: [] });
  assert.equal(decision(JSON.parse(thrown[0] as string) as Out), 'deny', 'a read error (too large) is denied');
});
