// Pins the exact-form matcher: only one plain `plangraph setup trust|connect|doctor --fix --alias` invocation is gated; every other text gives no opinion.

import { wrappedGate } from '../lib/consent/classify.ts';import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { classifyWithOrigin } from '../lib/consent/classify.ts';
import { consentHook } from '../src/commands/consent.ts';

const NOT_PLAIN = [
  "echo 'plangraph setup trust jira:x'",
  "python3 - <<'EOF'\nprint('plangraph setup trust jira:x')\nEOF",
  'bash x.sh',
  'PLANGRAPH_ALLOWED_SITES=x plangraph ingest fetch',
  'cd /tmp && plangraph setup trust jira:x',
  'plangraph setup trust jira:x | head',
  'plangraph setup trust jira:x; true',
  'X=jira:x; plangraph setup trust $X',
  "bash -c 'plangraph setup trust jira:x'",
  'env plangraph setup trust jira:x',
];

test('one plain plangraph setup trust is classified as trust with its target', () => {
  const r = classifyWithOrigin('plangraph setup trust jira:site-a.example');
  assert.equal(r.length, 1);
  assert.equal(r[0]?.kind, 'trust');
  assert.equal(r[0]?.target, 'jira:site-a.example');
});

test('plain connect and doctor --fix --alias are classified', () => {
  assert.equal(classifyWithOrigin('plangraph setup connect jira --host site-a.example --alias a --jql x')[0]?.kind, 'connect');
  const d = classifyWithOrigin('plangraph setup doctor --fix --alias a');
  assert.equal(d[0]?.kind, 'approve-alias');
  assert.equal(d[0]?.alias, 'a');
});

test('plain setup harden --apply is classified as harden with the binding target; the print form and extra words are not attached', () => {
  const r = classifyWithOrigin('plangraph setup harden --apply');
  assert.equal(r.length, 1);
  assert.equal(r[0]?.kind, 'harden');
  assert.equal(r[0]?.target, 'settings');
  assert.equal(r[0]?.cli, true);
  assert.deepEqual(classifyWithOrigin('plangraph setup harden'), [], 'the print form writes nothing and is not gated');
  assert.equal(classifyWithOrigin('plangraph setup harden --apply --json')[0]?.target, undefined, 'any other word: gated, but no token can be attached');
  assert.equal(wrappedGate('env FOO=1 plangraph setup harden --apply')?.kind, 'harden');
  for (const c of ['cd /tmp && plangraph setup harden --apply', "bash -c 'plangraph setup harden --apply'", 'plangraph setup harden --apply | cat', 'echo plangraph setup harden --apply']) assert.deepEqual(classifyWithOrigin(c), [], c);
});

test('the hook asks about setup harden --apply with a token bound to harden settings, and denies a wrapped one with the plain form', () => {
  const cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harden-exact-'))); // the token directory is a temporary one, never the real config directory
  try {
    const env = { XDG_CONFIG_HOME: cfg }, cwd = fs.realpathSync.native(os.tmpdir());
    const ask = JSON.parse(consentHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'plangraph setup harden --apply' }, cwd, permission_mode: 'default' }), env));
    assert.equal(ask.hookSpecificOutput.permissionDecision, 'ask');
    assert.match(ask.hookSpecificOutput.permissionDecisionReason, /hardening block/);
    assert.match(ask.hookSpecificOutput.updatedInput.command, /^plangraph setup harden --apply --consent [0-9a-f]{32}$/);
    assert.equal(fs.readdirSync(path.join(cfg, 'plangraph', 'consent')).length, 1, 'one token minted, bound to `harden settings`');
    const extra = JSON.parse(consentHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'plangraph setup harden --apply --json' }, cwd, permission_mode: 'default' }), env));
    assert.equal(extra.hookSpecificOutput.permissionDecision, 'deny', 'extra words: no token can be attached, so it is denied with the plain form');
  } finally { fs.rmSync(cfg, { recursive: true, force: true }); }
  const wrapped = JSON.parse(consentHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'env FOO=1 plangraph setup harden --apply' }, cwd: '/tmp', permission_mode: 'default' }), {}));
  assert.equal(wrapped.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(wrapped.hookSpecificOutput.permissionDecisionReason, /plangraph setup harden --apply/);
});

test('every other form returns [] from classifyWithOrigin', () => {
  for (const c of NOT_PLAIN) assert.deepEqual(classifyWithOrigin(c), [], c);
});

test('consentHook answers {} for every other form', () => {
  for (const c of NOT_PLAIN) {
    const out = consentHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: c }, cwd: '/tmp', permission_mode: 'default' }), {});
    if (wrappedGate(c) === null) assert.equal(out, '{}', c);
    else assert.match(out, /wrapped in something else/, `${c}: a gated command the exact form did not accept is denied with the plain form (S1)`);
  }
});
