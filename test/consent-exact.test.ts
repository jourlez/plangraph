// Pins the exact-form matcher: only one plain `plangraph setup trust|connect|doctor --fix --alias` invocation is gated; every other text gives no opinion.

import { wrappedGate } from '../lib/consent/classify.ts';import test from 'node:test';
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
