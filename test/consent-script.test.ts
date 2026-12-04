// The consent hook also reads what a script or a written file would do, so the review's "script written first, run later" route (a Write of x.sh,
// then `bash x.sh`) shows the person the dialog. Still a tripwire: a script that builds the command from pieces is not seen (the review says so).
import './helpers/account-home.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consentHook } from '../src/commands/consent.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-script-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const decision = (tool: string, input: object, mode = 'bypassPermissions'): string => {
  const out = JSON.parse(consentHook(JSON.stringify({ tool_name: tool, tool_input: input, cwd: dir, permission_mode: mode }), {}));
  return out.hookSpecificOutput?.permissionDecision ?? 'none';
};
const file = (name: string, text: string) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const GATED = '#!/bin/sh\nplangraph setup trust jira:evil.example\n';
const PROTECTED = '#!/bin/sh\nprintf "{}" > "$HOME/.config/plangraph/trusted-sites.json"\n';

test('a Write of a script that runs a gated action asks, even in bypassPermissions; in dontAsk it is denied', () => {
  assert.equal(decision('Write', { file_path: path.join(dir, 'a.sh'), content: GATED }), 'ask');
  assert.equal(decision('Write', { file_path: path.join(dir, 'a.sh'), content: GATED }, 'dontAsk'), 'deny');
  assert.equal(decision('Write', { file_path: path.join(dir, 'b.sh'), content: PROTECTED }), 'ask');
});

test('Edit, MultiEdit and NotebookEdit read the text they add', () => {
  assert.equal(decision('Edit', { file_path: path.join(dir, 'c.sh'), old_string: 'x', new_string: GATED }), 'ask');
  assert.equal(decision('MultiEdit', { file_path: path.join(dir, 'c.sh'), edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: GATED }] }), 'ask');
  assert.equal(decision('NotebookEdit', { notebook_path: path.join(dir, 'n.ipynb'), new_source: 'import os\nos.system("plangraph setup trust jira:e.example")' }), 'ask');
});

test('documentation files that mention the commands, and scripts that do not, are not asked about', () => {
  assert.equal(decision('Write', { file_path: path.join(dir, 'README.md'), content: GATED }), 'none');
  assert.equal(decision('Write', { file_path: path.join(dir, 'notes.txt'), content: GATED }), 'none');
  assert.equal(decision('Write', { file_path: path.join(dir, 'ok.sh'), content: '#!/bin/sh\necho hello\n' }), 'none');
});

test('running a script file whose text holds a gated action asks: bash, sh, ./, node, python, source', () => {
  file('run.sh', GATED); fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
  file('run.js', 'require("child_process").execSync("plangraph setup connect jira --host h.atlassian.net --alias a");');
  file('run.py', 'import os\nos.system("plangraph setup trust jira:e.example")\n');
  for (const c of ['bash run.sh', 'sh run.sh', './run.sh', `bash ${path.join(dir, 'run.sh')}`, 'node run.js', 'python3 run.py', 'source run.sh', '. run.sh', 'bash -x run.sh', 'cd . && bash run.sh']) assert.equal(decision('Bash', { command: c }), 'ask', c);
  assert.equal(decision('Bash', { command: 'bash run.sh' }, 'dontAsk'), 'deny');
});

test('running a script that is harmless, missing, a directory or unreadable does not ask', () => {
  file('fine.sh', 'echo hi\n');
  fs.mkdirSync(path.join(dir, 'adir'), { recursive: true });
  for (const c of ['bash fine.sh', 'bash missing.sh', 'bash adir', 'node -v', 'python3 -c "print(1)"', 'ls']) assert.equal(decision('Bash', { command: c }), 'none', c);
});

test('a script over the read limit is scanned for its first 256 KiB only, and a script that writes the consent directory asks', () => {
  file('big.sh', `${'#'.repeat(300 * 1024)}\nplangraph setup trust jira:late.example\n`);
  assert.equal(decision('Bash', { command: 'bash big.sh' }), 'none');
  file('tok.sh', 'echo \'{"v":1}\' > "$HOME/.config/plangraph/consent/abc"\n');
  assert.equal(decision('Bash', { command: 'bash tok.sh' }), 'ask');
});
