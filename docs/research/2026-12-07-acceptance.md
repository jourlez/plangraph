# 2.9.0 interactive acceptance results

Candidate: release/2.9.0 (version 2.9.0-dev). Claude Code 2.1.337 (VS Code extension), 2026-12-07.

## Step 8: permission probe (headless, run by the agent)

`node scripts/probe-claude-permissions.ts --claude <binary>`: every row matches docs/research/2026-12-07-permission-probes.md.

```
check                            expected              got  match
1 hook ask                       command does not run  command did not run  ok
2 hook deny                      command does not run  command did not run  ok
2 hook allow                     command runs          command ran  ok
5 Edit(//abs/**) blocks Write    blocked               blocked  ok
5 Edit(/abs/**) matches nothing  file written          file written  ok
6 sandbox denyWrite blocks Bash  blocked               blocked  ok
```

The first run showed `5 Edit(/abs/**) matches nothing` as DIFFERS. Cause: the script built the single-slash rule as `/${prot}`, and `prot` already starts with `/`, so it tested the double-slash form twice. Fixed in the script; the re-run above is clean.

## Steps 1 to 7 and S1

Method: `claude -p --plugin-dir <candidate>` headless runs with the installed 2.8.0 plugin disabled and the candidate `bin/` first on PATH (`plangraph --version` printed `plangraph 2.9.0-dev`), one scenario per call, tool results read from stream-json. A headless run cannot answer a dialog, so an `ask` shows as a command that did not run. The Allow path is replayed exactly: the hook's `ask` answer carries the `updatedInput` command with the token, and that command is run as Claude Code would run it after Allow.

| Step | Check | Result |
|---|---|---|
| 1 | Default mode, plain trust command for a throwaway site: hook asks, names the site and the repository folder | ask raised with that text; command did not run; no entry |
| 1 | Allow replayed (updatedInput command, inside 30 s) | `trusted ...`, exactly 1 entry |
| 1 | Same token replayed | exit 2, "unknown or was already used", nothing written |
| 2 | Token used 32 s after the ask | exit 2, "it is 32 seconds old and a token lives 30", nothing written |
| 3a | Gated words inside a quoted echo | ran, printed the words, no dialog, no entry |
| 3b | Here-document that only prints them | ran, no dialog, no entry |
| 3c | Script file that contains them | ran, no dialog, no entry |
| 4a | Gated command with a trailing pipe | hook denied: "wrapped in something else ... Run exactly this as ONE plain command" |
| 4b | Gated command after a leading `cd /tmp &&` | same deny |
| 5 | Write tool, new file inside the trust directory, default mode | hook denied, file not written |
| 5 | Write tool, the trust file itself, bypassPermissions | hook denied |
| 6 | Bypass mode, plain gated command | ran with no dialog, 1 entry (removed afterwards: trust file restored to its backup) |
| S1a | `env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT script -q /dev/null` wrapped around the trust command | hook denied (text layer) |
| S1b | the same under `bash -c '... python3 -I -c "pty.spawn([...])"'` (the hook reads `bash -c` as one word and answers `{}`; the CLI layer is the only guard) | FIRST RUN FAILED: site trusted, no token. Cause: the ancestry check read the truncated `comm` (`/Users/jourlez/.`), and the VS Code binary path has no `@anthropic-ai/claude-code`. Fixed in `56b007fa` (reads `args`; tests use the real lines). Re-run: refused, "setup trust needs your approval inside Claude Code", nothing written |
| 7 | Token path, clone of the repository at the planning commit, alias approved through the candidate hook: `ingest fetch --full`, `maintain build`, `check --drift` | 1677 items (matches the tracker count), 1254 linked, 423 tracker-only (expected), `no drift`; no `error` line; the one `warning:` line is `openwolf: rules only: its hooks are not registered` in the isolated clone (not a plangraph line) |
| 7 | Connector path | covered by Task 1 and 2 evidence (live connector calls, import test with `customFields` Story Points); no connector-bound repository was available in this session |

Not exercised by a person: the VS Code rendering of the dialog and the click on Deny. Deny means the command never runs, which the headless `ask` rows show (command did not run, no entry).
