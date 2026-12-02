# Site-keyed trust and in-editor consent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a whole team connect Jira, GitHub and Confluence to plangraph entirely inside Claude Code in VS Code: one human click (Claude Code's own Allow/Deny dialog), or none when the organisation pre-approved the site, with no terminal step, no token in any file and no host in committed config.

**Architecture:** Trust moves from "one list per repository root" to "one list per user, keyed by site", plus an optional root-owned organisation allowlist. The human gate becomes a Claude Code `PreToolUse` hook that answers `ask` (a dialog showing the site and the repository) for every command that would grant trust or approve an alias. One new command, `setup connect`, writes the user-level registry entry and the approval in one gated step, so the committed config keeps only an alias name. Error messages name the exact command to run.

**Tech Stack:** Node 26 TypeScript run directly (no build), `node --test`, biome, tsc, lefthook, knip, GitHub Actions. Claude Code plugin hooks (`hooks/hooks.json`).

**Spec:** this document, plus the design in the owner's conversation of 2026-12-01 (summarised under Global Constraints). Existing behaviour to read first: `docs/JIRA.md` ("Several companies, several Jira sites", "Approving an alias"), `SECURITY.md`, `lib/fetch/trust.ts`, `src/commands/plan.ts:277-303`, `src/jira-tenant.ts`.

## Global Constraints

- A repository (its committed files) can never choose where credentials go: no committed host, cloud id or credential reference is ever used for a request unless the site is trusted by the user or the organisation allowlist.
- A human, never an agent, grants trust or approves an alias. Inside Claude Code the only accepted human act is the Claude Code permission dialog produced by the consent hook.
- Outside Claude Code (CI, plain terminal) keep today's rules: the interactive terminal prompt for approval, and the organisation allowlist or `PLANGRAPH_ALLOWED_SITES` for non-interactive runs.
- Fail closed: any unreadable, symlinked, oversized, malformed or user-writable trust or allowlist file trusts nothing.
- No secret is ever read into output, logs, files or error text. No network or model call is added.
- No backward-compatibility shims (owner decision): old per-repository trust files are not read after this change.
- Public and private repositories behave identically.
- Gates unchanged and not lowered: `npm run validate`, `npm run knip`, coverage floors, mutation job, shellcheck, actionlint. Every commit passes the hook; never `--no-verify`.
- Commit messages: `<type>(<scope>): <subject>` with a body, no AI co-author trailer.

## Review Focus

1. **Host spelling.** `jira:ecowork`, `jira:EcoWork.atlassian.net`, `jira:ecowork.atlassian.net.`, and `jira:ecowork.atlassian.net:443` must resolve to one canonical host, and a bare tenant that matches a known registry host must be refused with the full command (Task 6).
2. **Hook bypass by command shape.** `plangraph setup trust X` reached through an absolute path, `node .../entry.js`, an env prefix, `bash -c "..."`, `&&` or `;` chains, or a pipe must all raise the dialog (Task 3).
3. **Permission mode that cannot ask.** In `bypassPermissions` (or when the hook input names no mode) the hook must deny with an instruction, not silently allow (Task 3).
4. **Allowlist file the user can write.** A user-writable or non-root-owned allowlist is ignored and reported, never honoured (Task 2).
5. **Agent edits the trust files directly.** `Write`/`Edit`/shell redirection into the trust store or `jira-sites.json` must raise the dialog or be denied (Task 3).

---

### Task 0: Verify the Claude Code facts the design rests on (gate)

**Files:**
- Create: `docs/research/2026-12-01-consent-gate-spike.md`

**Interfaces:**
- Produces: a verdict table the later tasks quote. If row A is "no", stop: report to the owner, do not build Tasks 3-5.

- [ ] **Step 1: Read the current Claude Code hooks and permissions documentation** (use the `claude-code-guide` agent or the official docs) and answer in the file, each with a quoted source line and date:
  - A. Can a plugin-shipped `PreToolUse` hook return `hookSpecificOutput.permissionDecision: "ask"` with a reason, and does the VS Code extension show it as an Allow/Deny dialog?
  - B. Does an `ask` from a hook override a user `allow` rule? What happens in `bypassPermissions` mode, and does the hook input carry a `permission_mode` field?
  - C. Can a hook rewrite the command (`updatedInput`)?
  - D. Where is the managed-settings directory on macOS and Linux, and is it root-owned?
  - E. Does the Atlassian connector path of `ingest fetch` (`src/tracker-factory.ts`, `src/fetch-runners.ts`) need any token in the environment?
- [ ] **Step 2: Prove A and B with a throwaway hook** in a scratch plugin directory: a hook that always answers `ask`, run through Claude Code in VS Code on a harmless command. Record what the person saw.
- [ ] **Step 3: Write the decision** at the top of the file: "design holds", "design holds with change X", or "design fails, because Y".
- [ ] **Step 4: Commit** `docs(research): verify the consent-gate assumptions`.

### Task 1: Site-keyed trust store

**Files:**
- Modify: `lib/fetch/trust.ts`, `src/commands/trust.ts`, `src/commands/sync-fetch.ts` (the `gate` call), `src/commands/takeover.ts`
- Test: `test/fetch-trust.test.ts`, `test/trust-command.test.ts`, `test/trust-kills-jira-registry.test.ts`, `test/trust-kills-jira-tenant.test.ts`, `test/sync-fetch-command.test.ts`

**Interfaces:**
- Produces in `lib/fetch/trust.ts`:
  - `canonicalTarget(target: string): string | null` lower-cases the host, strips a trailing dot and a default port, returns `null` when the shape is invalid.
  - `isTrusted(target: string, env?: Env): boolean` (no `root` parameter any more).
  - `trust(target: string, env?: Env): string` returns the file written.
  - `trustFile(env?: Env): string` is `<trustDir>/trusted-sites.json`, mode 0600, shape `{ "targets": string[] }`.
- Consumes: `writeAtomicSafe`, `readCapped` (unchanged).

- [ ] **Step 1: Write failing tests** in `test/fetch-trust.test.ts`: (a) trusting `jira:Ecowork.Atlassian.net.` makes `isTrusted('jira:ecowork.atlassian.net')` true; (b) trust recorded from one repository root is honoured from another (the same user list); (c) a symlinked file, a file over 1 MiB, one bad entry, and `{"targets":"x"}` all return false; (d) `canonicalTarget('jira:ecowork')` returns `jira:ecowork` (a bare tenant stays distinct, Task 6 handles the hint).
- [ ] **Step 2: Run** `node --test test/fetch-trust.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the new signatures in `lib/fetch/trust.ts`; delete the per-root `trustFile(root)` and `realOf`. One line of approach: keep `load` and `targetOk` as they are, drop the root check.
- [ ] **Step 4: Update the callers** (`trustCmd` in `src/commands/trust.ts`, `gate` in `src/commands/sync-fetch.ts`) and the four related tests to the new signatures.
- [ ] **Step 5: Run** `npm test`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(trust): key fetch trust to the site, not the repository root`.

### Task 2: Organisation allowlist

**Files:**
- Create: `lib/fetch/allowlist.ts`
- Modify: `lib/fetch/trust.ts` (`isTrusted` consults it)
- Test: `test/fetch-allowlist.test.ts`

**Interfaces:**
- Produces: `readAllowlist(env?: Env): { sites: string[]; problems: string[] }`. Sources, merged: the file `plangraph-allowed-sites.json` (`{ "sites": string[] }`) in the Claude Code managed directory (path from Task 0 row D; overridable with `PLANGRAPH_MANAGED_DIR` for tests), and `PLANGRAPH_ALLOWED_SITES` (comma separated, for CI).
- The file counts only when it is a regular file, not a symlink, owned by root (uid 0) or not writable by the current user, under 64 KiB; otherwise it is ignored and a problem line is returned.

- [ ] **Step 1: Write failing tests**: a root-owned fixture file allows its sites; a user-writable one is ignored with a problem; the env variable allows; a symlink is ignored; entries pass through `canonicalTarget`.
- [ ] **Step 2: Run** `node --test test/fetch-allowlist.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `readAllowlist`; make `isTrusted` return true for any canonical target in it. Ownership is checked with `fs.lstatSync`; tests inject a stat function instead of needing root.
- [ ] **Step 4: Run** `node --test test/fetch-allowlist.test.ts test/fetch-trust.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(trust): honour an organisation allowlist of sites`.

### Task 3: Consent hook (the in-editor approve button)

**Files:**
- Create: `lib/consent/classify.ts`, `src/commands/consent.ts`
- Modify: `hooks/hooks.json` (add `PreToolUse`), `src/registry.ts` or wherever commands register (add `maintain consent-hook`)
- Test: `test/consent-classify.test.ts`, `test/consent-hook.test.ts`

**Interfaces:**
- Produces in `lib/consent/classify.ts`: `classifyCommand(command: string): { kind: 'trust' | 'approve-alias' | 'connect' | 'none'; target?: string; alias?: string }` (splits on `;`, `&&`, `||`, `|`, newlines, unwraps `bash -c`/`sh -c`, finds `plangraph`, a path ending in `plangraph`, or `entry.js` followed by `setup trust|doctor --fix --alias|connect`).
- Produces in `lib/consent/classify.ts`: `touchesProtectedFile(toolName: string, input: Record<string, unknown>): boolean`: true for `Write`/`Edit`/`NotebookEdit` paths, and `Bash` commands with a redirection or `tee`/`cp`/`mv`/`sed -i` target, inside the trust directory or at `jira-sites.json`.
- Produces in `src/commands/consent.ts`: `consentHook(stdin: string): string` takes the hook's JSON input and returns the hook's JSON output: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"<text>"}}`, or `"deny"` with a reason, or an empty object for `none`.
- The reason text names the site, the repository folder, and says that approving lets plangraph send the person's credentials to that site.
- Mode rule: if `permission_mode` is `bypassPermissions` or absent, answer `deny` with "switch to a mode that asks, then retry".

- [ ] **Step 1: Write failing tests** for `classifyCommand`: the shapes in Review Focus 2, plus negatives (`plangraph status`, `echo "setup trust x"`).
- [ ] **Step 2: Write failing tests** for `consentHook`: ask for a trust command with the host in the reason; deny in bypass mode and with no mode; ask for a `Write` into `~/.config/plangraph/trust/x.json`; empty output for `Read`.
- [ ] **Step 3: Run** `node --test test/consent-classify.test.ts test/consent-hook.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement** both modules; register `maintain consent-hook` reading stdin and printing the JSON. Add to `hooks/hooks.json` a `PreToolUse` entry with `matcher: "Bash|Write|Edit|NotebookEdit"` running `node ${CLAUDE_PLUGIN_ROOT}/src/entry.js maintain consent-hook`, timeout 5.
- [ ] **Step 5: Run** `npm test`. Expected: PASS.
- [ ] **Step 6: Manual proof in VS Code** (record in the spike file): install the local plugin, ask Claude to trust a fake site; the dialog appears, Deny blocks, Allow runs.
- [ ] **Step 7: Commit** `feat(consent): ask the person in Claude Code before trust is granted`.

### Task 4: Alias approval through the same gate

**Files:**
- Modify: `src/commands/plan.ts:277-303` (`doctor --fix --alias`), `lib/consent/classify.ts`, `src/commands/consent.ts`
- Test: `test/jira-alias.test.ts`, `test/consent-hook.test.ts`

**Interfaces:**
- Produces: `mintConsentToken(env?: Env): string` and `consumeConsentToken(token: string, env?: Env): boolean` in `lib/consent/token.ts`: a random 128-bit token stored in `<configdir>/consent/<token>` (0600), valid 120 seconds, single use.
- Behaviour: inside Claude Code, `doctor --fix --alias NAME` requires `--consent <token>`; the consent hook, on `approve-alias`, returns `ask` and, via `updatedInput` (Task 0 row C), appends `--consent <token>` to the command. Outside Claude Code the terminal prompt is unchanged.

- [ ] **Step 1: Write failing tests**: token single use; expired token refused; inside Claude Code without a token the command refuses and writes nothing; with a valid token it approves; outside Claude Code the TTY path still works.
- [ ] **Step 2: Run** `node --test test/jira-alias.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the token module and the hook branch; keep the host-typing prompt for the terminal path.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(consent): approve an alias through the Claude Code dialog`.

### Task 5: `setup connect` (one gated step, no host in the repository)

**Files:**
- Create: `src/commands/connect.ts`
- Modify: `lib/jira/registry.ts` (writer for one `projects`/`aliases` entry), `src/jira-tenant.ts`
- Test: `test/connect-command.test.ts`

**Interfaces:**
- Produces: `plangraph setup connect jira --host H --jql Q --alias NAME [--email-env E --token-env T]` and the same for `github`/`confluence` targets. Effects, in order: validate; trust the site (Task 1); write the user registry entry (`aliases.NAME` with host, jql, credentials names) and the repository approval (Task 4 token rules); rewrite the committed `jira` block to `{ "tenant": "NAME" }` only, dropping any host and `jql`.
- Produces in `lib/jira/registry.ts`: `writeAliasEntry(name: string, entry: AliasEntry, root: string, env?: Env): string` (atomic, 0600, keeps other content).
- The query lives in the registry entry; resolution already merges alias fields over committed ones.

- [ ] **Step 1: Write failing tests**: after `setup connect`, the committed config holds only `tenant`; `ingest fetch` resolves the host and query from the registry; a repository whose committed config names a different host still cannot use the credentials; invalid host or alias writes nothing.
- [ ] **Step 2: Run** `node --test test/connect-command.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the command and the writer; classify `setup connect` as kind `connect` in Task 3 so it raises the same dialog.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(setup): connect a tracker in one gated step`.

### Task 6: Messages that name the exact command

**Files:**
- Modify: `src/commands/takeover.ts:227` and `:412`, `src/commands/trust.ts`, `src/commands/sync-fetch.ts`
- Test: `test/takeover-trust-message.test.ts`, `test/trust-command.test.ts`

**Interfaces:**
- Behaviour: when fetch is skipped for trust, the takeover report and its question print `plangraph setup connect jira --host <host> ...` or `plangraph setup trust <canonical target>` using the host from config or registry; `setup trust jira:<bare>` where `<bare>` is a prefix of a known registry host answers exit 2 with "did you mean jira:<full host>".

- [ ] **Step 1: Write failing tests** for both messages, using fixtures with the host `acme.example`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** Keep the "give the plugin tracker access" question but append the exact command.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `fix(takeover): say which command grants the missing trust`.

### Task 7: Fetched Jira items reach the graph (investigation, then fix)

**Files:**
- Create: `docs/research/2026-12-01-fetch-to-graph.md`
- Modify: whichever module the investigation names (start in `src/commands/sync-fetch.ts`, `lib/graph/provider.ts`, `src/commands/takeover.ts` step `identities`)
- Test: `test/sync-fetch-graph.test.ts`

**Interfaces:**
- Observed on nugora: `ingest fetch` reported 1677 items, yet `plangraph status` still showed 1518 tickets and 0 people, and `identities` listed four unmapped assignees.

- [ ] **Step 1: Reproduce** with a fixture of 3 issues and a 2-task plan; record counts before and after `ingest fetch` and `maintain build`.
- [ ] **Step 2: Find which command turns fetched observations into ticket nodes**, or that none does; write the finding and the intended behaviour in the research file.
- [ ] **Step 3: Write the failing test** for that behaviour (issues with keys present in the plan update the matching tickets; unknown keys are added; assignees surface as people candidates).
- [ ] **Step 4: Implement, run `npm test`, commit** `fix(fetch): make fetched issues part of the graph`.

### Task 8: Team documentation, release

**Files:**
- Create: `docs/TEAM-SETUP.md`
- Modify: `docs/JIRA.md`, `SECURITY.md`, `docs/STABILITY.md`, `CHANGELOG.md`, `package.json` and plugin manifests (version 2.5.0)

**Interfaces:**
- `docs/TEAM-SETUP.md` holds the roles table: admin (allowlist file, once), developer who fetches (connect, once), developer who reads (nothing), CI (`PLANGRAPH_ALLOWED_SITES`), and the public-versus-private rule (identical).

- [ ] **Step 1: Write the docs**, including the threat statement and the limit: an agent with shell access outside Claude Code is not stopped by the hook (state it, do not hide it).
- [ ] **Step 2: Remove stale statements** in `docs/JIRA.md` ("approve it yourself in an interactive terminal" inside Claude Code) and `docs/STABILITY.md` (per-repository trust).
- [ ] **Step 3: Run the full gate** `npm run validate && npm run knip && npm run compat`. Expected: all pass.
- [ ] **Step 4: Open a draft pull request, wait for CI green on the exact commit, then merge and tag `v2.5.0`.** Verify `git log` before pushing the tag.
- [ ] **Step 5: Commit** `docs(release): 2.5.0 team setup and consent gate`.

---

## Self-review

- **Spec coverage:** one in-editor click (Tasks 3, 4), site-keyed trust (1), organisation allowlist (2), committed config holds only an alias (5), exact commands in messages (6), fetched tickets reach the graph (7), public equals private (Global Constraints, 5), team documentation and release (8), verification of unproven claims (0).
- **Open risk the owner must know:** the hook stops an agent inside Claude Code, not a process outside it; Task 0 decides whether the whole design stands.
- **Types:** `canonicalTarget`, `isTrusted(target, env)`, `trust(target, env)` are used with the same signatures in Tasks 1, 2, 5, 6; `AliasEntry` is the existing type in `lib/jira/types.ts`.
