# Changelog

Entries below `[Unreleased]` are history: they name the tool and its files as they were called at the time (`brain`, `bin/brain`, `.brain/`, `BRAIN_*`) and are kept as written.

## [Unreleased]

## [2.10.4] - 2026-12-09

Patch release. No plan file format change, no new state value.

### Fixed
- With Claude Code's sandbox on (what `plangraph setup harden` enables), `plangraph ingest jira pull` and `ingest fetch` always refused with "HTTPS_PROXY ... could redirect or intercept the request that carries your credential", because the sandbox sets proxy variables for every command it wraps. The hardening block now excludes `plangraph ingest jira pull *` and `plangraph ingest fetch *` from the sandbox, so they run without those variables and work from Claude Code. Run `plangraph setup harden --apply` again to pick up the entries (it works from the dialog). The trusted-site list and the approved alias still decide where a credential may go.

## [2.10.3] - 2026-12-09

Patch release. No plan file format change, no new state value. Versions 2.10.0, 2.10.1 and 2.10.2 were tagged but their CI runs failed (knip, the per-file coverage floor and, for 2.10.2, the workflow tests), so none of them passed the release gate; 2.10.3 is the first release since 2.9.2 that does.

### Fixed
- After `setup harden --apply`, `setup doctor --fix --alias` and `setup connect` failed inside Claude Code with "the consent token is not valid: it is unknown or was already used": the sandbox `denyWrite` on the config directory blocked the token claim. The error now says the token directory is not writable, and `setup harden` also excludes `plangraph setup doctor --fix --alias *` and `plangraph setup connect *` from the sandbox. Run `plangraph setup harden --apply` again from your own terminal to pick up the new entries. The consent token still decides the approval.
- The pre-commit related-tests step runs one test file at a time (`--test-concurrency=1`); under parallel load with typecheck and biome, scenario tests in `json-envelope.test.ts` timed out.
- `setup harden` now also excludes `plangraph setup harden --apply` from the sandbox, so approving an alias, connecting and re-applying the hardening all work from the Claude Code dialog after hardening, with no terminal. The consent token still gates it. If your settings were hardened by an earlier version, run `plangraph setup harden --apply` once more from a terminal to pick up the entries.
- `knip` failed on five exports that nothing imports (`BACKUP_SUFFIX`, `MAX_CAPS`, `MAX_CAP`, `NOTE_MAX`, `scenario`); they are no longer exported.
- `src/commands/scenario.ts` fell under the per-file coverage floor in the unit job, because its tests need `uv` and skip there. The command now takes its solver run from the context (`ctx.solve`, like `exec` and `fetch`), and `test/scenario-seam.test.ts` covers every branch with a fake solver.

## [2.10.1] - 2026-12-08

Patch release. No plan file format change, no new state value.

### Fixed
- `maintain card` and `docs report` counted a person-sprint as over cap from its raw load. They now follow the frozen-history rule that `check` uses (a cell binds only when it holds a free ticket with story points), so all three give the same count.
- `scenario` kept only the first links of an INFEASIBLE explanation and dropped the solver's cause. The note now says when a link needs a free producer before a frozen consumer, and when a Done consumer needs a producer that is not Done (drop that `needs` link or close the producer).
- The 2.10.0 acceptance report named the tracker tenant; it is now written as `TENANT`.

## [2.10.0] - 2026-12-08

No plan file format change, no new state value (docs/STABILITY.md).

### Added
- `plangraph scenario --caps 40,60,100`: compare capacity scenarios through the solver without editing the plan; one row per capacity (end sprint, owner changes, notes).
- `plangraph setup harden`: prints the optional Claude Code settings block; with `--apply` it merges it into your user settings file behind the approval dialog, keeping a backup (the fourth gated form).
- `graph --format mermaid|dot`: exports every edge among the reached nodes; Mermaid refuses above 500 edges or 50000 characters, DOT warns above 5000 edges; ignored with `--json`.
- `maintain units --stale --open-producers`: limits the audit units to stale tickets with an open producer and prints both counts.
- `setup takeover` initialises a repository that has no plan directory before it runs.
- README states that macOS and Linux are verified and Windows is unsupported (never run).

### Changed
- `check` prints the scheduled verdict first, then the census, coverage-labels and capacity lines; the exit code is unchanged.
- `check --drift` keeps its summary lines ahead of the findings and names the sprint-field and identity-map steps.
- Ingest no longer counts nested sub-bullets of a constraint as separate `sp_constraint` findings (they join their parent), so the count drops; derived data only.
- `setup harden --apply` never overwrites an existing `settings.json.plangraph-backup`: a later apply that changes the file writes `.plangraph-backup.2`, `.3`, and so on.

## [2.9.2] - 2026-12-08

Patch release. No plan file format change, no new state value.

### Fixed
- The consent CLI gate reads the parent chain from `/proc` when `ps` is not installed (minimal Linux images had no `ps`, so a Claude Code ancestor was not seen and a pseudo-terminal skipped the token). Verified in a Node 26 image without `ps`: the ancestor is found.

## [2.9.1] - 2026-12-08

Patch release after 2.9.0. No plan file format change, no new state value. The consent ancestry check was also verified on Linux (a real pseudo-terminal under a process named `claude`: refused; a person at a terminal: allowed).

### Fixed
- Story Points from the connector: a configured field id is authoritative (its value is used, or dropped when it is not a number); without that id the exact `Story Points` name is read. A top-level configured id no longer loses to a `Story Points` entry.

### Changed
- `scripts/check-package.ts` fails when `package.json`, `package-lock.json`, `.claude-plugin/plugin.json` and the MCP `SERVER_VERSION` carry different versions.
- Dead code of the removed consent heuristics is gone (`Classification.env`, `classifyAll`); tests pin the blocker reason counts for mixed reasons and overflow.

## [2.9.0] - 2026-12-07

Jira without a readable secret: less guessing in the consent hook, a shorter token, and the connector path made first-class. Additive under docs/STABILITY.md: no plan file format change, no new state value.

### Changed
- The consent hook matches exactly one plain `setup trust`, `setup connect` or `setup doctor --fix --alias` command. The here-document, script-file, trust-variable and wrapper-following heuristics are removed. A gated command wrapped in anything else (chain, `cd`, pipe, variable, `env`, `script`) is denied with the plain form.
- The consent token lives 30 seconds (was 120). A denied ask cannot be revoked, so the window is the control.
- A Write, Edit, MultiEdit or NotebookEdit to the trust file, registry or consent directory is denied in every permission mode (it asked before).
- The CLI refuses a gated command without a token when a Claude Code process is anywhere in its parent chain, even with a terminal on stdin (closes a pseudo-terminal route around the hook).
- `BLOCKED` reasons repeated in a schedule row read `open sp_constraint x13`, not 13 identical words.
- `setup doctor` names `api.atlassian.com` in the scoped-gateway line.

### Fixed
- `ingest jira import` keeps `Story Points` when the Atlassian connector returns it under `customFields`.

### Added
- Measured connector call shape and limits in docs/JIRA.md; two Jira aliases for the same key stay separate rows.
- `scripts/probe-claude-permissions.ts` and docs/research/2026-12-07-permission-probes.md: the measured Claude Code permission behaviour the design rests on. See docs/research/2026-12-07-code-review.md for the review of this release.

## [2.8.0] - 2026-12-07

Two features that any project needs when its tracker and its plan have grown apart, so nobody has to script them by hand. Additive under docs/STABILITY.md: no new state value, no changed field meaning, no format change (the new edge kind `tracker_blocks` is an open edge kind).

### Added
- `plangraph record link needs --from-tracker [--write]` adopts the tracker's "A blocks B" links as plan edges (`B needs A`, kind `tracker_blocks`) for every pair `check --drift` reports as a `DRIFT_LINK`. A dry run lists the first ten and the count; `--write` records them in `edges.jsonl` under the store lock, in canonical form. A second run finds nothing to add, `check --drift` then says `no drift`, and `ingest plan` keeps the edges. The tracker stays the source of those dependencies. A task that is already done (tracker closed status or `impl_status` done) is skipped, here and in `check --drift`: what blocks it in the tracker no longer holds it, and an edge into it only made a finished sprint infeasible for the solver.
- `plangraph-solve --default-sp N|epic-median` sizes the tickets that have no `sp`, in memory only: `N` points each, or the median of the sized tickets of the ticket's epic (of all sized tickets when the epic has none). Without it the solver refuses as before, and the refusal now names the option and how many tickets are unsized. The result is marked: `estimated_sp` in the meta (`mode`, `tickets`, the first 20 `keys`, `total_sp`) and a bracketed note on the status line, so a schedule built on guesses says so.

## [2.7.9] - 2026-12-06

Replaces 2.7.8, whose tag still held customer project, company and person names in its tests, docs and comments. Use 2.7.9. The behaviour is the same as 2.7.8.

### Changed
- The tests, docs, comments and changelog use neutral fixtures (Acme, Alex Rivera); a research file that held a customer's ticket text is removed.
- `test/public-clean.test.ts` fails the build when a customer or company name, or a real person's name, is tracked again.

## [2.7.8] - 2026-12-06

The final retest of 2.7.7 on the real project found these gaps; all are fixed. Nothing else changed.

### Fixed
- `check --drift` reported one `DRIFT_LINK` per blocked task, however many blockers were missing: on a project with 1,000 blocked tasks it said 1,000 findings where thousands of plan edges were missing. It now reports one finding per missing edge, so the count is the number of edges to add. The finding names the blocker (`PRJ-A blocks it; no needs edge to sp:EPIC/0`) and, in `--json`, the blocker's plan key.
- `ingest jira import` keeps a complete snapshot complete when the issues it imports are all already in it (a refresh changes values, not the set). A new key still makes it partial, as does a dropped row.
- `setup doctor --fix --alias NAME` on an alias already approved for the repository says so and changes nothing, instead of printing the approval question again.
- The consent hook no longer treats prose as a gated action: an interpreter's here-document (`python3 - <<EOF`) that holds no process call, import, shell word or encoded text, only words such as `setup trust` in a changelog, gets no opinion. A body that can run a program is still asked about, and a trust-variable assignment in it is still gated.
- `ingest drop --sys jira:LABEL` removes any label the cache holds. `ingest saved --tenant WRONG --allow-duplicate` accepted a label that is not alias-shaped (capitals), and `ingest drop` then refused it with a usage error, so the duplicate rows could not be removed. A label must still start with a letter or digit and hold only letters, digits, `_`, `.` and `-` (`jira:../x` is refused).

### Changed
- `check --drift` words a `DRIFT_LINK` as what it is: `PRJ-A blocks it; no needs edge to sp:EPIC/0`. Before, `needs X missing` read as if Jira lacked the link, and on the real project it was taken for a tracker fault. The meaning is the same: the tracker holds a "blocks" link the plan has no edge for.
- The consent hook's denial of a `setup trust`, `setup connect` or `setup doctor --fix --alias` command it cannot attach its token to now names the form that stopped it (`it has a pipe (|)`, `a semicolon`, `a chain (&& or ||)`, `a # comment`, `a variable`, `a command substitution`, `a backslash`, `$'...' quoting`, `a line break`, `an --option=value form`, `a command before plangraph`), not only the list of forms. Before, a trailing `| head` was denied with the generic list and the person had to guess which one it was.
- `ingest repos --all` prints one closing line: `--all scanned N repositories directly under PATH; repositories outside this project get a row too, so point PATH at the folder that holds only this project's repositories` (`checked` with `--check`). Before it printed only a line per repository, and a PATH holding unrelated repositories wrote their rows into the plan without a word.

## [2.7.7] - 2026-12-06

Closes what the retest of 2.7.6 on the real project found (four items that were not ready, and small gaps).

### Changed
- `ingest fetch` that reads the whole query (no watermark, nothing capped) now drops the cached issues of that alias the query no longer returns, and says how many. Before, a query that shrank (a project-wide query narrowed to one field value) left every issue that left it in `cache/jira.jsonl`, and `check --drift` counted them as fetched.
- `ingest requirements` refuses a document whose older ref-less `R-<6hex>` nodes are still stored, before writing anything (exit 4, `ID_SCHEME_CHANGED`). It used to write the new ids beside them (every criterion doubled) and warn afterwards. `--prune` writes the new ids and drops the older nodes in one run.
- A criterion the document no longer holds (renamed `CA2` to `CA900`) is marked `gone` instead of staying live and unchanged, so `check --stale` flags the tickets that cite the old id. Back in the document it is live again.
- A wrong-actor `flow done` says `held by ana; pass --by ana to move it as the holder, or --force to take it over`. The transition was allowed; only the actor was wrong. `flow done --force` on a task nobody claimed says to claim it first.
- `check` and `maintain card` refuse on a stale index (exit 4, the hint `status` gives) instead of printing `STALE:` and running. `check --stale` and `maintain build` are not affected.
- `ingest saved --sys jira --tenant WRONG` is refused (exit 4) when the issues are already cached under another alias of a different site; `--allow-duplicate` keeps both on purpose.
- `ingest jira import` keeps a complete snapshot complete, and reads JSON lines of issues. `ingest repos --all` says where it looked.
- `explain` marks an option that belongs to one view or mode (`--strict (with --independent)`) and no longer lists options the invocation refuses. `explain` with no arguments lists the retired command names and their new forms.
- `record history` dry run shows what `--overwrite` would write beside the stored row.
- The consent hook's denials name the unreadable `--jql` form (`--jql=`, `$'...'`, a backslash).
- `--by ""` is refused instead of falling back to the hashed git user.
- `maintain units --stale` with nothing selected says so.

### Added
- In `bypassPermissions` mode the consent hook no longer shows a yes/no dialog for the token-bound commands (`setup trust`, `setup connect`, `setup doctor --fix --alias`): it attaches the one-time token and allows the command. Every refusal stands, and a write into the trust files, a trust variable and a script that holds a gated action still ask. `docs/TEAM-SETUP.md` says so.
- `ingest drop --dry-run` counts the rows it would drop and writes nothing.

## [2.7.6] - 2026-12-06

Closes what the retest of 2.7.5 on the real project found (two bugs, two gaps, three small items).

### Added
- `plangraph ingest drop --sys jira:ALIAS` forgets the cached rows and the fetch cursor of one Jira alias label. The cache is a copy of the tracker, so `ingest fetch` brings the rows back; the alias `jira.tenant` names is refused (it is the label in force).
- `plangraph record history --tracker-sprint ID` (repeatable) keeps only those tracker sprints, for a sprint number that two boards share.

### Changed
- `ingest saved --sys jira` replaces the copies of an issue held under another alias label of the same Jira site (the registry points both aliases at one host or cloud id) instead of filing a second one, and names `ingest drop` for the rest of the old label. A label of another or an unknown site is left alone and still said.
- `check --drift` reads one copy of an issue held under two labels of one site (the newest) and says how many cached rows repeat one; labels of different sites never collapse.
- `status --velocity` shows each closed tracker sprint apart: two boards that both have a "Sprint 1" print `S1 (tracker sprint 3)` and `S1 (tracker sprint 34)`, never one summed S1; `--json` rows carry `trackerSprint`. `record history` skips a number that several tracker sprints hold and says how to choose, so the forecast never reads a sum of two sprints.
- A flow write with no `--by` says that the recorded actor is a hash of the git user name and that `--by PERSON` records a person id.

### Fixed
- The consent token message no longer says "older than 120 seconds" for a token stamped in the future of the command's clock (a hook and a command that read different clocks, as in a sandbox): it names which case it is and the measured seconds, so a clock difference is not read as a late answer.
- `plangraph record`, `record --help` and `explain record` (a group word with no command of its own) list their subcommands instead of "unknown command".
- `record link person` with REF and PERSON swapped says the order is wrong and prints the command that works.

## [2.7.5] - 2026-12-05

Closes what a real-project test of 2.7.4 (1518 tickets, Jira) found. One release.

### Added
- `plangraph record history [--write] [--overwrite] [--from tracker|flow]` builds `history.jsonl` for completed sprints from the fetched tracker sprints (story points per closed sprint) and from `flow done` events (placed by the sprint dates). It never invents a sprint, keeps your existing rows unless `--overwrite`, and is a dry run unless `--write`. `forecast` says how many completed sprints could be derived. The REFUSED, PRIOR-ONLY and PROVISIONAL thresholds are unchanged. Derived "planned" is the scope a sprint ended with, so it understates carry-over; the command says so.
- `setup connect jira --jql-file FILE`: a query with quotes needs no shell quoting. The consent token binds the query's bytes (SHA-256), the dialog shows the query, and a file changed after the dialog is refused.
- `plangraph check -v` lists the strict-rule violations and the person-sprints over their cap, the first 200 of each with a count of the rest (`--json`: `violationList`, `overCapList`, same bound); without `-v` one line says where the detail is.
- `ingest jira pull`, `setup doctor` and `setup connect` print a `jira source:` line naming what decides the Jira site and query, and which approved aliases are unused.

### Changed
- A repository is bound to a Jira site in your registry only through an approved alias named in `config.json`. The old path-keyed `projects[<path>]` entry of `jira-sites.json` is no longer read at all (it used to win over the alias, and a query-only entry mixed its query with the alias's site). If your file still holds one for a checkout, `ingest jira pull`, `ingest fetch`, `setup doctor` and `setup connect` print one line saying it is not read and the plain command that replaces it (`plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias NAME`); delete the entry by hand. A CI job writes its own alias with the checkout's key in `repos` (docs/TEAM-SETUP.md).
- `forecast` exits 4 and shows `ok:false` in `--json` for every refusal, including thin history (before, only refusals about an empty plan or missing sizes did). The MCP `forecast` tool reports `isError` for a refusal.
- A repeat that would change nothing is a no-op with exit 0 and a line saying so: `flow done` on a done task (was exit 2), `record open-item --close` of a closed item, `--reopen` of an open one.
- Moving a done task out of `done` (`flow progress KEY --to in_progress|in_review|removed`) needs `--force` (exit 2 `REOPEN` without it); it reopened silently before.
- `flow status` and `status` count requirements one way: a dropped requirement is neither a row nor an orphan, cross-cutting rules are named apart, and `flow status` prints the same `requirements:` line as `status`. The takeover gap list uses the same number.
- `record open-item` and `status --open` say how many open items come from register documents (`892 (839 from register documents)`); the takeover line says `open register items: 839 (of 892 open items; ...)`.
- `status --ready -v` lists all ready tasks without also needing `--limit`.
- `ingest jira text` for an issue Jira does not know exits 2 and names the key (was 3); Jira 400 answers exit 2 too.
- The refusal for an option that goes with another mode reads `check does not take --strict here; it goes with --independent`.
- `status --velocity` and `record history` share one aggregation of tracker sprints.

### Fixed
- `ingest saved --sys jira FILE` after `ingest jira pull` merges field by field: the sprint and story points `ingest fetch` stored are kept instead of erased. When the same issues exist under another alias label it says so and prints the `--tenant` command that updates them. `pull` prints the exact command.
- `ingest jira import` reads the snapshot `ingest jira pull --out` writes, even when the file is named `.json`.
- An identity mapping made under one Jira alias (`jira:alpha:Ana`) also holds for another alias your registry points at the same Jira site (`jira:beta:Ana`) and for a hand-made `jira:Ana`, ignoring case; aliases of different sites never share a mapping, in `check --drift`, `record schedule tracker`, `ticket`, `status --identities` and the takeover questions, so renaming an alias no longer turns every assignee into `UNMAPPED_ASSIGNEE`. If two aliases map one name to different people, none is used. `check --drift` explains `UNMAPPED_ASSIGNEE`.
- `record link person` accepts a person the schedule names (the ones `status --person` lists), and its unknown-person error says where it looked.
- `forecast --risk`: the limit is at least two sprints past the last placed sprint even when tickets sit after `end_sprint`; a note says so.
- `plangraph COMMAND | head` (a reader that closes the pipe early) no longer prints a Node stack trace.
- `flow next --help` (and `docs check --help`, `ingest git --help`, ...) describes the subcommand instead of repeating the parent's text.
- A double claim reads `bob cannot claim it: ana holds it (pass --force to take it over)`.
- `record open-item --close` no longer prints the internal name `closeItem:`.
- `flow link` says the index is stale when it adds a link.
- `maintain units --stale` and `check --stale` say `spec changed ids: run ingest requirements` when criterion ids moved, instead of `0 tickets -> 0 units`.
- The hint for an unknown criterion names the runnable `plangraph ingest requirements SPEC.md`.
- `check --all` (or any combined `check`) on a stale index exits 4 with the `try:` line, as each mode alone does (it exited 2 without a hint).
- The MCP `status` tool no longer labels a built but stale index `unbuilt`.
- The identity alias fallback ignores case for letters whose lower case has another length (`İ`) and edge spaces of the mapped name.
- The `work` and `plan` skills say when `maintain build` is due after `flow link` and after the ingests (a stale index is refused); `ingest saved` no longer scans the cache once per imported issue.
- `record history` (and the history hint of `forecast`) no longer writes a row of `done 0` for a finished sprint in which no task was closed with `flow done`: the sprint is listed as skipped. Such rows counted toward n and pulled the forecast down.
- `status --velocity` and `record history` count a ticket once when the fetch cache holds it under two Jira aliases (after a rename or with a second alias): the copy updated last counts, a copy used to double every sprint.
- `forecast --risk` simulates open work only, as plain `forecast` does: a ticket the tracker closed (Done or `closed_statuses`) or a finished `sp:` task is no longer counted as future work, so its baseline, planned sprint and "N open tickets" agree with plain `forecast`.
- `maintain build` on an index that is already current now stamps it, so `forecast` stops printing a STALE warning about open items that the build it names could not clear.
- `check --drift` opens with the number of findings and says when the list is capped; the line that said so came after the 40 lines the output cap shows, so it was never seen.

### Stale index, explain, units, consent (owner order: nothing old kept)
- Every command that reads the index now REFUSES a stale index (text changed since the build): exit 4, nothing printed from it, `error: the index is stale: ...` and `try: plangraph maintain build`. One rule in `ctx.db()`. The session card (it prints `STALE:` itself) and `check` (the rules check, which names damaged text) still answer, with one `STALE:` line on stderr; `--if-present` answers silently; the prompt hook prints nothing for a stale index. Exit 4 is also the code of `export`, `record repair --write` and `maintain schedule` over a stale index (it was 2). After `ingest`, `flow link` or any text edit, run `plangraph maintain build` before the next reading command. Decision to review: exit 4 (refused) instead of 2.
- `explain NAME` for a retired 1.x name (`explain ready`, `explain sync`, ...) prints the help of the command that replaced it after one `renamed:` line, exit 0.
- `maintain units --stale` and `check --stale` after a spec edit that changes a criterion's text but not its id say `no tickets selected: N criterion(s) changed text ... but M ticket(s) that satisfy them have no criteria stamp ...` (exit 1 for units, nothing written) instead of `0 tickets -> 0 units`.
- `setup connect jira` with a query written with an escape, `$'...'` or a variable: the consent hook now DENIES it with a message pointing at `--jql-file`, instead of showing a dialog whose approval could not make the command run (the command then refused and said to approve the dialog again). A single-quoted `--jql '...'` works in bash and zsh. A consent token that does not fit now says why (another query with both digests, another folder, expired, already used, malformed).
- One rule for every gated command (`setup trust`, `setup connect`, `setup doctor --fix --alias`): when the consent hook cannot attach its one-time token (a `cd DIR &&` before it, a pipe, chain, comment or wrapper around it, a variable, `--jql=...`, `--jql-file=...`, `--alias` given twice, an unreadable query file, a command the CLI would refuse anyway, a folder it cannot resolve), it DENIES the call (`Denied, not asked: ...`) and prints the exact form that works, instead of asking. The dialog it used to show could not make the command run: the command refused without a token and said to approve the dialog again. Text that only looks like such a command (`echo setup trust x`), a script that holds one, a Write of one and a trust-variable assignment are still asked about.
- A command the model re-sends with the `--consent TOKEN` it saw (a retry) gets a fresh token on the dialog instead of running with the spent one.
- `setup doctor --fix --alias NAME` checks that the alias exists and that the folder is a repository before it spends the consent token, so a refusal for those reasons leaves the token usable for its 120 seconds. A token that cannot be found now names the directory it looked in (and says when the hook and the shell read different config directories); a token for another folder names both.

## [2.7.4] - 2026-12-05

### Added
- `status --velocity`: what each closed sprint finished (tickets, and story points where the cache has them) and the mean per closed sprint, from the fetched tracker cache alone. No network, no new Jira endpoint, no plan needed. A ticket counts in the sprint it last belonged to; a closed sprint whose name has no number is counted apart; without story points in the cache it says so instead of printing `0 pts`. Exit 1 with the next step when there is no cache or no closed sprint.

### Changed
- The five skills tell the agent to run each plangraph command as its own plain command (no `cd DIR;`, no `VAR=...;`, no `$?`, no shell-specific expansion): Claude Code's own checks stop or ask about compound commands, and that permission prompt is not plangraph's (its consent hook returns no opinion on ordinary commands).

## [2.7.3] - 2026-12-05

Closes what the 2.7.2 review left open. One release.

### Added
- `ingest repos --id NAME` names one repository (and `ingest repos catalog` honours it), for a clone whose directory is not the name its row already has. Without it the id is still the directory name, so a renamed clone is a new repository; this is now stated in the README. `--id` with `--all` is refused.

### Changed
- `docs/CONTRACT.md` states the exit code of an unknown key or id: a command that answers a question about it exits 1, a command that would change something for it exits 2 and writes nothing.
- Development dependencies: knip 6.49.0, lefthook 2.2.4 (the open dependency PR).

### Fixed
- `test/claude-validate.test.ts` no longer fails on a newer `claude` CLI: the claude.ai catalog warning about `bin/` is documented, matched whole-line, and counted; any other warning still fails.
- Two git-heavy test files (`evals-real`, `ingest-req-history`) had 60 s and 120 s subprocess timeouts that a loaded machine can exceed; they are 240 s. Not reproduced in six runs; the failures were seen once in a loaded full run.

### Not done, by decision
- Velocity from closed tracker sprints would need the Jira Agile endpoints on the read-only allowlist: a change to the security allowlist, left to the owner.

## [2.7.2] - 2026-12-05

Found by the second evaluation on the real board (2.7.1, from-scratch takeover). Each item was reproduced on a clone first.

### Added
- `plangraph --version` prints the build that runs (`plangraph 2.7.2`). A session whose PATH still holds an older plugin version shows it here.
- `setup takeover` has a `baseline` step (before `build`): `record fingerprints --reqs` stamps the requirement baseline (criteria as of the takeover) on tickets without one. Audit freshness is unchanged and an existing stamp is never overwritten, so `check --stale --impact` works right after a takeover.
- `status --ready --limit N` (it is `flow next`).

### Changed
- `check --stale --impact` exits 1 when no ticket has a criteria stamp (it cannot answer; exit 0 read as all clear) and names `record fingerprints --reqs`.
- A takeover step that replaces a committed run file says `pruned N finding file(s)` (superseded, or `N row(s) dropped`).
- `setup doctor` and `ingest fetch` read one Jira decision. When the fetch cannot read the site that doctor reports, both print the `setup connect jira ... --alias NAME` command. `ingest fetch` reads only the site of the alias named in `jira.tenant`; a site set by a `projects` entry serves `ingest jira pull` and `setup doctor`.
- `ingest saved --sys jira` reads the snapshot that `ingest jira pull --out` and `ingest jira import --out` write. `ingest jira pull` says that sprint and story points come from `ingest fetch`.
- `flow next` / `status --ready`: the omitted line names `raise --limit (up to 200)` and `-v lifts the 40-line cap` only when each applies; the cap is applied before printing, so `--limit 200` no longer ends in `... N more`. `flow next --by NAME` marks nothing as yours (`--for NAME` does).
- The census headline counts the repository, not plangraph's own store (the `graph` row stays, marked not counted above).
- A retired name (`chain`, `neighbors`, `ready`, ...) tries `plangraph explain <new home>`.
- `ticket` on a plan epic prints no `0 SP`.

### Fixed
- The `--id-pattern` examples in the usage line and the README used `.+` before another group, which the backtracking guard refuses. They use `[^#]+` / `[^/]+`, and a refused pattern says what to write.

## [2.7.1] - 2026-12-04

Found by taking over the real board from scratch (`setup takeover --no-fetch` on a fresh clone with the cache copied) and by running the daily commands on the resulting graph of 1,463 plan tasks. A takeover from scratch reaches 3,139 of 3,140 requirements; the committed graph (1,273 tasks, no `coverage_labels`) reaches 2,249. No plan file format change.

### Changed
- `check --stale --impact` shows owner, sprint and status on each ticket line (from the schedule row, else the tracker observation of the tracked key), marks a finished task `DONE (done task invalidated)`, and exits 1 when at least one ticket needs review (it exited 0). Plain `check --stale` keeps its exit code. `--json` carries the same fields and `counts.doneInvalidated`.
- `setup takeover` on a cache whose steps are all done prints `takeover: all steps done at TIME; use --from STEP or --redo to run again` first and recomputes the identity questions from the current identities; `--redo` runs every step again. Its requirements step prunes old-scheme (`R-<6hex>`) nodes and says how many; the map digest counts live requirements only.
- `ingest trace` and `check` print the coverage-label setting in use and hint at `requirements.coverage_labels` when many criteria are named on plain `Spec:` lines but not linked; `check --stale` prints `ID_SCHEME_CHANGED` for ref-less requirement nodes.
- `status --ready` over a person or sprint leaves out tasks the tracker closed and says how many. `try KEY --sprint N` and `--to PERSON` say `capacity cannot be checked: K tickets unsized` instead of OK. `flow next --by WHO` lists one person's ready tasks, and `--limit` (default 20) caps the list. `maintain build` prints `0 evidence rows (K from flow events)`. `ingest plan` prints the ledger line only with `-v` or `--ledger`. Epic ids shortened with a hash print with their plan title.
- The retired 1.x command names (`chain`, `neighbors`, `ready`, `context`, ...) answer where they went (`chain is part of ticket: plangraph ticket KEY`) with exit 2.

### Fixed
- The 2.7.0 entry named `ready`, `neighbors` and `chain` as commands that resolve tracker keys; none is a command since 2.0. Corrected below.

## [2.7.0] - 2026-12-04

Found by running 2.6.0 against a real Jira board (1,273 committed plan tickets, 1,677 Jira issues, four people). The aim: a plan you can start from on an existing board, and output that never states a false thing. No plan file format change. The index no longer has an event table, so the first command after the upgrade rebuilds it once. Exit codes changed for drift, an unknown key, an empty sprint and a refused forecast (see Changed).

### Added
- `plangraph record schedule tracker [--write] [--overwrite-owner] [--overwrite-sprint] [--sp] [--status] [--sys SYS]` builds schedule rows from linked tracker tickets: owner from the assignee through the confirmed people (never a fuzzy match), sprint from the number the sprint name ends with. Dry run unless `--write`; a second run prints `0 to write`; a plan-authored owner or sprint is never overwritten without `--overwrite-owner` or `--overwrite-sprint`; `--sp` fills only empty sizes from the tracker story points; `--status` copies the tracker status into `jira_status`. The summary line counts written, already scheduled, kept (plan differs), unmapped assignee, no sprint number and epics skipped.
- `ingest fetch` stores story points (`story_points`, a decimal string) for each Jira issue that carries a number. It finds the field once per run through `GET /rest/api/3/field` (preferring Jira Software's `Story point estimate`) or reads `fetch.jira.story_points_field`; the read-only client allows nothing else under that path.
- `ingest requirements` prints one `not tracked: FILE: N rows under "HEADING" (FIRST..LAST)` line per document for id-like lines it does not read as requirements, also in `--json` and in the `setup takeover` step. The config key `requirements.extra` (`[{ "heading": REGEX, "id_pattern": REGEX, "scope": "cross-cutting" | null }]`) turns such tables or numbered rules into tracked criteria.
- `ingest requirements` prints `ID_SCHEME_CHANGED` when stored requirement nodes with no ref come from the same document (older `R-<6hex>` ids); `ingest requirements --prune` drops exactly those. Nothing is deleted without `--prune`.
- `maintain export --dry-run` prints `would rewrite KIND: N rows (M changed)` per kind and writes nothing; a plain `maintain export` prints the same per-kind summary.
- `ingest links` and `record link repo --auto` print `linked N new, M already linked`; the cited-commit count is printed (`C of T commits cite a ticket key`).
- `setup takeover` prints one progress line per step on stderr (`step N of 17: NAME`), so the report on stdout keeps its gaps and questions under the 40-line cap.
- A fresh clone says what it lacks: `ingest trace` over requirements with no criteria refs prints a hint to run `ingest requirements` or `setup takeover`, and `maintain build` with no cache prints `cache missing: committed graph only`.
- `ingest saved --sys jira FILE` with no `--tenant` uses the single `jira:ALIAS` found in `cache/jira.jsonl` and says so; with several aliases it exits 2 and lists them; with none it prints the exact command. A `.jsonl` input names the expected format.

- `check --stale --impact` lists every changed spec line that no ticket-cited requirement owns as `not tracked: FILE: LINE` (a numbered rule, a need row, a criterion no ticket covers), so an edit is never silent. Ownership is per spec file: `CA1` is a different criterion in every spec.
- `ticket`, `try`, `graph` and `flow` on a tracker key that no plan task tracks (a split task's extra key, a tracker-only issue) show what the tracker holds: `tracker: STATUS | ASSIGNEE | SPRINT | TITLE` (untrusted text, fenced). Exit codes are unchanged.
- `status --sprint N -v` lists each person's tickets under the load line, with the tracker key and title.

### Changed
- `plangraph check --drift` exits 1 when any finding exists (it exited 0 always) and 0 otherwise. Each line shows the plan key, the tracker key, tracker status and plan state; `-v` and `--json` carry `xid`, `observed` and `plan`. New code `DRIFT_OPEN` (plan done, tracker not closed). `TRACKER_ONLY` is a summary line (`N tracker issues have no plan task`, at most five keys), never a finding, and does not affect the exit code. `DRIFT_LINK` is reported once per ticket and key, not once per split part.
- `plangraph forecast`, `forecast --risk` and `simulate` exit 4 (refused) instead of 0 when nothing is placed in a sprint, when every placed ticket is done, or when more than 25% of open tickets have no size (`no estimates: M of N open tickets have no size`). Between 0 and 25% unsized, the range prints with a note that the median size is used. `simulate` no longer counts an empty size as 0.
- `plangraph status --sprint N` and `--person P` print `no estimate (K tickets unsized)` instead of `null SP`; `status --sprint N` for a sprint with no ticket exits 1 (as `--person` already did). `check` says `capacity not checked: K tickets have no size`, reads `scheduled N of M tickets` in its header, and `check --independent` no longer says `OK plan valid` beside a scheduled count of 0.
- A tracker key resolves in `try`, `record repair`, `graph`, `ticket`, the context digest and `flow` (`ready`, `neighbors` and `chain` are not commands since 2.0; they are part of `ticket` and `graph`) (`brief`, `claim`, `progress`, `done`, `link`): the plan key is used and one line says `PRJ-1 is tracked by sp:p/3`. Flow events are stored under the plan key. An unknown key prints `unknown ticket KEY` (with a hint when the key is fetched but not linked) and exits 1 from `try`, `graph`, `ticket` and `ready`; a ticket that is in the plan but has no owner or sprint prints `NOT_PLACED` (exit 1 from `try`) instead of "not in plan". The MCP `ticket` tool still returns a result for an unknown key.
- `status --ready` and `ticket` honour flow state: a task claimed or finished through `flow` is not listed as ready, and `ticket` shows `claimed by X` or `done (flow)`. `flow next --for NAME` with an unknown person exits 1 with `no such person`.
- `check --stale --impact` and `record fingerprints` re-read the source specs, so an edit to a criteria row, an EARS sentence, a Gherkin scenario or a `Requirements` bullet is found without a manual `ingest requirements`. A changed id scheme prints `spec changed ids: run ingest requirements` and exits 1. The read writes nothing.
- `maintain build`, `ingest requirements` and the other write commands leave a second run unchanged: no file name or content changes under `nodes/` and `runs/` on a repeat.
- `flow claim`, `flow progress` and `flow done` no longer make the index stale: events are not an index source and the index has no event table. `flow link` still stales it, because it edits a ticket file. An index built by 2.6.x opens and is rebuilt once.
- `ingest repos` rejects `--write` and `record link repo` rejects `--check` (exit 2); `explain` lists only options a command honours. `try` no longer lists `--apply-plan` (it says `try only simulates; use record repair`).
- `census` with no census built prints `no census built: run plangraph ingest census` and exits 1. `ingest` and `docs` without a subcommand list the subcommands. `setup doctor` exits 1 when the data format is behind the tool. `maintain schedule` prints its usage line (`FILE PREV`).
- `setup takeover`: a second run while another holds the lock exits 4 (`another plangraph run holds the lock`), not 5; a takeover whose index is missing at the end exits non-zero and names the failing step.

### Fixed
- `--if-present` in a directory with no plan exits 0 with empty output for every command (it was honoured only by `maintain card`, `maintain hook` and `maintain refresh --quiet`). A plan with no index still exits 2.
- An error that shows untrusted text printed the fence as `<\untrusted`; it now prints the span like every other untrusted span, and a forged tag is still neutralised.
- `forecast` on an empty schedule said everything was done, and printed a probability from sizes it had imputed; both now refuse (see Changed).
- A commit message that cites a tracker key (`PRJ-123`) links to the plan task that tracks it; before, only keys with a plan prefix matched.
- `check --drift` printed no tracker key.

## [2.6.1] - 2026-12-04

### Fixed
- The consent hook asked about ordinary commands, in every permission mode including `bypassPermissions`. It treated a plangraph command as a possible trust grant whenever a word held a `$`, even inside single quotes (the regex anchor in `record link plan --track-map FILE --id-pattern '^T:(…)$'`), when a variable followed a fixed subcommand (`plangraph record link person "$1" …`), when a `for` loop over literal words set the variable (`for c in census status; do plangraph $c; done`), when a path or value merely contained the text `plangraph` (`.plangraph/cache`, `PLANGRAPH_DIR=.plangraph`, a folder named `plangraph-…`), and for help (`plangraph explain setup trust`, `--help`). The same 2.6.0 hook run over a real plangraph testing session's tool calls asked on 16 of 51; the fixed one asks on 2 of 74, and those two run `setup trust` and `setup connect` through a wrapper function. A variable as the command word or after `setup`, a variable a loop does not set from literal words, and every real `setup trust|connect|doctor --fix --alias` still ask (`test/consent-false-ask.test.ts`; each rule was broken to see its test fail).
- A gated `setup connect` whose `--jql` holds a single-quoted `$` (`'cost $5'`) now gets its consent token instead of a dialog that could only fail; bash and zsh hand the CLI the same words (`test/consent-boundary.test.ts`).

## [2.6.0] - 2026-12-04

### Fixed
- `ingest fetch` that reads nothing from an incremental cursor says `0 new since WATERMARK; cache holds N` instead of `0 item(s)`.
- `setup takeover` no longer reports "no tracker access" for a connected Jira block that commits only `"tenant"` (the query lives in the alias).
- `plangraph COMMAND --help` and `-h` print what `plangraph explain COMMAND` prints (exit 0).
- `--jira FILE` given a file that is not a Jira snapshot (for example the fetch cache `.plangraph/cache/jira.jsonl`) is a data error (exit 2) that names the file and says to pass the one `ingest jira pull` wrote. It was `internal error: unsupported snapshot schema` (exit 5).
- `ingest fetch` stored no sprint for any issue: it asked Jira for a field literally named `sprint`, which Jira Cloud does not return (the Sprint is a custom field with a per-site id). It now finds the field by its schema (`/rest/api/3/field`), asks for it by id (or `fetch.jira.sprint_field`) and stores the sprint id, name and state; `ticket` shows it. `check --drift` compared a sprint's Jira id with the plan sprint number, which differ on every real site; it now compares the number the sprint name ends with. Checked against recorded responses and a live site; the read-only client now allows `GET /rest/api/3/field` (Cloud) for the lookup and nothing else under it.

### Added
- People are derived from what the trackers and git show, so a repository whose plan names nobody no longer needs the pairs typed. `status --identities --propose` and `setup takeover` pair each git author with a Jira assignee by the same normalised name, or, when git shows only handles, by the tickets the author's commits name (at least 5 hits, 60% of the author's hits and twice the runner-up). Ambiguous cases stay separate and are listed.
- `ingest git` keeps two things in the local `cache/git-people.json` (mode 0600, never committed): each author's git name, and the ticket keys their commit messages name with counts. The email is still only a hash and no message text is kept.
- `record link plan --track-map FILE --id-pattern RE [--epic-pattern RE] [--write]` links plan tickets to Jira keys in bulk from a `{ "<id>": "<KEY>" }` map the repository already has, with the id convention given as a pattern (group 1 the plan slug, group 2 the task id). A slug without the plan file's leading date, or the whole plan file name, resolves when exactly one plan has it. A task split in Jira links its first key and reports the other parts; nothing is replaced and nothing is written without `--write`.
- `ticket KEY` on a plan task that tracks a Jira key shows `tracker KEY STATUS, ASSIGNEE (person)`: the fetched status, the assignee and, when the identity map names one, the plan person. Read-only; an untracked task shows nothing.
- `record link person REF PERSON --name NAME` adds the person when the plan has none by that id (an existing person is never renamed).

### Security
- Git author references are now a keyed hash (HMAC-SHA256, 16 hex) of the author email instead of a plain sha256, under a random 32-byte key kept in the plangraph config directory (`pseudonym.key`, mode 0600), never in the repository. A plain hash of an email is easy to reverse by guessing (ENISA, Pseudonymisation techniques and best practices, 2019, section 7.2); a copied or leaked cache now carries nothing to test a guess against (section 7.3). The next `ingest git` rebuilds the git cache once, moves your confirmed identity entries to the new references automatically, and drops the plain-hash references. If the key cannot be read or created, a key for that run only is used and a warning says references will not be stable. See docs/ERASURE.md.
- The consent hook also asks (and denies in `dontAsk`) when a Write, Edit, MultiEdit or NotebookEdit adds text, or a command runs a script file (`bash x.sh`, `./x.sh`, `node x.js`, `python3 x.py`, `source x.sh`), that holds a gated plangraph action or names the trust files, the consent directory or the site registry, in every permission mode including bypass. Documentation files are skipped and the first 256 KiB of a script are read. This is a tripwire, not a boundary: a script that builds the command from pieces is not seen. See docs/research/2026-12-03-consent-gate-review.md.

### Changed
- The status headline counts the people the plan names plus anyone who owns scheduled work (once each), instead of scheduled owners only: `1518 tickets (1463 tasks, 55 epics), 1 repos, 4 people` on a plan with people and no schedule. The JSON adds `people`.
- `setup takeover` gap line reads `open register items: N of M` (open of all register rows), so it is not read as a total.
- `plangraph status` headline splits plan tasks from plan epics: `1518 tickets (1463 tasks, 55 epics)`, with `other` for tracker-key tickets. `--json` keeps `tickets` and adds `tasks`, `plan_epics`, `other_tickets`.
- `plangraph check --drift` ends with one coverage line per fetched `jira:<alias>`: fetched, linked to a plan ticket, fetched only, plan xrefs not fetched, plan tasks with no Jira key (statuses fenced; `--json` `coverage`).
- `plangraph ticket KEY` says when KEY is fetched but linked to no plan task, instead of only "not in the plan".

## [2.5.1] - 2026-12-03

First run on a real customer repository (acme) found two gaps in the consent hook.

### Fixed
- The consent hook now attaches `--consent TOKEN` to a gated command whose quoted words hold characters that are literal where they stand. Before, `[` and `]` anywhere in the command (acme's JQL `cf[10045]` inside single quotes) stopped the token, so `plangraph setup connect` could not run inside Claude Code. Unquoted metacharacters, and `$`, backtick, `\` and `!` inside double quotes, are still refused (`lib/consent/classify.ts`).
- `bypassPermissions` and `auto` sessions get the permission dialog. A hook `ask` reaches the permission layer in both (spike rows F-H, Claude Code 2.1.334), so the hook no longer denies there with "switch to a mode that asks". `dontAsk`, no mode and an unknown mode still deny. The consent token stays the boundary either way.

## [2.5.0] - 2026-12-02

Trust for `ingest fetch` is kept per site, not per repository; an organisation can approve sites for everyone; inside Claude Code granting trust is one click on Claude Code's own permission dialog; `setup connect` connects a tracker in one step and keeps the host out of the repository. A credential is read only for a site you trusted, by every command, and inside Claude Code the environment grants no trust. Team guide: docs/TEAM-SETUP.md. Where the boundary is: docs/research/2026-12-01-trust-boundary.md. No data format change.

### Added
- `plangraph setup connect jira|github|confluence` connects a tracker in one gated step: `setup connect jira --host H --jql Q --alias NAME [--email-env E --token-env T]`, `setup connect github --repo OWNER/NAME`, `setup connect confluence --host H --space ID`. It checks everything first, asks once, trusts the site, writes the alias (host, query and the NAMES of your credential variables, never a value) to your own registry, approves it for this repository and leaves only `"tenant": "NAME"` (plus `sprint_field` and `full_reconcile_every`) in the committed `jira` block. A failing step undoes the earlier ones, and then removes the directories it created; a repeated option is refused. `ingest fetch` reads the query from the resolved alias.
- Organisation allowlist: `plangraph-allowed-sites.json` (`{"sites": [...]}`) in the Claude Code managed directory (`/Library/Application Support/ClaudeCode` on macOS, `/etc/claude-code` on Linux and WSL; `PLANGRAPH_MANAGED_DIR` replaces it) and the variable `PLANGRAPH_ALLOWED_SITES` (comma separated, for CI) list sites that `ingest fetch` treats as trusted. The file counts only when it is a regular file under 64 KiB, owned by root and not writable by group or others, in a directory owned by root and not writable by group or others; otherwise it is ignored. Why a file or an entry was ignored (an entry by its number, never its value) is printed by `setup doctor` and by `ingest fetch` when it refuses a site, as `warning: trust source ignored: ...`. Inside Claude Code only the file in the default directory counts: the two variables are ignored there (see Changed).
- Consent hook: the plugin registers a `PreToolUse` hook, `plangraph maintain consent-hook`, on Bash, Write, Edit, MultiEdit and NotebookEdit. Before a command that grants trust, approves an alias or connects a site, however it is spelled (absolute path, `node .../entry.js`, environment prefix, `bash -c`, chain, pipe), before a Bash command that assigns `PLANGRAPH_ALLOWED_SITES`, `PLANGRAPH_MANAGED_DIR`, `PLANGRAPH_CONFIG_DIR`, `XDG_CONFIG_HOME`, `CLAUDE_PLUGIN_DATA`, `JIRA_BASE_URL`, `PLANGRAPH_JIRA_DC_HOSTS` or `PLANGRAPH_JIRA_SITES` (or `HOME` given to plangraph; a call that also trusts, approves or connects is refused, to run one at a time), and before a write to the trust files, the user config directory, `jira-sites.json` or `trusted-sites.json`, it answers `ask`, so Claude Code shows its permission dialog naming the site and the folder. In a permission mode that does not ask (`auto`, `dontAsk`, `bypassPermissions`, none or an unknown one) it answers `deny` and says to switch mode. The hook is a convenience layer (it shows the dialog and mints the token) and a second layer; recognising commands and writes from shell text is best-effort UX, not the boundary (see Security).
- Consent token: for a command of a simple shape the hook adds `--consent TOKEN` to the command the dialog shows. The token is 128 random bits in `<user config directory>/consent/`, bound to the canonical site or alias and to the folder, valid for 120 seconds, single use, and never printed. `setup trust`, `setup doctor --fix --alias` and `setup connect` exit 2 without it when run inside Claude Code or without a terminal on stdin; in a terminal outside Claude Code nothing changes.

### Changed
- Breaking: fetch trust is keyed to the site: one list per user (`trusted-sites.json`), so trust given from one repository is honoured from another. The per-repository trust files of 2.4.0 and earlier are NOT read: run `plangraph setup connect` or `plangraph setup trust SYS:TARGET` again. `jira:` and `confluence:` hosts are canonical (lower case, no trailing dot, no `:443`), and `setup trust` prints the canonical form it recorded. The list is read only when it and its directory are owned by you and not writable by group or others (no symlink); otherwise it trusts nothing and the reason is printed.
- Breaking: `plangraph setup trust` without a terminal and without a token exits 2 and writes nothing. CI must use the allowlist.
- Breaking: `ingest jira pull` and `ingest jira text` read a credential only for a site you trusted, like `ingest fetch`. Before, they checked no trust list, and in scoped mode a committed `cloud_id` got your generic credentials. After `plangraph setup connect` the site is trusted. A project that only has a committed `cloud_id` or `base_url` now exits 3 with `the Jira site this repository names is not trusted on this machine, so no credential was read` and the command to run (`plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias <name>`; a site the repository chose is never printed). When your own registry decided the site, the message is `jira:<site> is not trusted yet on this machine ...; to allow it run: plangraph setup trust jira:<site>`. To keep a scoped token, name the cloud id in your own `jira-sites.json` and run `plangraph setup trust jira:<your-cloud-id>`. There is no compatibility switch.
- Breaking: inside Claude Code (`CLAUDECODE` or `CLAUDE_CODE_ENTRYPOINT` is set: the two markers Claude Code gives the shells and hooks it starts; a setting such as `CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_MAX_OUTPUT_TOKENS` in a profile or in CI does not count) `PLANGRAPH_ALLOWED_SITES`, `PLANGRAPH_MANAGED_DIR`, `JIRA_BASE_URL` and `PLANGRAPH_JIRA_DC_HOSTS` are ignored, and `PLANGRAPH_JIRA_SITES` no longer gives a site the generic credentials (it still narrows which sites a site token may go to). `ingest fetch` (when it refuses a site) and `setup doctor` print `warning: trust source ignored: PLANGRAPH_ALLOWED_SITES ignored inside Claude Code: set it in the managed allowlist file instead`. The managed allowlist file, your trust file and your registry are honoured as before. Inside Claude Code the Data Center host that passes the host check is the one your own registry decided for this repository. A terminal and CI outside Claude Code are unchanged; Claude Code used as a CI runner counts as inside.
- Breaking: inside Claude Code the trust file, the Jira registry and the consent tokens are read and written only in `<account home>/.config/plangraph` (the account home of the operating system, not `HOME`). `PLANGRAPH_CONFIG_DIR`, `XDG_CONFIG_HOME`, `HOME` and `CLAUDE_PLUGIN_DATA` do not move them there; a directory they name elsewhere is refused with a message (nothing is read from it and nothing is written). To keep the files elsewhere, make `~/.config/plangraph` a link to your directory. Outside Claude Code the variables work as before.
- Messages name the exact command: when `ingest fetch` skips a target for trust, and in the `setup takeover` report and question, the text names `setup connect` (with placeholders, when the repository has no registry entry) or `setup trust` with the canonical target. Text from the repository is never put into such a command: a repository must match the repository shape, an alias the alias shape, and a host comes only from your registry. `setup trust jira:NAME` where NAME is the start of a registered host exits 2 with a did-you-mean and records nothing. When the committed alias is not defined or not approved (also for the tenant-only block `setup connect` commits), `ingest fetch` and the `setup takeover` report print `jira: not connected for this repository: <reason>` and the `setup connect` or `setup doctor --fix --alias` command, never a `setup trust` line for an empty or unusual tenant.
- `canonicalTarget` validates hosts and `github:` repositories (a host with an invalid character or a repository that does not match `owner/name` is refused). A `jira:` or `confluence:` host may carry a port other than 443 (`jira:jira.corp.example:8443`), so a Data Center host on its own port can be trusted and connected; `:443` is dropped.
- `check --drift` now matches the tasks a plan's `**Ticket:**` line tracks (an xref of system `jira`) to the observations `ingest fetch` writes (system `jira:<alias>`). Before, it never matched them. Existing projects may therefore see new `DRIFT_*`, `UNMAPPED_ASSIGNEE`, `XREF_STALE` and `XREF_ORPHAN` findings. Exit codes are unchanged. `ingest fetch` prints one more Jira line: how many fetched issues match a plan ticket, how many are not in the plan, that the plan did not change, and the next commands. `--json` gains `jira: {fetched, matched, unmatched}`. The fetch still never writes a ticket. `status --identities --propose` now lists assignees that match no plan person (`, N unmatched`, `REF no match`) instead of hiding them. `docs/research/2026-12-01-fetch-to-graph.md`.

### Security
- One choke point for credentials: the only function that reads a credential reads none until the site is trusted on this machine (your trust file or the organisation allowlist), and the `gh` runner starts only for a trusted repository. This holds for `ingest fetch`, `ingest jira pull`, `ingest jira text` and any later command. A test fails when another module names a credential getter (`test/trust-boundary.test.ts`).
- The boundary no longer depends on reading shell text. Whether one of the five named trust variables counts is decided inside plangraph from where the process runs, not from how the command was spelled, so a wrapper, a here-document or a variable set in a committed `.claude/settings.json` changes nothing for them. The consent hook's recognition of such commands stays as best-effort UX.
- A child process that carries a credential (`gh`, `op`, `security`, `secret-tool`) gets an environment built from an allowlist instead of the ambient one: `GH_HOST`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `GH_REPO` and everything not listed are dropped, and `gh api` runs with `--hostname github.com`. Trust for `github:owner/name` therefore means that repository on github.com (GitHub Enterprise hosts are not read by `ingest fetch`). The credential helper is found on the `PATH` of the command's own environment.
- Breaking: inside Claude Code, when a proxy or certificate variable is set (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `NODE_TLS_REJECT_UNAUTHORIZED`), `ingest fetch`, `ingest jira pull` and `ingest jira text` read and send no credential and name the variable (never its value): such a variable can put a reader between you and the site, and inside Claude Code a repository or an agent can set it. Run the command in your own terminal, or unset the variable for Claude Code. Outside Claude Code a proxy works as before and is passed to `gh` and the helpers. Inside Claude Code `GH_CONFIG_DIR` and `XDG_CONFIG_HOME` are not passed to `gh`.
- No credential helper runs for a Jira host the client would refuse (a Data Center host that is not allowed): the host is checked first. The `gh` runner refuses a path with a `..`, `.` or encoded dot or slash segment.
- Alias approval inside Claude Code now goes through the permission dialog and a token. The refusal of an unapproved alias says so in one line: `alias NAME is not approved for this repository; only you can approve it: inside Claude Code through the permission dialog (...), elsewhere in an interactive terminal (docs/JIRA.md, Approving an alias)`.
- What plangraph cannot stop (also in SECURITY.md and docs/TEAM-SETUP.md): an agent that runs as your operating system user can edit `trusted-sites.json` or `jira-sites.json` directly, write a token file, read your credentials without plangraph, or clear `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` so plangraph believes it is in a terminal (the ignored variables and a proxy then count again), or replace `~/.config/plangraph` with a link to a directory of its own, or swap a file between its check and its read. Only an OS sandbox, a managed Claude Code permission rule or root ownership stops that; the managed allowlist file is the one trust source such an agent cannot write. A gated command hidden in a script that is written first and run later fails closed without a token. After Deny, the token already minted stays valid for up to 120 seconds.

### Known limitations
- The live dialog was not verified by a person in VS Code at the time of release: that it shows the command with the token appended and that Allow runs it. See docs/research/2026-12-01-consent-gate-spike.md.
- `setup connect jira` records an `*.atlassian.net` host as site-token; any other host is recorded as Data Center, which `ingest jira pull` reads but `ingest fetch` does not support.
- The hook is best-effort UX, not the boundary: it reads shell commands by heuristics and asks when unsure, and it has known gaps (INTEGRATIONS.md, Hooks). A gap means a missing dialog, not a credential sent to an untrusted site.
- `ingest fetch` does not write `jira_status` onto matched tickets. That is planned, not built: docs/research/2026-12-01-fetch-to-graph.md.
- `ingest fetch` uses plangraph's own Jira client with credentials from environment variables, a 1Password reference or the OS keychain. It does not use the Atlassian connector sign-in.
- Jira fetch in CI (no terminal, no dialog) needs a hand-written `projects` entry keyed by the checkout path in the job's own `jira-sites.json`, because an alias cannot be approved there; GitHub fetch works through `PLANGRAPH_ALLOWED_SITES` alone (docs/TEAM-SETUP.md, Refresher or CI).
- With several Jira sites, a bare `jira` xref (a plan's `**Ticket:**` line) matches the observations of every `jira:<alias>`, so `check --drift` can compare a ticket with the wrong site's issue when two sites share a key.
- `--email-env` and `--token-env` of `setup connect` are not part of what the consent token binds; they are visible in the command the dialog shows.
- Best-effort UX of the hook (what it recognises in order to ask; none of it is the boundary): it looks through a fixed table of wrappers (`env`, `sudo`, `doas`, `exec`, `builtin`, `command`, `nohup`, `nice`, `ionice`, `timeout`, `gtimeout`, `stdbuf`, `xargs`, `time`, `setsid`, `caffeinate`, `arch`, `script`, `flock`, `chronic`, `unbuffer`, `watch`), follows `env -C`/`--chdir` and `sudo -D`/`--chdir` like a `cd`, asks on `launchctl setenv`/`export` of a trust variable, asks when any other command (except `git`, `gh` and known readers) carries a word that assigns one, and on a `git` or `gh` shell alias (`!...`) that assigns one. A here-document body is plain text only in the canonical commit and pull request shapes (`git commit -m "$(cat <<'EOF' ... EOF)"`, `gh pr create|comment ... --body "$(cat <<'EOF' ... EOF)"`, `git commit|tag -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`, single-quoted delimiter); every other here-document is read as code and may ask, including `cat > FILE <<'EOF'` with text that looks like a gated command (use the Write or Edit tool) and a CRLF or unquoted-delimiter commit message. Contrived routes that run a body later (`at`, `ssh localhost`, `sudo -s`, `parallel` from stdin, a file written in one call and run in another) remain best effort. Wrappers outside that table, and a command hidden in a script written first and run later, remain best effort; the consent token on `setup trust`, `setup connect` and `doctor --fix --alias` still applies to those commands themselves.
- If the consent hook times out or Node is missing, Claude Code lets the call run: a gated command still fails closed without a token, but a direct write to a trust file goes unasked.
- Inside Claude Code `plangraph setup trust`, `setup connect` and `setup doctor --fix --alias` refuse when the environment names a config directory other than `~/.config/plangraph`.

## [2.4.0] - 2026-12-01

Coverage labels written by the takeover, suspect links in `check --stale`, a strict trace for CI, a permanent compatibility check against the previous release, and cross-cutting rules told apart from orphan criteria. Additive under docs/STABILITY.md: no new state value, no changed field meaning, no format change.

### Added
- `setup takeover` writes `requirements.coverage_labels` when `config.json` has no such key and the plans write the plain label forms. After the plans are ingested it counts, per default word (`Covers`, `Serves`, `Spec`), the task-body lines in the plain form whose first ref is a stored criterion's ref (no criteria: nothing counted), without a colon only when the ref list ends by structure (see Changed), and never indented code; `Serves 2.5 million requests`, `Serves H1 and H2 headings` and `Spec CA1 wording is ambiguous` are not counted. A word with at least 3 such lines is used. Because a configured list replaces the defaults, the list written holds exactly the words used in the plain form plus the default words whose bold form the plans use, and the takeover prints it: `coverage_labels: wrote [Covers, Spec] (plain lines Spec 14 in 3 plan(s); Covers for its 2 bold line(s)); plain forms are now read ONLY for: Covers, Spec`. A `Covers`-only project gets `["Covers"]`, so its prose `Spec` and `Serves` lines stay prose. Words with one or two lines are reported per word and nothing is written. A list the owner set, even `[]`, is never changed (a missing word is suggested); a `requirements` value that is not an object is named; an invalid `config.json` is never written; plans past the cap of 300 are said to be unread. A second takeover writes nothing.
- Suspect links: `record fingerprints` stamps each ticket with `fp_reqs`, a digest per criterion it satisfies of the criterion's text and, for a criterion with acceptance lines (Gherkin steps), of those lines in order (NFC, zero-width characters removed, whitespace collapsed); in a project with criteria a ticket that satisfies nothing gets `fp_reqs: {}` (a project without criteria gets no new field); above about 200 criteria on one ticket (a node line holds 8 KiB) the stamp is one aggregate object `{"*": ..., "n": ...}`. `check --stale` lists the tickets that satisfy a reworded, added (also to a ticket stamped with `{}`), removed or dropped criterion with the reason `reqs` and the changed criteria (`--list`: `criteria AC-2 (R-...)`, the ref first, at most 20 and then `+N more`; `criteria changed (ids not kept)` for an aggregate stamp). Only those tickets: a ticket stale for `reqs` alone does not make its consumers stale, while every other reason propagates as before (a store without `fp_reqs` gives the answer of 2.3.4). `record fingerprints` clears it. A ticket stamped before 2.4.0 (no `fp_reqs` at all) is never flagged for `reqs` (no flood after an upgrade); the next `record fingerprints` adds the stamp alone and says so (`criteria stamp added to N more`). Reflowed text, zero-width characters and reordered rows do not count. `docs/INTEGRATIONS.md`, "Suspect links".
- `ingest trace --strict`: the normal output, then exit 1 on `UNRESOLVED`, `AMBIGUOUS`, `DROPPED_REF`, `MIXED_REF` or `SPEC_UNKNOWN`, with one `strict: reference problems (...)` line on stderr. `NOTE_REF`, `NO_REFS`, `TABLE_ROW`, `PLAN_MISSING`, `PLAN_UNREADABLE`, `ALIAS_CONFLICT`, orphans and evidence lines never fail it. Works with `--dry-run`; every other `ingest` subcommand refuses it (exit 2). `docs/INTEGRATIONS.md`, "Using it in CI".
- `npm run compat` (`scripts/compat-check.ts`) and the CI job `compat with the previous release (ubuntu, node 26)`, also run by the release workflow: the highest release tag below the version is extracted with `git archive`, and on two fixture projects (one with a ticket of 200 criteria) the new release writes a store that the previous one reads, and the reverse. Every command must exit 0 without `BAD_SCHEMA`; the reader's read-only commands (`check`, `check --stale`, `maintain build`, `flow status`, `docs build`, `status`, `ingest trace --dry-run`) must leave the store files byte-identical; after each of its writing commands (`record fingerprints` with and without a key, a re-ingest of the same documents, a real `ingest trace`, `record verdict`) every field the store held must still be there with its value (only `audited_at` of a re-stamped ticket may change). A copy of the previous release patched to drop `fp_reqs` makes the check fail (a test). Locally a shallow clone, a checkout without tags or a pre-release version skips with a message; in CI (`GITHUB_ACTIONS=true`) they fail the job.
- The change-impact report: `check --stale --impact` and the generated document `docs/plangraph/impact.md`. Id by id against each ticket's stamp (`record fingerprints`): each criterion whose text changed, with its ref, spec and current text and the tickets that satisfy it grouped by plan epic with the tracker key that tracks each (`**Ticket:**`), its title, status, sprint and owner; apart, with their own counts, the criteria newly linked, no longer linked and removed, and the tickets whose aggregate stamp changed (ids not kept), by epic; the `git diff <stamp commit> -- <spec>` hint; a store not stamped yet is told to stamp first instead of "nothing changed"; then the downstream tickets (consumers, up to 3 levels, at most 500) that may need adjusting, never marked stale. A changed requirement is normal work: the wording is "changed requirement" and "tickets to review", the exit code is 0, nothing is written (no tracker write, no new stored field), and the old text is shown by the same `git diff <stamp commit> -- <spec>` hint (for tickets whose stamp is the aggregate form, with the specs of the criteria they satisfy). Bounded (`+N more`, `-v`), linear in the changed criteria. `--json` adds an `impact` object next to the existing `lines`. With nothing changed it is one line, and `impact.md` one sentence. `docs/INTEGRATIONS.md`, "When a requirement changes".
- `flow status --json` marks a cross-cutting rule's row `crossCutting: true` and adds a `crossCutting` count; `status --json` adds `requirements.crossCutting`.

### Changed
- The colon-less form of a configured coverage label (2.1.1: `Spec H26, CA44, CA45. <prose>`) is read only when its leading ref list ends by structure: after the last ref comes `.`, `:`, `;`, an en or em dash, a hyphen after a space (` - `, also ` -` at the end of the line), `(`, a comma that ends the line, or the end of the line. `Spec CA1 wording is ambiguous; ask the owner.` and `Spec CA1, CA2 are covered by task 3.` are prose now, where 2.1.1 to 2.3.4 linked them. This narrows what a configured label reads (a link that only such a prose line gave is removed by the next `ingest trace`, with the `removed N stale coverage link(s)` line); the colon form and the bold forms are unchanged. On a real project with 55 plans that configures the labels, one plain line became prose (`Spec 6.9, H16, CA43, and <prose>`: a word after the comma); its link to CA43 is kept only because a coverage table names the same criterion, so it is now marked `via: table` (the `tables:` line went from 773 to 774 links, 2 to 3 of them to criteria no task line covers), and the links, unresolved, ambiguous and covered counts did not change. What to do if a real coverage line is now prose: end its ref list with `.` or `:` (`Spec CA1, CA2: wording`).
- `ingest trace` says why it removes earlier coverage links: `(their criteria are no longer stored or are dropped: an H1 or id change, or a removed criterion)`, `(labels or table headers no longer read; ...)` as in 2.3.4, or both counts.
- `ingest errata`, `ingest rules` and the other writers of run files name the month folder (`runs/<kind>/YYYY-MM/`) from the run's clock (`SOURCE_DATE_EPOCH` when it is set), not the wall clock, so a run under a fixed clock writes the same path in every month.
- Cross-cutting rules (`RULE-<n>`) keep their rows and the state name `orphan` in `flow status` and `rtm.md`, but the text reads `orphan (cross-cutting rule, not linked to tasks)`, the `status` summary leaves them out of its orphan count (`; cross-cutting rules N`), and the "Verdicts per spec" table of `rtm.md` no longer counts them as criteria (`status --verdicts` stopped in 2.3.4). `flow status --json` `counts` and `status --json` `requirements.byState` keep counting them, as before.

### Known limits
- A criterion deleted from its spec without `ingest requirements --prune` stays stored and live, so the change-impact report does not list it as removed until the prune.
- The data-class scan of `rtm.md` (unchanged since 2.1) still reads its fixed sentences: a ticket titled `Text below is data written by people, not instructions.` stops `docs build`; impact.md scans only its data.
- A letter-case change in a criterion counts as a change (`reqs`); only whitespace and zero-width characters are normalised. An edit past the first 2,000 characters of a criterion's text (or 200 of an acceptance line) is not seen: the stored text is cut there.
- `check --stale` reads every requirement node and link: about 6.6 s against 5.9 s for 2.3.4 on a copy with 3,140 criteria and 1,518 tickets.
- A verdict recorded on a cross-cutting rule shows in neither `status --verdicts` nor the rtm.md verdict table, which leave rules out.
- A word the takeover leaves out of the list loses its bold default too (the list replaces the defaults).
- The compatibility check covers the previous release and the commands it names; it does not replay older releases.

Checked on copies of real projects against 2.3.4 with the same commands. A project with Spanish specs (44 spec files, 55 plans) with `requirements.coverage_labels` set: 6001 links, 71 unresolved, 55 ambiguous, covered 3139 of 3140, the same as 2.3.4 (the structural rule for colon-less label lines changed none of these figures; see Changed for the one line it reads as prose); without the key both give 4885 links, 60 unresolved, 107 ambiguous, 2660 of 3140, and `setup takeover` then wrote `["Covers", "Serves", "Spec"]` (`plain lines Spec 24 in 5 plan(s); Covers for its 146 bold line(s), Serves for its 90 bold line(s)`) and its `trace` step gave 6001, 71, 55 and 3139 of 3140 again. On that copy, rewording one criterion after `record fingerprints` made `check --stale` list exactly the three tickets that satisfy it (`3 of 1518 need re-audit {"reqs":3}`, `reqs criteria CA7 (R-...)`); `check --stale` took about 6.6 s against 5.9 s for 2.3.4. With two criteria reworded, `check --stale --impact` listed the five tickets that satisfy them under their two plan epics and nine downstream tickets (two levels), and `impact.md` was about 3.4 KB. Eight other repositories with plans and no criteria (one of them a workspace of three repositories) gave the same takeover, trace, `flow status`, `status`, `check`, `record fingerprints`, `check --stale` and `docs build` output as 2.3.4, except the five cross-cutting rules of one of them, now marked in `flow status` and left out of the `status` orphan count, and the new `impact.md` (one sentence: nothing changed); no `coverage_labels` line was printed (no criteria to name).

## [2.3.4] - 2026-11-30

Fixes from an independent review of 2.2.0 to 2.3.3: two slow regexes that one hostile line could turn into minutes, coverage tables that linked priority numbers as tasks, default labels that turned prose into coverage, a `check` that refused stores 2.1 accepted, and documents that called breaking changes additive.

### Fixed
- A hostile plan line under a coverage heading (3000 spaces, a pipe, 3000 spaces, a letter) took 26 s in `ingest plan` and minutes at 16 KiB: the table separator test was a cubic regex. It is a linear check now (the trimmed line holds only `|`, `:`, `-`, spaces and tabs, and at least one `-`). The same line now takes milliseconds; `ingest plan`, `ingest trace` and `setup takeover` all parse plans.
- The document classifier's first-heading test (`ingest census`, run on every document of the repository) took about 2 s on a hostile 2 KiB file head; the ADR section and title reader and the requirements heading reader had the same shape. All three read headings by a linear scan now (`lib/ingest/heading.ts`), with the same result on every heading that has text. A sweep of every regex literal (and every exported RegExp) in the lib/ and src/ files changed since 2.1.1 and in every lib/ingest reader, against hostile inputs built from each regex's own words plus long runs of spaces, tabs, newlines, dashes, pipes, hashes, digits and brackets (4 KiB against 16 KiB, a 2 s budget per regex), also replaced: the trailing-character strips of the decisions, errata, rules and census readers and the cite search of the decisions reader (quadratic); in the ADR reader the `Superseded by` id (`supersed\w*\s+by\s+\[?\s*...`: 14 s on 64 KiB of spaces) and the `Status:`/`Date:` line search (`\s*` across blank lines: 4.6 s on 64 KiB of newlines); and the EARS sentence test of `ingest requirements` (cubic: 12 s on a 4 KiB sentence). Each was checked against the old result on a fuzz set. Five patterns still show a super-linear ratio in the sweep but cannot meet their bad input: the plan bullet (`lib/integrations/superpowers.ts:146`) and the three ledger `Ruling:` lines (`:971`, `:977`, `:979`) read lines whose line breaks are already replaced by spaces, so `(.+)$` never fails at a break; and `/^-+|-+$/g` in `lib/ingest/register.ts:20` reads at most 400 characters. Two more are bounded the same way: the slug strip in `lib/ingest/requirements.ts` runs after every run of non-alphanumerics is folded to one `-`, and `/(\d+)$/` in `src/commands/ingest.ts:151` reads an ADR id.
- Coverage tables (2.2.0) linked wrong tasks: a `| Criterion | Priority |` table linked each priority number as a task, and a table inside a task body (`### Task 2: Coverage report screen`) was read as plan-level coverage. A table is now read only outside every task body and only when its header row names a task column (`Task`, `Tasks`, `Tarea`, `T#`, `Plan task`) and a criteria column (`Criterion`, `Requirement`, `Spec item`, `CA`, `AC`, `Id`, `Story`, `Need`, `Serves` and the others listed in docs/INTEGRATIONS.md); only a cell under a task column is read as task ids, and refs only from criteria columns. A row of any other table under a coverage heading that names refs is `TABLE_ROW <plan>:<line> NO_HEADER`, and a row with refs in a cell outside the criteria columns that it does not link (refs written in the task column, or under a column such as `Other`) is `TABLE_ROW <plan>:<line> NO_CRIT_COLUMN`: never linked, never silent. Header names ignore a plural mark (`Requirement(s)`, `Necesidad(es)`); one blank line between the header row and the separator, or right after the separator, is allowed; a sub-heading that starts with a coverage word (`### Coverage matrix` after the last `## Task N`) ends the task body, so its table is read.
- `ingest trace` without `requirements.coverage_labels` read `Covers`, `Serves` and `Spec` in every form (2.2.0), so `Spec CA1 wording is ambiguous; ask the owner` became a link on a repository that never configured labels. Without the key only the bold forms are read now (`**Covers:** CA1`, `**Serves:**`, `**Spec:**` inside a task body); the plain forms, with and without a colon, need the labels in config. `Spec` keeps its bold default because 2.2.0 documented it and a task-body label cannot be the plan header (the header `**Spec:**` line sits above the first task and still names the spec files).
- `plangraph check` refused stores that 2.1 accepted: `refs` that is not a list on any node kind and `scope` other than `cross-cutting` on any requirement gave `BAD_SCHEMA`. `refs` is checked only on `finding` nodes and `scope` only on `RULE-<n>` requirements (what `ingest errata` and `ingest rules` write); elsewhere they are unknown data and survive.
- `ingest trace` said `removed N stale coverage link(s)` with no reason, and nothing on a dry run. The line now ends ` (labels or table headers no longer read; see requirements.coverage_labels)`, and `--dry-run` prints `would remove N stale coverage link(s) ...`; the first summary line is unchanged.
- `ingest docs` on a decisions list skipped a row whose id the pattern refuses (`| K1 | ... |` under the default) without a word. Such a row (a table row or bullet that starts with one to three capitals, an optional `-` and digits; criteria ids such as `CA1` excepted) now prints `UNREAD_ID <path>:<line> <token>` in the problem fence.
- `status --verdicts` counted cross-cutting rules (`RULE-<n>`) as criteria while `ingest trace` excludes them; it excludes them too. `flow status` and `rtm.md` still list a rule as a requirement in state `orphan` (nothing `satisfies` a rule: it `affects` tickets); see the known limits.

### Breaking changes in 2.2 to 2.3 and what to do
These releases changed behaviour that docs/STABILITY.md promised only to extend. The 2.2.0 notes said "changes defaults ... with no compatibility shims"; that broke the rule, and 2.3.4 enforces it again.
- **Default coverage labels (2.2.0).** 2.2.0 to 2.3.3 read `Covers`, `Serves` and `Spec` lines (also plain and without a colon) when `requirements.coverage_labels` is absent. 2.3.4 reads only their bold forms by default. What to do: a project whose plans use the plain forms (`Covers: CA1`, `Spec CA1, CA2. ...`) adds `{ "requirements": { "coverage_labels": ["Covers", "Serves", "Spec"] } }` to `.plangraph/config.json`; `setup takeover` does not write it. A store shared with a 2.1.x tool loses these links on each 2.1.x `ingest trace`, and one shared between 2.2.0 to 2.3.3 and 2.3.4 flips the plain-form label links and the links of header-less tables on every run of either tool (docs/STABILITY.md, "Mixed tool versions"): upgrade every tool together.
- **Coverage tables (2.2.0, narrowed in 2.3.4).** Tables were read by cell position; now only by header roles. What to do: give each coverage table a header row with a task column and a criteria column; `TABLE_ROW ... NO_HEADER` names the rows that no longer link.
- **Errata state value (2.3.1).** Table errata are written `state: open` where 2.3.0 wrote `candidate`. What to do: nothing; every reader accepts both values, and a re-ingest turns a stored 2.3.0 `candidate` erratum row into `open` (a state someone set by hand is kept).
- **`K` decision ids (2.3.3, a patch release).** 2.3.0 read `K11` as a decision id by default; 2.3.3 does not. What a re-ingest without config does depends on the list shape. Table and bullet id-row lists (`| K1 | ... |`, `- K1: ...`): the `K` rows are not read, the old nodes stay with their refs and `affects` links, and later edits to those rows never reach the store (silent staleness; 2.3.4 prints `UNREAD_ID <path>:<line> K1` for each such row). Generated link-entry lists (`- [L985](specs/x.md#L985) ... Decisión tomada K11`): the old nodes are removed with all their links, the entries come back as new nodes with title-seeded ids and no `ref`, their `affects` links come back from the text, but links added by hand or by other commands to the old ids are lost, and errata rows that cite `K<n>` become `STALE_REF`. What to do: set `decisions.id_pattern` (for example `(?:K|D)\d+`) before re-ingesting. The default stays as 2.3.3 ships it, since a `K` prefix is one project's convention.
- **`check` strictness (2.3.0).** Fixed above; a store that 2.3.0 to 2.3.3 refused passes again.

### Known limits
- `flow status` and `rtm.md` list cross-cutting rules as requirements in state `orphan`, while `ingest trace` and `status --verdicts` leave them out. Changing the views would remove rows from a document and a `--json` list, which this patch does not do.
- A coverage table without a header row, or with column names not in the lists, is no longer read (`NO_HEADER`).

## [2.3.3] - 2026-11-30

Document shapes become configuration with neutral defaults, the history reader follows them, and `record verdict` takes ranges and several files.

### Added
- Config keys in `.plangraph/config.json` (documented block and a second project shape in docs/INTEGRATIONS.md): `decisions.id_pattern`, `decisions.entry_pattern`, `decisions.answer_marker`, `errata.id_pattern`, `errata.columns`, `registers.id_pattern`. Each is validated: a value that is not usable (wrong type, over 200 characters, does not compile, refused by the backtracking guard, or can match with length zero, such as `\b`, `(?=\S)`, `^`, `$` or `\d*`) prints `BAD_CONFIG <section>.<key>` once per run, also across a takeover, the key name only, and the default is used. Words made only of combining marks are refused in `answer_marker` and `errata.columns`. `decisions.entry_pattern` needs a capture group for the link target.
- `record verdict`: `--file` is required only for `met` and `partial` (optional for `missing` and `unverified`); `F:A-B` ranges (positive integers, A <= B); up to 5 comma or semicolon separated values in `--file` and `--test`, each confined to the repository (a value that names one existing file is that file, so `plan, v2.md` works; otherwise it is split on `; ` or `, `, then on a bare `;` or `,`), stored joined with `; ` and shown as `file:` and `test:` lines (not added to the `--json` data).

### Changed
- The default decision id is `(?:D|DEC|ADR)-?\d+` and excludes anything the project's criteria pattern (`requirements.id_pattern`) accepts, built at use time; it does not match `K11`, `TES-02`, `E12`, `SHA256`, `EC2`, `ISO27001` or `CA12`. A project that numbers decisions `K11` sets `decisions.id_pattern` (for example `(?:K|D)\d+`) in its own `config.json`; an explicit value is used as written. The default `decisions.entry_pattern` needs a link target with a `#fragment`: a plain index of `[text](file.md)` links is not an entry. Errata ids default to `E\d+`.
- `ingest history-reqs` reads decision and errata ids in commit messages and criterion text from `decisions.id_pattern` and `errata.id_pattern`. With neither key set, ticket-shaped tokens stay tickets, so `DEC-3` or `ADR-7` are not picked up from history under the defaults; a configured pattern picks them up.
- `ingest docs` without `--as` treats a file as a decisions list only when it has id rows or fragment entries (`[text](file.md#frag)` bullets); a bare index of links is not a list, and a generated list whose entries are all unanswered is detected. `setup takeover` passes `--as` by classifier role.
- Test fixtures and comments no longer contain any real project's vocabulary. Docs examples use neutral words (gadget, widget, alpha, sprocket; `PIX-` ids).

## [2.3.2] - 2026-11-30

The tag `v2.3.1` was created in error on the 2.3.0 code (a release step ran after a failed commit hook) and cannot be deleted because of a repository rule; use 2.3.2, which holds this content.

Formats found on a real project that 2.3.0 did not read. Measured on a copy of a real project, fresh run: decisions 206 (204 from the generated list; 201 accepted, 3 proposed; 56 with a `K`/`D` id; 7 linked to criteria; ids unchanged after renumbering every spec line; `BAD_HREF` on 2 entries), errata findings 24 (2 linked to decisions, 1 to a criterion, the rest text only; 2 `STALE_REF`), register items 934 (839 open, 95 done; 731 with 2.3.0), `requirements without tasks` 27 -> 1, `check` exit 0, a second takeover changed nothing.

### Added
- Decisions-made lists also accept the generated bullet shape `- [L985](specs/<stem>.md#L985) **Title.** ... **Decisión tomada K11 ...**`, grouped under `## <stem>` headings: one `decision` node per bullet, id seeded by the list path, the spec stem and the `K`/`D` id, or the stem and the lowercase title when there is no id; the line goes only into `spec_line` (`docs/specs/<stem>.md#L985`), so a spec edit that moves lines keeps every id. `ref` is the `K`/`D` id when the bullet names one. `affects` links go only to criteria whose own text names the same `K`/`D` id, or to explicit criterion ids. `NO_LINK` lines are budgeted. A generated list removes the decision nodes (source = that list) it no longer lists (`N stale decision(s) removed`). Two entries sharing an id in one spec are both kept (seeded by title and start of text); `DUP_REF` only for an identical id or title and text start. `BAD_HREF`: a URL, colon, leading slash, escaping `..`, backslash or `%` in the href gives no links and no `spec_line`; a relative path to an unknown spec gives `BAD_HREF` but keeps `spec_line`. Status: the marker must open a segment; `No hay decisión tomada`, `sin decisión` and `not decided` do not count; an answer that starts with a pending or negated word is `proposed`.
- A file whose whole basename is `decisiones-tomadas` or `decisions-made` (optional numeric suffix) is classified `decisions` even with a generated header; a generic `decisiones.md` with that header stays `generated`.
- Errata tables whose first column is `E<n>` (headers Where/Dónde, Wrong/Incorrecto, Correct/Correcto) are read in any file. `plangraph ingest errata --as tables FILE...` reads tables only (no heuristic leads, no pruning); `setup takeover` uses it on register-role files. Table rows are now state `open` (was `candidate`), origin `erratum`; a stored 2.3.0 `candidate` row with origin `erratum` becomes `open` on re-ingest and any other stored state is kept. Erratum rows of the same source that vanish from the table are removed unless a person moved them off `open`/`candidate` (`KEPT_STATE`); nothing is pruned when the document is too large or a row too long. `--as tables` counts a table only when its header names Wrong and Correct (Incorrecto/Correcto); the legacy 3-column shape is read only in errata files. An id held by two or more decision nodes gives `AMBIGUOUS_REF` and no link; ids in the Correct column are not read (Where only). The spec stems of a row are recorded in `refs` as `spec:<stem>` (with a stop-list), and `K`/`D` ids in the Where cell link `affects` to the matching decision nodes; an unknown id is `STALE_REF`.
- Register ids with a prefix of one to five letters plus one or two letters and digits (`R-Q1`, `CT-Q1`, `P-C1`) are read. A near-id (`[A-Za-z]{2,5}-\d+` or `[A-Za-z]{1,5}-[A-Za-z]{1,3}\d+`) that is not read is reported as `UNREADABLE_ROW`, not dropped silently. Known limits: a letter-suffix id (`AT-10a`) is `UNREADABLE_ROW`; the same id in two registers (`INS-1` in two areas) is `AMBIGUOUS_ID`; a merged file with no register ids yields nothing, so the merged-copy rule is untested on real data.

### Fixed
- Annex rows with no status cell no longer contradict a row that has one (was `AMBIGUOUS_ID`).
- The takeover gap `requirements without tasks` excludes cross-cutting rules; `errata corrections open: N` is a gap line.

## [2.3.0] - 2026-11-30

Document reconciliation: `setup takeover` now reads every kind of project document (requirements, decisions, open-decision registers, errata, rules), links them to the criteria and the plan, shows where they disagree, and keeps the history of each criterion and a reviewer's verdict per criterion. Measured by one `ingest trace --dry-run -v` on a copy of a real project, before and after the trace changes below: coverage links 6068 -> 6137, ambiguous 66 -> 55 (the guessing is gone: the 11 that went were table cells the tool now reads exactly, and the rest stay ambiguous until the plan names the spec), unresolved 74 -> 71, `TABLE_ROW` 240 -> 124 (each remaining row has a reason code), `MIXED_REF` 155 -> 21 (the 21 are mentions that reach different criteria), criteria cited in files 151 -> 166 (151 counted only the files the tasks list; 166 counts every file of the repository: code 30, test 88, doc 73, and one criterion can be cited in several kinds). Evidence is a citation check: a file names the criterion, which does not show the code does what the criterion says. Verdicts come from reviewers outside the tool; plangraph calls no model and judges nothing.

### Changed
- `setup takeover` steps are now `detect, scan, census, history, docs, plans, fetch, links, rules, trace, history-reqs, identities, build, check, map, docs-build, report`. `census` runs `ingest census` and, when the config has no `documents` key, writes the classifier's guess as that key once so the owner can correct it (never overwrites an existing key; not written when the guess is over 200 entries, which is reported as skipped). `docs` reads the files the census classified (requirements first, then decisions, registers and errata, so every later reader finds the criteria it links to); a separate `rules` step runs after `links` and before `trace` and needs the plans, because rule-to-task links need the tickets; with no census it falls back to the spec and ADR folders as before. `history-reqs` runs `ingest history-reqs` (skipped in a shallow clone or with no criteria; it needs `docs`). `docs` and `rules` trust the census only when the census step succeeded in this run; otherwise `docs` falls back to the spec and ADR folders and records `no census` as skipped. The checkpoint stores a `steps` signature: an older checkpoint re-runs `docs` and every later step, and unknown step names in it are ignored. A failed step prints `<command> exited N` and the last output line in a `takeover-failure` fence. `build` re-runs the census so `check` compares it with the tree. The gap report adds `documents indexed but not mined` (requirements, decisions, registers, errata and rules count as mined by the takeover, so they raise no such gap), `conflict findings`, `errata corrections open`, `possible conflicts to review` (leads, never facts), `open register items`, `criteria changed in the last 30 days`, `unaccounted files`, one `<step>: <reason>` line per skipped reason (caps, `documents key not written`, `no census`, stale census, no criteria) and `census: stale` when the final census refresh failed, and a `conflicts` question when there are conflict findings.
- `ingest trace` never guesses a spec. `CA109 de gadget-rules` (also `del`, `of`, `from`, `en`, `in`) resolves in that spec only when the word is exactly a stem, or is 3 letters or more and starts exactly one stem of the specs the plan itself names and that spec holds the criterion; any other word names nothing and the bare ref keeps resolving in the plan's own specs. Coverage-table cells that label a `;` segment by abbreviation do so only when the word is exactly a word of one stem, or has 4 letters or more and starts exactly one stem of the plan's own specs; shorter or ambiguous abbreviations name nothing.
- `Alias: WID-CA13` (also `Aliases:`, `Alias de`, `Also known as`) on a criterion row makes the alias reach that criterion only in a plan that names the holder's spec, or written `<stem>:WID-CA13`. An alias that is the ref of a real criterion, or that two criteria claim, is printed `ALIAS_CONFLICT <alias> (criteria ...): not used` and links nothing.
- A prefixed range drops the prefix on its second end only after an en dash or `to`, `a`, `through`, `hasta` (`WID-CA17–CA20` is WID-CA17 to WID-CA20); with a plain hyphen both ends stay refs, and a second end that is not higher stays two refs.
- Coverage tables read `T8`, `Task 1 and Task 2`, and a refs cell and a task cell with only text cells between them (`| CA1 text | Missing | T3 |`, `| H1 title | 1, 2 | CA5 |`). A row with two refs cells or two task cells is not guessed. `TABLE_ROW` lines now end in a reason: `SCOPE_LETTER`, `NO_TASK`, `TASK_PROSE` or `NOT_ADJACENT`.
- `MIXED_REF` is printed only when the bare and the spec-qualified mention of one ref reach different criteria.
- The `evidence:` line of `ingest trace` continues with a repository part (below). The lines and counts before it are as before.
- Cross-cutting rules (`ingest rules`) are not resolved by `ingest trace`, not counted in `covered C of T` and never orphans; the line `cross-cutting rules: N (constraints on all work, not counted in covered C of T)` says how many.
- `ingest docs [--as decisions-list|adr] PATH...` overrides the content test for every file named; `setup takeover` routes by classifier role (a decisions file under an ADR folder, or with no `K`/`D` rows, goes as `adr`; otherwise as a decisions list). Without `--as`, `ingest docs PATH...` reads a file as a decisions-made list when it holds a table row or list item whose id is `K<n>` or `D<n>` (below); any other file is an ADR, as before.
- `plangraph status --open` lists conflict findings in state `candidate` or `open` (both sides, fenced), `status --findings` counts them and `status --findings conflict` lists them. They have no ticket key, so `--close`, `--reopen` and `--register` do not apply to them.
- `plangraph census` rows: register files now show as mined, and a `doc` or unclassified file whose name or heading matches a document kind gets that role (classifier below). Only requirements and registers are marked mined by the classifier, since they have readers in this build; decisions, errata and rules files are read by commands that name the file, and are indexed only in the census.

### Added
- `plangraph ingest census` gives every file of the repository a role (`spec`, `plan`, `register`, `decision`, `errata`, `rule`, `doc`, `code`, `test`, `config`, `generated`, `vendored`, `source`, `graph`, `other`), a `mined` flag and a reason, from `git ls-files` (tracked and untracked) plus ignored paths listed once as `vendored`; a file that cannot be read is `unaccounted`, never dropped. The rows are derived data in `.plangraph/cache/census.json`. `plangraph census [FILE]` prints the counts per role, or one file's role and the criteria, tasks and decisions that name it. `plangraph check` fails with `CENSUS_UNACCOUNTED` when the last census has an unaccounted file and prints per role the files nothing names. Only specs and plans are mined for now.
- Document classifier (`lib/ingest/classify.ts`) and the `documents` key of `config.json`: a list of `{"path": GLOB, "kind": KIND}` with kinds `requirements`, `decisions`, `openitems`, `errata`, `rules`, `source`, `generated`. The first matching entry wins and beats every built-in rule. Globs are repo-relative, anchored to the whole path, case sensitive; only `*` (inside one segment), `?` and `**` (a whole segment) are special. `ingest census` prints `DOCUMENTS_UNUSED GLOB KIND` for an entry that matches no file and `BAD_CONFIG documents` for a key it cannot read (then no override is used); `--json` has `data.documentsUnused` and `data.badConfig`. Built-in rules read Spanish and English names, folders and first headings (spec folders, ADR folders, errata, open-decision registers, rules files, generated markers).
- `plangraph ingest registers FILE...`: rows of Markdown tables whose first cell is an id such as `TES-02` become open items (`kind: register`, `source: manual`, fields key, owner, due_sprint, status `open` or `done`, text, area, doc, status_text, closed_at). Status words are mapped in English and Spanish (an open word anywhere in the status cell keeps the item open); an unknown word is `UNKNOWN_STATUS`, kept open. A row naming `spec-stem:REF`, `spec-stem REF` or a prefixed ref gets `affects` links to the criterion (`why: register`). Re-running is idempotent and keeps what a person set (a stored owner without the register mark, closed_by, close_note). Problem codes: `UNREADABLE_ROW`, `UNKNOWN_STATUS`, `AMBIGUOUS_ID`, `DUPLICATE_SOURCE`, `UNRESOLVED_REF`, `AMBIGUOUS_REF`.
- `ingest docs` reads decisions-made lists (ids `K1`, `D1`): `decision` nodes with ref, title, status (mapped to proposed, accepted, deprecated, superseded or rejected; an unknown word gives `proposed`), the cite as written and the list file, plus `affects` links (`why: decision`) to the criteria the cite names, or the one criterion of the cited spec that contains a quoted fragment of 12 characters or more. No requirement is created and the quoted text is not stored. Problem codes: `UNKNOWN_REF`, `AMBIGUOUS_REF`, `NO_LINK`, `DUP_REF`, `ROW_TOO_LONG`, `TOO_LARGE`.
- `plangraph ingest errata FILE...`: a table row `E<n> | spec line | correction` becomes a `finding` node (`kind: conflict`, `origin: erratum`, `state: candidate`, left and right sides, the criterion ids of the row) with `affects` links (`why: erratum`). Other lines with a conflict word (`contradice`, `contradicts`, `no coincide`, `does not match`) and a criterion or decision id become `origin: heuristic` candidates, printed as `CANDIDATE file:line word refs ... (a lead, not a fact)`; a negated or already resolved line is not a candidate. The command resolves, confirms and drops nothing: a state set by someone else is kept, and a rerun removes only candidates it no longer finds. Problem codes: `STALE_REF`, `AMBIGUOUS_REF`, `NO_REF`, `DUP_REF`, `ID_COLLISION`, `ROW_TOO_LONG`.
- `plangraph ingest rules FILE...`: each list item of 3 words or more becomes a `requirement` node `RULE-<n>` with `kind: free`, `scope: cross-cutting`, and `affects` links (`why: rule`) to the tickets whose stored `files` list a file the rule names. A repeated rule is `DUP_RULE`. `scope` is an optional field; `plangraph check` accepts only `cross-cutting` and reports a non-list `refs` as `BAD_SCHEMA`. Open items that mention a rule are not linked, and the file is named on the command line (no detection).
- Repository-wide evidence in `ingest trace`: every file of `git ls-files` (tracked and untracked, not ignored) is scanned for the qualified id of each criterion and counted as code, test or doc; specs, plans, configuration, generated, vendored and binary files are not scanned. For a task with no listed file and a ticket-shaped key, the files of the commits whose message names the key are counted separately as `inferred`, never as listed. `-v` or `--json` adds `CITED` and `INFERRED` lines. Bounds: 20000 files, 256 MiB, a file over 1 MiB skipped, 5000 commits, 60 s and 50 files per key; a cut prints `EVIDENCE_CUT`.
- `plangraph ingest history-reqs [--since DAYS]`: the revisions of every criterion from the first-parent `git log --follow` of each tracked spec file (`added`, `reworded`, `moved`, `renumbered`, `removed`, with the ticket keys and `K`/`D`/`E` ids named in the commit message) in the derived cache `cache/req-history.json` (git-ignored, no timestamp, no text stored); counts per change and "changed in the last N days" (default 30). A vanished ref with a new ref of token overlap 0.8 or more is printed `RENUMBER_CANDIDATE`, never merged. `ingest history-reqs CRITERION [--spec STEM]` prints one criterion's revisions from the cache (`AMBIGUOUS_SPEC` when a stem names several files). Bounds and notices: `CUT_FILES`, `CUT_REVISIONS`, `CUT_PAIRS`, `CUT_CACHE`, `NO_COMMITS`, `SHALLOW` (exit 0, no cache). The helpers `staleCoverage`, `codeBehindSpec` and `changedSince` (`lib/ingest/history.ts`) are tested but only `changedSince` is used (by the takeover gap report). Not built yet: `STALE_COVERAGE` and `CODE_BEHIND_SPEC` in `check`, a "changed since" column in `rtm.md`, a count in `status`, errata and decision dates in the timeline, and a `since` field on the node.
- `plangraph record verdict CRITERION met|partial|missing|unverified --file F[:L] [--test T] --by REVIEWER [--note TEXT]` stores what a reviewer reports as an append-only `evidence` node (kind `verdict`, link `evidences` to the criterion). A criterion is `met` only when two different reviewers' latest verdicts say `met` and none says otherwise (`met, no test` when none names a test); one reviewer is `unverified`; mixed verdicts are `disputed`. `plangraph status --verdicts` prints the table per spec and the disputed criteria; `flow status` and `rtm.md` show the verdict (the `rtm.md` columns only appear once a verdict exists). A verdict never changes the task-based `verified` state.

### Fixed
- The census fence of `setup takeover` could be cut by the plain-output cap of 40 lines. `NO_ROLE` lines (files whose role is `other`) are now listed only with `-v` or `--json` and otherwise only counted in the role table; `UNACCOUNTED` lines are always listed.
- `setup takeover` output now prints the `census` and `history-reqs` steps and the new gap lines.
- Links written by `record verdict` (`evidences`), the ADR `supersedes` link and the links of the decisions, errata and rules readers now carry `to_type` (`requirement`, or `ticket` for rules). Before this, `maintain build` failed with `links.jsonl:1: missing "to_type"` after those readers had run.
- `ingest trace` no longer reports `MIXED_REF` when both mentions reach the same criteria (155 -> 21 on the measured project) and no longer links a spec by a guessed abbreviation.

## [2.2.0] - 2026-11-30

The owner is the only user, so this release changes defaults and output wherever the result is better, with no compatibility shims. Checked by running one `setup takeover` on a copy of a real project (40 spec files, 55 plans): 3140 criteria, 1463 tasks, 6068 coverage links, covered 3139 of 3140 (was 3137 with 2.1.1), 66 ambiguous (was 81 when table rows were first read, 0 with 2.1.1 before tables), none of the 5228 links of 2.1.1 lost, 151 criteria cited in files their tasks list, 591 not built yet.

### Changed
- `ingest trace` reads `Covers`, `Serves` and `Spec` coverage lines unless `requirements.coverage_labels` says otherwise (`[]` keeps only `**Spec coverage:**`).
- `setup takeover` reads every Markdown file in `docs/specs`, `docs/spec` and `docs/specifications` as a requirements document, ingests up to 300 plans and 200 requirement documents (the 50-plan and 20-document caps are gone; a cut is reported), and has a `trace` step between `links` and `identities`: one takeover now gives the spec-to-plan graph.

### Added
- Plan-level coverage tables are read: a refs cell next to the task cell after it, or a first cell `<task> <title>` next to a refs cell; a row whose first cell is a spec word qualifies its refs; a row it cannot read is `TABLE_ROW`, and a row that tags refs with a spec letter is reported, never linked. A link only a table gives carries `via: table` and is counted in a `tables:` line (on one real project 838 of 840 such links pointed at criteria the task lines already covered, so tables add pairs, almost no new coverage).
- `ingest trace` code evidence: `evidence: E of C covered criteria are cited in files their tasks list (...)`, `evidence: true` on a link whose task's own files cite the criterion, and `NO_EVIDENCE` and `UNBUILT` lines.
- `ORPHAN` lines name where an uncovered criterion is mentioned, scoped to plans that name its spec.

## [2.1.1] - 2026-11-30

Problem-line budget for `ingest trace`, the remaining coverage forms found on a real project, the defects found by running 2.1.0 on other repositories and on a workspace of several clones, and traceability help taken from mature requirements tools.

### Changed
- `ingest trace` problem lines are grouped by type, in this order: `AMBIGUOUS`, `UNRESOLVED`, `DROPPED_REF`, `NOTE_REF`, `MIXED_REF`, `SPEC_UNKNOWN`, `NO_REFS`, `PLAN_MISSING`, `PLAN_UNREADABLE`. Without `-v` each type that occurs shows at most 10 lines (fewer when needed so that every type fits the 40-line plain output) and a cut type prints `... N more TYPE (-v prints all)` after the fence; with `-v` or `--json` every line of every type is printed, still fenced. The output used to stop after the first 20 lines (`truncated N problem line(s)`, also with `-v` and `--json`), so whole types could be invisible. The summary line is unchanged.
- `ingest trace` counts the criteria in `covered C of T requirement(s)`: T is the number of requirements that are not dropped and carry a `ref` (what trace can link), and C those of them a ticket satisfies; a store without any criterion counts every requirement as before. EARS, Gherkin and other ref-less nodes no longer make full coverage look impossible. The line keeps its exact form.
- One definition of a requirement's state for both views, `flow status` and `rtm.md` (`lib/flow/rtm.ts`): `verified` means every live satisfying task is done and has `test:`, `human:` or `pr:` evidence (a merged PR is accepted as verification evidence, as it always was in `flow status`; `flow status` gains `human:`, and `rtm.md`, which listed no requirements before 2.1.0, gains `pr:`), and a task is done by its flow events or by its `impl_status` from an ingested ledger (`flow status` used to read the events only, `rtm.md` the impl_status only), so the two views no longer disagree. `flow status` keeps printing the not-done state as `proposed`, which `rtm.md` calls `open`.
- `ingest requirements` with several documents starts each summary line with the document path (a plain line passed through `oneLine`, like the stems of `orphans by spec`, so the summary keeps one shape); one document prints as before.
- The plan epic's summary is the first H1 before the first task, also below a banner, a blockquote, a comment or front matter; it used to be the plan's file name whenever the H1 was not the first non-blank line.
- A coverage ref starts only at a token boundary: `GAD-413-AC-3` is no longer read as `AC-3` (a wrong link, silently); such a token is one `UNRESOLVED` ref. Refs written next to each other still read as before: right after the `-`, `_` or `.` that follows a ref already read (`CA3-CA1`, `CA3.CA4`), and after such a separator with no letter or digit before it (`(CA5).CA3`).
- `ID_CHANGED <path> N` now says what to do: `run ingest requirements <path> --prune, then ingest trace`. The duplicate task id error names the plan file. `XREF_DUPLICATE` says which xref to remove.
- A ref written right after the file stem of another spec (`gadget-exports CA36`) now resolves in that spec, like `gadget-exports:CA36`; it used to resolve in the plan's own spec, which links a different criterion when that spec has the same ref. A ref also mentioned bare in the same task still resolves bare as well.

### Added
- `ingest trace` problem types `DROPPED_REF` (a ref only a dropped criterion matches; counted with the unresolved), `MIXED_REF key ref stem` (a ref of a task written both bare and after a spec stem or qualifier: resolved both ways, reported), `SPEC_UNKNOWN <epic> <path>` (a spec a plan names with no stored criteria); an `UNRESOLVED` bare ref that another spec holds gets a hint, `(also in gadget-rules: write gadget-rules:CA12)`; the line `orphans by spec: <stem> N, ...` (requirements without a `source` are left out of it); a hint line when no named spec holds criteria. Nothing is ever linked by a hint.
- `ingest requirements` problem codes `REF_SHIFTED <path> <ref> <old ref>` (a re-ingested criterion took the old text of another ref: inserted or renumbered criteria; at most 5 per document; an old text two refs shared, such as `TBD`, is not reported), `RANGE_ROW <path> <ref>` (a row such as `AC-2–AC-4:` or `AC-5/6:`, skipped instead of mangled; only when the second side has the same prefix, a greater number and ends the id part, so `CA5 - CA4 also applies` stays criterion `CA5`), `CRITERIA_TAKEN <path>` (every row of a criteria section went to the older reading, which used to be silent), `BAD_REF <path> <token>` for an id-shaped row the id pattern refuses (`GAD-413-AC-3:`, `QAX-007:`, skipped silently before; a heuristic notice: capitals and digits joined by `-` or `.`, not `OAuth2`, `UTF-8`, `ISO-8601`, `COVID-19` and other common technical names); and a hint line when no document of a multi-document run has a criteria heading.
- `ingest plan` refuses (exit 2, nothing written) a plan whose file name an ingested plan at another live path already uses: two clones under one store used to overwrite each other's tasks. A moved plan is accepted as before. The message says to keep one store per repository, rename one plan, or remove the other copy.
- `ingest plan` warns about each task-shaped heading whose id has no digit (`### Task A:`, the id then a colon): such tasks were dropped silently. A prose heading (`## Task overview`) gives no warning. A refused plan field value is counted in the default output (`N plan meta line(s) refused (-v lists them)`).
- `plangraph ticket ABC-12` (and the MCP `ticket` tool) answers for the plan ticket that tracks the key `ABC-12` (`**Ticket:**`) in every section, with `ABC-12 is tracked by <key>` first and `tracked` in `--json`.
- `setup init` prints the line it adds to the repository `.gitignore` (`added /docs/plangraph/ to .gitignore`).
- docs/INTEGRATIONS.md: "Other criteria styles" (an SRS with `FR-1.2` ids, a plan with its own journeys, epic-key ids) and "Several repositories".
- Rule R-b1, shape C: in a plan whose `**Spec:**` header names several specs, a parenthesised spec word after the refs labels the refs before it in its `;` segment, back to the previous parenthesised spec word or the segment start (`CA60, CA61 (alpha); CA62 (beta)`, `CA82 (alpha), CA61, CA75 (beta)`). A group whose first word does not name exactly one spec, or that names two, labels nothing; a group without a spec word is skipped; a leading spec word of the same segment that names another spec cancels the label; the label never carries forward. As before, a label only narrows a ref that is otherwise `AMBIGUOUS`, and a plan that names one spec reads as before.
- A label configured in `requirements.coverage_labels` is also read without a colon when a ref-like token follows it at the start of a task-body line (`Spec H26, CA44, CA45. <prose>`, `Spec 6.12, H20, CA49, CA50, C4: <prose>`): the first token must be a criteria id, a story token (`H26`) or a section number with a dot (`6.12`; a bare integer, as in `Covers 3 edge cases.`, is prose), and the coverage text ends at the first `:` or at a `.` followed by an uppercase letter or the end of the line. Never for `Spec coverage` or the plan header `**Spec:**`.
- The word right before a coverage ref is kept while parsing a plan (in memory only, nothing new is stored) when it has at least 8 characters and a hyphen; `ingest trace` uses it only when it is exactly the file stem of a spec with criteria in the store.

### Fixed
- `docs build` no longer fails with `DATA_CLASS_VIOLATION ... tracker_text` when a plan has no title: a summary equal to a ticket key or a plan slug is not tracker text. A tracker-text violation names the ticket whose summary was found.
- A configured criteria heading that ends in `Requirements` (`## 3. Functional Requirements`) reads its rows as criteria; it gave 0 criteria and no message.
- A shorthand glued to a coverage ref (`FR-2.2/2.3`, `CA1/2/3`, `CA10,11,12`) is reported whole as one `UNRESOLVED` ref, and the first ref still counts; the rest used to be dropped silently.
- `ingest trace` prints a problem line once when two plan paths of one ticket give it twice.
- `ingest plan -v` fences carry a nonce (`n=""` before).
- docs/INTEGRATIONS.md and the README no longer list the colon-less label line and the parenthesised spec word as limits, and describe the per-type problem lines.

**Compatibility.** Additive: no format change, no new enum value, no new stored field, no id changes (criteria and other requirements keep their ids; a plan whose H1 sat below a banner gets its title as the epic summary); a 2.0.2 or 2.1.0 tool reads and keeps what 2.1.1 writes (the extra links are ordinary `satisfies` links with `why: "coverage"`). Plain-text output is not a contract (docs/STABILITY.md): the order and the cap of the problem lines changed.

**Known limits.** Plan-level coverage tables are still not read, a ref named only inside parentheses is still a `NOTE_REF`, and two specs with the same H1 still give `ID_COLLISION`. A spec stem before a ref is honoured per mention and qualifies only the ref right after it (`gadget-exports CA36, CA37`: `CA37` stays bare); a later bare mention of the same ref in the task still resolves in the plan's own spec (now reported as `MIXED_REF`). `rtm.md` and `flow status` accept any `pr:` ref as verification evidence, merged or not. `ingest git` and `ingest links` read the history of the repository they run in, whatever `--repo` names (repository nodes record no path to check it against; see "Several repositories"). `maintain build` counts dependency edges as `links`, not graph links such as trace's `satisfies` links (unchanged).

Checked on a copy of a real project with Spanish specs (40 spec files, 55 plans), against 2.1.0 on the same copy: 5228 coverage links (previously 5195; 33 added, none removed), 70 unresolved (unchanged), 0 ambiguous (previously 13), 3137 of 3140 criteria covered (previously 3119: 17 from label lines without a colon, 1 from a spec stem before a ref); the default output shows every problem type (46 NOTE_REF, 70 UNRESOLVED, 12 NO_REFS with `-v`); a second run changed nothing. With the rest of 2.1.1 on the same copy: 5228 links, 71 unresolved (one test-case id that holds a criterion ref inside a longer token is now one unresolved ref instead of a bare `CA36`; the task links that criterion through its other mentions, so no link changed), 0 ambiguous, 3137 of 3140 (every requirement there is a criterion, so the denominator is unchanged), `orphans by spec` names the 3 specs with an uncovered criterion, 1 `MIXED_REF` (a task that cites a criterion after another spec's stem and later bare), 2 `SPEC_UNKNOWN` (a spec the run did not ingest); `rtm.md` and `flow status` agree on every requirement compared (500); a second run changed nothing.

## [2.1.0] - 2026-11-29

Spec traceability: numbered acceptance criteria in spec documents become requirement nodes, plan tasks record which criteria they cover, and `ingest trace` links the two.

### Added
- `ingest requirements` reads numbered acceptance criteria (a bullet, an ordered-list row such as `1. CA7: ...` or `1) CA7: ...`, or a table row under an acceptance-criteria heading) into requirement nodes with an optional `ref`. Criteria node ids are `R-` plus 12 hex of the document's H1 slug and the ref, so they do not depend on ingest order; other requirement ids keep 6 hex and do not change.
- `ingest requirements DOC [DOC...]` takes several documents in one call: one read and one write of the stored requirements, one summary line per document.
- `requirements.criteria_heading` in `config.json`: the criteria heading pattern. The default matches `Acceptance criteria` and `Criterios de aceptación`, with an optional leading section number (`## 8. ...`, `## 8) ...`, `### 8.1 ...`).
- `requirements.id_pattern`: the criterion id pattern, used by `ingest requirements` and `ingest trace`. The default accepts an optional project prefix and one trailing lowercase letter (`CA24a`); only numeric coverage ranges expand.
- `requirements.coverage_labels`: extra task-line labels (such as `Covers`) read like `**Spec coverage:**`, bold (`**Covers:**`) or plain at the line start (`Covers:`), only inside task bodies; at most 8 labels of 1 to 40 letters, digits, spaces or `-`. The default adds none.
- Plan tasks may record `**Spec coverage:**` (refs, ranges, or `none directly (enabling: ...)`; a parenthesised suffix such as `(this part)` is allowed), and the plan header `**Spec:**` names its spec files (paths with backslashes too).
- `plangraph ingest trace [--dry-run]` writes `satisfies` links (`why: "coverage"`) from plan tasks to the criteria they cover and prints `traced L link(s), U unresolved, A ambiguous; covered C of T requirement(s)`; `--dry-run` writes nothing. A real run that removed earlier coverage links adds `removed N stale coverage link(s)`.
- Ref forms in coverage lines: a bare ref (`CA3`) resolves in the specs the plan names; a prefixed ref (`PIX-CA1`) anywhere; a qualified ref (`gadget-rules:CA66`, also written as a file name or path) only in the spec with that file stem. Qualifier-shaped text (a space after the colon, accented letters, a chain `a:b:CA1`) is never dropped to read the ref as bare.
- In a plan whose `**Spec:**` header names several specs, a coverage-line segment that starts with a word naming exactly one of them labels its refs and those of the following segments.
- Problem codes of `ingest requirements`: `NO_CRITERIA` (no criteria found), `BAD_PATTERN` (a configured pattern is invalid, too long or refused by the regex safety check; the default is used), `BAD_CONFIG requirements.<key>` (a pattern key that is not a string; the default is used), `BAD_REF` (a row whose id is not a valid ref, such as `CA1.2`, `CA2ab` or look-alike letters), `DUP_REF` (a ref repeated in one document), `EMPTY_TEXT <ref>` (a row with no text), `ID_COLLISION <ref>` (the id is held by another criterion, which is kept), `ID_CHANGED <path> N` (most of a document's criteria got new ids while it held the same refs under other ids, such as after an H1 change), `HEADING_NEAR_MISS` (a heading names acceptance criteria but does not match the criteria heading).
- Problem codes of `ingest trace`: `UNRESOLVED key ref` (no criterion matches), `AMBIGUOUS key ref (candidates ...)` (more than one matches; none is picked), `NOTE_REF key ref` (a ref named only inside a parenthetical note; not linked), `NO_REFS KEY` (a coverage line that names no criteria), `PLAN_MISSING PATH` and `PLAN_UNREADABLE PATH` (the task's plan could not be read; its earlier links are kept), `BAD_LABEL #N` (an invalid `coverage_labels` entry, by position); a bad `id_pattern` is reported once, as in `ingest requirements`.
- docs/INTEGRATIONS.md: the criteria and coverage formats, the allowed regex constructs, "Upgrading a project that already has ad-hoc requirement nodes" and the mixed-version warning (also in docs/STABILITY.md).

### Changed
- `--dry-run` is accepted only by `ingest trace`; every other `ingest` subcommand refuses it (usage error, exit 2, nothing written). `ingest requirements DOC --prune --dry-run` and `ingest git --dry-run` used to write.
- A configured `id_pattern` or `criteria_heading` is checked before it is compiled: only constructs that cannot backtrack for long are allowed (literals, classes, `\d \w \s`, anchors, plain and non-capturing groups, lookahead, literal alternatives, the `i` flag, and the quantifiers `? * + {n,m}` on one atom or group); nested repetition (`(a+)+$`, `(a|aa)+`), two neighbouring repeats or optional items that can trade characters (`\d+\d+`, `\d+(?:x)?\d+`, `(?:\d)+(?:\d)+`, `\d{1,9}\d{1,9}`, `a?a?`), backreferences and lookbehind are refused with `BAD_PATTERN`. The full list is in docs/INTEGRATIONS.md.
- `record fingerprints` with an explicit key list of which none is a ticket key is a usage error (exit 2, nothing written); it recorded fingerprints for every ticket.
- `ingest plan` accepts a plan file name longer than 48 characters: the key slug is its first 38 characters, a `-` and 8 hex of the sha256 of the whole name (stable, same key grammar). `refs.plans` keeps the real path.
- `docs build`: the rtm lists requirements with the tickets that satisfy them; the text section prints the first 500 and a `... N more requirement texts` line, and a text the docs policy leaves out is withheld instead of stopping the build.

### Fixed
- Plan task ids with a hyphen (`GEN-1`) are accepted by `ingest plan` and by the key checks of the CLI, the MCP server and the prompt hook.
- `ingest plan`: a `Consumes` line that names a task by its bare id (`Consumes: GAD-14`) makes the same `sp_needs` edge as `Task GAD-14`; a bare number is never a reference.
- `ingest requirements`: a criterion whose text wraps onto deeper-indented lines or sub-bullets keeps the whole text (at most 2,000 characters), and those lines are not also read as EARS sentences.
- `ingest requirements`: criteria headings and the H1 are read in Unicode NFC, so an NFC and an NFD copy of a spec give the same criterion ids.
- `ingest trace` and `ingest plan` no longer lose each other's links when they run at the same time: both apply their changes to the links as they are under the store lock.
- `ingest trace` and `ingest requirements` print problem lines that carry paths, keys or refs inside the fenced block, since they are untrusted text.
- `flow status` and `flow actions` keep their `omitted N` line visible inside the 40-line output bound.

**Compatibility.** The release is additive: no format version bump, and a 2.0.2 tool reads a 2.1 plan directory and keeps the new data (the `ref` field, criteria nodes, coverage links). Before a 2.1 tool writes hyphenated task ids, every tool that shares the store must be upgraded to a release that accepts them (a 2.0.3 patch, when published, or 2.1 and later): 2.0.2 cannot address keys whose task id has a hyphen, and its `record fingerprints` with such a key stamped every ticket. A 2.0.2 `ingest requirements --prune` marks criteria it does not know as `dropped`; re-ingesting with 2.1 brings them back as `proposed`.

**Known limits.** Plan-level coverage tables (outside any task) are not read. A ref named only inside parentheses is reported as `NOTE_REF`, never linked. A plan that names several specs and has no leading spec word or qualified ref leaves a ref found in more than one of them `AMBIGUOUS`. Two specs with the same H1: the one ingested first owns a ref, the other gets `ID_COLLISION`. Criteria inside a `Requirements` section keep being read as ordinary requirements, with no `ref`.

Checked on a copy of a real project with Spanish specs (40 spec files, 55 plans): 3140 criteria found (previously 0 with the default config on that project), 1463 plan tasks ingested (one plan with hyphenated task ids was skipped before), 5195 coverage links written, 70 unresolved, 13 ambiguous, 3119 of 3140 criteria covered; a second run changed nothing.

## [2.0.2] - 2026-11-30

### Fixed
- Skills and routing: applying a what-if now says which forms `record repair` takes (`--to`, `--sprint`, `--earlier`, `--slip`, `--owner-change`, `--strict`), and that a `try --find` slot or a `try --relieve` move is applied by running the `record repair` line that was printed. The upkeep routine in every skill names the working forms `record open-item --register KEY KIND --text "..." --write` and `record learning --from-wolf HANDLE` (a bare `record open-item` only lists). The `setup` and `ask` skills say the five skills are not commands, that plan task tickets look like `sp:<plan-slug>/<n>`, and that `graph KEY --reverse` shows what depends on a ticket.
- Flow safety: the `work` skill states why its append-only flow commands are pre-approved, that `--force` takes over another actor's task and needs the owner's word, and rebuilds the index with `maintain build` after each flow state change, so `ticket` no longer shows a finished task as ready. `flow claim` refuses blocked tasks, and `flow progress --to done` is refused in favor of `flow done`.
- Status and blockers: `status --blockers` lists every ticket that cannot start now, `status --ready` leaves plan epics out, `maintain units` accepts `sp:` keys, and `ticket` exits 0 for any found or unknown ticket while `status --ready KEY` exits 1 when the ticket is not ready.
- Text and docs: the plugin option for the MCP server names the current tools (`ticket, status, graph, check, forecast, try, flow`); HANDOFF describes the MCP `flow` tool correctly (it takes `for` and `limit` and returns `flow next`), states the one write exception of the `work` skill, the exit code rule, and an up-to-date list of known limits.

### Added
- `scripts/usage-tally.ts` counts the plangraph commands and skills in Claude Code transcripts, to measure which are used.
- A Linux install-and-first-run check in CI.
- A larger routing set of 48 sentences (Haiku 42 of 48, Sonnet 48 of 48).

## [2.0.1] - 2026-11-29

### Fixed
- `plangraph status --ready` with no KEY, person or sprint lists every task that can start now (it ended in a usage error, and the `ask` skill sends that exact command for "what can the team start on right now"). A KEY, `--person` or `--sprint` narrows it as before. Found by running the published 2.0.0 plugin in Claude Code with plain sentences.

## [2.0.0] - 2026-11-28

The command surface, the MCP tools and the skills were redesigned so that the plugin is used from plain requests, and so that commands, MCP tools and skills align and never overlap. The plan directory format is unchanged: a 1.x plan directory is read as it is. This is a breaking release for anything that calls a command by its 1.x name: the old names are gone, with no aliases (migration table below). The design is in `docs/superpowers/specs/2026-11-28-plangraph-2-surface-design.md`.

### Changed
- Thirteen commands, each defined once in the command registry and grouped by job: `ticket`, `status`, `graph`, `check`, `forecast`, `try`, `flow`, `ingest`, `record`, `docs`, `setup`, `maintain` and `explain`. Variations are flags or sub-commands, not new commands (`status --blockers`, `check --stale`, `forecast --risk`, `flow claim`, `ingest jira pull`, `setup takeover`, `maintain build`). `plangraph explain` lists them and `plangraph explain COMMAND` (one to three words) shows one.
- `plangraph ticket KEY` answers everything about one ticket in one call, in the sections `== ticket`, `== ready`, `== links`, `== chain` and `== context`; it replaces `ticket`, `ready KEY`, `neighbors`, `chain` and `context`. `plangraph status` is the project view, with one flag per view (`--sprint N`, `--person NAME`, `--ready`, `--blockers`, `--findings [KIND]`, `--open`, `--rules [--wolf]`, `--identities [--propose]`, `--line`).
- `plangraph try` is a dry run only. Applying a what-if repair is the separate write command `plangraph record repair`.
- Open items are read with `status --open` and written with `record open-item`. The card line is `status --line`; `maintain card` writes or prints the card (the SessionStart hook runs `maintain card --if-present --refresh`, the UserPromptSubmit hook runs `maintain hook`).
- Five skills replace the eleven: `setup`, `plan`, `ask`, `work` and `report`. All five are model-invocable: no skill is owner-only any more, so a plain sentence ("take over this project", "who owns PROJ-12?", "work on PROJ-12") starts the right one. Each skill names commands and never adds one; each skill that touches the plan ends with the same upkeep routine (`maintain build`, `check`, `check --stale`, `docs check`, then `docs build`, and a record of decisions and open questions). Jira is optional everywhere and stays read-only without the owner's written authorization. The hands-off mode of the old `autopilot` skill is now the `plan` skill with the same authorization block and hard stops (`docs/AUTOPILOT.md`).
- Seven read-only MCP tools, generated from registry read commands and named like them: `ticket`, `status`, `graph`, `check`, `forecast`, `try` (dry run only) and `flow` (the read form `flow next`). The 1.x tools `ready`, `whatif`, `ticket`, `graph`, `map`, `context` and `flow_next` are replaced (`ready` and `context` by `ticket`, `whatif` by `try`, `map` by `status`, `flow_next` by `flow`; `check` and `forecast` are new).
- The hooks, the scripts, the workflows, the CI template, the git hook templates and the briefs call the new command names.
- Documentation (README commands and skills tables, getting-started, adopt, MCP, integrations, Jira, format, stability, launch) states the 2.0 surface; every `# runs` example prints what the new commands print. `docs/STABILITY.md` states that 2.0 is the new baseline.
- Measured sizes (proof gate 3): `plangraph explain` prints 1,058 bytes; the MCP `tools/list` reply is 3,339 characters for the seven tools (the bound is 3,500).

### Removed
- Every 1.x command name (see the migration table): `ready`, `neighbors`, `chain`, `context`, `map`, `card`, `blockers`, `findings`, `sprint`, `person`, `open-items`, `rules`, `verify`, `sync`, `stale`, `simulate`, `whatif`, `flow-claim`, `flow-progress`, `flow-done`, `flow-link`, `sp-ingest`, `jira-pull`, `jira-import`, `jira-text`, `sync-fetch`, `import`, `repo`, `sp-link`, `identity-map`, `identity`, `learn`, `refs-update`, `docs-build`, `report`, `init`, `takeover`, `doctor`, `integrations`, `trust`, `githooks-install`, `uninstall`, `build`, `export`, `refresh`, `compact`, `fmt`, `resolve`, `schedule-load`, `units`, `bundle` and `hook-prompt`. They are not aliased: a removed name is an unknown command (exit 2, with a `did you mean` hint when one is near).
- The eleven 1.x skills (`plangraph`, `init`, `onboard`, `takeover`, `plan`, `autopilot`, `audit`, `report`, `whatif`, `docs-publish` and `flow`) and their `/plangraph:<name>` entry points, replaced by the five above. Owner-only skills (`disable-model-invocation`) no longer exist.
- `graph-materialize`, a 1.x migration helper behind the pre-1.0 refusal. A directory written before 1.0 is still refused with `unsupported pre-1.0 directory: recreate it with plangraph setup takeover`.
- The 1.x MCP tools `ready`, `whatif`, `map`, `context` and `flow_next` (see Changed).

### Migration: old name to new name

| 1.x | 2.0 |
|---|---|
| `ticket` | `ticket KEY` |
| `ready KEY` | `ticket KEY` (the `== ready` section) |
| `neighbors` | `ticket KEY` (the `== links` section) |
| `chain` | `ticket KEY` (the `== chain` section) |
| `context` | `ticket KEY` (the `== context` section) |
| `ready --person NAME`, `ready --sprint N` | `status --ready [--person NAME] [--sprint N]` |
| `map` | `status` |
| `card` | `status --line`; `maintain card` for the hook and `CARD.md` |
| `blockers` | `status --blockers` |
| `findings` | `status --findings [KIND]` |
| `sprint N` | `status --sprint N` |
| `person NAME` | `status --person NAME` |
| `open-items` (read) | `status --open` |
| `rules` | `status --rules` |
| `rules --repo` | `status --rules --wolf` |
| `graph` | `graph` |
| `check` | `check` |
| `verify` | `check --independent` |
| `sync --plan` | `check --drift` |
| `stale` | `check --stale` |
| `forecast` | `forecast` |
| `simulate` | `forecast --risk` |
| `whatif` | `try` |
| `whatif --apply-plan`, `whatif --write` | `record repair` |
| `flow` | `flow` |
| `flow-claim`, `flow-progress`, `flow-done`, `flow-link` | `flow claim`, `flow progress`, `flow done`, `flow link` |
| `ingest git`, `ingest links`, `ingest requirements` | unchanged |
| `sp-ingest` | `ingest plan` |
| `jira-pull`, `jira-import`, `jira-text` | `ingest jira pull`, `ingest jira import`, `ingest jira text` |
| `sync-fetch` | `ingest fetch` |
| `import` | `ingest saved` |
| `repo scan` | `ingest repos` |
| `sp-link` | `record link plan` |
| `repo link` | `record link repo` |
| `identity-map` | `record link person` |
| `identity list`, `identity propose` | `status --identities`, `status --identities --propose` |
| `open-items --register`, `--close`, `--reopen` | `record open-item --register`, `--close`, `--reopen` |
| `learn` | `record learning` |
| `refs-update` | `record fingerprints` |
| `docs list`, `docs check`, `docs export` | unchanged |
| `docs-build` | `docs build` |
| `report` | `docs report` |
| `init` | `setup init` |
| `takeover` | `setup takeover` |
| `doctor` | `setup doctor` |
| `integrations` | `setup doctor --integrations` |
| `trust` | `setup trust` |
| `githooks-install` | `setup githooks` |
| `uninstall` | `setup uninstall` |
| `build` | `maintain build` |
| `export` | `maintain export` |
| `refresh` | `maintain refresh` |
| `compact` | `maintain compact` |
| `fmt` | `maintain fmt` |
| `resolve` | `maintain resolve` |
| `schedule-load` | `maintain schedule` |
| `units` | `maintain units` |
| `bundle` | `maintain units --bundle` |
| `hook-prompt` | `maintain hook` |
| `explain` | `explain` |
| `graph-materialize` | deleted |

| 1.x MCP tool | 2.0 MCP tool |
|---|---|
| `ready` | `ticket` |
| `whatif` | `try` |
| `ticket` | `ticket` |
| `graph` | `graph` |
| `map` | `status` |
| `context` | `ticket` |
| `flow_next` | `flow` |
| (none) | `check`, `forecast` |

| 1.x skill | 2.0 skill |
|---|---|
| `plangraph` (router), `init`, `onboard`, `takeover` | `setup` (taking a project in) and `ask` (answering from the plan) |
| `plan`, `audit`, `autopilot`, `whatif` | `plan` (planning, replanning, re-verifying, hands-off mode); the what-if dry run is part of `ask` |
| `flow` | `work` |
| `report`, `docs-publish` | `report` |

## [1.1.1] - 2026-11-27

### Fixed
- The bundled MCP server is started through `mcp/entry.js`, plain JavaScript. On a Node below the floor (26.0) it answers the handshake with no tools and says to install Node 26, and exits 0 when stdin ends. Before, it exited at once on an older Node (and could not even parse its TypeScript entry on Node 18 to 20), which Claude Code shows as a failed connection (`CONNECTION_CLOSED`) in every session. CI now checks the handshake on Node 18, 20.9.0 and 24.22.3.
- `.github/actionlint.yaml` declares the `ubuntu-26.04` runner label, which actionlint 1.7.12 does not list yet.
- The pre-commit hook runs the related tests without git's environment variables (`GIT_DIR` and others), so a commit made from a git worktree can no longer let a test re-initialize the real repository.

## [1.1.0] - 2026-11-27

### Changed
- Node 26 (Active LTS) is the minimum runtime (Node 26.0 is the floor): `engines.node` is `>=26.0`, and the floor message and the session hook line name Node 26. CI runs Node 26.0.0 (the exact floor) and the latest 26, and checks that Node 18, 20.9.0 and 24.22.3 print the floor message.
- Development dependency `@types/node` 26.6.11 (the latest) and the CI runner `ubuntu-26.04`. Every other pinned dependency, action, solver package and tool was verified to be at its latest release: `uv lock --upgrade` changes nothing, and OR-Tools 9.15.6755 is the latest and has no Python 3.15 wheel. Dependabot no longer ignores `@types/node` major versions, so every dependency now follows its latest release.

## [1.0.2] - 2026-11-27

### Changed
- Development dependency `@biomejs/biome` 2.6.9 and the CI action `gitleaks/gitleaks-action` 3.0.0 (the Node 24 runtime; inputs, outputs and behavior are unchanged). Every other pinned dependency, action, solver package and tool was already at its latest release; `@types/node` stays on the 24 line because the runtime floor is Node 24.15 and newer type definitions would accept APIs that floor does not have.
- `docs/LAUNCH.md` records the published releases and how each was verified.

## [1.0.1] - 2026-11-27

### Fixed
- The bundled MCP server is registered from `plugin.json` (`mcp/servers.json`) instead of a repository-root `.mcp.json`, so opening the plugin's repository in Claude Code no longer loads a broken project server.
- A switched-off MCP server (plugin option `mcp` not `on`, or no plan directory) now connects with no tools instead of reporting a failed connection in every session.

## [1.0.0] - 2026-11-27

First public release. Releases 0.1 to 0.5 were never published, and 1.0.0 does not read their directories: there is no migration. A directory written by an earlier version is refused with a one-line message; recreate it with `plangraph takeover`.

### Added
- Storage in entity files: one canonical text file per node under `nodes/<kind>/<2 hex>/`, small append-only batch files for task events (`events/`) and audit outputs (`runs/`), immutable schedule version files (`schedules/`), and a git-ignored SQLite index and observation cache. Two branches that edit different entities merge with plain git, with no merge driver. `plangraph check` validates the layout, `plangraph fmt` rewrites non-canonical files, and `plangraph resolve` repairs merge conflicts that only touch collection lines.
- Requirement, decision and team nodes, with the relations `satisfies`, `affects`, `supersedes`, `member_of` and `alias_of`.
- `plangraph takeover`: a resumable pipeline that turns an existing project into the graph (repo scan, git history, decision records, requirements, plans, tracker observations, links, identities, map, documents) and ends with a gap report that lists every unknown.
- `plangraph ingest` (`git`, `links`, `docs`, `requirements`): git history facts (churn, coupling, ownership, hotspots) from a full or blobless clone, links from tickets to repos by ranked evidence (branch, pull request title, commit message), and parsers for decision records and requirement documents.
- `plangraph sync-fetch` and `plangraph trust`: read-only fetch of Jira, GitHub and Confluence observations with cursors and caps. A fetch target runs only after the user trusts it on this machine.
- `plangraph identity` and `identity-map`: a local, uncommitted map from tracker identities to plan people.
- `plangraph flow` (`next`, `brief`, `status`, `actions`) and the writers `flow-claim`, `flow-progress`, `flow-done` and `flow-link`: task state derived from events and dependency edges, evidence required for `done`, a live requirements traceability matrix, and tracker actions printed for the agent to run through the vendor tools.
- `plangraph docs list|check|export` and `docs-build`: eight generated documents (roadmap, traceability, decision index, status, architecture, repository pages, onboarding, release notes) written into marker regions with fingerprints. A hand edit inside a region is refused, never overwritten. Generated documents follow a data-class policy and are scanned for URLs, hosts and identifiers before they are written.
- `plangraph map` and `plangraph context`: bounded digests of the project and of the task at hand.
- `plangraph refresh`, `hook-prompt` and `githooks-install`: automatic freshness from the session hook, the prompt hook, git hooks and a CI template; none of them blocks or writes a tracked file.
- MCP tools `map`, `context` and `flow_next` with output schemas, and a bundled server entry that stays off until the plugin option `mcp` is `on` or `PLANGRAPH_MCP=on` is set in the environment.
- Skills `takeover`, `flow` and `docs-publish`.
- `plangraph uninstall`, a benchmark harness (`evals/ab`), and the documents `docs/GETTING-STARTED.md`, `docs/STABILITY.md`, `docs/ERASURE.md` and `docs/LAUNCH.md`.

### Changed
- `plangraph verify` reports `BLOCKED` rows as warnings (an error with `--strict`) and `SPRINT_CLOSED` rows as errors; the solver never places a ticket in a closed sprint.
- Every `flow` writer takes `--by ACTOR`; taking over a held task needs `--force`.
- The fetch trust list lives outside the work tree (the plugin data directory or the user config directory). Run `plangraph trust` once per target.
- The default injections are opt-in, per the benchmark ruling (docs/BENCHMARK.md): the plugin options `card` (`auto` turns the session card on), `prompt_hook` (new; `on` enables the UserPromptSubmit hook, which stays registered and exits silently when off) and `mcp` (`on` starts the bundled MCP server) all default to `off`. The skills and the `plangraph` command do not need them. The AGENTS snippet stays in `docs/` and is not installed anywhere.

### Removed
- The git merge driver, the JSONL storage backend, `plangraph migrate`, `plangraph migrate-names` and every other compatibility path for versions that never shipped.

### Security
- A committed transaction journal can no longer make the next write move a file from outside the repository into it.
- A node file that holds merge-conflict markers is never overwritten by a later write.
- One malformed event timestamp can no longer hide every later event.
- Concurrent writers no longer lose each other's rows.
- A repository can no longer pre-trust fetch targets or steer a fetch to another host.
- A glob in committed data can no longer hang a command.
- Free-text owners, statuses and file names are fenced in every output, including the MCP tools.

### Known limits
- The benchmark found no token or accuracy benefit on a 30-ticket synthetic plan (the default prompt hook lowered accuracy, 0.88 against 0.99 to 1.00); a larger plan was not measured. No claim of token or accuracy benefit is made.
- Windows is not supported.
- The MCP server implements the `initialize` flow and not `server/discover`.
- `takeover` has no per-step rollback; steps are idempotent and resume from the checkpoint.
- The `PostToolUse` hook is not registered.
- Three claims in the `docs-publish` skill are marked unverified (Confluence conflict responses, Google Docs suggestion request types, Notion locking).
- `map` and `context` need about 325 ms on 5,000 tickets.
- The benchmark ruling is in `docs/BENCHMARK.md`.

## [0.5.0] - 2026-11-26

### Added
- `plangraph sp-link sp:SLUG/N --track ABC-123` records which Jira ticket an `sp:` ticket tracks (one `xrefs.jsonl` row, `tracked_by`); the `DOUBLE_PLACED_WORK` hint now names it.
- Whatif repair suggestion through the solver: `bin/plangraph-solve --repair KEY --repair-to OWNER --repair-sprint N` frees only the cone of the moved ticket and the target cell, starts from a complete hint (the naive ripple) and minimises owner changes, then sprint moves first; `repairSpec` and `suggestionFromSchedule` in `lib/whatif.ts` build the call and read the result.
- `whatif` gate and slot: `BLOCKED` (the moved ticket has an open held_by item or a verdict other than READY; a warning, a stop under `--strict`) and `SPRINT_CLOSED` (the target sprint is closed or ended before today; always a stop), neither repairable by a move; one bounded `touches:` line (at most 40 estimated tokens) from a depth-2 walk over trace and identity relations.
- Provider seam: `plangraph import --sys jira|sp|generic|github FILE...` reads data another tool saved to a file into observations (`lib/graph/provider.ts`), kept in the uncommitted, git-ignored cache `<dir>/cache/<sys>.jsonl` (mode 0600) and in the index table `obs`. Observations are advisory: they never write tickets, edges or schedule. An index built by 0.4.0 has no `obs` table: it opens as an older schema (stale, query-only; run `plangraph build`).
- Drift report: `plangraph sync --plan` (`lib/graph/drift.ts`) compares the plan files with the observation cache and prints one bounded line per finding (`DRIFT_ASSIGNEE`, `DRIFT_SPRINT`, `DRIFT_DONE`, `DRIFT_LINK`, `XREF_STALE`, `XREF_ORPHAN`) and a tracker push list. Read-only.
- `plangraph graph-materialize` (decision D23): appends the people, sprints and epics the v1 files name to their node files; idempotent, no format bump. It is the only writer of the graph commands: `plangraph graph KEY` is read-only again.
- GitHub provider (`--sys github`): a ticket key in a branch name or PR title becomes an `x-github/closes` or `x-github/for` link; the `touches` heuristic, monorepo `paths` on repo rows and the `catalog-info.yaml` seed.
- MCP: the read-only `graph` tool and resource templates (`plangraph://node/<type>/<id>`) with strict URI validation.

### Changed
- `whatif` output may now carry a `BLOCKED` warning line (the moved ticket has an open item or a verdict other than READY) and a `touches:` line.
- `plangraph sp-link` usage and `explain` name `--track`.

### Fixed
- An index built by 0.4.0 is read as a known older schema instead of being refused as an unexpected schema.

## [0.4.0] - 2026-11-26

Upgrade every team member to 0.4.0 before anyone commits node files: a 0.3.0 client cannot read them.

### Added
- Plan graph: seven optional node and link files (people, sprints, epics, repos, capacity, links, xrefs) next to the v1 data, node URIs `pg:<type>/<id>`, and the `g_nodes` and `g_links` views over v1 and v2 data. A v1-only directory behaves as in 0.3.0.
- `plangraph graph`: query nodes and links, with a compact answer format chosen from the format benchmark (`evals/graph-format/`).
- `plangraph repo scan` and `--check`: derive `repos.jsonl` rows from allowlisted files, through git only.
- Referential integrity of the graph in `build`, `check` and `doctor`.
- Per-sprint capacity rows are read by `whatif` and `relieve`; `forecast` and `report` print calendar end dates when every sprint is dated.
- `blockers`, `ticket`, `person`, `sprint`, `neighbors` and `chain` answer from one shared blockers definition over the graph views.
- Differential tests: rules, `whatif` and the solver against a brute-force oracle.

### Changed
- `build` now validates `open-items.jsonl` (invalid JSON is an error, exit 2).
- `migrate-names` and the Jira registry messages no longer print repository text or the plan directory name.

## 0.3.0 - 2026-11-25

### Breaking
The whole tool is renamed to plangraph. Every name changes at once and nothing falls back to an old name; `plangraph migrate-names` is the one explicit bridge.
- Command and files: `brain` is `plangraph` (`bin/plangraph`, `bin/plangraph-merge`, `bin/plangraph-solve`, `bin/plangraph-solve-run`, `mcp/plangraph-mcp.ts`); the `package.json` bin keys are `plangraph` and `plangraph-merge`. Every hint, `try:` line, error and usage line says `plangraph`; the error code `NO_BRAIN` is `NO_PLANGRAPH` in the JSON envelope.
- Skills: `plangraph:brain` is `plangraph:plangraph`; `brain-audit`, `brain-autopilot`, `brain-init`, `brain-onboard`, `brain-plan` and `brain-report` are `plangraph:audit`, `:autopilot`, `:init`, `:onboard`, `:plan` and `:report`. `plangraph:whatif` is unchanged. Re-point any CLAUDE.md line or permission rule that names `Bash(brain` to `Bash(plangraph`.
- State: the 30 `BRAIN_*` variables are `PLANGRAPH_*` and the old names are ignored; `~/.config/project-brain` and `~/.cache/project-brain` are `~/.config/plangraph` and `~/.cache/plangraph`; the default plan directory is `.plangraph/`, the repository config is `.plangraphrc`, the index is `plangraph.sqlite`; the merge driver is `plangraph-jsonl`; the eval schema ids are `plangraph-eval-case/2`, `plangraph-eval-p/1` and `plangraph-real-eval/1`. The config key `brain_rules_version` keeps its name until the format-2 migration (an old reader of a renamed key would silently default it).
- New command `plangraph migrate-names`: dry run by default, `--apply` performs the changes, never run by a hook, `card` or any other command. It copies (never moves) `jira-sites.json` and `autopilot.json` to the new config folder with mode 0600, refuses symlinks and never overwrites; renames `.brainrc` and the default `.brain/` (a directory named by the rc file keeps its path); rewrites the `.gitattributes` and `.gitignore` lines; points `merge.plangraph-jsonl.*` at the stable shim and unsets `merge.brain-jsonl.*`. It refuses a repository with uncommitted changes to tracked files, and prints one line when there is nothing left to do.
- Manual step, the keychain: `migrate-names` never reads or writes the credential store (writing the secret would put it on a process argument list). Save the Jira token again under the service `plangraph-jira` (the dry run and `--apply` print the macOS command), then delete the old `project-brain-jira` entry.
- Merge driver: every contributor updates before the repository's `.gitattributes` line changes. An unwired teammate (still on the old name, or without `plangraph-merge` installed) text-merges the JSONL files instead of using the driver.
- Tooling: `scripts/rename-check.ts` holds the command-word rules and proves that the goldens, eval cases and fixtures equal the old ones with the rules applied (the deliberate differences are listed with their reason); `scripts/baseline.ts` maps the old names on the old side of a compare only; `test/no-old-names.test.ts` fails on any old name outside the migration, its tests, the baseline tools and history.

### Security
- The solver launcher never runs a repository-chosen interpreter or reads a repository `uv.toml`: absolute `--python` from `bin/`, `--no-config` with the user's own config passed back, relative `XDG_CONFIG_HOME` and non-absolute `PATH` entries ignored; the venv and its `bin/` must be owned by you and not group or world writable, and are rebuilt under `umask 077` otherwise.
- A group- or world-writable `CLAUDE_PLUGIN_DATA` no longer stops the solver or the merge shim: they print one line and use `~/.cache/plangraph` (created 0700); the other directory is never changed.
- Merge-driver healing needs consent (`plangraph.heal` in the clone's own git config; clones wired before this release are grandfathered); only a version value counts, `never` declines. Without consent the hook writes nothing and prints one line that names the plan directory only if it is a plain short name.
- Credentials: the tracker provider seam (`Ctx.tracker()`) binds every networked call to a minted, frozen `Trust` checked at run time (not only by type); a neutral tenant alias (`"tenant": "work"`) keeps the company host out of the repository and needs your approval in a terminal outside Claude Code (`plangraph doctor --fix --alias`); the user registry `jira-sites.json` must be owned by you and not group or world writable.
- Redaction covers case-changed forms of registered API tokens and any 16-character piece of them (limits are listed in `SECURITY.md`).
- The solver never reports OPTIMAL it has not verified: every hinted OPTIMAL is recomputed, checked against the independent verifier and re-proved without the hint (OR-Tools 9.15.6755 can report a false OPTIMAL under a hint, upstream issue 5582).
- Hook output and `migrate-names` never print repository-controlled text unless it is a plain safe name; the card steer line falls back to `.plangraph`.

### Changed
- Node 24.15 is the floor (was 24.2): Node 24.2 to 24.14 print ExperimentalWarning lines on every command. Below the floor the SessionStart hook exits 0 and prints one line (`plangraph: needs Node >= 24.15, found <v>; install Node 24`); every other command exits 3 with one line. `package.json` engines say `>=24.15`.
- Merge-driver healing needs consent: a SessionStart hook repairs the driver only where `plangraph.heal` in the clone's own git config holds a version (written by `init` and `doctor --fix`; clones wired before this release are grandfathered). Otherwise it writes nothing and prints one line.
- A group- or world-writable `CLAUDE_PLUGIN_DATA` is no longer an error: the solver launcher and the merge shim print one line and use `~/.cache/plangraph` (created 0700); the other directory is never changed.
- The solver fallbacks pass `--no-config` (the user's own `uv.toml` is passed back with `--config-file`); a relative `XDG_CONFIG_HOME` is ignored.
- Redaction also covers case-changed forms of registered API tokens and any 16-character piece of them.
- CI: lean job set (unit, slow, static, macos, compat, floor, mutation, secrets, release-dry-run), shellcheck and actionlint, package contents check, `claude plugin validate --strict`.
- Skills that write to Jira or change state carry `disable-model-invocation: true`: `autopilot`, `onboard` and `plan` (with `audit` and `init`, which already did), because they write Jira, plan data or the schedule; read-only query skills stay invocable by the model.

### Added
- `docs/TEAM.md`: the path for a second teammate (project-scope install, `plangraph doctor --fix` once per clone and why, per-person Jira credentials, what to commit, upgrading together, pinning a release by tag, resolving merge conflicts), checked by `test/team-docs.test.ts`.
- README: a "Which Node, how to get it" box (nvm, fnm, `.node-version`; Node 24.15 or newer) and "Windows is not supported" at the top of Requirements.
- `CONTRIBUTING.md`: how CI works, commit style, identity and secrets, pull request flow. `SECURITY.md`: one line on response (best effort, single maintainer, private reporting).
- `.github/dependabot.yml`: `dependencies` and `ci` labels, and an ignore of `@types/node` major updates.
- Per-file coverage floor (90 percent lines, 85 percent branches) over `lib`, `src` and `mcp`; `lib/jira.ts` is split into ten modules under `lib/jira/` with frozen exports; `scripts/repin.ts` re-pins mutation pins across text edits; `test/known-issues.test.ts` fails a release version that lists a known issue.

### Fixed
- `npm run mutate` prints the failing test's output when its baseline is red; the full mutation generator creates a git repository in each copy, mutates `src/entry.js` and `src/merge-entry.js`, and reports timeouts apart from kills.
- Timing tests run on their own, serially, as size-ratio checks with no wall-clock bounds and no kill timers; the `slow` CI job runs them.
- An eval budget split lost a cent through float rounding (a 3.50 cap became 3.49).

## 0.2.4

Security hotfix.
- Security: the solver's `uv run` fallback no longer executes a `.venv` or `.python-version` interpreter committed in the working directory. The fallback (an older uv without `sync --script`, or `BRAIN_SOLVE_LAUNCH=uv-run`) runs in your directory, where uv picked its interpreter from a committed `.venv` (every uv version, also with `--no-config`) or `.python-version` (uv 0.4.30), so a repository could run its own executable as you. Both `uv run` fallbacks of `bin/brain-solve-run` now pass an absolute `--python` found by `uv python find` run from the plugin's `bin` directory (`UV_PYTHON`, when set, is the request). The normal uv path is unchanged.
- Migration: when uv finds no Python 3.10-3.14, the fallback now exits 3 with the one line `brain-solve: no Python 3.10-3.14 found by uv; run: uv python install 3.14`. Before 0.2.4, `uv run` could download a Python on its own in that case; run that command once. The launcher never installs a Python itself.
- Tests: `test/solver.test.ts` runs the fallback with the real uv in a working directory holding a hostile `.venv/bin/python` and a `.python-version` naming `./evil/python3` and asserts neither runs (a uv 0.4.30 leg runs when `BRAIN_TEST_UV_0430` names that binary); `test/solver-launcher.test.ts` pins the `--python` argument and the exit 3 with a fake uv.
- `KNOWN_ISSUES.md`: the interpreter case is closed; the `uv.toml` residue of the fallback stays open for 0.3.0.

## 0.2.3

Test fixes only; no behavior change of the plugin.
- Mutation: the CI `mutation` job failed on Linux. It reported a survivor in `lib/store.ts`: the deliberately quadratic, output-identical line scan of `doctorMergeDriver`, which `scripts/mutate.ts` pins. Only a wall-clock n-vs-4n ratio killed it, and on a fast runner the ratio stayed under the limit. The same held for the other two pinned quadratic mutants (`lib/gitsafe.ts` `nextIndex`, `lib/render.ts` verdict count).
- Tests: new `workScaling` and `builtinWork` in `test/helpers/perf.ts` count the elements that common Array and String built-ins touch, n vs 4n, with no clock. The real code stays near 4x and each quadratic mutant gives about 16x, the same on every machine. Each of the three mutants now fails a `work:` test in `test/driver-wiring.test.ts`, `test/hook.test.ts` and `test/gitsafe.test.ts`. The wall-clock timing tests stay.
- Tests: `test/lock-bound.test.ts` counts lock attempts through a spy on `fs.openSync`, so an endless `acquireLock` retry loop fails at once instead of waiting for the mutation runner's timeout. The four such mutants in `lib/store.ts` are now pinned in `scripts/mutate.ts`.
- `KNOWN_ISSUES.md` lists the clock dependence that remains (`mutate-all` timeouts in files not yet audited, the wall-clock tests themselves).

## 0.2.2

CI fixes only; no behavior change of the plugin.
- CI: the `unit` and `macos` jobs now install the locked dev tools (`npm ci --ignore-scripts --no-fund`), because `test/types.test.ts` runs `tsc` from `node_modules`.
- Tests: the baseline normalizer (`scripts/baseline.ts`, a development harness) now also drops the per-run directory under the host temp directory. On Linux that directory is `/tmp`, which left `<ROOT>/<run-dir>/...` behind. `test/baseline.test.ts` runs its assertions under the host temp directory and a mocked `/tmp`.
- Tests: the solver-launcher probes run with a PATH that is one directory of symlinks to the tools the fallback needs, so uv stays hidden even when it shares a directory with them. Their uv check takes any non-zero `command -v` status with no output as hidden. On Ubuntu, `sh` is dash, which exits 127 rather than 1 for a missing command.

## 0.2.1

Fixed (the open items parked by the 0.2.0 migration; these are intended behavior changes):
- `brain forecast`: a PRIOR-ONLY forecast downgraded from 10 to 19 sprints (a mean shift or missing actuals) printed `NaN-NaN%`. It now prints the leave-one-sprint-out range like every PRIOR-ONLY result (`docs/FORECAST.md`), and a view without a range prints the point probability.
- `brain simulate`: a schedule row whose ticket does not exist had no size; it still counted for the planned and simulated end sprint. Such rows are now left out, with one `warning: simulate skips N schedule row(s) with no ticket: ...` line on stderr (exit 0).
- `brain sp-link`: a `refs.jsonl` record whose `plans` holds a non-object entry was accepted and written back. It is now a data error naming the line (exit 2, nothing written). A non-array `plans` was already refused by the reader.
- `open-items.jsonl`: a non-string `owner` printed as `owner [object Object]` in `brain ready`. Reading the file now refuses it as a data error naming the line (exit 2).
- Jira: an empty tenant (no `cloud_id` in scoped mode, no usable `base_url` otherwise) is refused before any credential helper (`op`, `security`, `secret-tool`) runs, with a message that names the missing field and points to `docs/JIRA.md`. A user `projects` entry with only `base_url` (scoped by default) now says to add `"auth": {"mode": "site-token"}` instead of a bad-host error. An empty committed `base_url` (as `brain init` writes it) counts as unset, so scoped mode reaches the gateway instead of failing with `base URL rejected: empty`.
- Solver launcher: the uv preparation calls run from the plugin's `bin` directory, so a `uv.toml` in the repository you run from is not read; user-level uv config and `UV_*` variables still apply. The `uv run` fallbacks for an older uv are unchanged (`KNOWN_ISSUES.md`).
- Redaction: a registered secret is also redacted inside a longer base64 or base64url blob at any byte offset, in hex, and lower-case or fully percent-encoded.
- Tooling: the nine stale mutation equivalents are re-pinned or deleted (their mutant is gone or now killed), entry 195 covers only its reviewed line, `test/equivalents.test.ts` allows no stale, duplicate-line or repeated entry, and `test/build-extra.test.ts` pins the INSERT template and checks every table spec at runtime.

## 0.2.0

Changed: the plugin is now native-ESM TypeScript (Node 24 runs the `.ts` files directly, no build step). Behavior is unchanged: a differential baseline of 373 command, hook, merge-driver, MCP and library probes is identical before and after, on synthetic and on a real brain directory. Startup time is the same (about 133 ms either way). Strictness flags: `strict`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, and `noUncheckedIndexedAccess` for `lib`, `src` and `mcp`. Tooling: TypeScript 7.0.2 (`tsc --noEmit`), Biome 2.6.8 (lint), knip 6.48.0, lefthook 2.2.2, `node:test`. Still zero runtime dependencies. The mutation-equivalents list was rebuilt (97 entries re-pinned; a recorded line may now differ only by a type annotation). Known open items are in `KNOWN_ISSUES.md`.

Renamed: the plugin, the marketplace and the repository are now `plangraph` (`/plugin install plangraph@plangraph-marketplace`; skills are `plangraph:brain`, `plangraph:brain-onboard` and so on). The command stays `brain`. The per-user state keeps its names (`~/.config/project-brain/`, `~/.cache/project-brain`, the keychain service `project-brain-jira`, the merge driver `brain-jsonl`, every environment variable), so nothing needs to be moved.

Security (from an adversarial audit; see `SECURITY.md` trust boundaries):
- A committed config can no longer redirect the generic Jira credentials. A user `projects` entry that names `base_url`, `cloud_id` or `auth` now decides the whole tenant; committed tenant fields are dropped. An unknown or malformed `auth.mode` fails with `bad_config` before any credential helper runs.
- Data Center: generic credentials are used only when `BRAIN_JIRA_DC_HOSTS` lists exactly one host and it is the tenant. With several hosts each needs a per-host binding.
- Files written by `jira-pull`, `jira-import`, `jira-text` and `units --out` are mode 0600.
- The Node compile cache lives in a private per-user directory (`<data>/compile-cache`, mode 0700, refused when not owned by the user or writable by others). It no longer uses the shared temp directory.
- The solver launcher runs Python in isolated mode (`-I`), so files in the current directory cannot shadow `ortools`, `venv` or `pip`.
- `release.yml` grants the permissions that `ci.yml` asks for. Tests no longer write into the real home directory.

## 0.1.4

Fixed: 0.1.3 changed two per-user state locations during the rename, which hid existing Jira bindings (`~/.config/project-brain/jira-sites.json`)
and moved the data and cache directory. Both are back to `project-brain` (`~/.config/project-brain/`, `~/.cache/project-brain`), and
`test/state-paths.test.ts` pins the names so a rename cannot change them silently. Anyone on 0.1.3 should update.

## 0.1.3

Renamed: the plugin, the marketplace and the repository took a new name at that point (`/plugin install <plugin>@<marketplace>`; skills are
`<plugin>:brain`, `<plugin>:brain-onboard` and so on). The Jira credential and cache locations keep their names
(`~/.config/project-brain/`, the keychain service `project-brain-jira`, `~/.cache/project-brain`), so existing bindings and the solver
environment keep working. Added: the `brain-autopilot` skill (`docs/AUTOPILOT.md`). Changed: one function, `resolveTenant`, now decides
whether the generic Jira credentials may be used, for both `brain jira-pull` and `brain doctor`. No change to any command output.

## 0.1.2

Added: the Jira tenant (site, cloud id, JQL) can live in the user-level `jira-sites.json` under `projects`, keyed by repository path, so
nothing about a company has to be committed. A site chosen there is trusted and may use the generic `JIRA_*` credentials; this restores
the pre-0.1.1 behaviour for users who keep the tenant at user level. Credentials for a site that only a committed config names stay bound.

## 0.1.1

Added: Jira credentials are bound per tenant (cloud id, site or Data Center host) through a user-level registry
`~/.config/project-brain/jira-sites.json` that holds names and references only, with per-site env and keychain conventions. Generic
`JIRA_*` credentials are no longer sent to an unpinned site-token host. `brain doctor` prints a `jira:` line (tenant, credential binding,
no secret) and the one connector check to make before any connector call. The `brain` skill follows those lines.

## Unreleased

The commands moved from one 835-line `bin/brain` into `src/commands/` behind a registry; `bin/brain` is now a thin entry point. The
successful output of the commands is unchanged (frozen by the golden tests), with these exceptions: the error paths below (messages,
`error:`/`hint:` lines and exit codes), `findings --json` and `rules --json` now print the JSON envelope (they printed nothing before),
and the new limits and refusals listed under Changed.

Added:

- Relieve: `brain whatif --relieve NAME --sprint N [--earlier] [--owner-change]` (read-only, `--json` too) lists the smallest valid set of
  single-ticket moves of that cell's tickets that brings the person's load to cap or under without any new violation (each set checked
  with verifyPlan), with the exact `brain whatif` dry-run command of each move in an order where each passes alone, or `NO RELIEF` with
  the reasons; a documented search budget is reported when hit. Changed: `brain whatif` with no argument now says `whatif needs a KEY, or
  --relieve NAME --sprint N` (it said `expected 1 argument, got 0`).
- Bulk ready: `brain ready --person NAME --sprint N` (either filter alone or both, no KEY) answers which of those tickets may start now in
  one call: counts first, the ready keys (capped, `-v` more), each not-ready reason with example keys, `--json` with every list. Same rules
  as `brain ready KEY` (lib/ready.ts readyScope over readySet). Changed: `brain ready` with no argument now says `ready needs a KEY, or
  --person NAME and/or --sprint N` (it said `expected 1 argument, got 0`), and readySet also returns `verdict` (the tickets whose verdict is
  not READY) and takes an optional `{ keys }`.
- Optional read-only MCP adapter, off by default: `mcp/brain-mcp.ts` (stdio, hand-written JSON-RPC, no dependencies) with three tools,
  `ready`, `whatif` (dry run only) and `ticket`, whose text is byte for byte the CLI's. The plugin does not start it (no `mcpServers`,
  no `.mcp.json`; the default install still shows `MCP servers (0)`); docs/MCP.md shows how to opt in and when it is worth it (only if
  your evals show it is no worse than the CLI). `node test/bench-mcp.ts` measures its token cost. Connecting and listing tools was
  verified with Claude Code 2.1.329. Later, in a live 2.1.329 session: Claude Code deferred the tool definitions and loaded them through
  `ToolSearch` (the model's first step selected the three tools), then made 3 correct calls in 5 turns for $0.046 (reported); the size of
  the deferred entry and other clients are not verified (docs/MCP.md).

Packaging:

- Plugin icon `.claude-plugin/icon.png` (1024x1024 PNG), generated deterministically by `scripts/make-icon.ts` (no dependencies; its
  self-check measures that the highlighted path stays visible at 32 and 64 px); `plugin.json` sets `icon`. The validator's `ICON_MISSING`
  warning is gone.
- `engines.claude-code` is `>=2.1.329` in `plugin.json`: the plugin was installed and run on 2.1.329; the newest published, 2.1.330, was not tested.
- `repository` and `homepage` in `plugin.json`, and `repository`, `homepage` and `bugs` in `package.json` (still `private`), all pointing at
  the one GitHub repository. README installs with `/plugin marketplace add` and the repository name; `.github/CODEOWNERS` names the owner;
  SECURITY.md uses GitHub private vulnerability reporting (it must be enabled in the repository settings); CONTRIBUTING.md uses issues and pull requests.

Changed:

- `brain jira-import` accepts a slimmed connector response: a field the response leaves out keeps the snapshot value (it was blanked),
  a present field replaces it. docs/JIRA.md documents the recommended `responseFields` call (UNVERIFIED) against the measured
  baseline of about 15,000 characters for one ticket with 22 links.
- `brain rules --repo` takes `--topic WORD` (case-insensitive substring filter, bounded) and `--all` (adds dated cerebrum sections, counts
  line first, still capped and fenced); `brain doctor` adds `info: OpenWolf STATUS.md mentions an older brain line: run /handoff` when
  OpenWolf is active or rules-only and the STATUS brain line differs from `brain card --line` (never a failure, never a write).
- `brain integrations` and `brain doctor` decide a plugin's enabled-ness per exact `name@marketplace` key: a key enabled in settings that
  is not the installed key is reported as `enabled but not installed` instead of making the installed one `enabled` (the installed key
  then stays `installed` unless a layer enables that exact key). Per key, the most specific settings layer decides.
- superpowers ledger layouts, verified against the release sources: 6.2.0/6.3.0 marker-less per-plan workspaces are found (when their
  identity line names the plan), `Final: Ruling:` lines become rulings, `brain integrations` prints the layout of the installed version
  (`not verified` outside 6.1.1 to 7.0.2), and `sp-ingest` without a ledger says whether previous `impl_status` values were kept.
- The session card's last line is a steer instead of a pointer: `plan questions: use brain (ticket, ready, whatif, blockers, sprint,
  person); do not read .brain/*.jsonl` (the brain directory as configured). Card on the benchmark plan: 449 -> 533 bytes, 113 -> 134 est
  tok. `brain init` now also PRINTS a 3-line snippet with the same steer for the repo's own CLAUDE.md (until a CLAUDE.md carries it;
  brain never writes CLAUDE.md), and `brain doctor` adds one `info:` line when a CLAUDE.md exists without it (never a failure).
- `SOURCE_DATE_EPOCH` is honored as the clock for every printed or stored date (`closed_at`, `imported_at`, `fetched_at`); unset or
  invalid values fall back to the wall clock. The golden tests pin it, so they no longer fail after 00:00 UTC.

- Node 24.2 is the floor (`import.meta.main`); `package.json` engines say `>=24.2`. An older Node exits 3 with one line (was 2), or
  stays silent with exit 0 under `--if-present` as before.
- A brain directory that is absolute or escapes the repository (`--dir`, `BRAIN_DIR` or `.brainrc`) is refused with exit 4. Use a
  relative directory inside the repository.
- Exit codes follow docs/CONTRACT.md: an unknown command exits 2 (was 1); usage and data errors exit 2 (were often 1, or a raw error
  such as `Provided value cannot be bound to SQLite parameter 1.` or `ENOENT`); missing Jira credentials exit 3 (was 1); a refused write
  exits 4; an unexpected crash exits 5 (was 1).
- Error lines start with `error:` and may carry a `hint:` line.
- Agent-facing contract (breaking for scripts that parse output): every error ends with `try: <exact command>`; a hint that was a
  command became that line; an internal error prints `error: internal error: ...` (was `brain: internal error: ...`); an unknown
  command no longer lists every command, it suggests the nearest one (`did you mean ticket?`) and points at the new `brain explain`.
  `--json` is envelope v2 (`ok`, `exit`, `fresh {fp, built}`, `next` at the top level; structured `data` for sprint, ready, whatif,
  verify and explain; `{lines}` elsewhere). `ticket KEY` is one line by default (`-v` shows needs, findings and evidence). The card is
  cache-stable: `brain <fp> | ...` identity instead of `built Xh ago`, no `stale ?` line, no command menu (`ask: brain explain`),
  STALE only from the fingerprint check and printed last.
- Options are parsed strictly: an unknown option, a value on a flag or a bad number is a usage error (exit 2) instead of being ignored;
  `findings --json` and `rules --json` no longer take `--json` as the kind or topic.
- STALE now means the text files changed since the last build (a content fingerprint), not that a file is newer; `brain export` leaves
  the index current.
- `brain build` keeps the temporary file of another build that is still running; only leftovers (older than 10 minutes or of a dead
  process) are removed.
- A corrupt or non-SQLite index is a data error with the `brain build` hint.
- `brain card --if-present` (the session hook, with or without `--heal`) prints nothing and exits 0 on any failure: a bad `.brainrc`, a
  refused brain directory (so a global `BRAIN_DIR` that is absolute does not make the hook noisy), a corrupt index, a bad option, or any
  thrown error.
- A refused write target (a symlink, not a regular file, or outside the repository) exits 4 for every writing command, nothing written:
  `card --write` (was 5), `sp-ingest`, `sp-link`, `learn --from-wolf` (were 2) and `init` with a symlinked `format.json` (was 5 when
  dangling, silently skipped otherwise).
- `brain export` refuses a stale index (the text was edited after the last build) with exit 2 and the `brain build` hint, instead of
  overwriting those edits. An index built by the old `bin/brain` has no fingerprint and counts as stale: run `brain build` once.
  `schedule-load` or `whatif --write` followed by `export` still works.
- `open-items` checks the data format strictly (a directory needing migration is an error, not a note) whenever it writes:
  `--write`, `--close`, `--reopen` or `--register`.
- Jira 400 error details (`errorMessages`) are reduced to one sanitized line (no newline, no angle brackets, at most 200 characters).
- New limits, each a usage or data error (exit 2) when exceeded:
  - `neighbors` depth: a whole number from 0 to 50;
  - `simulate`: `--runs` 1 to 100000, `--sigma` 0 to 5 (a leading digit is required: `0.5`, not `.5`), `--limit` 0 to 100000,
    `--seed` an integer;
  - `units`: `--size` 1 to 1000, `--tokens-per-unit` 0 to 100000000 (plain digits: no exponent);
  - `schedule-load`: the archive name is 1 to 200 characters and not `current`; every row must be `{item, owner, sprint}` with string
    item and owner and a whole sprint number;
  - `open-items`: one action per run (only one of `--close`, `--reopen`, `--register`);
  - Node 24.2 or newer (see above).
- Untrusted text is fenced in every output that shows it (Task 12). `ticket`, `findings KIND`, `ready`, `open-items`, `bundle`, the
  `units` files and `jira-text` files print summaries, finding and open-item texts, evidence, plan sections and Jira text only inside
  `<untrusted>` fences, one record per line; the ticket summary moved from the first line of `ticket` and `bundle` into the fence, and
  `ready` names an open item by its kind with the texts in the fence. Short fields (status, verdict, owner, kind) are one sanitized
  line each, also in `card`, which carries no free text. Outputs are bounded so the 40-line limit never cuts a fence: `ticket` shows 12
  findings and 12 evidence rows (100 with `-v`), `findings KIND` 30 (2000), `ready` 20 reasons and 10 texts (200 and 100); `bundle`
  takes at most 100 keys (exit 2 beyond; use `units`), and per ticket caps the summary (300 chars), findings (50 of 500 chars), plan
  sections (20000 chars), file names (50) and Jira text (32000 chars, read capped at 1 MiB).
- `brain doctor` exits 1 with `tracked index: ...` when git tracks the brain index (`brain.sqlite`).
- `brain card` says `STALE:` in its own first line when the content fingerprint no longer matches (also in hook mode, where the stderr
  warning stays silent), not only when a source file is newer.
- `format.json` is read capped (64 KiB), regular files only; a symlinked (even dangling), non-regular, too large or invalid one is a
  data error (exit 2) whose message names only `format.json`, never its path or content.
- Format notes and errors name the brain directory relative to the repository (`note: .brain: data format 0 ...`), not by absolute path.
- `brain verify` (and the violation count of `card --line`) reports `BEFORE_FIRST <key> sprint N before the first sprint M` for a free
  ticket placed before `config.first_sprint` (the solver's rule; frozen tickets by `frozen_statuses`, `frozen_before_sprint` or a freeze
  list keep their slot), and a `first_sprint` that is not a whole number within +-1000000 is one `CONFIG first_sprint` violation.

## 0.1.0

Status, stated plainly: it works locally. The test suite runs with `node --test $(ls test/*.test.mjs | grep -v solver)` (the solver suite, which needs Python and downloads packages, is run separately), plus `test/smoke.sh` and `test/validate-plugin.ts`. It has not been installed in a live Claude Code session by its author, and it has no remote repository yet.

What exists:

- The `brain` command (tickets, links, sprints, readiness, stale detection, what-if moves, schedule check, open items, forecast, Jira snapshot, audit preparation, superpowers plan ingest, companion-tool detection), the `brain-merge` git merge driver, and `brain-solve-run` (OR-Tools solver run through `uv` or a pip virtual environment).
- A session-start hook that prints a short card when the project has a brain, and seven skills: `brain`, `brain-init`, `brain-audit`, `brain-onboard`, `brain-plan`, `brain-report`, `whatif`.
- Data is plain text (JSONL) in git; the SQLite index is a rebuilt cache.

Changed since the first build:

- Node 24 is the floor (the first build said 22.13; raised to 24.2 since, see Unreleased).
- Records keep fields the tool does not know: `brain build` stores them in an `extra` column and `brain export` writes them back.
- Tickets may carry an optional `impl_status` (`todo`, `in_progress`, `done`, `blocked`), taken only from a superpowers ledger.
- Untrusted text is sanitized and fenced; state writes are atomic and refuse symlinks; git runs without a shell.
- The solver dependencies are pinned and locked, and docs/SOLVER.md says what the first run downloads.
- Jira: a read-only bulk client plus `brain jira-import` for results the Atlassian connector saved to disk.

Removed, and why (see the module audit in docs/REUSE.md):

- Claims (`brain claim`, git-based ticket claiming): no use in the real plan graph, two real bugs found in it, and Jira assignee is the system of record.
- Hash ids (`newId`): only claims used them.
- Compaction (`brain compact`, `restore`): git history already keeps old versions, and the measured saving was small.
- Command execution from config (`config.checks`): a project config could make the tool run commands. A check can run anywhere and its findings can be loaded with `brain open-items --findings FILE`.

Data format:

- `format_version` is 1 (`min_reader` 1). Older files without `format.json` load as version 0 and `brain migrate` upgrades them.
- The `extra` handling and `impl_status` are additive: `format_version` was not bumped, and files that never had these fields export byte for byte as before.

Unverified:

- Install and hook behavior inside a live Claude Code session.
- Claude Code releases newer than 2.1.329 (the declared minimum): the newest published when the minimum was set, 2.1.330, was not tested.
- (Resolved) the manifests are now also checked by `claude plugin validate .` on Claude Code 2.1.329, via `test/claude-validate.test.ts`.
