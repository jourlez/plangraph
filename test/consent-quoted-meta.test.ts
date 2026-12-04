// A consent token must attach to a gated command whose QUOTED words hold shell metacharacters that are literal there (nugora's JQL `cf[10045]`).
// Found by the first real run on a customer repository: `[` and `]` anywhere in the command stopped the hook from attaching `--consent TOKEN`,
// so `setup connect` could never run inside Claude Code. Unquoted metacharacters, and the ones that still expand inside double quotes, stay refused.
import './helpers/account-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAll, withConsentToken } from '../lib/consent/classify.ts';

const TOKEN = 'd'.repeat(32);
const CONNECT = `plangraph setup connect jira --host ecowork.example --jql 'project = ECO AND cf[10045] = "NUG - Example Muni"' --alias eco --email-env JIRA_EMAIL --token-env JIRA_API_TOKEN`;
const attach = (cmd: string): string | null => {
  const c = classifyAll(cmd)[0];
  return c ? withConsentToken(cmd, c, TOKEN) : null;
};

test('the nugora connect command (single-quoted JQL with brackets and double quotes) gets the token appended', () => {
  assert.equal(attach(CONNECT), `${CONNECT} --consent ${TOKEN}`);
});

test('single-quoted words keep every metacharacter literal: brackets, globs, braces, tilde, bang, backtick and backslash', () => {
  for (const jql of ['a[1]', 'a*b', 'a?b', 'a{1,2}', '~x', 'a!b', 'a`b`', 'a\\b']) {
    const cmd = `plangraph setup connect jira --host ecowork.example --jql '${jql}' --alias eco`;
    assert.equal(attach(cmd), `${cmd} --consent ${TOKEN}`, jql);
  }
});

test('double-quoted brackets, globs, braces and tilde are literal too', () => {
  const cmd = `plangraph setup connect jira --host ecowork.example --jql "cf[10045] = x*" --alias eco`;
  assert.equal(attach(cmd), `${cmd} --consent ${TOKEN}`);
});

test('what still expands stays refused: unquoted metacharacters, and $, backtick, backslash or ! inside double quotes', () => {
  for (const jql of ['cf[1]', 'a*b', 'a{1,2}', '~x', '"$X"', '"$(id)"', '"`id`"', '"a\\b"', '"a!b"']) {
    const cmd = `plangraph setup connect jira --host ecowork.example --jql ${jql} --alias eco`;
    assert.equal(attach(cmd), null, jql);
  }
});

test('a quote that closes early does not hide a metacharacter: the part after it is judged unquoted', () => {
  assert.equal(attach(`plangraph setup connect jira --host ecowork.example --jql 'a'[1] --alias eco`), null, 'unquoted bracket after a closed quote');
  assert.equal(attach(`plangraph setup connect jira --host ecowork.example --jql 'a --alias eco`), null, 'unterminated quote');
  assert.equal(attach(`plangraph setup connect jira --host 'ecowork.example'$(id) --alias eco`), null, 'substitution after a quoted word');
});

test('a single-quoted $ is literal text: the token is attached (bash and zsh hand the CLI the same words: test/consent-boundary.test.ts)', () => {
  for (const q of [`'cost $5'`, `'$'`, `'a$b'`, "'${X}'", `'$(id)'`])
    assert.match(attach(`plangraph setup connect jira --host ecowork.example --jql ${q} --alias eco`) ?? '', / --consent d{32}$/, q);
  assert.equal(attach(`plangraph setup connect jira --host ecowork.example --jql cost$5 --alias eco`), null, 'an unquoted $ is still refused');
});
