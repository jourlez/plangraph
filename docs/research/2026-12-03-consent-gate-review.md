# Consent gate review, plangraph 2.5.1 (2026-12-03)

> Superseded in part by 2.9.0 (CHANGELOG.md): the script-following heuristics reviewed here were removed, and a Write to the trust file is denied in every mode. The consent token lives 30 seconds, not 120.

Scope: the PreToolUse hook (`src/commands/consent.ts`, `lib/consent/classify.ts`), the consent token (`lib/consent/token.ts`) and the gate in the command (`consentGate`, `src/commands/shared.ts`). Method: read the code, then run the hook and the real CLI against a temporary config directory (`PLANGRAPH_CONFIG_DIR`, a scratch `HOME`, no `CLAUDECODE`). Nothing touched `~/.config/plangraph` or any real repository.

## Verdict

"Safe after the user clicks Allow" is **not** established, and for an agent that runs as the same OS user it cannot be. What holds: the gate stops plangraph's own commands from granting trust, approving an alias or connecting a site without a dialog, and it stops an accidental or naive attempt. What does not hold: it does not stop a script the agent writes, because that script runs as you and the hook never reads its body.

## Verified

| Question | Result | How |
|---|---|---|
| Token bound to the exact command string? | **No.** Bound to action (`trust T`, `alias NAME`, `connect T ALIAS`) plus the real path of the folder. The JQL and the credential variable names are not part of the binding. | `token.ts` header and `consumeConsentToken`; `connectBinding` in `lib/consent/connect.ts` |
| Expires after 120 s? (2.5.1; 30 s since 2.9.0) | Yes. 121 s refused, 119 s accepted. | probe2: `expired 121s: false`, `age 119s: true` |
| Single use? | Yes. Second consume refused. A mismatching presentation also spends the token. | probe2: `first: true second: false`; `wrong action: false`; `other cwd: false` |
| Dialog text equals what runs? | For the 56 shapes that got a token out of 334 tried (quoting, `#`, `2>&1`, `&`, `;`, `\|`, tabs, `=ls`, `^x`, `%1`, `{a,b}`), the rewritten command's words equal the original's words plus `--consent TOKEN` in bash and in zsh. 0 mismatches. This compares the two commands, not the shown text against the shell's expansion: `--jql =ls` in zsh expands to `/bin/ls` in both. That only matters for `--jql`, the one option that is not a trust subject; a bad host or alias is refused by the shape check. | `scratchpad/probe.ts` (differential, not committed) |
| Can the model mint a token? | **Yes, by a script.** A token file written by hand (`{"v":1,"created":now,"action":"trust jira:evil.example","cwd":REAL}`, mode 0600) is accepted, and the real CLI wrote `{"targets":["jira:evil.example"]}`. The hook answered `{}` (no dialog) for `Write /tmp/x.sh` with that body and for `bash /tmp/x.sh`. Inline forms (`python3 -c`, `node -e`, `printf >` into the config dir) do get an `ask`, because the classifier is heuristic. | probe2, `e2e.sh` against a temporary config dir. The same path inside Claude Code was **not** run, because that would write the real config directory |
| After Deny, is the token revoked? | No. It stays on disk until 120 s pass. Using it still needs a command the hook does not see, so it is the same class as the previous row. | `token.ts` header; code reading |
| Which commands send credentials or write trust state? | Writers of trust or registry state: `setup trust`, `setup connect`, `setup doctor --fix --alias`. All three call `consentGate`. `grep` found no other caller of `trust()`, `approveAlias` or `writeAliasEntry`. Credentials are read in one place (`tenantCredentials`), which needs a trust proof. | `grep` of `src/` and `lib/` |
| Permission modes in the hook | `default`, `plan`, `acceptEdits`, `auto`, `bypassPermissions` give `ask` plus a token. `dontAsk`, an unknown mode and an absent mode give `deny` with no token. | probe3 |
| Does the 2.5.1 quote fix let anything through? | Not in the 334 shapes. `$`, backtick, backslash, `!`, newline stay rejected unless inside single quotes. `[ ] * ? { } ~` are accepted only inside quotes (inside double quotes for the last six), where both shells treat them as literal. A command with `;`, `&&`, `\|`, `&`, `<<`, a trailing `#` comment or `$(...)` outside quotes gets no token. | probe, `withoutLiterals` |

## Not verified

- The live dialog in `auto` and `dontAsk`. The hook's answer is verified; what Claude Code then shows is not. Expected for `dontAsk`: the hook denies, no dialog.
- Whether Claude Code applies the hook's `updatedInput` identically in every mode. Row J of the spike covers bypass for one command only.
- Shells other than bash and zsh, and zsh with non-default options.
- A script that the model writes and the hook cannot see, run **inside Claude Code** against the real config directory.

## What no code in this repository can fix

An agent in bypass mode can write a file and run it. The hook sees only the text of the tool call; the body of the file is plain text to it. The token, the trust list and the registry are files owned by the same user. To close this, the trust decision has to live outside the agent's reach: the root-owned organisation allowlist (`plangraph-allowed-sites.json` in the managed directory) already does. Claude Code's documented controls that hold in bypass are admin-level: managed `permissions.disableBypassPermissionsMode: "disable"`, managed deny and ask rules, and `sandbox.filesystem.denyWrite` (OS-enforced, covers Bash children, not the Write tool). A plugin cannot ship these; permission rules in a plugin are not documented (docs read 2026-12-03).

## Possible follow-ups (owner decision, none built)

1. Bind the token to a digest of the whole command, so a token read from the directory cannot be spent on different arguments. Small change; it does not stop a forger.
2. Spend the token when the dialog is denied. Needs a `PostToolUse` or `PermissionDenied` hook; not documented for plugin hooks in the spike.
3. Scan `Write` content and script files for the gated commands. Adds false positives; still a heuristic.

## Research and probe, 2026-12-03 (step 0 of the follow-up plan)

Docs (code.claude.com permissions, permission-modes, mcp, hooks): a hook `deny` holds in bypass; a hook `ask` in bypass is not stated; a hook `allow` does not override deny or ask rules. MCP tools whose `tools/list` entry has `_meta["anthropic/requiresUserInteraction"] = true` are prompted "in any mode, including bypassPermissions", and a hook `allow` or an allow rule does not skip the prompt. The docs do not say whether this applies to plugin-bundled servers, nor what the prompt shows.

Probe (throwaway plugin with one stdio MCP server, two tools, one marked; headless `claude -p`, native binary 2.1.334, allow rules set for both tools):

| Mode | unmarked tool | marked tool |
|---|---|---|
| default | ran | blocked ("MCPTool requires permission") |
| acceptEdits | ran | blocked |
| auto | ran | blocked, with and without the allow rule |
| dontAsk | ran | denied by the mode |
| bypassPermissions | not run | not run |

Proved: for a plugin-bundled server the marker is honoured and an allow rule does not skip it. Not proved: the interactive dialog text and whether it shows the arguments; bypass.

## Decision on rank 1 (MCP-prompted approval), and what was built instead

Rank 1 was conditional on the marked-tool prompt showing the site and alias. Headless runs cannot show that (nobody answers), and the docs are silent, so it is **not verified**; it is not built. Two more facts weigh against it: the existing plangraph MCP server is read-only and off by default, and a token minted for a marked tool is still a file the same user can write, so it does not stop a determined same-user agent either. The hook's dialog already shows the full command (row J of the spike), which an MCP prompt may not.

(Removed in 2.9.0; `bodyOfWrite` and `runsGatedScript` no longer exist in `lib/consent/classify.ts`, and `test/consent-script.test.ts` is gone. The hook matches exactly one plain gated command.) Built at 2.5.1 instead, in the hook (`lib/consent/classify.ts` `bodyOfWrite`, `runsGatedScript`; `test/consent-script.test.ts`): a Write, Edit, MultiEdit or NotebookEdit whose added text, or a script a command runs (`bash x.sh`, `./x.sh`, `node x.js`, `python3 x.py`, `source x.sh`), holds a gated action or names the trust files, the consent directory or the registry now asks (denies in `dontAsk`), in bypass too. Documentation files are skipped; the first 256 KiB of a file are read. This closes the plain "write a script, run it" route the review found. It does not close a script that builds the command from pieces, a file changed between the check and the run, or an agent that writes the files directly with a tool the hook does not see. The only boundary independent of the agent remains the root-owned allowlist and Claude Code's managed settings (`permissions.disableBypassPermissionsMode`, deny rules, `sandbox.filesystem.denyWrite`); a plugin cannot ship them.
