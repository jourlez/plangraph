// The environment of this process without the variables that mark a Claude Code session (CLAUDECODE, CLAUDE_CODE_*). A test that passes
// the process environment on to a command (with its own temporary config directory) uses this, so it behaves the same when the suite is
// run from a terminal, in CI or by an agent inside Claude Code: inside Claude Code plangraph ignores the trust variables and reads its
// config only from the account's own directory (lib/trustenv.ts, lib/fetch/trust.ts configRoot), which a test must never touch.
export function outsideClaudeCode(env: Readonly<Record<string, string | undefined>> = process.env): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'CLAUDECODE' && !k.startsWith('CLAUDE_CODE_')));
}
