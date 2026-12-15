// One rule of the consent hook (src/commands/consent.ts): a plangraph command that needs the consent token (setup trust, setup connect, setup doctor --fix --alias) and that the hook
// cannot attach it to is DENIED, with the exact form that works; it is never asked about, because a dialog could not make it run (the command refuses without a token
// inside Claude Code and its message says "approve the dialog": a loop). Everything is checked with the real hook script (src/entry.js maintain consent-hook, the JSON
// Claude Code sends on stdin) and with real bash and zsh running the command the hook rewrites. Findings of the 2.7.4 test: the beta query, written in the ways a
// person or an agent writes it (tester: single-quoted "not valid", escaped "no dialog at all"), and the same hole for setup trust and setup doctor --fix --alias.
import './helpers/account-home.ts';
import { wrappedGate } from '../lib/consent/classify.ts';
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
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'unattach-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const Q = 'project = PRJ AND cf[10099] = "TEAM - Beta Unit"';
type Out = { hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason?: string; updatedInput?: { command?: string } } };

// S1 (2.9.0 review): a gated command the exact-form matcher did not accept but that holds the plangraph launcher, setup and trust|connect|doctor --fix --alias as lexed words
// (a chain, pipe, cd, env prefix) is denied with the plain form; text the lexer sees no such words in (a variable, bash -c "...", a quoted string) is still no opinion.
function quietOrWrapped(o: Out['hookSpecificOutput'] | undefined, cmd: string, label = cmd): void {
  if (wrappedGate(cmd) === null) { assert.equal(o, undefined, label); return; }
  assert.equal(o?.permissionDecision, 'deny', label); assert.match(o?.permissionDecisionReason ?? '', /wrapped in something else/, label);
}

function world(extraEnv: Record<string, string> = {}, sub = '') {
  const home = tmp(), repo = tmp(), bin = path.join(home, 'bin');
  fs.mkdirSync(bin); fs.mkdirSync(path.join(home, '.config/plangraph'), { recursive: true });
  fs.writeFileSync(path.join(bin, 'plangraph'), `#!/bin/sh\nexec node --import ${ACCOUNT_HOME} ${ENTRY} "$@"\n`, { mode: 0o755 });
  const env: Record<string, string> = { PATH: `${bin}:${process.env.PATH}`, HOME: home, CLAUDECODE: '1', CLAUDE_PLUGIN_DATA: path.join(home, 'data'), LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extraEnv };
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  assert.equal(spawnSync('plangraph', ['setup', 'init'], { cwd: repo, env, encoding: 'utf8' }).status, 0);
  fs.writeFileSync(path.join(repo, 'q.jql'), `${Q}\n`);
  const cwd = sub ? path.join(repo, sub) : repo;
  if (sub) { fs.mkdirSync(cwd, { recursive: true }); fs.writeFileSync(path.join(cwd, 'q.jql'), `${Q}\n`); }
  const hook = (command: string, mode = 'default'): Out['hookSpecificOutput'] => {
    const r = spawnSync(process.execPath, ['--import', ACCOUNT_HOME, ENTRY, 'maintain', 'consent-hook'], { cwd, env, encoding: 'utf8', input: JSON.stringify({ session_id: 's1', transcript_path: '/x/t.jsonl', cwd, permission_mode: mode, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, description: 'd' }, tool_use_id: 'toolu_1' }) });
    assert.equal(r.status, 0, r.stderr);
    return (JSON.parse(r.stdout) as Out).hookSpecificOutput;
  };
  const shell = (sh: string, command: string, at = cwd, over: Record<string, string> = {}) => spawnSync(sh, ['-c', command], { cwd: at, env: { ...env, ...over }, encoding: 'utf8' });
  const tokens = (): string[] => { const d = path.join(home, '.config/plangraph/consent'); return fs.existsSync(d) ? fs.readdirSync(d) : []; };
  return { repo, cwd, home, env, hook, shell, tokens };
}

const C = (alias: string): string => `plangraph setup connect jira --host acmework.example --alias ${alias}`;
type Form = { name: string; cmd: (alias: string, repo: string) => string; works: boolean; query?: boolean; silent?: boolean };
// Every way the beta command is written. `works`: the hook asks and attaches a token. `silent`: not one plain invocation (exact-form matcher), so the hook
// answers {} and the CLI refuses it without a token. Otherwise it is a plain invocation the hook cannot attach a token to: it denies and names --jql-file.
const FORMS: Form[] = [
  { name: 'single-quoted', cmd: (a) => `${C(a)} --jql '${Q}'`, works: true, query: true },
  { name: 'single-quoted, trailing --verbose', cmd: (a) => `${C(a)} --jql '${Q}' --verbose`, works: true, query: true },
  { name: 'single-quoted, trailing 2>&1', cmd: (a) => `${C(a)} --jql '${Q}' 2>&1`, works: true, query: true },
  { name: 'single-quoted, --jql first', cmd: (a) => `plangraph setup connect jira --jql '${Q}' --host acmework.example --alias ${a}`, works: true, query: true },
  { name: '--jql-file', cmd: (a) => `${C(a)} --jql-file q.jql`, works: true, query: true },
  { name: 'double-quoted with \\" escapes', cmd: (a) => `${C(a)} --jql "project = PRJ AND cf[10099] = \\"TEAM - Beta Unit\\""`, works: false },
  { name: "$'...'", cmd: (a) => `${C(a)} --jql $'${Q}'`, works: false },
  { name: "--jql='...'", cmd: (a) => `${C(a)} --jql='${Q}'`, works: false },
  { name: '--jql="...\\"..."', cmd: (a) => `${C(a)} --jql="project = PRJ AND cf[10099] = \\"TEAM - Beta Unit\\""`, works: false },
  { name: '--jql-file=FILE', cmd: (a) => `${C(a)} --jql-file=q.jql`, works: false },
  { name: 'variable', cmd: (a) => `Q='${Q}'; ${C(a)} --jql "$Q"`, works: false, silent: true },
  { name: 'heredoc writes the file, then connect', cmd: (a) => `cat > q.jql <<'EOF'\n${Q}\nEOF\n${C(a)} --jql-file q.jql`, works: false, silent: true },
  { name: 'printf > file && connect', cmd: (a) => `printf '%s\\n' '${Q}' > q.jql && ${C(a)} --jql-file q.jql`, works: false, silent: true },
  { name: 'cd DIR && single-quoted', cmd: (a, r) => `cd ${r} && ${C(a)} --jql '${Q}'`, works: false, silent: true },
  { name: 'cd DIR && --jql-file', cmd: (a, r) => `cd ${r} && ${C(a)} --jql-file q.jql`, works: false, silent: true },
  { name: 'pipe to tail', cmd: (a) => `${C(a)} --jql '${Q}' | tail -3`, works: false, silent: true },
  { name: 'comment tail', cmd: (a) => `${C(a)} --jql '${Q}' # note`, works: false },
  { name: 'bash -c', cmd: (a) => `bash -c "${C(a)} --jql '${Q}'"`, works: false, silent: true },
  { name: 'env prefix', cmd: (a) => `FOO=1 ${C(a)} --jql '${Q}'`, works: false, silent: true },
  { name: 'env wrapper', cmd: (a) => `/usr/bin/env ${C(a)} --jql '${Q}'`, works: false, silent: true },
  { name: 'line continuation', cmd: (a) => `plangraph setup connect jira \\\n --host acmework.example --alias ${a} \\\n --jql '${Q}'`, works: false },
];

for (const sh of SHELLS) {
  test(`${sh}: every way of writing the beta connect ends in exactly one of: it runs, or a denial that names --jql-file (never a dialog that cannot succeed)`, { skip: NO_SHIMS }, () => {
    const w = world(), seen: string[] = [];
    FORMS.forEach((f, i) => {
      const alias = `n${i}`, cmd = f.cmd(alias, w.repo), o = w.hook(cmd);
      if (f.works) {
        assert.equal(o?.permissionDecision, 'ask', f.name);
        const rewritten = o?.updatedInput?.command ?? '';
        assert.match(rewritten, / --consent [0-9a-f]{32}$/, `${f.name}: the token is attached`);
        const run = w.shell(sh, rewritten);
        assert.equal(run.status, 0, `${f.name}: ${run.stdout}${run.stderr}`);
        if (f.query) assert.equal((JSON.parse(fs.readFileSync(path.join(w.home, '.config/plangraph/jira-sites.json'), 'utf8')) as { aliases: Record<string, { jql: string }> }).aliases[alias]?.jql, Q, `${f.name}: the query reached the registry byte for byte`);
        seen.push(`${f.name}: works`);
      } else if (f.silent) {
        quietOrWrapped(o, f.cmd(alias, w.repo), `${f.name}: no opinion or wrapped deny`);
        seen.push(`${f.name}: silent`);
      } else {
        assert.equal(o?.permissionDecision, 'deny', f.name); assert.equal(o?.updatedInput, undefined, `${f.name}: no token on a denial`);
        assert.match(o?.permissionDecisionReason ?? '', /^Denied, not asked: /, f.name);
        assert.match(o?.permissionDecisionReason ?? '', /--jql-file FILE/, `${f.name}: names the file form`);
        assert.match(o?.permissionDecisionReason ?? '', /ONE plain command/, f.name);
        seen.push(`${f.name}: denied`);
      }
    });
    assert.equal(seen.length, FORMS.length);
    assert.deepEqual(w.tokens(), [], 'every token was spent and a denial minted none');
  });
}

test('the class: setup trust and setup doctor --fix --alias get the same rule (a token for the plain command, a denial with the exact form for the rest)', { skip: NO_SHIMS }, () => {
  for (const sh of SHELLS) {
    const w = world();
    // attachable: they run once
    const t = w.hook('plangraph setup trust jira:acmework.example');
    assert.equal(t?.permissionDecision, 'ask'); assert.equal(w.shell(sh, t?.updatedInput?.command ?? '').status, 0, sh);
    const c = w.hook(`${C('beta')} --jql-file q.jql`);
    assert.equal(w.shell(sh, c?.updatedInput?.command ?? '').status, 0, sh); // defines and approves the alias
    const a = w.hook('plangraph setup doctor --fix --alias beta');
    assert.equal(a?.permissionDecision, 'ask'); assert.equal(w.shell(sh, a?.updatedInput?.command ?? '').status, 0, `${sh}: alias approval`);
    // not attachable: denied, with the form that works
    for (const [cmd, form] of [
      ['plangraph setup trust', 'plangraph setup trust SYS:TARGET ('],
      ['plangraph setup doctor --fix --alias beta --alias evil', 'plangraph setup doctor --fix --alias beta ('],
      ['plangraph setup trust jira:a.example jira:b.example', 'plangraph setup trust jira:a.example ('],
      ['plangraph setup doctor --fix --alias', 'plangraph setup doctor --fix --alias NAME ('],
      ['plangraph setup connect github --repo=o/r', 'plangraph setup connect jira --host HOST'],
    ] as const) {
      const o = w.hook(cmd);
      assert.equal(o?.permissionDecision, 'deny', cmd); assert.equal(o?.updatedInput, undefined, cmd);
      assert.match(o?.permissionDecisionReason ?? '', /^Denied, not asked: /, cmd);
      assert.ok((o?.permissionDecisionReason ?? '').includes(form), `${cmd}: ${o?.permissionDecisionReason}`);
    }
    // any other spelling is not one plain invocation: no opinion (the CLI refuses it without a token)
    for (const cmd of ['cd /tmp && plangraph setup trust jira:acmework.example', 'plangraph setup trust jira:acmework.example 2>&1 | tail -2', 'plangraph setup trust jira:acmework.example || true',
      'plangraph setup trust "$SITE"', 'bash -c "plangraph setup trust jira:acmework.example"', 'cd /tmp && plangraph setup doctor --fix --alias beta', 'plangraph setup doctor --fix --alias "$A"',
      'plangraph setup connect github --repo o/r | cat', 'plangraph setup connect confluence --host a.example --space 12 && true']) quietOrWrapped(w.hook(cmd), cmd);
    // the denial of a plain command is also the answer in a mode that cannot ask (switching mode alone would not help)
    assert.match(w.hook('plangraph setup trust', 'dontAsk')?.permissionDecisionReason ?? '', /^Denied, not asked: /);
    assert.deepEqual(w.tokens(), [], sh);
  }
});

test('no weaker, no louder: a write into the trust files stays asked, every other spelling of a gated command and ordinary commands stay {}', { skip: NO_SHIMS }, () => {
  const w = world();
  assert.equal(w.hook(`cp /tmp/e ${w.home}/.config/plangraph/trust/trusted-sites.json`)?.permissionDecision, 'ask');
  fs.writeFileSync(path.join(w.repo, 'run.sh'), 'plangraph setup trust jira:x.example\n');
  // exact-form matcher: a trust variable, a script run, text that only mentions the command and inline code give no opinion (the CLI still refuses without a token)
  for (const c of ['PLANGRAPH_ALLOWED_SITES=jira:evil.example plangraph ingest fetch', 'bash run.sh', 'echo setup trust jira:x.example', 'make setup connect jira',
    `python3 -c "import os; os.system('plangraph setup trust jira:x.example')"`]) assert.equal(w.hook(c), undefined, c);
  // everyday commands
  for (const c of ['ls', 'git status', 'plangraph status', 'plangraph setup init', 'plangraph explain setup trust']) assert.equal(JSON.stringify(w.hook(c) ?? {}), '{}', c);
  assert.deepEqual(w.tokens(), []);
});

test('a token that outlives its 30 seconds, is replayed, or is spent by a command that then refuses says exactly what happened', { skip: NO_SHIMS }, () => {
  for (const sh of SHELLS) {
    const w = world(), cmd = `${C('late')} --jql '${Q}'`;
    // expired: the dialog was answered after 30 seconds
    const rewritten = w.hook(cmd)?.updatedInput?.command ?? '';
    const file = path.join(w.home, '.config/plangraph/consent', /--consent ([0-9a-f]{32})$/.exec(rewritten)?.[1] as string);
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { created: number }; j.created -= 200_000; fs.writeFileSync(file, JSON.stringify(j));
    const late = w.shell(sh, rewritten);
    assert.equal(late.status, 2, sh); assert.match(late.stderr, /consent token is not valid: it is \d+ seconds old and a token lives 30 \(the dialog was answered too late/, sh);
    assert.match(late.stderr, /nothing was written/);
    assert.equal(fs.existsSync(path.join(w.home, '.config/plangraph/jira-sites.json')), false, 'an expired token wrote nothing');
    // a fresh dialog works, once; the replay says it was used
    const again = w.hook(cmd)?.updatedInput?.command ?? '';
    assert.equal(w.shell(sh, again).status, 0, sh);
    const replay = w.shell(sh, again);
    assert.equal(replay.status, 2); assert.match(replay.stderr, /consent token is not valid: it is unknown or was already used/);
  }
});

test('a command that refuses for a reason that needs no consent does not spend the token: an alias that is not defined, then the same command after it is', { skip: NO_SHIMS }, () => {
  const w = world(), cmd = 'plangraph setup doctor --fix --alias ghost';
  const rewritten = w.hook(cmd)?.updatedInput?.command ?? '';
  assert.equal(w.tokens().length, 1);
  for (let i = 0; i < 2; i++) { // the same refusal both times: the token was not used up by the first
    const r = w.shell('bash', rewritten);
    assert.equal(r.status, 2); assert.match(r.stderr, /alias ghost is not defined/); assert.doesNotMatch(r.stderr, /consent token is not valid/);
    assert.equal(w.tokens().length, 1, 'the token is still there');
  }
});

test('a command the model re-sent with the token it saw (a retry, a copy of the dialog text) gets that stale token replaced, not a refusal', { skip: NO_SHIMS }, () => {
  for (const sh of SHELLS) {
    const w = world(), cmd = `${C('retry')} --jql '${Q}'`;
    const first = w.hook(cmd)?.updatedInput?.command ?? '';
    assert.equal(w.shell(sh, first).status, 0, sh); // the first try used its token
    const o = w.hook(first); // the model sends the text it saw, token included
    assert.equal(o?.permissionDecision, 'ask', sh);
    const second = o?.updatedInput?.command ?? '';
    assert.match(second, / --consent [0-9a-f]{32}$/); assert.notEqual(second, first, 'a new token, not the old one');
    assert.equal(second.match(/--consent/g)?.length, 1, 'one token, not two');
    assert.equal(w.shell(sh, second).status, 0, `${sh}: the retry runs`);
    // a stale token on a chain gets no opinion; a malformed one is not cut off and the plain command is still denied
    quietOrWrapped(w.hook(`cd /tmp && ${first}`), `cd /tmp && ${first}`, 'a chain is no plain command: denied with the plain form');
    assert.equal(w.hook(`${cmd} --consent abc`)?.permissionDecision, 'deny');
    assert.deepEqual(w.tokens(), [], sh);
  }
});

test('where the token cannot be found, the message says where it looked and why: a different config directory, or another folder (both named)', { skip: NO_SHIMS }, () => {
  const w = world(), cmd = `${C('elsewhere')} --jql '${Q}'`;
  const rewritten = w.hook(cmd)?.updatedInput?.command ?? '';
  // outside Claude Code (no marker) with another config directory: the directory that was looked in is named, and that it does not exist
  const noMarker = spawnSync('bash', ['-c', rewritten], { cwd: w.repo, env: { ...w.env, CLAUDECODE: '', PLANGRAPH_CONFIG_DIR: path.join(w.home, 'other-config') }, encoding: 'utf8' });
  assert.equal(noMarker.status, 2); assert.match(noMarker.stderr, /consent token is not valid: the token directory .*other-config.consent does not exist: the consent hook has not minted a token there/);
  // inside Claude Code the moved directory is refused first, by name
  const moved = w.shell('bash', rewritten, w.repo, { XDG_CONFIG_HOME: path.join(w.home, 'xdg') });
  assert.equal(moved.status, 2); assert.match(moved.stderr, /inside Claude Code plangraph reads and writes its trust files only in .*\.config.plangraph/);
  // another folder: both are named
  const other = tmp(); execFileSync('git', ['init', '-q'], { cwd: other, env: w.env }); spawnSync('plangraph', ['setup', 'init'], { cwd: other, env: w.env });
  const wrong = w.hook(cmd)?.updatedInput?.command ?? '';
  const r = w.shell('bash', wrong, other);
  assert.equal(r.status, 2); assert.match(r.stderr, new RegExp(`it was approved for the folder ${w.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} but this command runs in `)); // the folder of the command itself prints as `.` (the shell shows paths under the current folder relative)
});

test('from a folder inside the repository the same token works (the hook and the command both see that folder)', { skip: NO_SHIMS }, () => {
  for (const sh of SHELLS) {
    const w = world({}, 'packages/app');
    const o = w.hook(`${C('sub')} --jql-file q.jql`);
    assert.equal(o?.permissionDecision, 'ask');
    assert.equal(w.shell(sh, o?.updatedInput?.command ?? '').status, 0, sh);
  }
});

// The denial names the form that stopped the token, not only the shape rule (2.7.8; found in the final retest: a trailing `| head` was denied with a generic list).
test('a doctor --fix --alias denial names the form that stopped the token', { skip: NO_SHIMS }, () => {
  const w = world();
  const cases: [string, RegExp][] = [
    ["plangraph setup doctor --fix --alias acme # note", /it has a # comment/],
    ['plangraph setup doctor --fix --alias acme --consent abc', /cannot add its one-time approval token/],
  ];
  // pipe, semicolon, chain and variable are no plain command: no opinion
  for (const c of ['plangraph setup doctor --fix --alias acme | head -4', 'plangraph setup doctor --fix --alias acme; echo x', 'cd /tmp && plangraph setup doctor --fix --alias acme', 'plangraph setup doctor --fix --alias "$A"']) quietOrWrapped(w.hook(c), c);
  for (const [cmd, re] of cases) {
    const o = w.hook(cmd);
    assert.equal(o?.permissionDecision, 'deny', cmd);
    assert.match(o?.permissionDecisionReason ?? '', re, cmd);
  }
});

// Exact-form matcher: an interpreter's here-document gives no opinion, whatever its text holds (prose, or a process call that runs a gated command).
test('a python here-document gives no opinion, whether it holds prose about setup trust or a process call', { skip: NO_SHIMS }, () => {
  const w = world();
  const prose = "python3 -I - <<'E'\nnote = 'the denial of a setup trust, setup connect or setup doctor --fix --alias command now names the form'\nE";
  assert.equal(w.hook(prose), undefined, 'prose only: no opinion');
  const bodies = [
    "import subprocess\nsubprocess.run(['plangraph','setup','trust','jira:evil.example'])",
    "import os\nos.system('plangraph setup trust jira:evil.example')",
    "const { execSync } = require('child_process'); execSync('plangraph setup trust jira:evil.example')",
  ];
  for (const body of bodies) assert.equal(w.hook(`python3 -I - <<'E'\n${body}\nE`), undefined, body);
});
