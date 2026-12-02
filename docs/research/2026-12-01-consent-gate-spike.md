# Consent-gate spike: what Claude Code documents, 2026-12-01

## Decision

**Design holds with changes.** The `PreToolUse` hook with `permissionDecision: "ask"` is documented and covers plugin hooks. Two parts of the design are not proven and need the changes below. One part of the plan's premise (row E) is wrong.

Changes the later tasks must carry:

1. **Row A, live dialog unproven.** The documentation says `"ask"` prompts the user. It does not name the buttons "Allow" and "Deny" in the VS Code extension. This spike was run in a non-interactive session, so nobody saw a dialog. The live proof (Task 0 step 2 and Task 3 step 6) is **still owed by a person in VS Code**. Status: UNVERIFIED in the UI.
2. **Row B, bypass mode undocumented.** The documentation does not say whether a hook runs or an `ask` prompts under `bypassPermissions`. Task 3 therefore keeps its rule: `bypassPermissions` or an absent `permission_mode` gets `deny` with an instruction. `permission_mode` is documented in the hook input.
3. **Row D, no root-ownership guarantee and no custom keys.** Managed-settings paths are documented. Root-only ownership is not stated as a requirement, and arbitrary custom keys are not documented. Task 2 already reads its own sibling file `plangraph-allowed-sites.json` in that directory and checks ownership itself, so it does not depend on either. Keep it that way. Do not put the allowlist inside `managed-settings.json`.
4. **Row E, premise wrong.** `ingest fetch` does not use the Atlassian connector. It uses plangraph's own Jira REST client and needs a credential from an environment variable, a 1Password reference, or the OS keychain. The design goal "connector sign-in replaces the token" is not met by the current code. Tasks 1 to 8 do not depend on it. The owner must decide whether to add a connector path as separate work.

## Verdict table

| Row | Question | Answer | Source |
|---|---|---|---|
| A | Plugin `PreToolUse` hook returns `ask` with a reason; shown as a dialog? | Output shape: yes. Plugin hooks follow the same rules. VS Code button labels and live dialog: not documented, not seen. | hooks: `"ask"` prompts the user to confirm`; `permissionDecisionReason`: "For `"ask"`, shown to the user in the permission prompt." permissions: "That precedence covers hooks in settings files and in a plugin's `hooks/hooks.json`." |
| B | Does hook `ask` override a user `allow`? Bypass mode? `permission_mode` field? | Rules run deny, then ask, then allow. Among hooks: deny > defer > ask > allow. Hook `ask` against a user `allow` rule: not stated. Bypass with a hook `ask`: not documented. `permission_mode` is in the input: `default`, `plan`, `acceptEdits`, `auto`, `dontAsk`, `bypassPermissions`. | hooks: "precedence is `deny` > `defer` > `ask` > `allow`." permissions: "Rules are evaluated in order: deny, then ask, then allow." hooks: `permission_mode` field. |
| C | Can a hook rewrite the command? | Yes: `updatedInput` inside `hookSpecificOutput`, paired with `ask` to show the changed input. It replaces the whole input object. Permission rules are evaluated against the returned input. | hooks: "Replaces the entire input object, so include unchanged fields alongside modified ones." "Combine with `"allow"` to auto-approve, or `"ask"` to show the modified input to the user." |
| D | Managed-settings directory | macOS `/Library/Application Support/ClaudeCode/`, Linux and WSL `/etc/claude-code/`. A `managed-settings.d/` drop-in directory exists. Root ownership is not stated. | managed-settings page. |
| E | Does the Atlassian path of `ingest fetch` need a token? | Yes, a Jira credential. No connector or MCP code on that path. Sources in order: per-site registry entry, per-host environment variables (`JIRA_EMAIL__<TAG>`, `JIRA_API_TOKEN__<TAG>`, `JIRA_OP_REF__<TAG>`), generic variables when allowed, then `op read`, then the OS keychain. | `src/fetch-runners.ts:81-97`, `src/jira-tenant.ts:207`, `lib/jira/credentials.ts:21-65`. |

Matcher `Bash|Write|Edit|NotebookEdit` is valid (letters, digits, `_`, `-`, space, `,` and `|` are allowed in an exact-match list).

## Caveats

- Quotes in rows A to D were taken from a page-text extraction of code.claude.com/docs by a research agent. Spot-check the wording in the live docs before the release notes quote them.
- No throwaway hook was run in VS Code. The hook output shape will be tested locally by piping JSON into `maintain consent-hook` in Task 3; that does not prove the dialog.

## Manual proof still owed (owner, VS Code)

Install the local plugin and ask Claude to run `plangraph setup trust jira:fake.example`. Expected: a permission dialog showing the site and the repository folder; Deny blocks, Allow runs. Also try a session in bypass mode and expect the hook's deny message. Repeat in `auto` mode and in `dontAsk` mode: both are expected to show the hook's deny message ("switch to a mode that asks, then retry"), since the hook counts only `default`, `plan` and `acceptEdits` as modes that ask. Not run yet. Record what was seen below.

- Result: not yet recorded.
