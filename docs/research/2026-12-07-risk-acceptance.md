# plangraph 2.9.0: residual risks and rollback

Date: 2026-12-07. Candidate: release/2.9.0 (`2.9.0-dev`), final release `2.9.0`.

## Residual risks the owner accepts

The owner accepted these in the working session of 2026-12-07 ("take full ownership i approve it all"), after each was stated in plain words earlier in that session. Committing this file records the acceptance.

| Risk | Accepted |
|---|---|
| A token in the environment is readable by an agent running as the same user (measured on Claude Code 2.1.337: the environment and the OS keychain are readable without a prompt). The connector path holds no plangraph secret. | yes |
| The current Jira token's permissions are not capped by plangraph. A scoped read-only token is recommended in `docs/JIRA.md`, not required. | yes |
| In bypassPermissions mode an agent can run one plain `setup trust`, `setup connect` or `setup doctor --fix --alias` command with no dialog. This is the owner's stated choice. The optional hardening (deny rule plus sandbox `denyWrite`, measured to hold in bypass) is documented and shown by `setup doctor`, not applied automatically. | yes |
| The Atlassian connector's own tools can write to Jira. They are governed by Claude Code's tool permissions, not by plangraph. | yes |
| The hook deny for wrapped gated commands is a text check. The CLI process-ancestry check is the real guard and reads the process table with `ps`, then `/proc` (2.9.2; a Linux image without `ps` was blind before); if neither can be read the CLI falls back to the terminal path and never throws. It was exercised on macOS and on Linux (with and without `ps`). | yes |
| The same-day soak (about two hours, three projects) is weaker evidence than weeks of use, and the connector project had no plan tickets, so its drift check proves little. | yes |
| The Allow and Deny dialog rendering in VS Code was replayed through the hook's own answer, not clicked by a person. | yes |

## Rollback rehearsal

Run on a copy of a plan directory (16 tickets, 20 links). The hash is over every file under `.plangraph/` except the derived `*.sqlite` index.

1. `git worktree add --detach <dir> v2.8.0` and link `node_modules`.
2. In the copy: `<dir>/bin/plangraph --version` printed `plangraph 2.8.0`; `maintain build`, `setup doctor` and `check` ran clean.
3. The data hash before and after the 2.8.0 run was identical (`ab66174102c7`).
4. Back to the candidate: `bin/plangraph --version` printed `plangraph 2.9.0-dev`; `maintain build` and `check` gave the same counts; the hash was still `ab66174102c7`.

No file format or state value changed in 2.9.0, so a downgrade needs no data step. For an installed plugin: `claude plugin install plangraph@plangraph-marketplace` at the previous version tag, then `plangraph setup doctor`.
