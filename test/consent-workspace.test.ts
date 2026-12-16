// `setup init --workspace` runs `git init`, which plangraph never did before, so it is a gated action like `setup harden --apply`: the hook classifies exactly
// one plain invocation, asks, and attaches a token bound to `workspace init` and the folder; the command refuses without it (src/commands/plan.ts).
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { classifyWithOrigin, wrappedGate, withConsentToken } from '../lib/consent/classify.ts';
import { consumeConsentToken, consentAction } from '../lib/consent/token.ts';
import { consentHook } from '../src/commands/consent.ts';

test('only plain setup init --workspace (optionally with --agents) is gated, with the target init', () => {
  const r = classifyWithOrigin('plangraph setup init --workspace');
  assert.equal(r.length, 1);
  assert.equal(r[0]?.kind, 'workspace'); assert.equal(r[0]?.target, 'init'); assert.equal(r[0]?.cli, true);
  assert.equal(classifyWithOrigin('plangraph setup init --agents --workspace')[0]?.target, 'init');
  assert.deepEqual(classifyWithOrigin('plangraph setup init'), [], 'the plain init runs no git');
  assert.deepEqual(classifyWithOrigin('plangraph setup init --agents'), []);
  assert.equal(classifyWithOrigin('plangraph setup init --workspace --json')[0]?.target, undefined, 'any other word: gated, but no token can be attached');
  for (const c of ['cd /tmp && plangraph setup init --workspace', 'plangraph setup init --workspace | cat', 'echo plangraph setup init --workspace']) assert.deepEqual(classifyWithOrigin(c).filter((x) => x.cli), [], c);
  assert.equal(wrappedGate('env FOO=1 plangraph setup init --workspace')?.kind, 'workspace');
});

test('withConsentToken appends the token to the plain form only', () => {
  const t = '0'.repeat(32);
  assert.equal(withConsentToken('plangraph setup init --workspace', { kind: 'workspace', target: 'init' }, t), `plangraph setup init --workspace --consent ${t}`);
  assert.equal(withConsentToken('plangraph setup init --workspace --json', { kind: 'workspace', target: 'init' }, t), null);
});

test('the hook asks with a token bound to workspace init and this folder, and denies a wrapped command with the plain form', () => {
  const cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-consent-')));
  try {
    const env = { XDG_CONFIG_HOME: cfg }, cwd = fs.realpathSync.native(os.tmpdir());
    const ask = JSON.parse(consentHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'plangraph setup init --workspace' }, cwd, permission_mode: 'default' }), env));
    assert.equal(ask.hookSpecificOutput.permissionDecision, 'ask');
    assert.match(ask.hookSpecificOutput.permissionDecisionReason, /private git repository/);
    const m = /^plangraph setup init --workspace --consent ([0-9a-f]{32})$/.exec(ask.hookSpecificOutput.updatedInput.command);
    assert.ok(m, ask.hookSpecificOutput.updatedInput.command);
    assert.equal(consumeConsentToken(m?.[1] as string, env, { expect: { action: consentAction('workspace', 'init'), cwd } }), true);
    const wrapped = JSON.parse(consentHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'env FOO=1 plangraph setup init --workspace' }, cwd, permission_mode: 'default' }), env));
    assert.equal(wrapped.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(wrapped.hookSpecificOutput.permissionDecisionReason, /plangraph setup init --workspace/);
  } finally { fs.rmSync(cfg, { recursive: true, force: true }); }
});
