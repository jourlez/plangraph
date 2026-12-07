# Permission probes (Claude Code 2.1.337)

Date: 2026-12-07. Binary: Claude Code 2.1.337. Mode: headless `claude -p --permission-mode bypassPermissions`, in a throwaway directory. Re-run checks 1, 2, 5 and 6 with `node scripts/probe-claude-permissions.ts --claude PATH` (needs a signed-in session; spends a few cents with haiku; not part of `npm test`).

| # | Check | Measured result |
|---|-------|-----------------|
| 1 | PreToolUse hook returns `ask` in a headless run | The command does not run. |
| 2 | PreToolUse hook returns `deny` / `allow` | `deny`: the command does not run. `allow`: it runs. |
| 3 | `PermissionDenied` and `PostToolUseFailure` hooks after a denied ask or a hook deny | Neither fires. |
| 4 | Hook input and Bash child environment | The hook input carries `session_id`, `tool_use_id`, `permission_mode`. The Bash child environment has no `tool_use_id`. |
| 5 | Deny rule forms | `Edit(//abs/path/**)` blocks the Write tool and simple Bash writes in bypass mode. `Edit(/abs/path)` (single slash) and `Write(...)` are accepted without an error and match nothing. |
| 6 | Sandbox write block | `sandbox.filesystem.denyWrite` blocks Bash writes in bypass mode. `allowUnsandboxedCommands: false` stops the `dangerouslyDisableSandbox` retry. `excludedCommands` did not exempt a command from `denyWrite`. |
| 7 | Sandbox reads, network, sockets, protected settings | A sandboxed command can read the OS keychain and the environment (a dummy keychain item was readable with no prompt). `sandbox.network.allowedDomains` did not block an unlisted domain in bypass mode. `sandbox.network.allowUnixSockets` with an exact path allowed that socket while the default sandbox blocked it. A settings file protected by the same deny rule plus `denyWrite` could not be edited by the Write tool or a Python write. |

## Conclusion

Optional hardening for the plangraph config directory and the user's settings file: the `Edit(//<config-dir>/**)` deny rule, plus `sandbox.filesystem.denyWrite`, plus `allowUnsandboxedCommands: false`. It is optional. A token in the environment stays readable by an agent. See "Optional hardening, measured" in `docs/JIRA.md`.

Checks 3, 4 and 7 were measured by hand and are not in the script.
