// `setup init --workspace` runs a local `git init` and sends no credential, so it is not a gated action: the hook classifies nothing, asks nothing and attaches no token,
// and the command needs none (it must work inside the Claude Code sandbox, which cannot write the token directory).
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyWithOrigin } from '../lib/consent/classify.ts';

test('setup init --workspace is not gated, in any form', () => {
  for (const c of ['plangraph setup init --workspace', 'plangraph setup init --agents --workspace', 'plangraph setup init --workspace --json', 'cd /tmp && plangraph setup init --workspace']) assert.deepEqual(classifyWithOrigin(c), [], c);
});
