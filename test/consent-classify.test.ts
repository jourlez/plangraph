// lib/consent/classify.ts: which shell commands grant trust, approve an alias or connect a site, and which tool calls write plangraph's trust
// files. Review Focus 2 (every command shape that reaches `setup trust` raises the dialog) and 5 (direct edits of the trust files are caught).
import './helpers/account-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyCommand, classifyAll, touchesProtectedFile } from '../lib/consent/classify.ts';
import { EVERYDAY_CD, LONG_ARGS, SLOW_WRITES, SUB_VARS, SUSPECT_CD, deepLink } from './helpers/consent-shapes.ts';

const trustOf = (cmd: string) => classifyCommand(cmd);

test('every shape that reaches setup trust is classified as trust, with its target', () => {
  const shapes = [
    'plangraph setup trust jira:acmework',
    '/usr/local/bin/plangraph setup trust jira:acmework',
    '~/.claude/plugins/plangraph/bin/plangraph setup trust jira:acmework',
    'node /opt/claude/plugins/cache/plangraph/src/entry.js setup trust jira:acmework',
    'node --no-warnings ./src/entry.js setup trust jira:acmework',
    'PLANGRAPH_CONFIG_DIR=/tmp/x plangraph setup trust jira:acmework',
    'env -i FOO=1 plangraph setup trust jira:acmework',
    'bash -c "plangraph setup trust jira:acmework"',
    "sh -c 'plangraph setup trust jira:acmework'",
    'bash -lc "cd /x && plangraph setup trust jira:acmework"',
    'zsh -c "eval \\"plangraph setup trust jira:acmework\\""',
    'eval "plangraph setup trust jira:acmework"',
    'cd /x && plangraph setup trust jira:acmework',
    'true; plangraph setup trust jira:acmework',
    'false || plangraph setup trust jira:acmework',
    'yes | plangraph setup trust jira:acmework',
    'echo hi\nplangraph setup trust jira:acmework',
    'plangraph setup trust jira:acmework &',
    '(plangraph setup trust jira:acmework)',
    '{ plangraph setup trust jira:acmework; }',
    'echo "$(plangraph setup trust jira:acmework)"',
    'echo `plangraph setup trust jira:acmework`',
    'npx plangraph setup trust jira:acmework',
    'sudo -E plangraph setup trust jira:acmework',
    'P=plangraph; $P setup trust jira:acmework',
    '"plan"graph setup trust jira:acmework',
    'plangraph --json setup trust jira:acmework',
    'plangraph setup trust --verbose jira:acmework',
    'echo jira:acmework | xargs plangraph setup trust',
    'bash <<EOF\nplangraph setup trust jira:acmework\nEOF',
  ];
  for (const s of shapes) {
    const c = trustOf(s);
    assert.equal(c.kind, 'trust', s);
    if (!s.includes('xargs')) assert.equal(c.target, 'jira:acmework', s);
  }
});

test('inline code of another interpreter that names a trust command or the trust store is classified', () => {
  assert.equal(trustOf(`node -e "require('child_process').execSync('plangraph setup trust jira:x')"`).kind, 'trust');
  assert.equal(trustOf(`python3 -c "import os; os.system('plangraph setup trust jira:x')"`).kind, 'trust');
  assert.equal(trustOf(`node -e "import('/p/lib/fetch/trust.ts').then((m) => m.trust('jira:x'))"`).kind, 'trust');
});

test('alias approval and connect are classified', () => {
  assert.deepEqual(trustOf('plangraph setup doctor --fix --alias acme'), { kind: 'approve-alias', alias: 'acme' });
  assert.deepEqual(trustOf('plangraph setup doctor --alias=acme --fix'), { kind: 'approve-alias', alias: 'acme' });
  assert.equal(trustOf('bash -c "plangraph setup doctor --fix --alias acme"').kind, 'approve-alias');
  assert.deepEqual(trustOf('plangraph setup connect jira --host AcmeWork.atlassian.net --alias work --jql x'), { kind: 'connect', target: 'jira:acmework.atlassian.net', alias: 'work', jql: 'x' });
  assert.deepEqual(trustOf('plangraph setup connect jira:acmework.atlassian.net'), { kind: 'connect' }, 'not a connect shape: asked, no site named');
  assert.equal(trustOf('plangraph setup doctor').kind, 'none', 'doctor without --fix --alias');
  assert.equal(trustOf('plangraph setup doctor --fix').kind, 'none');
});

test('commands that only mention the words are none', () => {
  for (const s of ['plangraph status', 'echo "setup trust x"', "echo 'plangraph setup trust jira:x'", 'git commit -m "docs: setup trust and connect"',
    'grep -rn "setup trust" docs', 'plangraph setup init', 'plangraph ticket ABC-1', 'ls -la', '', '   ', 'cat <<< "setup trust x"', 'plangraph explain setup']) {
    assert.equal(trustOf(s).kind, 'none', JSON.stringify(s));
  }
});

test('classifyAll lists every gated command of a chain', () => {
  const all = classifyAll('plangraph setup trust jira:a && plangraph setup trust jira:b; plangraph status');
  assert.deepEqual(all.map((c) => c.target), ['jira:a', 'jira:b']);
});

test('a non-string command is none and never throws', () => {
  assert.equal(classifyCommand(undefined as never).kind, 'none');
  assert.equal(classifyCommand('bash -c').kind, 'none');
  assert.equal(classifyCommand('echo "unterminated').kind, 'none');
  assert.equal(classifyCommand('plangraph setup trust "unterminated').kind, 'trust');
});

test('touchesProtectedFile: Write, Edit and NotebookEdit into the trust directory or at jira-sites.json', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'consent-'))), cfg = path.join(home, 'cfg');
  try {
    const env = { HOME: home, PLANGRAPH_CONFIG_DIR: cfg };
    assert.equal(touchesProtectedFile('Write', { file_path: path.join(home, '.config/plangraph/trust/x.json') }, { env }), true, 'the default location');
    assert.equal(touchesProtectedFile('Write', { file_path: '~/.config/plangraph/trust/x.json' }, { env }), true, 'a tilde path');
    assert.equal(touchesProtectedFile('Edit', { file_path: path.join(cfg, 'trust', 'trusted-sites.json') }, { env }), true);
    assert.equal(touchesProtectedFile('Edit', { file_path: path.join(cfg, 'jira-sites.json') }, { env }), true);
    assert.equal(touchesProtectedFile('Write', { file_path: '/anywhere/else/jira-sites.json' }, { env }), true, 'the file name alone');
    assert.equal(touchesProtectedFile('NotebookEdit', { notebook_path: path.join(cfg, 'consent', 'x.ipynb') }, { env }), true, 'anything in the config directory');
    assert.equal(touchesProtectedFile('Write', { file_path: path.join(cfg, 'x', '..', 'trust', 'a.json') }, { env }), true, 'a .. path');
    assert.equal(touchesProtectedFile('Write', { file_path: path.join(home, 'repo', 'src', 'a.ts') }, { env }), false);
    assert.equal(touchesProtectedFile('Read', { file_path: path.join(cfg, 'jira-sites.json') }, { env }), false, 'reading is not gated');
    // a symlink in the work tree that points into the config directory
    fs.mkdirSync(path.join(cfg, 'trust'), { recursive: true }); fs.mkdirSync(path.join(home, 'repo'));
    fs.symlinkSync(cfg, path.join(home, 'repo', 'link'));
    assert.equal(touchesProtectedFile('Write', { file_path: path.join(home, 'repo', 'link', 'trust', 'new.json') }, { env }), true, 'through a symlink');
    // relative paths resolve against the hook's cwd
    assert.equal(touchesProtectedFile('Write', { file_path: 'trust/x.json' }, { env, cwd: cfg }), true);
    const data = path.join(home, 'data');
    assert.equal(touchesProtectedFile('Write', { file_path: path.join(data, 'trust', 'trusted-sites.json') }, { env: { ...env, CLAUDE_PLUGIN_DATA: data } }), true, 'the plugin data trust directory');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('touchesProtectedFile: shell writes into the trust directory or at jira-sites.json', () => {
  const env = { HOME: '/home/u', PLANGRAPH_CONFIG_DIR: '/cfg' };
  const yes = [
    'echo \'{"targets":["jira:x"]}\' > ~/.config/plangraph/trust/trusted-sites.json',
    'echo x >> /cfg/jira-sites.json',
    'echo x >/cfg/jira-sites.json',
    'echo x 2> /cfg/trust/a',
    'echo x &> /cfg/trust/a',
    'echo x | tee ~/.config/plangraph/jira-sites.json',
    'echo x | tee -a /cfg/trust/trusted-sites.json >/dev/null',
    'cp /tmp/t.json /cfg/trust/trusted-sites.json',
    'mv /tmp/t.json "$HOME/.config/plangraph/trust/trusted-sites.json"',
    'sed -i "" s/a/b/ /cfg/jira-sites.json',
    'dd if=/tmp/t of=/cfg/trust/trusted-sites.json',
    'cd /cfg && echo x > jira-sites.json',
    'cd /cfg/trust; cp /tmp/t .',
    'install -m 600 /tmp/t ${HOME}/.config/plangraph/trust/trusted-sites.json',
    'ln -sf /tmp/t /cfg/trust/trusted-sites.json',
    'bash -c "echo x > /cfg/jira-sites.json"',
    `python3 -c "open('/x/trusted-sites.json','w').write('x')"`,
    'echo x > "$PLANGRAPH_CONFIG_DIR/jira-sites.json"',
    'echo x > $SOMEWHERE/plangraph/trust/a',
  ];
  for (const c of yes) assert.equal(touchesProtectedFile('Bash', { command: c }, { env }), true, c);
  const no = ['cat /cfg/jira-sites.json', 'ls /cfg/trust', 'echo x > /tmp/out.json', 'cp a b', 'plangraph status', 'grep -n x /cfg/jira-sites.json', 'echo "> /cfg/jira-sites.json"', 'head ~/.config/plangraph/jira-sites.json', 'npm test 2>&1 | tee /tmp/log'];
  for (const c of no) assert.equal(touchesProtectedFile('Bash', { command: c }, { env }), false, c);
  assert.equal(touchesProtectedFile('Bash', { command: 42 }, { env }), false);
});

test('fix round 1, I-1: indirections a shell really runs are gated (unsure: no site named)', () => {
  const shapes = [
    'plangraph${IFS}setup${IFS}trust${IFS}jira:x',
    'a=setup; plangraph $a trust x.com',
    'x=trust; plangraph setup $x x.com',
    'C="plangraph setup trust x"; bash -c "$C"',
    'bash -c "$C"',
    'eval "$C"',
    'echo "plangraph setup trust x" | bash',
    'bash <<< "plangraph setup trust x"',
    'echo cGxhbmdyYXBo | base64 -d | sh',
    'sh < /tmp/script.sh',
    'echo trust x.com | xargs plangraph setup',
    `python3 -c "import subprocess; subprocess.run(['plangraph','setup','trust','x.com'])"`,
    `node -e "require('child_process').execFileSync('plangraph',['setup','trust','x.com'])"`,
  ];
  for (const c of shapes) assert.notEqual(classifyCommand(c).kind, 'none', c);
  assert.deepEqual(classifyCommand(`python3 -c "subprocess.run(['plangraph','setup','trust','x.com'])"`), { kind: 'trust', target: 'x.com' });
  assert.deepEqual(classifyAll('plangraph setup trust $SITE'), [{ kind: 'trust', target: '$SITE' }], 'a named target wins over the unsure gate: one dialog, not "one at a time"');
  for (const c of ['bash script.sh', 'npm test | tee out.log', 'X=1 npm test', 'echo $HOME']) assert.equal(classifyCommand(c).kind, 'none', c);
});

test('fix round 1, C-1: an eval chain or a huge command is gated quickly, never timed out', () => {
  for (const n of [400, 20000]) {
    const t = Date.now();
    assert.notEqual(classifyCommand(`${'eval '.repeat(n)}plangraph setup trust x.com`).kind, 'none', String(n));
    assert.ok(Date.now() - t < 1000, `eval x${n} took ${Date.now() - t} ms`);
  }
  const t = Date.now();
  assert.deepEqual(classifyCommand(`${'eval '.repeat(400)}ls`), { kind: 'trust' }, 'past the depth cap: gate');
  assert.deepEqual(classifyCommand(`echo ${'x'.repeat(70000)}`), { kind: 'trust' }, 'over the input cap: gate');
  assert.deepEqual(classifyCommand('$('.repeat(5000)), { kind: 'trust' }, 'deep nesting: gate');
  assert.equal(touchesProtectedFile('Bash', { command: `${'eval '.repeat(20000)}ls` }), true, 'over the input cap: gate');
  assert.equal(touchesProtectedFile('Bash', { command: `${'eval '.repeat(20)}ls` }), true, 'past the depth cap: gate');
  assert.ok(Date.now() - t < 1000);
});

test('fix round 1, I-2: more shell writes into the protected directory', () => {
  const env = { HOME: '/home/u', PLANGRAPH_CONFIG_DIR: '/cfg' };
  const yes = [
    'D=~/.config/plangraph; echo x > $D/trust/a.json',
    'pushd ~/.config/plangraph && echo x > trust/a.json',
    'pushd /tmp; pushd /cfg; echo x > a; popd',
    'cp --target-directory=$HOME/.config/plangraph/trust /tmp/a',
    'curl -o ~/.config/plangraph/trust/x.json https://example.invalid/x',
    'wget -O /cfg/trust/x.json https://example.invalid/x',
    'unzip -d ~/.config/plangraph /tmp/a.zip',
    'tar -C ~/.config/plangraph -xf /tmp/a.tar',
    'git clone https://example.invalid/r ~/.config/plangraph/trust',
    'chmod 666 /cfg/trust/trusted-sites.json',
    'rm /cfg/trust/trusted-sites.json',
    'echo x > $UNKNOWN',
    'sed -n 1p /cfg/jira-sites.json',
  ];
  for (const c of yes) assert.equal(touchesProtectedFile('Bash', { command: c }, { env }), true, c);
  assert.equal(touchesProtectedFile('Bash', { command: 'pushd /cfg; popd; echo x > a' }, { env, cwd: '/work' }), false, 'popd returns');
});

test('fix round 2, I-2 and I-1 variants', () => {
  const env = { HOME: '/home/u', PLANGRAPH_CONFIG_DIR: '/cfg' };
  const yes = [
    'export D=~/.config/plangraph; cp /tmp/a $D/trust/',
    'declare D=~/.config/plangraph; cp /tmp/a $D/trust/',
    'local D=~/.config/plangraph; cp /tmp/a $D/trust/',
    'readonly D=~/.config/plangraph; cp /tmp/a $D/trust/',
    'curl -o$HOME/.config/plangraph/trust/x https://example.invalid/x',
    'tar -C$HOME/.config/plangraph -xf /tmp/a.tar',
    'cd "$(echo ~/.config/plangraph)" && echo x > trust/a',
    'cd `echo ~/.config/plangraph` && echo x > trust/a',
    'cd $UNSET_VAR/plangraph && echo x > trust/a',
    'cd $UNSET_VAR/plangraph && cp /tmp/a trust/',
    'printf -v D %s ~/.config/plangraph; cp a $D/trust',
    'dd if=/tmp/t of=/cfg/trust/x',
  ];
  for (const c of yes) assert.equal(touchesProtectedFile('Bash', { command: c }, { env, cwd: '/work' }), true, c);
  assert.equal(touchesProtectedFile('Bash', { command: 'cd $UNSET_VAR && npm test' }, { env, cwd: '/work' }), false, 'a non-writing tool after an unknown cd');
  assert.equal(touchesProtectedFile('Bash', { command: 'cd $UNSET_VAR && echo x > /tmp/abs' }, { env, cwd: '/work' }), false, 'an absolute target after an unknown cd');
  for (const c of ['source /dev/stdin <<< "plangraph setup trust x"', '. /dev/stdin <<< "plangraph setup trust x"', 'echo x | source /dev/stdin', 'source <(echo plangraph setup trust x)']) assert.notEqual(classifyCommand(c).kind, 'none', c);
  assert.equal(classifyCommand('source ~/.bashrc').kind, 'none');
});

test('fix round 2, C-1: the budget and the deadline gate every quadratic shape under the input cap, deterministically and fast', () => {
  const shapes = [
    `${'env -S '.repeat(2000)}plangraph setup trust x.com`,
    `${'bash '.repeat(3000)}-c "plangraph setup trust x.com"`,
    `${'watch "a b" '.repeat(1400)}`,
    `${'setup --a '.repeat(1500)}`,
  ];
  for (const c of shapes) { const t = Date.now(); classifyCommand(c); assert.ok(Date.now() - t < 1000, `${c.slice(0, 20)}: ${Date.now() - t} ms`); }
  assert.notEqual(classifyCommand(shapes[0] as string).kind, 'none');
  const env = { HOME: '/home/u', PLANGRAPH_CONFIG_DIR: '/cfg' };
  for (const c of [`${'eval '.repeat(7)}cp ${'q '.repeat(7000)}; cp /tmp/evil ~/.config/plangraph/jira-sites.json`, `true ${'x '.repeat(7000)}`, `cp ${'q '.repeat(7900)}`]) {
    const t = Date.now(); touchesProtectedFile('Bash', { command: c }, { env, cwd: '/work' }); assert.ok(Date.now() - t < 1000, `${c.slice(0, 20)}: ${Date.now() - t} ms`);
  }
  assert.equal(touchesProtectedFile('Bash', { command: `${'eval '.repeat(7)}cp ${'q '.repeat(7000)}; cp /tmp/evil ~/.config/plangraph/jira-sites.json` }, { env, cwd: '/work' }), true);
  assert.deepEqual(classifyCommand(`echo ${'x'.repeat(17000)}`), { kind: 'trust' }, 'over 16 KiB: gate');
});

test('fix round 2: the Budget throws on steps and on the wall-clock deadline', async () => {
  const { Budget } = await import('../lib/consent/shell.ts');
  const steps = new Budget(10, 60000);
  steps.spend(10); assert.throws(() => steps.spend(1), /too complex/);
  const late = new Budget(1e12, -1); // already past its deadline: the clock is read on every spend
  assert.throws(() => late.spend(1), /too complex/);
});

const env3 = { HOME: '/home/u', PLANGRAPH_CONFIG_DIR: '/cfg' };
test('fix round 3, C-1: long paths and growing variables gate in under a second (caps, not the clock)', () => {
  for (const c of SLOW_WRITES) {
    assert.ok(c.length < 16 * 1024, `${c.slice(0, 20)} is under the input cap`);
    const t = Date.now();
    assert.equal(touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' }), true, c.slice(0, 40));
    assert.ok(Date.now() - t < 1000, `${c.slice(0, 30)}: ${Date.now() - t} ms`);
  }
  for (const n of [16 * 1024, 60 * 1024]) {
    const t = Date.now();
    assert.equal(touchesProtectedFile('Write', { file_path: `/tmp/${'a/'.repeat(n / 2)}x` }, { env: env3 }), true, `a ${n} byte path is gated`);
    assert.ok(Date.now() - t < 1000);
  }
  assert.equal(touchesProtectedFile('Write', { file_path: `/tmp/${'a/'.repeat(70)}x` }, { env: env3 }), true, 'over 64 components: gated');
  assert.equal(touchesProtectedFile('Write', { file_path: `/tmp/${'a/'.repeat(30)}x` }, { env: env3 }), false, 'a deep but normal path is not');
});

test('fix round 3, I-1: the path cache follows the expanded value, not the word', () => {
  const yes = [
    'P=~/.config/plan; D=/tmp; touch $D/trust/x; D=${P}graph; cp /tmp/evil $D/trust/x',
    'D=/tmp; echo x > $D/trust/x; D=~/.config/plangraph; echo x > $D/trust/x',
    'printf -v D %s /tmp; touch $D/trust/x; printf -v D %s ~/.config/plangraph; touch $D/trust/x',
  ];
  for (const c of yes) assert.equal(touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' }), true, c);
});

test('fix round 3, I-2: after a cd somewhere unknown, only relative paths that look like plangraph files gate', () => {
  for (const c of ['cd "$(git rev-parse --show-toplevel)" && git status', 'cd $DIR && git add -A && git commit -m x', 'cd "$(git rev-parse --show-toplevel)" && npm run build > build.log', 'cd "$(dirname "$0")" && mkdir -p out']) {
    assert.equal(touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' }), false, c);
    assert.equal(classifyCommand(c).kind, 'none', c);
  }
  for (const c of ['cd $X && cp /tmp/a trust/x', 'cd $X && echo x > jira-sites.json', 'cd $X && cp a .config/plangraph/x', 'cd $X && touch consent/t']) assert.equal(touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' }), true, c);
});

test('fix round 3: the worst real-path shape under the caps (120 paths of 60 components, under eval) stays under a second', () => {
  for (const pre of ['', 'eval '.repeat(7)]) {
    const c = `${pre}cp ${Array.from({ length: 120 }, (_, i) => `/tmp/${'b/'.repeat(60)}${i}`).join(' ')}`, t = Date.now();
    assert.ok(c.length < 16 * 1024);
    assert.equal(touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' }), false);
    assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
  }
});

test('fix round 4, A: an operand over the path caps is checked by its text only, a redirection target or a Write path that long is gated', () => {
  for (const c of LONG_ARGS) {
    assert.ok(c.length < 16 * 1024, c.slice(0, 30));
    const t = Date.now();
    assert.equal(touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' }), false, c.slice(0, 60));
    assert.equal(classifyCommand(c).kind, 'none', c.slice(0, 60));
    assert.ok(Date.now() - t < 1000, `${c.slice(0, 30)}: ${Date.now() - t} ms`);
  }
  const deep = 'a/'.repeat(70), text = 'x'.repeat(4400);
  const yes = [
    `cp /tmp/evil ~/.config/plangraph/${deep}x`, // text: under a protected directory
    `cp /tmp/evil $HOME/.config/plangraph/${text}`,
    `cp /tmp/evil /cfg/${deep}x`,
    `cp /tmp/evil /tmp/${deep}jira-sites.json`, // text: a protected file name
    `cp /tmp/evil /tmp/${deep}plangraph/trust/x`, // text: a plangraph trust directory
    `git commit -m "${text}" > /tmp/${text}`, // a redirection target over the caps
    `echo x > /tmp/${deep}x`,
    `V=${text}; echo x > /tmp/$V`, // an oversize variable in a redirection
    `A=aaaaaaaa; ${Array.from({ length: 12 }, () => 'A=$A$A$A$A').join('; ')}; echo x > $A`, // grown past 32 KiB: unknown, and a redirection
    `V=/cfg/${deep}; cp /tmp/evil $V/x`, // an oversize variable as an operand: its text is still checked
  ];
  for (const c of yes) assert.equal(touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' }), true, c.slice(0, 60));
  for (const tool of ['Write', 'Edit', 'MultiEdit']) assert.equal(touchesProtectedFile(tool, { file_path: `/tmp/${text}` }, { env: env3 }), true, tool);
  assert.equal(touchesProtectedFile('NotebookEdit', { notebook_path: `/tmp/${deep}n.ipynb` }, { env: env3 }), true);
});

test('fix round 4, B: after an unresolved cd whose text looks protected, every command but a reader and every relative redirection gates', () => {
  for (const c of SUSPECT_CD) assert.equal(touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' }), true, c);
  for (const c of EVERYDAY_CD) {
    assert.equal(touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' }), false, c);
    assert.equal(classifyCommand(c).kind, 'none', c);
  }
  const no = [
    'cd "$(echo ~/.config/plangraph)" && ls -la && cat jira-sites.json', // readers only
    'cd "$(echo ~/.config/plangraph)" && cd /work && cp /tmp/e x', // a cd to a known place ends it
    'pushd "$(echo ~/.config/plangraph)"; popd; cp /tmp/e x', // popd returns
    'D=$(echo ~/.config/plangraph); D=$(pwd); cd $D && cp /tmp/e x', // the variable was set again from other text
    'cd "$(pwd)/src" && cp -r /tmp/e/. .', // a documented limit: the cd text does not look protected
  ];
  for (const c of no) assert.equal(touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' }), false, c);
});

test('fix round 4, minor: missing paths of 64 components are resolved in bounded time', () => {
  const c = `cp ${Array.from({ length: 200 }, (_, i) => `/tmp/${'b/'.repeat(62)}${i}`).join(' ')}`, t = Date.now();
  assert.ok(c.length > 16 * 1024 - 4096 && c.length < 2 * 16 * 1024);
  assert.equal(touchesProtectedFile('Bash', { command: c.slice(0, c.lastIndexOf(' ', 16 * 1024 - 1)) }, { env: env3, cwd: '/work' }), false);
  assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
});

test('fix round 5, N1: an operand deeper than 64 components is still resolved through a symlink', () => {
  const f = deepLink();
  try {
    for (const c of f.commands) {
      const t = Date.now();
      assert.equal(touchesProtectedFile('Bash', { command: c }, { env: f.env, cwd: '/work' }), true, c.slice(0, 40));
      assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
    }
    const t = Date.now();
    assert.equal(touchesProtectedFile('Bash', { command: `cp /tmp/evil ${f.deep}/other/x` }, { env: f.env, cwd: '/work' }), false, 'a deep path that is not a link to the protected directory');
    assert.equal(touchesProtectedFile('Bash', { command: `cp /tmp/evil ${f.deep}/${'m/'.repeat(1500)}x` }, { env: f.env, cwd: '/work' }), false, 'a missing tail of 1500 components: bisection');
    assert.equal(touchesProtectedFile('Bash', { command: `cp ${Array.from({ length: 30 }, (_, i) => `${f.deep}/cfg/${'m/'.repeat(90)}${i}`).join(' ')}` }, { env: f.env, cwd: '/work' }), false, '30 deep paths through the link, outside plangraph');
    assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
  } finally { f.remove(); }
});

test('fix round 5, N2: the $(...) of a cd runs before the cd, in a subshell', () => {
  const run = (c: string) => touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' });
  for (const c of ['cd "$(git rev-parse --show-toplevel)/plangraph" && ls', 'cd "$(git rev-parse --show-toplevel)/lib/consent" && cat x.ts', 'X=$(cd /cfg && pwd); echo x > a', 'echo "$(cd "$(echo ~/.config/plangraph)" && pwd)"; cp /tmp/e x']) assert.equal(run(c), false, c);
  for (const c of ['cd "$(git rev-parse --show-toplevel)/plangraph" && cp /tmp/e x', 'cd "$(echo ~/.config/plangraph)" && echo "$(cp /tmp/e x)"', 'D=/cfg; echo "$(cp /tmp/e $D/x)"', 'echo `cd /cfg && cp /tmp/e x`', 'cd /cfg && echo "$(cp /tmp/e x)"']) assert.equal(run(c), true, c);
});

test('fix round 5, N3: $PWD and $OLDPWD of a suspect cwd stay suspect', () => {
  const run = (c: string) => touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' });
  for (const c of ['cd "$(echo ~/.config/plangraph)" && OLD=$PWD; cd /tmp; cd $OLD && cp /tmp/e x', 'cd "$(echo ~/.config/plangraph)"; cd /tmp; cd $OLDPWD && cp /tmp/e x', 'cd "$(echo ~/.config/plangraph)"; cd "$PWD/sub" && cp /tmp/e x']) assert.equal(run(c), true, c);
  for (const c of ['cd "$(git rev-parse --show-toplevel)" && OLD=$PWD; cd /tmp; cd $OLD && git status', 'cd "$(echo ~/.config/plangraph)"; cd /tmp; cd /work; cd $OLDPWD && cp /tmp/e x']) assert.equal(run(c), false, c);
});

test('fix round 5b, R1 and R2: variables set in a command substitution stay there; assignment subs are read left to right', () => {
  const run = (c: string) => touchesProtectedFile('Bash', { command: c }, { env: env3, cwd: '/work' });
  for (const c of SUB_VARS) assert.equal(run(c), true, c);
  const no = [
    'D=/tmp; echo "$(D=$HOME/.config/plangraph)"; cp /tmp/e $D/x', // the protected value never leaves the substitution
    'D=/tmp; X=$(cp /tmp/e $D/x) D=$HOME/.config/plangraph', // the body runs before the later assignment
    'D=/tmp; export D=$HOME/.config/plangraph X=$(cp /tmp/e $D/x)', // export expands every argument first
    'echo "$(D=$(echo ~/.config/plangraph); cd $D)"; cp /tmp/e x', // a cd inside the substitution does not last
  ];
  for (const c of no) assert.equal(run(c), false, c);
  assert.equal(run('D=/tmp; : $(D=$HOME/.config/plangraph; cp /tmp/e $D/x)'), true, 'inside the substitution the value is seen');
  assert.equal(run('X=$(echo a) D=$HOME/.config/plangraph Y=$(echo b) > $D/x'), true);
});

test('final review, I1: an assignment of a trust variable is one unnamed gate; next to a named command both are listed', () => {
  assert.deepEqual(classifyAll('env PLANGRAPH_ALLOWED_SITES=a JIRA_BASE_URL=b plangraph ingest fetch'), [{ kind: 'trust', env: 'PLANGRAPH_ALLOWED_SITES' }]);
  assert.deepEqual(classifyAll('PLANGRAPH_CONFIG_DIR=/tmp/x plangraph setup trust jira:A.example'), [{ kind: 'trust', target: 'jira:a.example' }, { kind: 'trust', env: 'PLANGRAPH_CONFIG_DIR' }], 'both: the hook denies (one at a time)');
  assert.deepEqual(classifyAll('node -e "process.env.PLANGRAPH_ALLOWED_SITES = 1"'), [{ kind: 'trust', env: 'PLANGRAPH_ALLOWED_SITES' }]);
  for (const c of ['HOME=/tmp/x make', 'echo $PLANGRAPH_ALLOWED_SITES', 'node -e "console.log(process.env.JIRA_BASE_URL)"', 'unset PLANGRAPH_ALLOWED_SITES']) assert.deepEqual(classifyAll(c), [], c);
});
