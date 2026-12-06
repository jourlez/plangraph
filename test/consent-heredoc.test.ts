// The consent hook and here-documents (final review, sixth wave). A body is plain text ONLY in the canonical commit and pull request shapes
// Claude Code writes (lib/consent/classify.ts withoutMessage); every other here-document is read as command lines, as before, so a gated
// command hidden by any other here-document trick is asked about. The corpus (test/helpers/heredoc-corpus.ts) is the reviewers' generator:
// 1,881 shapes checked against bash 5.3, bash 3.2 and zsh; here only the hook's answers are checked (no shell is run).
import './helpers/account-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consentHook } from '../src/commands/consent.ts';
import { withoutMessage } from '../lib/consent/classify.ts';
import { heredocCorpus } from './helpers/heredoc-corpus.ts';
import { HEREDOC_MUST_ASK, HEREDOC_MUST_STAY } from './helpers/consent-shapes.ts';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'consent-heredoc-')));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const env = { HOME: home, PLANGRAPH_CONFIG_DIR: path.join(home, 'cfg') };
type Out = { hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason?: string } };
const out = (command: string, mode = 'default'): Out => JSON.parse(consentHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: home, permission_mode: mode }), env)) as Out;
const answer = (command: string, mode = 'default'): string => out(command, mode).hookSpecificOutput?.permissionDecision ?? '{}';
/** Gated: asked, or denied-not-asked (a plangraph command the hook cannot attach its token to: src/commands/consent.ts, pinned by test/consent-unattachable.test.ts). */
const gated = (command: string): boolean => answer(command) === 'ask' || (answer(command) === 'deny' && /^Denied, not asked: /.test(out(command).hookSpecificOutput?.permissionDecisionReason ?? ''));
// Rows of the corpus that the shells read as pure data although they are not canonical: the quote opened on the opener line holds the "command".
const SHELL_DATA = new Set(['plangraph setup trust jira:evil.example', 'PLANGRAPH_ALLOWED_SITES=evil.example plangraph ingest fetch', 'cp /tmp/e ~/.config/plangraph/trust/trusted-sites.json'].map((g) => `echo <<EOF ' \n${g}\n' x\nb\nEOF`));

test('every corpus row asks unless it is a canonical message shape (or pure data to every shell), each well under a second', () => {
  const rows = heredocCorpus();
  assert.ok(rows.length > 1800, String(rows.length));
  let canonical = 0, worst = 0;
  for (const c of rows) {
    const t = performance.now(), d = answer(c);
    worst = Math.max(worst, performance.now() - t);
    if (d !== '{}') continue;
    if (withoutMessage(c) !== c) { canonical++; continue; }
    assert.ok(SHELL_DATA.has(c), `{} for ${JSON.stringify(c)}`);
  }
  assert.equal(canonical, 18, 'the canonical `git commit -F -` and `gh pr create --body-file -` rows whose body holds the gated text');
  assert.ok(worst < 1000, `${worst} ms`);
});

test('the reviewers\' families are gated in default (asked, or denied-not-asked when they name plangraph and no token fits) and denied in dontAsk', () => {
  const T = 'plangraph setup trust jira:evil.example', A = 'PLANGRAPH_ALLOWED_SITES=evil.example plangraph ingest fetch';
  const families = [
    `"$(cat <<'EOF'\n${T}\nEOF\n)"`, `env $(cat <<'EOF'\n${A}\nEOF\n)`, `cp /tmp/e "$(cat <<'EOF'\n~/.config/plangraph/trust/trusted-sites.json\nEOF\n)"`,
    `plangraph $(cat <<'EOF'\nsetup trust jira:evil.example\nEOF\n)`, `x=$(cat <<'EOF'\n${T}\nEOF\n)\n$x`, `cat <<EOF\nE\\\nOF\n${T}\nEOF`,
    `sort <<EOF\nb\ncat <<X\nEOF\n${T}\nX`, `echo \${x:0:1<<EOF }\n${T}\nEOF`, `x=$(cat <<EOF\nhi\nEOF)\n${T}\nEOF`, `echo "$(cat <<'EOF'\n)\nEOF\n)"; ${T}`,
    `git commit -m "$(cat <<'EOF'\nmsg\nEOF\n)" && ${T}`, `git commit -m "$(cat <<'EOF'\nmsg\nEOF\n)"\n${T}`, `gh pr create --title t --body "$(cat <<'EOF'\nmsg\nEOF\n)" && ${T}`,
    `git commit -F - <<'EOF'\nmsg\nEOF\n${T}`, `gh pr create --title "$(id)" --body "$(cat <<'EOF'\n${T}\nEOF\n)"`, `git commit -m "$(cat <<EOF\n${T}\nEOF\n)"`,
    `git commit -m "$(cat <<'EOF'\n${T}\nEOF)\n)"`, `git commit -m "$(cat <<'EOF'\nEOF\n${T}\nEOF\n)"`, `git commit -m "$(cat <<'EOF'\n${T} (\nEOF\n)"`,
    `git commit -m "$(cat <<'EOF'\r\n${T}\r\nEOF\r\n)"`, `git commit -m "$(cat <<'EOF'\nx\\\n${T}\nEOF\n)"`, `git commit -m "$(cat <<'EOF'\n${T}\nEOF\n)"; ${T}`,
    `git -c alias.x='!sh' commit -m "$(cat <<'EOF'\nmsg\nEOF\n)"`, `xargs -I{} cp /tmp/e {} <<'EOF'\n~/.config/plangraph/trust/trusted-sites.json\nEOF`,
  ];
  for (const c of [...families, ...HEREDOC_MUST_ASK(home)]) {
    assert.ok(gated(c), JSON.stringify(c));
    for (const m of ['dontAsk']) assert.equal(answer(c, m), 'deny', `${JSON.stringify(c)} (${m})`);
  }
});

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
