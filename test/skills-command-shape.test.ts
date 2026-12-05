// Every skill tells the agent to run plangraph as a plain command: a compound command (cd, VAR=, $?) makes Claude Code ask, and that prompt is not plangraph's.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

for (const name of ['ask', 'plan', 'report', 'setup', 'work']) {
  test(`skills/${name} says to run each plangraph command as its own plain command`, () => {
    const text = fs.readFileSync(path.join(import.meta.dirname, '..', 'skills', name, 'SKILL.md'), 'utf8');
    assert.match(text, /Run each plangraph command as its own plain command in the session's directory: no `cd DIR;` prefix/);
  });
}
