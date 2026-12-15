// The consent gate, checked the way the 2.5.1 review (docs/research/2026-12-03-consent-gate-review.md) checked it.
// 1. Differential: whenever the hook attaches `--consent TOKEN`, the shell hands the CLI the same words as before, plus `--consent TOKEN`
//    (bash and zsh). This compares the rewritten command with the original; it does not prove what the dialog text says.
// 2. Documented limit: a token file written by hand is accepted. The token is a convenience against accidental use, not protection from a
//    script that runs as the same user (lib/consent/token.ts says so). If this test starts failing, the limit changed: update the review.
import './helpers/account-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withConsentToken, classifyWithOrigin, type Classification } from '../lib/consent/classify.ts';
const classifyAll = (command: string): Classification[] => classifyWithOrigin(command).map(({ cli: _cli, problem: _problem, ...c }) => c);
import { consumeConsentToken, consentDir } from '../lib/consent/token.ts';

const TOKEN = 'e'.repeat(32);
const shellWords = (sh: string, cmd: string, cwd: string): string[] => {
  const r = spawnSync(sh, ['-c', `plangraph(){ printf '%s\\0' "$@"; }\n${cmd}`], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
  return r.stdout.split('\0').slice(0, -1);
};
const BASE = (j: string, tail = ''): string => `plangraph setup connect jira --host h.atlassian.net --alias eco --jql ${j}${tail}`;
const JQL = [`'cost $5'`, `'$'`, `'a$b'`, "'${X}'", `'$(id)'`, "'`id`'", `'a\\b'`, `'a=b'`, '=ls', `'=ls'`, '^x', 'x#y', '%1', 'a,b', `'a'"b"`, '"a b"', `'x"y'`, `"x'y"`, `'--consent=abc'`, '"[x]"', `'a;b'`, `'a&b'`, '"a;b"', '"{a,b}"', `'a'#x`, '(x)', '<x', '>x', '{a,b}', '$HOME', '`id`', '"$HOME"', 'a\\ b', '*', '~'];
const TAILS = ['', ' 2>&1', ' #c', ' >/dev/null', ' ; echo hi', ' &', ' | cat', ' && echo hi'];
const CORPUS = [
  ...JQL.flatMap((j) => TAILS.map((t) => BASE(j, t))),
  'plangraph setup trust jira:h.atlassian.net', "plangraph setup trust 'jira:h.atlassian.net'", 'plangraph setup trust =ls', 'plangraph setup trust jira:H.Atlassian.net.',
  'plangraph setup trust jira:h.atlassian.net #c', 'plangraph setup trust jira:h.atlassian.net -- x', 'plangraph setup doctor --fix --alias eco',
];

for (const sh of ['bash', 'zsh']) {
  test(`${sh}: a command that gets a token passes the CLI the same words plus --consent TOKEN`, { skip: spawnSync(sh, ['-c', ':']).error ? `${sh} not installed` : false }, () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-diff-'));
    let attached = 0;
    for (const cmd of CORPUS) {
      const c = classifyAll(cmd)[0];
      const out = c ? withConsentToken(cmd, c, TOKEN) : null;
      if (out === null) continue;
      attached++;
      assert.deepEqual(shellWords(sh, out, cwd), [...shellWords(sh, cmd, cwd), '--consent', TOKEN], cmd);
    }
    assert.ok(attached >= 40, `the corpus must exercise the rewrite (got ${attached})`);
  });
}

test('commands with a chain, pipe, background, comment tail or an expansion outside quotes get no token', () => {
  const refused = [
    BASE("'a'", ' ; echo hi'), BASE("'a'", ' && echo hi'), BASE("'a'", ' | cat'), BASE("'a'", ' &'), BASE("'a'", ' #c'), BASE("'a'", ' >/dev/null'),
    BASE('$HOME'), BASE('`id`'), BASE('"$HOME"'), BASE('a\\ b'), BASE('*'), BASE('~'), BASE('{a,b}'), BASE('(x)'), BASE('<x'),
    'plangraph setup trust jira:h.atlassian.net #c', 'plangraph setup trust jira:h.atlassian.net <<EOF\nx\nEOF',
  ];
  for (const cmd of refused) {
    // the exact-form matcher classifies only the plain command; the shapes here are judged against the classification of its plain form
    const c = classifyAll(cmd.startsWith('plangraph setup trust') ? 'plangraph setup trust jira:h.atlassian.net' : BASE("'a'"))[0];
    assert.ok(c !== undefined && c.kind !== 'none', `the plain form is classified as gated: ${cmd}`);
    assert.equal(withConsentToken(cmd, c, TOKEN), null, cmd);
  }
});

test('documented limit: a token file written by hand is accepted (the token does not stop a script that runs as you)', () => {
  const env = { PLANGRAPH_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'pg-forge-')) };
  const dir = consentDir(env), cwd = fs.realpathSync.native(os.tmpdir()), t = 'f'.repeat(32);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, t), JSON.stringify({ v: 1, created: Date.now(), action: 'trust jira:h.example', cwd }), { mode: 0o600 });
  assert.equal(consumeConsentToken(t, env, { expect: { action: 'trust jira:h.example', cwd } }), true);
  assert.equal(consumeConsentToken(t, env, { expect: { action: 'trust jira:h.example', cwd } }), false, 'and it is still single use');
});
