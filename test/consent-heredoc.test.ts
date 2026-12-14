// The consent hook and here-documents. The canonical commit and pull request shapes Claude Code writes (lib/consent/classify.ts withoutMessage)
// have their message set aside as plain text; the hook answers {} for them. Every other here-document gives no opinion either (exact-form matcher).
import './helpers/account-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consentHook } from '../src/commands/consent.ts';
import { withoutMessage } from '../lib/consent/classify.ts';
import { HEREDOC_MUST_STAY } from './helpers/consent-shapes.ts';

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'consent-heredoc-')));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const env = { HOME: home, PLANGRAPH_CONFIG_DIR: path.join(home, 'cfg') };
type Out = { hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason?: string } };
const out = (command: string, mode = 'default'): Out => JSON.parse(consentHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: home, permission_mode: mode }), env)) as Out;
const answer = (command: string, mode = 'default'): string => out(command, mode).hookSpecificOutput?.permissionDecision ?? '{}';
test('the canonical commit and pull request shapes stay {} in default, auto and bypassPermissions, whatever the message says', () => {
  for (const c of HEREDOC_MUST_STAY) {
    assert.notEqual(withoutMessage(c), c, JSON.stringify(c));
    for (const m of ['default', 'auto', 'bypassPermissions']) assert.equal(answer(c, m), '{}', `${JSON.stringify(c)} (${m})`);
  }
});

test('withoutMessage matches only the exact shapes', () => {
  assert.equal(withoutMessage(`git commit -m "$(cat <<'EOF'\nhi\nEOF\n)"`), 'git commit -m "message"');
  assert.equal(withoutMessage(`git add -A && git commit -m "$(cat <<'EOF'\nhi\nEOF\n)" && git status`), 'git add -A && git commit -m "message" && git status');
  assert.equal(withoutMessage(`git commit -F - <<'EOF'\nhi\nEOF`), 'git commit -F -');
  for (const c of [`git commit -m "$(cat <<EOF\nhi\nEOF\n)"`, `git commit -m "$(cat <<"EOF"\nhi\nEOF\n)"`, `git commit -m "$(cat <<'E-1'\nhi\nE-1\n)"`, `git commit -m "$(cat <<'EOF'\nhi\nEOF\n)" && ls`,
    `git commit -m "$(cat <<'EOF'\nhi)\nEOF\n)"`, `git commit -m "$(cat <<'EOF'\nEOF)\nEOF\n)"`, `git commit -m "$(cat <<'EOF'\nhi\\\nEOF\n)"`, `git commit -m "$(cat <<'EOF'\r\nhi\r\nEOF\r\n)"`,
    `git commit --author="$(id)" -m "$(cat <<'EOF'\nhi\nEOF\n)"`, `git add $(ls) && git commit -m "$(cat <<'EOF'\nhi\nEOF\n)"`, `gh pr merge --body "$(cat <<'EOF'\nhi\nEOF\n)"`,
    `git commit -m "$(cat <<'EOF'\nhi\nEOF\n)" --amend`, `sudo git commit -m "$(cat <<'EOF'\nhi\nEOF\n)"`]) assert.equal(withoutMessage(c), c, JSON.stringify(c));
});
