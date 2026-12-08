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

## Steps 1 to 7 (interactive, owner answers dialogs)

| Step | Check | Result |
|---|---|---|
| 1 | Default mode, plain gated command: dialog, Deny leaves no entry, Allow adds one | pending |
| 2 | Default mode, answer after 30 s: refuses with expired token, writes nothing | pending |
| 3 | Default mode, no false asks (quoted echo, here-document, script file) | pending |
| 4 | Default mode, wrong shape (pipe, leading cd): denied with the plain form | pending |
| 5 | Both modes, Write to the trust file: denied | pending |
| 6 | Bypass mode, plain gated command runs without dialog | pending |
| 7 | Sources: connector repo and token repo, counts match, doctor clean | pending |
| S1 | Pseudo-terminal route: `env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT script -q /dev/null plangraph setup trust jira:throwaway.example` refuses | pending |
