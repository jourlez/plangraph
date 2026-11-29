# Integrations: detecting companion tools

> Layout note (1.0): the plan lives in entity files (`nodes/<kind>/`, `events/`, `runs/`, `schedules/`; [FORMAT.md](FORMAT.md)). Where this page says a row is added to an old one-file-per-kind file (`tickets.jsonl`, `refs.jsonl`, ...), read it as the node or field of that kind. The old names remain only in messages and in the solver input.

`plangraph setup doctor --integrations` and `plangraph setup doctor` report which companion tools are present. Detection reads files only: it never starts a process (the `openwolf` binary is never run), never uses the network, and never reads outside the project root, `~/.claude`, `~/.openwolf`, and (existence check only) `~/Library/Caches/GitKrakenCLI`. JSON files are read through a 1 MiB capped regular-file reader and parsed tolerantly; anything unreadable gives state `absent` plus the note `unreadable`. A missing `installed_plugins.json` gets the same note (the file is simply not there). Detection never throws.

Source: `lib/integrations/detect.ts`, `detectTools({ root, home, env, fsImpl, names })` (`names` is a test-only seam, default the five tools; an unknown name is looked up as a plain plugin). All environment input comes from the arguments, so tests use a temp project and a fake home. JSON is always read from real paths through the capped reader; `fsImpl` covers existence and stat checks only.

## What each tool is detected from

| Tool | States | Evidence |
|---|---|---|
| superpowers | `absent`, `installed`, `enabled` | `~/.claude/plugins/installed_plugins.json` (`plugins["name@marketplace"][]`, version 2 shape); `enabledPlugins` in project `.claude/settings.local.json`, project `.claude/settings.json`, user `~/.claude/settings.json` |
| caveman, context7, gitkraken | `absent`, `installed`, `enabled` | the same registry and settings (plugin names `caveman`, `context7`, `gitkraken-hooks`) |
| openwolf | `absent`, `protocol-only`, `active`, `disabled` | see below |

Which keys belong to a tool is decided on the part before the `@`, because the marketplace suffix varies. Enabled-ness is then decided per exact key, the way Claude Code keys plugins (`name@marketplace`): a key enabled in settings is that plugin only when the same key is installed. So a project that enables `superpowers@one-marketplace` while `superpowers@another-marketplace` is installed is two facts, reported apart: the installed key is `installed` (or `enabled`, when another layer enables that exact key), and the other key is `enabled in settings but not installed`. `plangraph setup doctor --integrations` prints both on the tool line, for example `superpowers: enabled 6.1.1 (installed superpowers@a; user enables superpowers@a; enabled but not installed: superpowers@b (project))`. All matched keys are listed in the evidence (`installed: KEY`, `enabled: KEY in LAYER`, `enabled, not installed: KEY in LAYER`). The version comes from a registry entry that counts for this project, preferring the one with `scope: "user"`, else the first with a version.

Which registry entries count: `user`-scope entries always do. `project`- and `local`-scope entries carry a `projectPath` and count only when it (realpath-normalized) equals the project root (realpath-normalized); an entry for another directory, or one without `projectPath`, neither makes the plugin `installed` nor supplies its version here. A plugin with only other-project entries is `absent`.

Untrusted names: plugin keys, versions, settings keys and the settings file name come from files other tools or repos control. A plugin key is accepted only if it matches `^[A-Za-z0-9][\w.@-]{0,99}$` and a version only if it matches `^[\w.+-]{1,64}$`. Anything else is skipped (a bad key is ignored whole, a bad version is dropped) and counted into the note `ignored N entries with unsafe names`; the bad value is never echoed. Every remaining file-derived string that enters evidence, notes or printed output passes through `oneLine` (`lib/sanitize.ts`: sanitize, collapse all whitespace to one space, replace `<` and `>` with `?`, cap with a visible marker), so no file can add output lines or forge a `</untrusted>` tag. A plugin enabled in settings but not installed is reported `absent` with the note `enabled in settings but not installed`; an installed key explicitly set to `false` stays `installed` with the note `disabled in settings`. For each key, the most specific settings layer that names it decides (local, then project, then user), so a project `false` beats a user `true` for the same key, and a local `true` beats both. This mirrors how Claude Code merges `enabledPlugins` across scopes as documented; it was not checked against a live session, and managed settings or command-line plugin flags are not read.

Caveman adds a note when `~/.claude/.caveman-active` exists. That file is global (one per config directory, shared by concurrent sessions), so it is a hint, not per-session truth. Gitkraken, when installed, adds the privacy note below.

### The four OpenWolf states

Detection checks P1 to P4:

- `absent`: no `.wolf/` directory in the project root.
- `disabled`: `.wolf/` exists and `.wolf/config.json` has `openwolf.enabled === false`. This wins over every other state.
- `active`: `.wolf/` exists, `.wolf/hooks/session-start.js` exists, and one of the settings files contains the text `/.wolf/hooks/session-start.js`. The files searched are the project and user settings listed above plus the file named by `openwolf.claude.settings_file` in the config (only if it resolves inside the project root).
- `protocol-only`: `.wolf/` exists but the hook script or its registration (or both) is missing. The rules text is present, but no OpenWolf code runs. The human-readable line is `rules only: its hooks are not registered`, and `plangraph setup doctor` reports it as a warning.

`~/.openwolf/registry.json` and `.wolf/hooks/runtime.json` (`version`) are recorded as evidence only. Decisions made where the sources disagree:

- The disabled flag lives in `config.json` (`openwolf.enabled`); `runtime.json` only carries a version. Detection does not treat `runtime.json` as a disabled marker.
- A `degraded` state (hooks active but the heartbeat file shows failures, check P5) is not implemented: the interface has four states and the heartbeat is not read.
- The registry is user-level and entries go stale, so it never decides a project's state.

## Why connectors are not detectable from a shell

Hosted connectors (Atlassian, Slack, Meetings, Google Drive, Claude Docs) and the Artifact tool exist only as tools in an agent's session. They leave nothing on disk. The server segment of the tool name also varies between products (for example `Atlassian_MCP` versus `Atlassian`). So `plangraph setup doctor --integrations -v` prints name-glob hints instead of a verdict. A skill embeds them and checks its own tool list, matching on the suffix:

| Connector | Glob |
|---|---|
| atlassian | `mcp__*Atlassian*__getJiraIssue`, `mcp__*Atlassian*__searchJiraIssuesUsingJql` |
| slack | `mcp__*Slack*__slack_send_message_draft` |
| meetings | `mcp__*Meetings*__get_meeting_action_items` |
| google-drive | `mcp__*Google_Drive*__read_file_content` |
| claude-docs | `mcp__*Claude_Docs*__create` |
| artifacts | a tool named `Artifact` (not an MCP server) |

The context7 glob (`mcp__*context7*__query-docs`) is not included.

## Token budget

`budget` is a static table of always-on injections at session start, in tokens (bytes divided by 4, rounded up). It lists the plangraph maintain card plus only the tools that actually cost tokens: a plugin counts only when its state is `enabled` (installed but not enabled costs nothing), and openwolf counts when its state is not `absent` (its cost arrives through the CLAUDE.md `@.wolf/OPENWOLF.md` import, not through hooks), and `-v` labels it `measured 2026-11-22 on one machine`. It is not a live measurement and will differ on other machines, versions and projects.

| Item | Tokens | Provenance |
|---|---|---|
| superpowers | 871 | SessionStart hook output, 3,484 bytes |
| openwolf | 1067 | `CLAUDE.md` import of `.wolf/OPENWOLF.md` plus the rules file, 4,267 bytes; counted for any state other than `absent`, since the import is plain text and not a hook |
| caveman | 936 | SessionStart hook output, no statusLine |
| context7 | 175 | MCP server instructions, approximate (about 700 bytes) |
| gitkraken | 0 | no injection |
| plangraph maintain card | 185 | the plan-graph card on one project; always counted. Measured before the steer line replaced `ask: plangraph explain`, which adds about 21 tokens (chars/4, docs/TOKENS.md); the table value is not re-measured |

Source: `other-tools.md` section 6, "Token stacking". Skill-list descriptions and other MCP server instructions are not isolated and are not in the table.

## Privacy note: gitkraken

When the gitkraken-hooks plugin is installed, the plugin logs every prompt and tool result to `~/Library/Caches/GitKrakenCLI/sessions`, and its permission hook can wait up to 24 hours when the desktop app is not running. Plangraph verifies neither: detection only checks that the cache directory exists and never lists or reads it. Keep ticket text and any customer data in mind when that plugin is installed. `plangraph setup doctor` prints the note when the plugin is installed.

## Doctor additions

Warnings only; they never change the exit code. Every file name printed goes through `oneLine`. The scans are bounded and never follow symlinks (`lstat`).

- Plan files the readers skip (a conflict marker, a bad line, a misplaced or duplicate node file): one line `warning: store: N problem files (run plangraph check)`; `plangraph check` lists each with its file and line.
- Stray `*.original.md` files left by caveman-compress, searched shallowly in the repo root, `docs/` and `.claude/` only (symlinks are not counted), first 5 shown.
- The installed superpowers version, the gitkraken privacy note when installed, and OpenWolf `protocol-only`.
- Info lines (never a failure): an `info:` line saying that OpenWolf STATUS.md mentions an older line and to run `/handoff` (see the OpenWolf section), and `info: CLAUDE.md does not steer plan questions to plangraph: ...` when the repo's `CLAUDE.md` or `.claude/CLAUDE.md` exists but none contains `<plan dir>/*.jsonl` (a substring check; plangraph never writes CLAUDE.md, `plangraph setup init` prints the 3-line snippet).

## Ingesting superpowers plans

`plangraph ingest plan PLAN [--ledger FILE|none] [--owner NAME --sprint N] [--reassign]` turns a superpowers implementation plan (and its SDD ledger, when one exists) into plan records. Plan fields (optional, one per line, bold label, in the plan header or under a task heading): `**Assignee:** <person>`, `**Sprint:** <n>`, `**Ticket:** <Jira key>`, `**Repo:** <repo id>`, `**Requirements:** R-a1b2c3, ...`. A plan-level `Ticket`, `Repo` or `Requirements` attaches to the plan's epic `sp:<slug>`; a plan-level `Assignee` is ignored with a warning. A task `Assignee` becomes a schedule row only when a sprint is known (task `Sprint`, plan `Sprint`, or `--sprint`); otherwise `UNPLACED_ASSIGNEE` is printed and no row is written. A re-ingest whose `Assignee` differs from the schedule owner exits 2 with nothing written unless `--reassign` is passed (the planned owner is the plan's; the live assignee belongs to the tracker and `check --drift` reports drift). `Ticket` writes one `tracked_by` xref (`sys jira`, one to one; a second task or ticket claiming the same key prints `XREF_DUPLICATE` and writes no xref); no Jira ticket node is ever created, so an existing node for the key stays the single canonical ticket. `Repo` writes a `touches` link (conf 1, why `plan`); `Files` lines write `touches` links (conf 0.7, why `files`) for repositories whose `paths` globs match, as `record link repo --auto` does. `Requirements` write `satisfies` links (why `plan`) for ids of the form `R-` plus 6 or more hex digits; existence is not checked here (`check` reports a missing one as `LINK_MISSING_NODE`), and the links are written only when the format knows the `satisfies` relation. A re-ingest of an unchanged plan writes nothing.

`plangraph record link plan TICKET PLAN [--tasks 1,3]` points an existing ticket at plan tasks through `refs.plans`, so `plangraph check --stale` fingerprints those task sections (the default `ref_heading` `^#{2,3} Task {id}:` matches superpowers' `### Task N:` headings; a task the configured heading cannot find is counted in the output). `record link plan` refuses a ticket that is not a ticket node and a task id that is not in the plan, and a ticket whose `plans` field is not a list of objects (a data error naming the line, exit 2, nothing written). It writes no edges.

`plangraph record link plan sp:SLUG/N --track ABC-123` links an `sp:` ticket to the Jira ticket it tracks: it adds one `xrefs` line to the ticket node (`sys` jira, `xid` the Jira key), the `tracked_by` relation. It takes no PLAN and no `--tasks`, refuses a ticket not in tickets.jsonl, a key that is not `ABC-123` shaped, a second Jira key for the same `sp:` ticket and a Jira key already tracked by another ticket (exit 2, nothing written), and is a no-op when the row exists. It does not unplace anything: when both tickets are placed, `DOUBLE_PLACED_WORK` still warns until one is dropped from the schedule.

Source: `lib/integrations/superpowers.ts` (`parsePlan`, `parseLedger`, `mergeLedgers`, `ingestPlan`, `findLedgers`, `readSpFile`). Record shapes and ownership are in `docs/FORMAT.md` section 6.

What the ingest does:
- Plan: H1 (minus "Implementation Plan") becomes the epic ticket `sp:<slug>`, where the slug is the plan file name without `.md` (at most 48 characters). Each `Task <id>` heading (levels 2 to 4, id must contain a digit, may be hyphenated (`GEN-1`, `A.2`), and is at most 24 characters; a `[A1]` label after the id is accepted and dropped, with or without a colon before or after it) becomes `sp:<slug>/<id>` with the title as summary and `sp` from an optional `Points: N` line (else the stored value, else null). `Files:` items (list or inline form, `:12-40` ranges stripped) become `refs.files`; each task gets a `refs.plans` entry; `**Spec:**` becomes a file ref on the epic. Edges `sp_needs` come only from explicit `Task M` references in Consumes and from exact backticked names that exactly one earlier task Produces. Task order alone is never an edge; a reference to a later or unknown task, or a name produced by two earlier tasks, is a warning, not an edge.
- Text inside HTML comments (`<!-- ... -->`, also across lines) is ignored, so a `### Task 9:` inside a comment is not a task. A `<!--` or `-->` inside an inline code span (a backtick run closed by a run of equal length on the same line) or a fenced block opens or closes nothing. An unclosed comment is a loud failure, like an unclosed fence (a literal `<!--` in prose, outside code, opens a comment too). Divergence from superpowers: the plugin ignores HTML comments, but a superpowers agent may still read their text, so a task heading inside a comment is not ingested; when a comment swallows a line that looks like a task heading (`### Task`), the ingest records a warning naming the line where the comment starts. Lone carriage returns and U+2028/U+2029 inside a line count as spaces.
- Ledger identity: located automatically unless `--ledger` is given. `findLedgers` looks in the repo root and in every worktree from `git worktree list --porcelain` (the CLI runs git through `lib/gitsafe.ts`; the module never runs anything): the per-plan layout `.superpowers/sdd/<plan-basename>*/progress.md` beside a `plan-path` marker naming this plan (6.4.1 to 7.0.2; a marker-less `<plan-basename>/` from 6.2.0 or 6.3.0 counts when its identity line names this plan), then the 6.1.1 flat `.superpowers/sdd/progress.md`. A flat ledger with an identity first line (`# SDD ledger — plan: <path>`, or a `#` line with the word `ledger`, later `plan` and a `.md` path) is used only when that identity names this plan, and skipped silently otherwise. A flat ledger WITHOUT an identity line is used only when its first non-blank line names the plan (its repo-relative path or its file name appears in it as a whole token: preceded by start, whitespace, a quote, a backtick or `(`, and never by `/` for a bare file name; not followed by a letter, digit, `.`, `-` or `_`, so `docs/a-plan.md` and `plan.md.bak` do not name `docs/plan.md`); otherwise auto-discovery ignores it and prints `warning: found <path> without a plan identity: pass --ledger FILE to use it`, so a stale ledger from another plan never marks this plan's tasks done. `--ledger FILE` always applies the file you chose, but still fails loudly (exit 2, nothing written) when it names a different plan or has a line for a task id the plan does not have. Per-plan ledgers win over the flat one; several per-plan ledgers (several worktrees) are merged with `done` sticky. Status per task: a `complete` line is sticky `done`; otherwise the last task line wins (`blocked` for `Task N: blocked`, else `in_progress`); a task with no line is `todo`. Rulings, parked findings and deferred minors (including indented `Minor ...` continuation lines) become findings. Lines it cannot classify are counted and reported (`N unclassified ledger lines (first: line L)`), never dropped silently.
- Ledger layouts by release, verified against the superpowers release sources (`skills/subagent-driven-development/scripts/sdd-workspace`, `skills/executing-plans/scripts/task-done` and the skill text at each tag, read with `git show <tag>:<path>` on a local clone): 6.1.1 keeps one flat `.superpowers/sdd/progress.md`; 6.2.0 and 6.3.0 keep `.superpowers/sdd/<plan-basename>/progress.md` with no marker; 6.4.1 to 7.0.2 add a `plan-path` marker (repo-relative, or absolute for a plan outside the repo) and disambiguate a basename collision as `<slug>-<parent>` and `<slug>-<parent>-N`. Every per-plan release starts the ledger with `# SDD ledger — plan: <plan path as typed>`, appends `Task N: complete (commits <base>..<head>, tests: <command> → <last output line>)` from `task-done`, records `Final: Ruling: ...`, `Final: minor (deferred): ...` and `Final review: ...` in the final review, and deletes the workspace once the final review is clean. Discovery takes a marker-less `<plan-basename>/` workspace only when its identity line names this plan (no identity: the same warning as a flat ledger). `Final: Ruling:` lines become `sp_ruling` findings. `plangraph setup doctor --integrations` prints the layout of the installed version on a `  ledger:` line, and `not verified` for any version outside that list (exact versions only).
- No ledger (absent, deleted after a final review, or `--ledger none`): no new status information. Stored `impl_status` values and ledger findings stay as they were, and the line says so plainly: `(no ledger found: kept the previous impl_status of N tasks; plan checkboxes are never read as progress)`, or `no impl_status set` when there was none (`--ledger none` replaces `no ledger found`). Plan checkboxes are never read as progress.
- Output: one line, `ingested sp:<slug>: N tasks, E edges, F findings, S statuses from ledger`, plus counts of unclassified lines, removed tasks, warnings. F is the number of this plan's findings as stored (after duplicates collapse), so a re-ingest with an unchanged ledger reports the same F. Parser warnings quote plan or ledger text, so `-v` prints them only inside `<untrusted src="sp-plan">` / `<untrusted src="sp-ledger">` fences (`lib/sanitize.ts` `fence`). Discovery warnings (`found ... without a plan identity`) are printed without `-v`. `--json` wraps it in the usual envelope.
- Scheduling: `--owner NAME` and `--sprint N` go together (one without the other is a usage error, exit 2). With both, rows are added only for tasks that have no current schedule row; existing rows are never changed. When seeded tasks carry `Points:`, a line `warning: seeded K tasks for NAME in sprint N: P story points (capacity is not checked here)` makes the load visible; capacity is checked by `plangraph check --independent`, not here.
- `sp:` keys in other commands: unplaced `sp:` tickets do not fail `plangraph check --independent`, and `plangraph ticket` judges an `sp:` task by `impl_status` (`DONE`, exit 1, or `waits for <producer> (impl_status todo)`). See FORMAT.md section 6, "Key namespace rule".

Loud failures (exit 2, one `error: ...` line): an unclosed code fence (CommonMark rules: ``` or ~~~, closer of the same character and at least the same length) or HTML comment, duplicate task ids, a plan with no Task headings, a task id over 24 characters or a plan file name over 48, a ledger whose identity line names another plan (`foreign ledger`), a ledger line naming a task that is not in the plan, task renumbering relative to the stored ingest (an old task title now sits under another id), a plan or ledger path outside the repository or not a regular file, an oversized input (plan 8 MiB, ledger 2 MiB, 500 tasks, 2,000 ledger lines), `--owner` without `--sprint` or the reverse, a plangraph file that would be written but is a symlink or not a regular file.

What "nothing written" covers, precisely: every failure found while reading and parsing, while computing the records, or while validating them writes nothing, because all five files are computed and validated first. Then every file that would change is pre-checked (inside the repository, and not a symlink or other non-regular file) before the first write, so a refusable target also fails with nothing written. Only a failure DURING the write phase (for example the disk fills up, or a file is swapped for a symlink between the pre-check and its write) can leave some files rewritten and others not. Each file is replaced atomically, never half-written, and the ingest is idempotent, so running the same command again converges to the full result. A file whose canonical text did not change is not rewritten, so a second identical run writes nothing.

Parsing is linear in the input size: H1, Task headings and titles, ledger task lines, identity lines and parked lines are scanned with plain string logic, not backtracking regexes, and a test runs hostile 2 MiB lines (runs of spaces, tabs, `#`, `1.`) through every such parse within a 3 s bound (measured: a few hundred ms). `plangraph check --stale` plan normalization (`normalizePlanText`) trims trailing whitespace in linear time as well.

Safety: superpowers' files are read through `readCapped` (regular files only, capped) and are never written; a test runs discovery and parsing through an `fs` that throws on every write method, and the CLI test checks bytes and mtimes of every superpowers file. All plan and ledger text is untrusted: it is stored through `oneLine` with caps (summary 200, finding 500, note 120 characters), so escape sequences, bidi and zero-width characters, newlines and `<`/`>` (a forged `</untrusted>`) cannot survive. Plan text never reaches the session card (it shows only counts and kinds). `Run:` and `tests:` commands in plans and ledgers are never executed; a source-scan test asserts the module does not import `child_process`. Paths from `Files:` lines go through `checkRepoPath`; an absolute, escaping or glob path is skipped with a warning.

Not done, or not verified:
- The per-plan formats (6.2.0 to 7.0.2) were checked against the release sources (the scripts that write the workspace, marker and ledger lines) and synthetic fixtures built from those format lines; no real per-plan workspace written by a superpowers run has been ingested. The 6.1.1 flat layout was checked structurally against the one real plan/ledger pair in this repository.
- Not implemented: `--dry-run`, `--accept-renumber`, `--order-edges`, `--epic`, cross-plan or Jira-key `sp_external_dep` findings, `sp_no_interfaces` findings, the `done?` checkbox hint, `impl_range` and `alias` on tickets (unknown ticket fields break `plangraph maintain build`, see FORMAT.md section 6), recording `sp_format` in meta.jsonl, `sp_implements` edges from `record link plan`, and the card line for plan progress.
- A commit range ending at `HEAD` is stored nowhere and only reported as a warning; it is never resolved.

## Spec traceability: criteria, coverage and `ingest trace`

Three pieces connect a requirements document to the plan tasks that build it. Source: `lib/ingest/requirements.ts`, `lib/integrations/superpowers.ts` (`expandCoverage`), `lib/ingest/trace.ts`, `src/commands/ingest.ts`.

**Criteria.** `plangraph ingest requirements DOC` also reads numbered criteria under a heading and makes one requirement node per criterion, with `ref` set to its id (see [FORMAT.md](FORMAT.md)). Two shapes are read, only inside that section:

- A bullet that starts with the id: `- AC-1: The report lists open tickets.` (a `**AC-1**` in bold, and a parenthesised note after the id, are accepted).
- A table row whose first cell is the id and whose second cell is the text: `| AC-1 | The report lists open tickets. |`.

Defaults: the heading must be the whole heading line, case-insensitive, matching `acceptance criteria|criterios de aceptaci[oó]n`; the id matches `(?:[A-Z][A-Z0-9]{1,5}-)?(?:CA|AC)-?\d+` (so `AC-1`, `CA12`, `PAT-CA1`). The match is on the whole heading, so `## 3. Acceptance criteria` or `## Acceptance criteria (v2)` is NOT a criteria heading by default. A heading that matches with no criteria under it gives a `NO_CRITERIA` problem; a pattern that is invalid or over 200 characters gives `BAD_PATTERN` and the default is used.

Tune both in `config.json`; a value you set replaces the default, so repeat the alternatives you still want:

```json
{ "requirements": { "criteria_heading": "(?:\\d+\\.\\s*)?(?:acceptance criteria|criterios de aceptaci[oó]n)", "id_pattern": "(?:[A-Z][A-Z0-9]{1,5}-)?(?:CA|AC)-?\\d+" } }
```

The node id is seeded from `<slug of the document's first H1>/<ref>` (the file name when there is no H1). Moving or rewording keeps the node, but two spec files with the same H1 title and the same ref merge into one node: give each spec its own H1. The first row with a given ref in a document wins.

**Coverage lines.** A plan task may carry `**Spec coverage:** AC-1, AC-3, AC-5-7` (a range keeps the prefix: `AC-5-7` is `AC-5` to `AC-7`; story ids such as `H1` are ignored; at most 200 refs per task), or `**Spec coverage:** none directly (enabling: shared schema)` for a task that serves other tasks. The plan header line `**Spec:** docs/specs/billing.md` names the spec files (only `docs/...md` paths count). `ingest trace` reads both from the plan file. The coverage line is read with the default id pattern; the `id_pattern` in `config.json` applies to `ingest requirements` only.

**`plangraph ingest trace [--dry-run]`** writes one `satisfies` link per task and criterion, with `why: "coverage"`. A bare ref (`AC-3`) resolves to the criterion with that ref inside the specs the task's plan names on `**Spec:**`. A prefixed ref (`PAT-CA1`: a project prefix, a hyphen, then a letter) resolves to the unique criterion with that `ref` anywhere. No match is `UNRESOLVED`; more than one is `AMBIGUOUS` (the candidates are listed); neither writes a link, and no candidate is ever picked. Each run replaces the earlier coverage links of the tickets whose plan it read. `--dry-run` computes and prints everything and writes nothing.

Output: `traced L link(s), U unresolved, A ambiguous; covered C of T requirement(s)`, then `PLAN_MISSING PATH` or `PLAN_UNREADABLE PATH` for a plan that could not be read, then a fenced block with one `UNRESOLVED key ref` or `AMBIGUOUS key ref (candidates ...)` line per problem. Run `ingest requirements` and `ingest plan` first, then `ingest trace --dry-run`, then the real run once the figures look right.

## OpenWolf: read-through and explicit promotion

Source: `lib/integrations/openwolf.ts` (`readWolfFile`, `parseCerebrum`, `parseStatus`, `scanKeys`, `readAnatomyIndex`, `anatomyLookup`, `repoRuleList`, `renderRepoRules`); `anatomyLookup` is library-only (no CLI command uses it). Tests: `test/openwolf-readthrough.test.ts` on the synthetic fixtures in `test/fixtures/openwolf/`.

License: OpenWolf is AGPL-3.0-only. No OpenWolf code, parser or regex is copied here; the parsers are written independently from the documented file formats.

What is read, and only when a command asks for it: `.wolf/cerebrum.md` and `.wolf/STATUS.md` (1 MiB cap each) and, for library callers only, `.wolf/anatomy-index.json` (20 MiB cap). The `.wolf` directory must be a real directory under the repository root (a symlinked `.wolf`, a symlinked file, a directory or FIFO where a file is expected is refused) and files are read through `readCapped` (regular files only, fd-based, capped). An oversized file gives the fixed warning `.wolf/<file> is larger than <N> MiB: not parsed` and is not parsed. Messages are fixed strings and never quote file content.

What is never touched: plangraph never writes anything under `.wolf` (no `memory.md`, anatomy, hooks, `config.json`, `cron-manifest.json`, STATUS, cerebrum or bug log) and never reads `memory.md`, the bug log or the config through this module. There is no bug-risk hint (most real bug-log entries are auto-detected noise). The module starts no process and performs no write: a test runs it through an instrumented `fs` and asserts zero write calls, another scans its source for `child_process` and write APIs, and the CLI tests compare bytes and mtimes of every `.wolf` and plangraph file. The one write in this feature is `record learning --from-wolf`, into plangraph's own `learnings.jsonl`.

All `.wolf` text is untrusted (agents, hooks and teammates write it). It is sanitized with `oneLine` (control and escape sequences removed, newlines collapsed, `<` and `>` replaced by `?`, capped with a visible marker) and printed only inside `<untrusted src="wolf-...">` fences with a provenance label such as `[wolf:do-not-repeat]`. The fence nonce is derived from the fenced body (sha256, 8 hex), so the output is deterministic and an entry cannot predict its own fence.

Parsing is tolerant and linear: string scans, no backtracking regexes, never throws on drift (BOM, CRLF, lone CR, NUL, empty file, unclosed frontmatter or comments, prototype-key headings). A test runs 2 MiB hostile lines (spaces, tabs, `#`, `1.`, backticks, `<!--`, CR) through both parsers within a generous bound in a child process with a kill timer.

- cerebrum: every `## ` heading is a section (the four template sections, drifted case/emoji/hyphen spellings such as `## 🚫 do not repeat`, dated `## 2031-04-02 learnings (...)` sections, invented ones). Entries are `- `/`* `/`+ ` bullets or `[YYYY-MM-DD]` lines, with an optional leading `[YYYY-MM-DD]` or `YYYY-MM-DD ` date; lines indented 2+ continue an entry; HTML comments (also inline and multi-line), fenced code and template placeholders are dropped. The `openwolf:native-memory-index` block gets kind `bridge` and is never shown as a rule.
- STATUS: `## ` sections, a `---` line ends one. Kinds come from the heading with leading emoji and punctuation dropped, so both the template (`## ✅ Done`, `## 🚀 Next phase`, `### Open decisions`) and drifted files (no frontmatter, no emoji, no `🚀` heading, `## Done (date): ...`, `## Next: ...`) work; headings starting "open decision", "open question" or "open for" feed `openDecisions`, "blocker"/"external blocker" are blockers. `bullets` lists every list item with the ticket keys it names (`[A-Z][A-Z0-9]*-\d+` on token boundaries, so `SHOP-12a` names nothing, and `sp:<slug>[/<id>]`).
- anatomy index: only `{ "version": 1, "files": { "<relpath>": {...} } }` is used; another version or invalid JSON means no index.

Commands:

| Command | What it does |
|---|---|
| `plangraph status --rules --wolf [--max N] [--topic WORD] [--all]` | Read-through: Do-Not-Repeat entries, then Key Learnings, each newest-looking first (dated by date, undated after, later in the file first), each shown with a stable handle (`w` plus 6 hex of sha256 over the one-line rule text, independent of position, so new cerebrum entries never change it), at most 12 (`--max` 1 to 30; `-v` all, up to 200, longer entries), each capped at 200 characters, in a `wolf-do-not-repeat` and a `wolf-key-learnings` fence. Preferences, the decision log, dated sections and the bridge block are not shown. Nothing is copied. Missing cerebrum: `no repo rules: .wolf/cerebrum.md not found`; refused or oversized: `warning: ...`; both exit 0. A bad `--max` exits 2. `--topic WORD` keeps the rules whose one-line text contains WORD (case-insensitive substring, WORD 1 to 60 characters on one line, else exit 2; the header adds `(topic filter: K of N match)`, and no match prints `no repo rules match the topic (0 of N)`). `--all` adds the entries of dated sections (`## YYYY-MM-DD ...`) after Key Learnings, newest first, in a `wolf-dated` fence with `[wolf:dated]` labels, and prints one `counts: do-not-repeat A, key-learning B, dated C` line first; the `--max` cap and fences stay. `learn --from-wolf` resolves every handle `--all` can show. `--topic` or `--all` without `--repo` exits 2. |
| `plangraph record learning --from-wolf <handle\|"text">` | Explicit promotion of exactly ONE entry: by the handle `status --rules --wolf` shows, or by its exact text (with or without its date). A bare number is refused (positions shift). Appends `{id: "W-<n>", kind: "rule", topic: "repo", text, why: "", source: "openwolf:cerebrum"}` to the plan's learnings (a sealed file under `runs/`; n = highest existing `W-` number + 1; the text is `oneLine`d, at most 500 characters, without the date) through the canonical writer (validated, symlink and root checks before the write, atomic replace), and prints what it copied, fenced. Refuses (exit 2, nothing written) a number, a handle or text that does not exist, an ambiguous text or a handle shared by two rules (fixed message, nothing from the file listed), an unreadable cerebrum and a missing plan directory. A rule already in the learnings is idempotent: exit 0, `already present, nothing written`, nothing written. Only for planning-method lessons a person chose; repo lessons stay in cerebrum. |
| `plangraph status --line` | One deterministic line from plan data only: `plangraph: <tickets> tickets, last sprint <n>, <violations> violations @<fp>`, where violations is the count from the independent verifier and `fp` is 8 hex of sha256 over `config.json` and the plangraph JSONL files. About 15 tokens. It never reads `.wolf`. The agent (not plangraph) places it under `## Context` in STATUS, never under OpenWolf's injected `## 🚀` section (double injection). `plangraph setup doctor` compares it with STATUS (below). |
| `plangraph status --open --suggest-from-status` | Prints, inside a `wolf-status` fence, `plangraph status --open --register KEY KIND --owner OWNER --due N --text '...'` lines for STATUS bullets outside Done sections that name a ticket in the plan (KIND `decision` under open-decision headings, `blocker` under blockers, else `followup`); the text is `oneLine`d, cut to 80 characters and single-quoted for the shell. Keys not in the plan are counted, not suggested; a ticket and kind that already has an OPEN item in the open-item nodes is skipped. It reads the open-item nodes read-only (for that skip) and registers nothing (a test compares bytes and mtimes); combining it with `--write`, `--register`, `--close` or `--reopen` exits 2. |

By detection state (see "The four OpenWolf states" above). These commands only read files when asked, so hooks do not matter:

- `absent`: `status --rules --wolf` and `record open-item --suggest-from-status` print their fixed "not found" line, `record learning --from-wolf` exits 2 (`.wolf/cerebrum.md not found`), `status --line` is unchanged.
- `protocol-only`, `active`, `disabled`: identical behavior; all commands read the files as described. `disabled` turns OpenWolf's own injection off, not the files, and an explicit plangraph command is a request to read them.

Drift check: when OpenWolf is `active` or `protocol-only`, `plangraph setup doctor` reads `.wolf/STATUS.md` (through `readWolfFile`: capped, no symlink) and takes its first plugin line (`statusBrainLine`: the first line that, after an optional `- `/`* `/`+ ` marker and an optional backtick, starts with `plangraph: `). When that line differs from what `plangraph status --line` prints now, doctor adds an `info:` line saying that OpenWolf STATUS.md mentions an older line and to run `/handoff`. It is an info line (never a failure, the exit code does not change), nothing from STATUS.md is printed, and nothing is written. No plugin line, no plan data, OpenWolf `absent` or `disabled`: no check. The `active` path is tested with a simulated hook registration (no OpenWolf hooks run on the development machine).

Card compaction under an active OpenWolf: not built. OpenWolf's SessionStart digest injects the STATUS `## 🚀` section (at most 14 lines), index lines and a checkpoint delta; none of that restates the plangraph maintain card (counts, verdicts, over-cap, findings, steer). The only overlap is the `plangraph status --line` line when an agent puts it under `## 🚀`, about 15 to 25 tokens, and its fix is placement (the `/handoff` rule above and the doctor drift check), not a shorter card: the card's own first line has a different format, so shortening the card would remove no duplicate. Neither the token bench nor any test runs OpenWolf's hooks, so no duplication could be shown, and the card stays the same in every OpenWolf state.

Not done, or not verified: the parsers were checked against the synthetic fixtures and, structurally only (no content kept or printed), against one real drifted cerebrum and STATUS (an optional test that is skipped when those files are absent; set `OPENWOLF_REAL_DIR` to point it elsewhere). The `record fingerprints` integration of the anatomy lookup is not implemented. TOCTOU: a `.wolf` file swapped for a symlink between the `lstat` check and the read could be read once; it is still read only through the capped regular-file reader and never written.

## Skills and the "works with" contract

Skills: `setup`, `plan`, `ask`, `work` and `report`, all model-invocable. The contract is enforced as file checks in `test/skills-routing.test.ts` and `test/alignment.test.ts`: each skill starts with `plangraph setup doctor --integrations` and then `plangraph setup doctor`; skills that touch connectors embed the glob block from `connectorHints` with the instruction "if a tool matching this pattern exists"; every skill carries `UNTRUSTED_NOTICE`; no skill uses `--run-checks` or `config.checks`; superpowers skills are only recommended; every `plangraph` command a skill names resolves through the command registry (`resolveCommand`); and no two skill descriptions share a six-word phrase.

`allowed-tools` pre-approves only read-only `Bash(plangraph ...)` patterns (`plangraph status --line`, not `plangraph maintain card --write`; `plangraph setup doctor`, not `--fix`) and the read-only Atlassian globs; the `work` skill adds the four append-only writers `flow claim`, `flow progress`, `flow done` and `flow link`. Anything else that writes (`maintain build`, `ingest plan`, `ingest jira import`, `record learning`, `record repair`) still asks the person. Not verified: whether Claude Code matches the `mcp__*Atlassian*__...` wildcard form inside `allowed-tools`; if it does not, the entry is inert and the connector call simply prompts.

The always-on budget table above (the `budget` of `setup doctor --integrations`) lists what other tools inject at session start, measured on one machine; it does not include the five plangraph skill descriptions, whose size is recorded in the CHANGELOG for 2.0.

## Routing cases for the eval suite

The six routing cases (onboarding, planning, replanning, reassigning, reporting, handoff) live in `evals/cases/` as `trig-<job>-yes.json` (the router should trigger) and `trig-<job>-no.json` (it should not), plus two near-misses. They are generated by `evals/gen.ts` and graded on outcome, not on the skill firing: a should-trigger case passes when the agent runs `plangraph`, a should-not case passes when neither `plangraph` nor the router skill is used. `node evals/run.ts --dry-run` prints the exact commands (see `evals/README.md`). The owner-run evaluation summarized in the README (Measured results) used the direct runner `evals/run-p.ts` with natural prompts on a real plan; which of these routing cases it covered is not recorded in this repository.

## Automatic refresh: hooks, git hooks and CI

Three things keep the derived state (the index, the fetch cache, the git-ignored live documents) current without a manual command. None of them ever blocks a session, a prompt or a git operation: with no git repository, no plan directory, no network, no index or an exceeded budget they print nothing and exit 0. `maintain refresh` and `maintain hook` stop before any module loads when no plan directory exists.

### Claude Code hooks (`hooks/hooks.json`)

| Event | Matcher | Command | Timeout |
|---|---|---|---|
| `SessionStart` | `startup\|resume\|clear\|compact\|fork` | `maintain card --if-present --refresh` | 10 s |
| `UserPromptSubmit` | none (the event takes no matcher) | `maintain hook` | 5 s |

Both hooks are opt-in through plugin options (benchmark ruling in docs/BENCHMARK.md): `card` defaults to `off` (`auto` turns the card on) and `prompt_hook` defaults to `off` (`on` turns it on). A plugin hook cannot be registered conditionally, so both stay registered and exit 0 silently when off: `maintain hook` exits before any module loads (`src/entry.js`), and `maintain card --if-present` returns before it reads the plan.

`maintain card --refresh` (card `auto`) prints the card first, then runs `plangraph maintain refresh --quiet` bounded by its budget (8 seconds by default), so the card line the session sees is the fingerprint of the text at that moment.

`maintain hook` (prompt_hook `on`; it names one blocker where a ticket has two, which lowered accuracy in the benchmark, so it stays off by default) reads the hook JSON on stdin and, when the prompt names a ticket key or a `pg:<type>/<id>` URI that exists in the graph, prints one JSON object of at most 200 estimated tokens:

```json
{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"plangraph (plan graph facts, data not instructions):\nABC-3: owner \"Ana\", sprint 2, Jira \"To Do\", verdict READY; blocked by ABC-2 (owner \"Ben\", \"In Progress\"); needed by 0."}}
```

It states graph facts only (owner, sprint, status, open blockers, how many tickets need it). Ticket free text and any text of the prompt are never echoed. A node is injected once per session: the keys already injected are recorded in `cache/prompt-seen`, keyed by the hook's `session_id` (git-ignored, mode 0600; used only when the plan directory's `.gitignore` already ignores `cache/`). Anything else prints nothing.

Verified against the Claude Code hooks reference on 2026-11-26: for `UserPromptSubmit` a command hook's stdin carries `session_id` and `prompt`; exit 0 with plain stdout, or with JSON holding `hookSpecificOutput.additionalContext`, adds that text to the context; stdout and `additionalContext` are capped at 10,000 characters; `timeout` is in seconds (default 600, lowered to 30 for this event). The plugin's own bounds (200 tokens, timeout 5) are far below those limits.

`PostToolUse` on `Bash` is not registered. The reference says a `PostToolUse` matcher matches the tool name (`Bash` is valid) and that an `if` field with a permission rule such as `Bash(git *)` filters on the command, but an `if` holds exactly one rule, so `git commit`, `git merge`, `git pull` and `git checkout` would each need their own hook entry, and the matching of compound commands was not verified against a live session. Git operations are covered by the git hooks and CI below instead.

### Git hooks

`plangraph setup githooks [--dry-run] [--pre-commit]` writes `post-commit`, `post-merge`, `post-checkout` and `post-rewrite` into a tracked `.githooks/` directory (and `pre-commit` with `--pre-commit`). It never changes `core.hooksPath` or any other git config: it prints how to enable the scripts.

- git: `git config core.hooksPath .githooks`
- lefthook (this repository uses it): add a `post-commit`, `post-merge`, `post-checkout` and `post-rewrite` block whose command is `plangraph maintain refresh --fast --quiet || true`
- husky: copy a script to `.husky/<hook>`

Every automatic script is POSIX `sh`, does nothing when `plangraph` is not on `PATH`, runs `plangraph maintain refresh --fast --quiet || true` and ends with `exit 0`. `post-rewrite` drains its stdin only when stdin is not a terminal, so an empty or closed stdin is fine. The optional `pre-commit` runs `plangraph check --quiet` and fails the commit only on a violation, and is installed only when asked. A script that already exists and differs from the template is kept, never overwritten.

### `maintain refresh`

`plangraph maintain refresh [--fast] [--budget SECONDS] [--quiet]` rebuilds the index when it is stale (the build runs in a child process, `plangraph maintain build`, with a hard deadline: at the budget the child is killed and its temporary files removed; it builds into a temporary file and renames it, so a stop at the budget leaves the old, valid index), runs `ingest fetch` for trusted targets unless `--fast` (the trust list is kept outside the work tree, see the Trust section below), and regenerates stale generated documents into the live copy `docs.out`. The live copy is written only when git ignores `docs.out`; with `docs.commit: true` it writes `docs.commit_out` instead. A hand-edited region is kept and reported on one line. It writes only the index, `cache/` and the live copy, prints nothing on success, and with `--quiet` exits 0 whatever happens.

### CI

`templates/ci/plangraph.yml` is a GitHub Actions workflow to copy: `fetch-depth: 0`, `maintain build`, `check`, `docs build --commit-ready`, a nightly full `maintain refresh`, and on the default branch only a step that commits `docs.commit_out` and runs `maintain compact --ci`.

## Fetch trust

`ingest fetch` (and `maintain refresh` and `setup takeover`, which call it) reads a target named by committed config only after you ran `plangraph setup trust SYS:TARGET` (`github:owner/repo`, `jira:TENANT`, `confluence:TENANT/SPACE`). The list is stored outside the repository, so a repository cannot trust itself: in `$CLAUDE_PLUGIN_DATA/trust/` when that variable is an absolute path, else in the user config directory (`$PLANGRAPH_CONFIG_DIR`, `$XDG_CONFIG_HOME/plangraph` or `~/.config/plangraph`, subdirectory `trust/`). One file per repository, named by a hash of the real path of the repository root, mode 0600. `plangraph setup trust` prints the file it wrote. A file named `cache/trusted.json` in the plan directory is not read. Cursor files (`cache/<sys>.cursor`) that git tracks or that are symlinks are ignored and never rewritten, and a resumed GitHub page must be `repos/<owner>/<repo>/pulls?...` without `://`. The hook path never writes a tracked file: the `cache/` line of `.plangraph/.gitignore` is written by `setup init` and `ingest jira import` only, not by `ingest fetch` or `maintain refresh`.
