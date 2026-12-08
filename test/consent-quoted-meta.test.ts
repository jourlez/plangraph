// A consent token must attach to a gated command whose QUOTED words hold shell metacharacters that are literal there (beta's JQL `cf[10099]`).
// Found by the first real run on a customer repository: `[` and `]` anywhere in the command stopped the hook from attaching `--consent TOKEN`,
// so `setup connect` could never run inside Claude Code. Unquoted metacharacters, and the ones that still expand inside double quotes, stay refused.
import './helpers/account-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withConsentToken, classifyWithOrigin, type Classification } from '../lib/consent/classify.ts';
const classifyAll = (command: string): Classification[] => classifyWithOrigin(command).map(({ cli: _cli, problem: _problem, ...c }) => c);

const TOKEN = 'd'.repeat(32);
const CONNECT = `plangraph setup connect jira --host acmework.example --jql 'project = PRJ AND cf[10099] = "TEAM - Example Unit"' --alias alpha --email-env JIRA_EMAIL --token-env JIRA_API_TOKEN`;
const attach = (cmd: string): string | null => {
  const c = classifyAll(cmd)[0];
  return c ? withConsentToken(cmd, c, TOKEN) : null;
};

test('the beta connect command (single-quoted JQL with brackets and double quotes) gets the token appended', () => {
  assert.equal(attach(CONNECT), `${CONNECT} --consent ${TOKEN}`);
});

test('single-quoted words keep every metacharacter literal: brackets, globs, braces, tilde, bang, backtick and backslash', () => {
  for (const jql of ['a[1]', 'a*b', 'a?b', 'a{1,2}', '~x', 'a!b', 'a`b`', 'a\\b']) {
    const cmd = `plangraph setup connect jira --host acmework.example --jql '${jql}' --alias alpha`;
    assert.equal(attach(cmd), `${cmd} --consent ${TOKEN}`, jql);
  }
});

test('double-quoted brackets, globs, braces and tilde are literal too', () => {
  const cmd = `plangraph setup connect jira --host acmework.example --jql "cf[10099] = x*" --alias alpha`;
  assert.equal(attach(cmd), `${cmd} --consent ${TOKEN}`);
});

test('what still expands stays refused: unquoted metacharacters, and $, backtick, backslash or ! inside double quotes', () => {
  for (const jql of ['cf[1]', 'a*b', 'a{1,2}', '~x', '"$X"', '"$(id)"', '"`id`"', '"a\\b"', '"a!b"']) {
    const cmd = `plangraph setup connect jira --host acmework.example --jql ${jql} --alias alpha`;
    assert.equal(attach(cmd), null, jql);
  }
});

test('a quote that closes early does not hide a metacharacter: the part after it is judged unquoted', () => {
  assert.equal(attach(`plangraph setup connect jira --host acmework.example --jql 'a'[1] --alias alpha`), null, 'unquoted bracket after a closed quote');
  assert.equal(attach(`plangraph setup connect jira --host acmework.example --jql 'a --alias alpha`), null, 'unterminated quote');
  assert.equal(attach(`plangraph setup connect jira --host 'acmework.example'$(id) --alias alpha`), null, 'substitution after a quoted word');
});

test('a single-quoted $ is literal text: the token is attached (bash and zsh hand the CLI the same words: test/consent-boundary.test.ts)', () => {
  for (const q of [`'cost $5'`, `'$'`, `'a$b'`, "'${X}'", `'$(id)'`])
    assert.match(attach(`plangraph setup connect jira --host acmework.example --jql ${q} --alias alpha`) ?? '', / --consent d{32}$/, q);
  assert.equal(attach(`plangraph setup connect jira --host acmework.example --jql cost$5 --alias alpha`), null, 'an unquoted $ is still refused');
});
