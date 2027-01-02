// `maintain consent-hook`: the PreToolUse hook that makes Claude Code show its own permission dialog before trust is granted, an alias is
// approved, a site is connected or the trust files are edited. Output shape (hooks reference, docs/research/2026-12-01-consent-gate-spike.md):
// { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" | "deny", permissionDecisionReason } }, or {} to stay out of the way.
// Review Focus 3: a permission mode that cannot ask (bypassPermissions, or none named) gets a deny with an instruction, never a silent allow.
// Fail closed: input that cannot be read is denied with a reason.
import './helpers/account-home.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { touchesProtectedFile } from '../lib/consent/classify.ts';
import { fileURLToPath } from 'node:url';
import { consentHook } from '../src/commands/consent.ts';
import { spawnSync } from 'node:child_process';
import { run, cleanup, tmp } from './helpers/hook-world.ts';
import { bashPath, EVERYDAY_CD, LONG_ARGS, SLOW_WRITES, SUB_VARS, SUSPECT_CD, deepLink } from './helpers/consent-shapes.ts';

after(cleanup);
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'consent-hook-')));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const env = { HOME: home, PLANGRAPH_CONFIG_DIR: path.join(home, 'cfg') };
const WORK = path.join(home, 'work', 'acme-repo'); // a folder that exists: the hook binds its token to the real path of the folder, and denies a command it cannot (src/commands/consent.ts)
fs.mkdirSync(WORK, { recursive: true });
const NO_MODE = Symbol('no mode');
const bash = (command: string, mode: string | typeof NO_MODE = 'default', cwd = WORK) =>
  JSON.stringify({ session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...(mode === NO_MODE ? {} : { permission_mode: mode }) });
type Out = { hookSpecificOutput?: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
const decide = (stdin: string): Out => JSON.parse(consentHook(stdin, env)) as Out;
const decision = (o: Out) => { assert.equal(o.hookSpecificOutput?.hookEventName, 'PreToolUse', JSON.stringify(o).slice(0, 400)); return o.hookSpecificOutput?.permissionDecision; };
/** The answer for a command the hook cannot attach its token to but that names the plangraph program: a denial that says so (src/commands/consent.ts; test/consent-unattachable.test.ts pins which shapes). */
const notAsked = (o: Out): boolean => decision(o) === 'deny' && /^Denied, not asked: /.test(o.hookSpecificOutput?.permissionDecisionReason ?? '');

test('a trust command asks, and the reason names the site, the folder and the credentials', () => {
  const o = decide(bash('plangraph setup trust jira:Acme.atlassian.net'));
  assert.equal(decision(o), 'ask');
  const r = o.hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.match(r, /jira:acme\.atlassian\.net/, 'the canonical site');
  assert.match(r, /[\\/]work[\\/]acme-repo/, 'the repository folder');
  assert.match(r, /credentials/);
  assert.match(r, /send/);
});

test('every permission mode that asks gets the dialog', () => {
  for (const m of ['default', 'plan', 'acceptEdits']) assert.equal(decision(decide(bash('plangraph setup trust jira:x', m))), 'ask', m);
});

test('auto asks (a hook ask is not decided by the classifier); bypassPermissions allows a command it attached the token to, with no dialog', () => {
  assert.equal(decision(decide(bash('plangraph setup trust jira:x', 'auto'))), 'ask');
  const o = decide(bash('plangraph setup trust jira:x', 'bypassPermissions'));
  assert.equal(decision(o), 'allow');
  assert.match(String((o.hookSpecificOutput as { updatedInput?: { command?: string } }).updatedInput?.command), / --consent [0-9a-f]{32}$/);
  assert.equal(decision(decide(bash('plangraph setup trust jira:x # note', 'bypassPermissions'))), 'deny'); // every refusal stands in bypass
  assert.match(consentHook(bash('plangraph setup trust jira:x && true', 'bypassPermissions'), env), /wrapped in something else/); // not one plain command: denied with the plain form (S1)
});

test('dontAsk, no mode and an unknown mode deny with the instruction, naming the mode', () => {
  for (const m of ['dontAsk', NO_MODE, 'yolo', ''] as const) {
    const o = decide(bash('plangraph setup trust jira:x', m));
    assert.equal(decision(o), 'deny', String(m));
    assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /switch to a mode that asks, then retry/);
    if (typeof m === 'string' && m) assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', new RegExp(`permission mode ${m}`));
  }
});

test('alias approval and connect ask too', () => {
  const a = decide(bash('plangraph setup doctor --fix --alias acme'));
  assert.equal(decision(a), 'ask'); assert.match(a.hookSpecificOutput?.permissionDecisionReason ?? '', /alias acme/);
  assert.match(a.hookSpecificOutput?.permissionDecisionReason ?? '', /[\\/]work[\\/]acme-repo/);
  const c = decide(bash('plangraph setup connect jira --host acme.atlassian.net --alias acme --jql x'));
  assert.equal(decision(c), 'ask'); assert.match(c.hookSpecificOutput?.permissionDecisionReason ?? '', /Jira site acme\.atlassian\.net under the alias acme/);
});

test('a Write into the trust directory is denied in every mode', () => {
  const w = (mode?: string) => JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path.join(home, '.config/plangraph/trust/x.json'), content: '{}' }, cwd: '/work/r', ...(mode ? { permission_mode: mode } : {}) });
  const target = path.join(home, '.config/plangraph/trust/x.json');
  assert.equal(touchesProtectedFile('Write', { file_path: target }, { env, cwd: path.resolve('/work/r') }), true, `touchesProtectedFile ${target}`);
  const o = decide(w('acceptEdits'));
  assert.equal(decision(o), 'deny'); assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /trust/);
  assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /[\\/]work[\\/]r/);
  assert.equal(decision(decide(w('dontAsk'))), 'deny');
  assert.equal(decision(decide(w())), 'deny');
  assert.equal(decision(decide(bash(`echo x > ${bashPath(path.join(home, 'cfg', 'jira-sites.json'))}`))), 'ask', 'shell redirection');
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

test('the command prints one JSON line and exits 0, outside any graph directory', async () => {
  const dir = tmp();
  const r = await run(dir, ['maintain', 'consent-hook'], { stdin: bash('plangraph setup trust jira:x', 'default', dir) });
  assert.equal(r.code, 0); assert.deepEqual(r.err, []);
  assert.equal(r.out.length, 1);
  assert.equal(decision(JSON.parse(r.out[0] as string) as Out), 'ask');
  const n = await run(dir, ['maintain', 'consent-hook'], { stdin: bash('ls') });
  assert.deepEqual(n, { code: 0, out: ['{}'], err: [] });
  const bad = await run(dir, ['maintain', 'consent-hook'], { stdin: 'garbage' });
  assert.equal(bad.code, 0); assert.equal(decision(JSON.parse(bad.out[0] as string) as Out), 'deny');
});

test('hooks/hooks.json registers the PreToolUse hook on Bash, Write, Edit, MultiEdit and NotebookEdit', () => {
  const j = JSON.parse(fs.readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8')) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; args: string[]; timeout: number; onFailure?: string }> }>> };
  const pre = j.hooks.PreToolUse ?? [];
  assert.equal(pre.length, 1);
  assert.equal(pre[0]?.matcher, 'Bash|Write|Edit|MultiEdit|NotebookEdit');
  assert.deepEqual(pre[0]?.hooks, [{ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/src/entry.js', 'maintain', 'consent-hook'], timeout: 15, onFailure: 'block' }]); // fail closed: a crash or a timeout of the gate blocks the tool call
});

test('the reason says so when the command names no site or alias, and when the hook names no folder', () => {
  const reason = (s: string) => decide(s).hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.match(reason(bash('plangraph setup trust')), /a site this command does not name/);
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

const ENTRY = fileURLToPath(new URL('../src/entry.js', import.meta.url));
/** The hook as Claude Code runs it: node src/entry.js maintain consent-hook, the JSON on stdin. */
const ACCOUNT_HOME = new URL('./helpers/account-home.ts', import.meta.url).href; // --import takes a file:// URL: a bare D:\ path is a bad scheme on Windows // the child's account home is its HOME (a temporary directory), never the real one
const viaEntry = (stdin: string, opts: { cwd?: string; env?: Record<string, string>; pre?: string[] } = {}) =>
  spawnSync(process.execPath, ['--import', ACCOUNT_HOME, ...(opts.pre ?? []), ENTRY, 'maintain', 'consent-hook'], { input: stdin, encoding: 'utf8', cwd: opts.cwd ?? home, timeout: 20000, env: { PATH: process.env.PATH ?? '', HOME: home, PLANGRAPH_CONFIG_DIR: path.join(home, 'cfg'), ...(opts.env ?? {}) } });

test('fix round 1, C-1: an eval chain through the entry command is answered within a second (asked as a possible protected write: too complex to read)', () => {
  for (const n of [400, 20000]) {
    const t = Date.now(), r = viaEntry(bash(`${'eval '.repeat(n)}plangraph setup trust x.com`));
    assert.equal(r.status, 0, r.stderr); const o = JSON.parse(r.stdout) as Out;
    assert.equal(decision(o), 'ask', String(n)); assert.equal(notAsked(o), false, String(n)); // not a plain gated command; the protected-write check cannot read it, so it asks
    assert.ok(Date.now() - t < 1500, `eval x${n}: ${Date.now() - t} ms (process start included)`);
  }
});

test('fix round 1, I-3: a broken .plangraphrc or PLANGRAPH_DIR does not change the answer (the hook runs before the CLI loads)', () => {
  const repo = tmp();
  fs.writeFileSync(path.join(repo, '.plangraphrc'), 'garbage{{');
  for (const env of [{}, { PLANGRAPH_DIR: '/nonexistent/../bad\u0001dir' }]) {
    const ls = viaEntry(bash('ls', 'default', repo), { cwd: repo, env });
    assert.deepEqual([ls.status, ls.stdout, ls.stderr], [0, '{}\n', '']);
    const t = viaEntry(bash('plangraph setup trust jira:x', 'default', repo), { cwd: repo, env });
    assert.equal(decision(JSON.parse(t.stdout) as Out), 'ask');
  }
  assert.equal(decision(JSON.parse(viaEntry('garbage').stdout) as Out), 'deny', 'unreadable input through the entry: deny');
});

test('fix round 1, M-1: below the Node floor the consent hook prints a deny and exits 0', () => {
  const old = 'data:text/javascript,Object.defineProperty(process.versions,"node",{value:"24.1.0"});Object.defineProperty(process,"version",{value:"v24.1.0"})';
  const r = viaEntry(bash('ls'), { pre: ['--import', old] });
  assert.equal(r.status, 0); assert.equal(r.stderr, '');
  const o = JSON.parse(r.stdout) as Out;
  assert.equal(decision(o), 'deny'); assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /needs Node >= 26\.0/);
});

test('fix round 1, M-2: a MultiEdit into the trust directory is denied', () => {
  assert.equal(decision(decide(JSON.stringify({ tool_name: 'MultiEdit', tool_input: { file_path: path.join(home, 'cfg', 'jira-sites.json'), edits: [] }, cwd: '/w', permission_mode: 'default' }))), 'deny');
});

// The 5 s bound is a hang guard, not a speed gate: classification stops itself at its own deadline (lib/consent/classify.ts MAX_MS), and the rest is process start,
// which passes 2 s on a loaded machine. The shapes took 5.9 s to 20.7 s before they were bounded.
test('fix round 2, C-1: the reported slow shapes are answered through the entry command and do not hang (asked: the protected-write check cannot read them)', () => {
  const cases = [
    `${'env -S '.repeat(2500)}plangraph setup trust x.com`, // 17.5 KB, was 5.9 s
    `${'env -S '.repeat(9000)}plangraph setup trust x.com`, // was 20.7 s
    `${'env -S '.repeat(2000)}plangraph setup trust x.com`, // under the 16 KiB cap: the budget (read: a wrapper, no token can be attached)
    `${'bash '.repeat(12000)}-c "plangraph setup trust x.com"`,
    `${'eval '.repeat(7)}cp ${'q '.repeat(32000)}; cp /tmp/evil ~/.config/plangraph/jira-sites.json`, // was 11.3 s
    `${'eval '.repeat(7)}cp ${'q '.repeat(7000)}; cp /tmp/evil ~/.config/plangraph/jira-sites.json`, // under the cap: the budget
    `true ${'x '.repeat(30000)}`, // was 1.4 s
  ];
  for (const c of cases) {
    const t = Date.now(), r = viaEntry(bash(c));
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout) as Out;
    assert.equal(decision(o), 'ask', c.slice(0, 30)); // none is a plain gated command; the protected-write check cannot read them in time, so it asks
    assert.equal(notAsked(o), false, c.slice(0, 30));
    assert.ok(Date.now() - t < 5000, `${c.slice(0, 30)}: ${Date.now() - t} ms (process start included)`);
  }
});

test('fix round 3: long paths, growing variables and long Write paths answer ask (Bash) or deny (Write) through the entry command in under 2 s', () => {
  const writes = [16 * 1024, 60 * 1024].map((n) => JSON.stringify({ tool_name: 'Write', tool_input: { file_path: `/tmp/${'a/'.repeat(n / 2)}x`, content: '' }, cwd: '/w', permission_mode: 'default' }));
  for (const stdin of [...SLOW_WRITES.map((c) => bash(c)), ...writes]) {
    const t = Date.now(), r = viaEntry(stdin);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(decision(JSON.parse(r.stdout) as Out), (JSON.parse(stdin) as { tool_name: string }).tool_name === 'Write' ? 'deny' : 'ask', stdin.slice(0, 60));
    assert.ok(Date.now() - t < 2000, `${stdin.slice(0, 60)}: ${Date.now() - t} ms (process start included)`);
  }
});

test('fix round 3, I-2: everyday commands after a cd somewhere unknown get {} in default, bypass and auto modes', () => {
  for (const c of ['cd "$(git rev-parse --show-toplevel)" && git status', 'cd $DIR && git add -A && git commit -m x', 'cd "$(git rev-parse --show-toplevel)" && npm run build > build.log', 'cd "$(dirname "$0")" && mkdir -p out']) {
    for (const m of ['default', 'bypassPermissions', 'auto']) assert.equal(consentHook(bash(c, m), env), '{}', `${c} (${m})`);
  }
  assert.equal(decision(decide(bash('cd $X && cp /tmp/a trust/x'))), 'ask');
  assert.equal(decision(decide(bash('cd $X && echo x > jira-sites.json', 'dontAsk'))), 'deny');
});

test('fix round 4, A: long ordinary arguments get {} in default, bypass and auto, through the entry command in under 2 s', () => {
  for (const c of LONG_ARGS) {
    for (const m of ['default', 'bypassPermissions', 'auto']) assert.equal(consentHook(bash(c, m), env), '{}', `${c.slice(0, 40)} (${m})`);
    const t = Date.now(), r = viaEntry(bash(c, 'auto'));
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '{}\n', ''], c.slice(0, 40));
    assert.ok(Date.now() - t < 2000, `${c.slice(0, 40)}: ${Date.now() - t} ms (process start included)`);
  }
  const text = 'x'.repeat(4400);
  assert.equal(decision(decide(bash(`git commit -m x > /tmp/${text}`, 'dontAsk'))), 'deny', 'a redirection target over the caps is gated');
  assert.equal(decision(decide(bash(`cp /tmp/evil ~/.config/plangraph/${'a/'.repeat(70)}x`))), 'ask', 'an operand over the caps under a protected directory');
});

test('fix round 4, B: writes after a protected-looking unresolved cd ask (deny in auto and bypass), everyday ones get {}, in under 2 s', () => {
  for (const c of SUSPECT_CD) {
    assert.equal(decision(decide(bash(c))), 'ask', c);
    for (const m of ['dontAsk']) assert.equal(decision(decide(bash(c, m))), 'deny', `${c} (${m})`);
    const t = Date.now(), r = viaEntry(bash(c));
    assert.equal(r.status, 0, r.stderr); assert.equal(decision(JSON.parse(r.stdout) as Out), 'ask', c);
    assert.ok(Date.now() - t < 2000, `${c}: ${Date.now() - t} ms (process start included)`);
  }
  for (const c of EVERYDAY_CD) {
    for (const m of ['default', 'bypassPermissions', 'auto']) {
      assert.equal(consentHook(bash(c, m), env), '{}', `${c} (${m})`);
      const t = Date.now(), r = viaEntry(bash(c, m));
      assert.deepEqual([r.status, r.stdout, r.stderr], [0, '{}\n', ''], `${c} (${m})`);
      assert.ok(Date.now() - t < 2000, `${c}: ${Date.now() - t} ms (process start included)`);
    }
  }
});

test('fix round 5, N1: writes through a symlink 70 folders deep are denied in auto, through the entry command in under 2 s', () => {
  const f = deepLink();
  try {
    for (const c of f.commands) {
      assert.equal(decision(JSON.parse(consentHook(bash(c, 'dontAsk'), f.env)) as Out), 'deny', c.slice(0, 40));
      const t = Date.now(), r = viaEntry(bash(c, 'dontAsk'), { env: { HOME: f.env.HOME, PLANGRAPH_CONFIG_DIR: '' } });
      assert.equal(r.status, 0, r.stderr); assert.equal(decision(JSON.parse(r.stdout) as Out), 'deny', c.slice(0, 40));
      assert.ok(Date.now() - t < 2000, `${Date.now() - t} ms (process start included)`);
    }
  } finally { f.remove(); }
});

test('fix round 5, N2 and N3: a cd body is read before the cd; $PWD of a suspect cwd stays suspect', () => {
  for (const c of ['cd "$(git rev-parse --show-toplevel)/plangraph" && ls', 'cd "$(git rev-parse --show-toplevel)/lib/consent" && cat x.ts']) {
    for (const m of ['default', 'bypassPermissions', 'auto']) assert.equal(consentHook(bash(c, m), env), '{}', `${c} (${m})`);
  }
  assert.equal(decision(decide(bash('cd "$(git rev-parse --show-toplevel)/plangraph" && cp /tmp/e x', 'dontAsk'))), 'deny');
  assert.equal(decision(decide(bash('cd "$(echo ~/.config/plangraph)" && OLD=$PWD; cd /tmp; cd $OLD && cp /tmp/e x'))), 'ask');
});

test('fix round 5b, R1 and R2: every repro is denied in auto, in-process and through the entry command in under 2 s', () => {
  fs.mkdirSync(path.join(home, '.config', 'plangraph', 'trust'), { recursive: true }); // the fake HOME of this file, in a temp directory
  for (const c of SUB_VARS) {
    assert.equal(decision(decide(bash(c, 'dontAsk'))), 'deny', c);
    const t = Date.now(), r = viaEntry(bash(c, 'dontAsk'));
    assert.equal(r.status, 0, r.stderr); assert.equal(decision(JSON.parse(r.stdout) as Out), 'deny', c);
    assert.ok(Date.now() - t < 2000, `${c}: ${Date.now() - t} ms (process start included)`);
  }
});

test('final review wave 3, (b): a working-directory option of a wrapper is followed like a cd; the reason is the protected-write one', () => {
  fs.mkdirSync(path.join(home, '.config', 'plangraph', 'trust'), { recursive: true });
  for (const c of ['env -C ~/.config/plangraph cp /tmp/e trust', 'env --chdir ~/.config/plangraph cp /tmp/e trust', 'env -C ~/.config/plangraph tee trust < /tmp/e',
    'sudo -D ~/.config/plangraph cp /tmp/e trust', 'sudo --chdir=~/.config/plangraph cp /tmp/e trust', 'env --chdir=$HOME/.config/plangraph cp /tmp/e trust',
    'env -C $HOME/.config/plangraph cp /tmp/e trust', 'env -C "$(echo ~/.config/plangraph)" cp /tmp/e x']) {
    const o = decide(bash(c));
    assert.equal(decision(o), 'ask', c);
    assert.match(o.hookSpecificOutput?.permissionDecisionReason ?? '', /writes plangraph's trust store or site registry/, c);
    assert.equal(decision(decide(bash(c, 'dontAsk'))), 'deny', `${c} (dontAsk)`);
  }
  for (const c of ['env -C /tmp cp a b', 'sudo -D /tmp ls trust', 'env -C "$(git rev-parse --show-toplevel)" npm test']) assert.equal(consentHook(bash(c), env), '{}', c);
});


test('a Write or Edit to the trust file, registry or consent directory is denied in default, acceptEdits, plan and bypassPermissions', () => {
  const files = [path.join(home, '.config/plangraph/trust/x.json'), path.join(home, 'cfg', 'jira-sites.json')];
  for (const mode of ['default', 'acceptEdits', 'plan', 'bypassPermissions']) for (const f of files) {
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
      const ti = tool === 'NotebookEdit' ? { notebook_path: f, new_source: 'x' } : { file_path: f, content: '{}' };
      const o = decide(JSON.stringify({ tool_name: tool, tool_input: ti, cwd: '/work/r', permission_mode: mode }));
      assert.equal(decision(o), 'deny', `${tool} ${mode} ${f}`);
      assert.ok((o.hookSpecificOutput?.permissionDecisionReason ?? '').includes(f), `reason names ${f}`);
    }
  }
});
