# 2.9.0 code review

Scope: `git diff 2409fb3..HEAD` over `lib src scripts bin test` (HEAD before this review: 7911c6a1). Reviewed by hand against the spec and plan of 2026-12-07. Probes ran the real `classifyWithOrigin`, `touchesProtectedFile` and the consent hook on sample commands.

## SECURITY (left unfixed on purpose, fix proposed)

### S1 (high): the consent gate is skipped when an agent unsets `CLAUDECODE` and runs the command under a pseudo-terminal
- Fixed: b3ae6ad4. CLI: `consentGate` (`src/commands/shared.ts`) also refuses without a token when a Claude Code process is an ancestor (`lib/consent/ancestry.ts`, `ps -o ppid=,comm=,args= -p PID`, depth 32, an unreadable chain keeps the terminal path and never throws; the real `ps` is read only on the real process environment, tests inject `ctx.procs`). Hook: a wrapped gated command the exact-form matcher did not accept is denied with the plain form (`wrappedGate`, `lib/consent/classify.ts`). Tests: `test/consent-ancestry.test.ts`. Not verified end to end: no tty in the sandbox, so the real pseudo-terminal run was not repeated.
- Where: `lib/trustenv.ts:17` (`insideClaudeCode` reads two environment variables), `src/commands/shared.ts:133` (`if (ctx.stdin?.isTTY) return false;`: the terminal path needs no token), `lib/consent/classify.ts:206-219` (exact-form matcher gives `[]` for every wrapper), `src/commands/consent.ts:158` (`{}` for a non-gated tool call).
- Spec claim at risk: decision 4 says the CLI "fails closed for anything the hook did not see". That holds only while the command still sees `CLAUDECODE` or `CLAUDE_CODE_ENTRYPOINT`, or has no terminal on stdin.
- Path: `env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT script -q /dev/null plangraph setup trust jira:SITE` (or a `python3` `pty` equivalent). The hook answers `{}` for it (checked: both a `script -q /dev/null plangraph ...` form and an `env -u CLAUDECODE plangraph ...` form give `{}` in bypassPermissions). The CLI then sees no Claude Code marker and a terminal on stdin, takes the terminal path, and trusts the site with no dialog and no token. Before Task 6 the wrapper heuristics (`env`, `script`) asked or denied this text.
- Verified: inside Claude Code without a terminal the CLI refuses (`CLAUDECODE=1`), and the hook returns `{}` for the wrapper forms. NOT verified end to end: the pseudo-terminal run itself, because this sandbox has no tty (`script: tcgetattr/ioctl: Operation not supported on socket`). The reading of `shared.ts:133` is direct, so treat it as real until a run on a machine with a tty shows otherwise.
- Proposed fix: keep the exact-form matcher for the token and the allow, and add one narrow deny in the hook: a Bash command that holds the word `plangraph` or `entry.js` and the words `setup` then (after options) `trust`, `connect` or `doctor`, and that the exact-form matcher did not accept, gets `deny` with the plain form. That is a text check, so it is a convenience layer only. The real fix is in the CLI: do not treat a terminal as a person when the parent process chain holds a Claude Code process (a pseudo-terminal answers any prompt, so a typed confirmation alone is not enough). Needs an owner decision; not applied.

### S2 (medium, by design): a plain gated command runs with no dialog in bypassPermissions
- Where: `src/commands/consent.ts:197`.
- Spec decision 6 states this as the owner's choice. In bypass an agent can trust any site, connect any host or approve any alias with one plain command. The hardening (deny rule plus sandbox `denyWrite`) is documented, not applied.
- Decision: rejected (intended). Listed because it is the largest standing exposure after S1.

### S3 (low): the stale-token strip spends any unspent token
- Where: `src/commands/consent.ts:157` (`consumeConsentToken(stale[2], env)` has no `expect`).
- A command ending in ` --consent <32 hex>` makes the hook spend that token, including one for a dialog the person is still looking at. Effect: that dialog's command then refuses and is retried; no credential reaches a site. The agent must read the 0700 token directory, which it can as the same user.
- Decision: rejected (denial of service on a 30 second token; the retry path mints a new one).

## Findings

| # | Severity | Where | Finding | Decision |
|---|---|---|---|---|
| F1 | medium | `test/helpers/consent-shapes.ts` (deleted HEREDOC_MUST_ASK rows), `test/consent-classify.test.ts` | Task 6 deleted the here-document corpus that also pinned `touchesProtectedFile` (a here-document feeding a shell, interpreter, git alias or `eval` a write into the trust files). The reader still has that code and nothing tested it. | Fixed now: ec1e3e82 restores nine cases plus a harmless one as a regression test. |
| F2 | low | `test/jira-two-sources.test.ts:35-37` | The drift assertion only forbade a few words and accepted exit 0 or 1, so it passed whether or not drift was attributed per system. | Fixed now: 01bfb924. Site A also fetches `T-9` (not in the plan); the test requires `jira:site-a: 2 fetched, 1 linked ..., 1 fetched only` and `jira:site-b: 1 fetched, 1 linked ..., 0 fetched only`. |
| F3 | low | `src/commands/consent.ts` (old line 171 `gated.length > 1`, `brief`), `test/helpers/consent-shapes.ts` (HEREDOC_MUST_ASK, HEREDOC_PREFIXES, CP5) | Dead code: `classifyWithOrigin` returns at most one gate, so the branch and `brief()` were unreachable; the two helper exports had no readers. | Fixed now: 00d5f9d4. `attached` now tests `lone !== null` (same meaning). |
| F4 | low | `src/commands/consent.ts:90`, `lib/consent/classify.ts:26,57-60,197,275` | More leftovers of the heuristics: `Classification.env` is never set, so the `c.env` branch of `what()` and the `lone.env === undefined` tests are dead; `TRUST_ENV` and `TRUST_ENV_IN_TEXT` serve only `shellAlias` inside `unsure`; `classifyAll` and `classifyCommand` are used by tests only. | Fixed: 44fcd904 (`Classification.env`, the `c.env` branch and the `lone.env` tests removed; `classifyAll` moved into the tests; `TRUST_ENV` and `TRUST_ENV_IN_TEXT` stay, still reachable through `unsure` and `shellAlias`). |
| F5 | low | `src/commands/consent.ts:197`, CLI refusal text `src/commands/shared.ts:131` | A gated command in any non-exact form (`PLANGRAPH_DIR=. plangraph ...`, `node --no-warnings entry.js ...`, `plangraph --json setup trust ...`, a chain) now gets `{}` from the hook and a generic CLI refusal, where before the hook denied with the working form. Fails closed, but the agent no longer gets the exact form up front. | Fixed: b3ae6ad4 (the narrow deny of S1 brings the form hint back). |
| F6 | low | `lib/jira/snapshot.ts:70-79` (`pointsValue`) | An entry whose `id` matches `storyPointsField` returns its value even if it is not a number, so the display-name fallback is never tried; and when `storyPointsField` names one field but another entry is called exactly `Story Points`, the fallback can read a different field than configured. The measured case (one `Story Points` entry, a number) is correct. | Fixed: 2dcafb76 (owner rule: a configured id is authoritative; the exact name is read only when the issue lacks that id; top-level configured id also beat the name entry before, now fixed). |
| F7 | low | `test/verify-gate.test.ts` (+6 lines), `lib/graph/blockers.ts:108-112` | The count test covers one repeated reason only. Mixed reasons, the `+n` overflow of distinct reasons and `verdict` counted next to `open` are not pinned. The code reads correct: counts per distinct reason in first-seen order, overflow counts distinct reasons. | Fixed: d14a6d30 (tests only; blockers.ts unchanged). |
| F8 | info | `lib/consent/token.ts` (`TOKEN_TTL_MS = 30_000`) | A person who answers the dialog after 30 seconds gets a refusal that says the token expired, and must retry. | Rejected: spec decision 5 chose the short window because a denied ask cannot be revoked. |
| F9 | info | `lib/consent/classify.ts:156-190` (`CANONICAL`, `withoutMessage`) | Here-document shape handling stays in the file. | Rejected: `touchesProtectedFile` still uses it so commit and PR bodies are not read as commands; the spec removes the guessing for the gated-command match, not this. |
| F10 | info | `lib/consent/classify.ts:206-219` | `plangraph setup trust` with no target, or with `--list`, is classified as trust with no target; the hook denies with the shape message where the CLI would say usage. | Rejected: harmless, both refuse. |

Checked, no finding: `hooks/hooks.json` matcher includes `MultiEdit`. Plain forms classify (probe): bare, quoted, `2>&1`, `--json` before or after `trust`, `/path/plangraph`, `node PATH/entry.js`, `doctor --fix --alias X` in either order and `--alias=X`, `connect` with `--jql-file`. Forms that must not classify and do not: `--help`, `doctor` without `--fix`, `echo plangraph setup ...`, pipes, `npx`, env prefix, `--option=value` on connect (gives a connect naming no site, so denied). A trailing `# comment` classifies but the re-read in `withConsentToken` refuses to attach a token, so it is denied, never run. Non-asking modes: every ask becomes a deny; Write, Edit, MultiEdit and NotebookEdit on the trust files are denied in all modes; a Bash write to them keeps the ask. Deleted `consent-script.test.ts` pinned script-file scanning, which the spec removes. Token TTL comments updated in token.ts and shared.ts.

## Counts

- SECURITY: 3 (S1 high, S2 medium by design, S3 low).
- Other: F1 medium, F2-F7 low (6), F8-F10 info (3). F1, F2, F3 fixed; F4-F7 later; F8-F10 rejected.
- Overall: high 1, medium 2, low 7, info 3 (S1-S3 plus F1-F10 = 13 findings; low counts S3, F2-F7).

## Tests run for the fixes

`node --test test/jira-two-sources.test.ts`; `node --test test/consent-*.test.ts` (104 pass before F1); `node --test test/consent-classify.test.ts` (24 pass); `node scripts/typecheck.ts` (0 errors). No `npm test`, no golden test.
