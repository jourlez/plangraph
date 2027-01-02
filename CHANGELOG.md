# Changelog

All notable changes are listed here, newest first. The format follows Keep a Changelog.

## [Unreleased]

## [4.8.2] - 2027-01-01

### Fixed

- Windows: the stat of a lock file that another process is deleting can answer `EPERM`, `EACCES` or `EBUSY`. It is retried like a held lock, and a permission problem that stays is reported as itself.
- Azure DevOps repository ids are lower case, as the ids the git source reads off a clone: a repository with capitals in its names is one row, not two. An existing graph converges on the next `ingest source ado` (the pull requests of such a repository are read whole once); run `plangraph ingest source jira --full` too when Jira issues link pull requests. See UPGRADING.md.
- `ingest source azure` kept dashes for the spaces of a repository id (`platform-apis`), so the deployments of a project with spaces in its name did not link to its repositories. It writes the id the git and ado sources use, and marks the dashed edges gone.
- `ingest source ado`: only a refusal (401, 403, 404) of the project list is an `access` item. A network or server failure is reported as itself and the command exits 1.
- A changed setting takes effect without `--full`: `docs` rereads an unchanged clone, and `jira`, `confluence`, `ado`, `github` and `sharepoint` read whole again when a setting that shapes their rows changed.
- The index build, the status readers and the commands that write an observation cache take a cache of any size (they refused one over 64 MiB).
- Setting names that differ only in letter case are one setting to `find`, `trace` and `impact` when a configuration file, Bicep file, C# or PowerShell code names one of them (.NET and Windows ignore case); each keeps its spelling and its row. Elsewhere they stay two.
- `knip` no longer hints about a pattern that matched nothing.

### Changed

- The Windows test shards are balanced by recorded Windows times (`scripts/test-timings-windows.json`), and the Linux weights were refreshed.

## [4.8.1] - 2027-01-01

### Added

- Documentation: a docs index, a contributor guide for extending the tool (docs/EXTENDING.md), references for every `config.json` key and check code, pages for the `github` and `settings` sources, worked examples, and the 4.8.0 upgrade note. A test fails when a source, a setting key, a secret rule or a check code is undocumented.

### Fixed

- `impact` on a database object counts one as one: "1 database object", "1 repository", "1 more repository reaches it".
- The pages of the git, Azure DevOps, Azure, Entra, Jira, SharePoint, catalog and symbols sources were checked against the code: settings, permissions, limits and errors are listed, and wrong statements are corrected (among them: the git and docs sources read nothing when the refs and options did not change; a changed `docs` setting needs `--full`; the history source uses the Jira query of the connected alias; a symbol id is at most 1,000 characters).
- Windows: taking over a stale lock no longer fails with `EPERM` when another process is deleting the guard file at the same moment. The guard create is retried like the lock itself, and a permission problem that stays is still reported as itself.

## [4.8.0] - 2027-01-01

### Added

- `ingest source github` reads environments, deployments, their statuses and the Actions runs they name, so `trace repo/environment --deployments` answers for a team that uses only GitHub. The token needs Deployments and Actions as read; `sources.github.deployments: false` turns it off.
- `ingest source sql`: tables, views, procedures and other objects of SQL Server database projects, and what uses them, in the database and (with `scan_clients`) in the code of the repositories (docs/sources/SQL.md). New history kind `data_object`; the links are `uses` edges.
- `impact` takes the name of a database object, and the MCP server has an `impact` tool. The bound on the MCP tool list is 4,000 characters (3,500 before).
- `maintain scrub [--write]`: finds, and with `--write` removes, the secrets a graph already holds.
- Who calls an endpoint (docs/sources/OPENAPI.md): an entry of `sources.openapi.specs` may be `{path, provider, strip_prefix}`, naming the repository that serves the API and the prefix its clients leave out; `sources.openapi.aspnet_routes` (off by default) reads the routes of an ASP.NET repository from its C# files.
- `check` code `SECRET_IN_HISTORY`: a history row that holds a password or key. A graph that already holds one fails `check` until `maintain scrub --write` ran once.
- `ticket`, `flow brief` and `impact` show at most five watch-outs of the repositories a task touches: warnings split at read time from instruction files, READMEs, runbooks and the extra files, with new inferred `mentions` edges from a document to the repositories and resources it names.
- `sources.docs.files` takes `{"path", "as"}`: the row is stored under the alias, without a path of the machine.
- `ingest source settings` (`sources.settings`): setting names, never values, as the history kind `setting` with `declares` and `reads` edges. `find`, `trace` and `impact` take a setting name and say which setting homes are not covered.
- `check` prints `warning: PERSON_SHARE` when one person holds more than `identity.max_share` (default 0.25) of the names or commits of the history, a sign of a wrong identity merge.

### Changed

- The history index has a table for settings: after the update, run `plangraph maintain build` once (a command that reads the old index says so; `ingest` rebuilds it).
- A password or key is no longer stored as written: it is replaced by `[secret removed: <rule>]`, also where it is only repeated (tables, command lines and quoted literals are read), before a history row or a cached observation is written, and before a document's text is hashed or cut. Before, documents with one were reported and stored unchanged (docs/HISTORY.md, Secrets).
- The scan for callers (`sources.openapi.scan_clients`) also reads `.html` and `.htm` and files up to 2 MiB (before: 256 KiB, without saying which were left out), ignores letter case, needs two fixed segments in a path, and no longer reads tests, `docs/` or hidden folders. Links that only such a file or a one-segment path gave are marked gone on the next run.
- The development tools are updated: Biome 2.6.12, `@types/node` 26.6.12, knip 6.59.0, lefthook 2.3.3, TypeScript 7.1.2, and ShellCheck 0.12.0, uv 0.14.0 and Claude Code 2.1.358 in CI. The plugin still has no runtime dependency.

### Fixed

- `ingest source github` read only the first 100 pull requests of a repository: GitHub writes the next page as `/repositories/{id}/...`, which was not recognised, and a full read then marked the older rows gone.
- `ingest source openapi` could mark the `uses` edges of another source gone.
- A Jira account that may not view workflows no longer fails the load of the fields: the refused (403, 401) or empty workflow list is a `gap` open item.
- Workflows are read from `GET /rest/api/3/workflows/search`; Jira announced the removal of `/workflow/search` for 2026-06-01.
- Nothing that is cut stays unsaid: the pull requests stored without threads, comments, commits or part of a text are named in a `limit` open item per repository; documents with cut text are named; the document cap says how many were left out, from which folders, and the setting that raises it.
- `docs/JIRA.md` names the scope `read:project:jira`, which the board list needs.
- People are no longer merged wrongly by name. An initial agrees only when it comes before the surname (`A. Torres`; `Ana T` no longer agrees with `Ana Torres`), a role word is never that surname, and a name with a number (`Developer 6`) links nobody. An identity whose names look like more than one person is no longer linked by name and is listed as `identity-mixed:<key>`. To regroup an existing graph, run `plangraph ingest source all`, then `plangraph ingest source all --full`.
- Secret removal: a long line of dashes or of blanks in a table no longer takes quadratic time.
- Secret removal: Azure DevOps pull request descriptions and comments and pipeline definitions are cleared of secrets before they are cut, so a cut no longer leaves half a secret, and a cut text that removal makes shorter is still listed as cut.
- `ingest infra` no longer stops with an internal error when a repository folder name holds no letter or digit, and `takeover` names such a repository `repo:self` instead of `repo:`.
- `check` keeps its summary in the lines it prints when many problems are listed above it: errors first, then a count.
- `maintain scrub` handles a cache file of any size, and a failed index rebuild no longer hides what was removed.
- A removal marker no longer stays over ordinary words written where the removed value stood.
- `maintain scrub` prints its summary first, so a long list of findings no longer cuts it off.
- `maintain scrub --write` removes the index before it changes the first file, so a run that stops halfway leaves no index that still holds a value.
- `node src/cli.ts ingest source ...` no longer ends with exit 13 before doing anything (an import cycle with a top-level await); the `plangraph` command was not affected.

## [4.7.1] - 2026-12-29

### Added

- `conformance.titles.except`: ticket keys no title rule judges, so the rules can be switched on for new tickets without renaming old ones.

### Fixed

- The verb rule of `conformance.titles` reads the first word after a leading ticket key (`ABC-12 Add ...`); before, the key was read as the verb and every such title broke the rule.
- `ingest source` waits at most 60 minutes for another run, then exits 4 and names the lock file. Before, a lock left by a run whose process id another program had since taken was waited on for ever.
- `ingest plan` reads a plan again after `record link plan` linked one of its tickets to a second plan document. Before, it was refused as two files with one key slug. Two files that give one key slug are still refused.
- A renamed plan file is detected (`--was`) also when one of its tickets is linked to a second plan that still exists. Before, it was ingested as a new plan and every task was there twice.
- `record split`, `record retitle` and `check --conformance` take the plan document of a ticket that is linked to a second one from the ticket's own entry (the file whose name makes its key), not from the first entry. Before, they could rewrite or count the linked plan.
- `ingest plan` of a graph with flow events no longer stops with `the index is stale` on a plan that marks a task removed, cancelled or parked, or brings one back, after that plan or an earlier one of the folder changed the text.
- A task that left its plan document with xrefs or links recorded for it no longer leaves `check` failing for good: `record drop KEY --reason TEXT` takes such a key and keeps the rows on a tombstone (`--undo` reverses it), and the `XREF_MISSING_NODE` and `LINK_MISSING_NODE` lines of a ticket name the command. `ingest plan` deletes none of those rows.
- `ingest source` does not mark a person gone while a history row still names them. Before, after the identity cache was lost, a full read marked gone the people named only by deployments or pipeline runs the service no longer lists.

## [4.7.0] - 2026-12-28

### Added

- `schedules.keep_versions` in `config.json` (default 20; `0` keeps all): after a command that writes and is not a hook, the schedule versions past the current one and the newest 20 are removed from disk, each only when git holds it unchanged, and none unless `schedules/CURRENT` names a version that is on disk. Nothing reads them: every version file holds the whole schedule with its archived plans. One line on stderr says how many were removed.
- `setup doctor` prints `graph size:` with the size of the graph directory and of each part of 1 MB or more, and a warning for a part past its bound: 13,400 loose objects in the graph repository, more schedule versions than are kept, the temp file of a stopped index build.
- `record link needs --from FILE [--dry-run]`: add or remove many plan links with one command and one index update. FILE is a JSON array of `{"consumer","producer","why","lag","remove"}`. When one entry is wrong (an unknown ticket, a repeated pair, a link that would close a loop, a removal of a link that is not there) nothing is written and every wrong entry is listed. The ordering rules the new links break in the current schedule are listed, also by `--dry-run`.
- `ingest plan` reads `**Removed:**`, `**Cancelled:**` and `**Backlog:**` on a task: the task leaves the plan and its schedule slot as `record drop` would take it out, and its key is printed. The mark is one unindented line before the task's Files, Interfaces and first step, with a reason; the same words elsewhere are a warning. A task removed as the same work as another (`Same work as Task 1`, `Same work as KEY`, `Merged into sp:SLUG/ID`) hands its links to that task, through a chain of merges too. Taking the line out restores the task, in the slot its text states or else the one it had, and lists the links that stay on the other one.
- The plan documents follow the schedule: `maintain schedule`, `record repair`, `record drop` and `record schedule tracker` rewrite the `**Assignee:**` and `**Sprint:**` lines of the plan tasks they moved, and take both out for a task that left the schedule; no other byte of the document changes, and a document or a task that cannot be rewritten without a loss is left alone and named. Before, the documents kept the old values and the next `ingest plan` was refused or moved the task back.
- `check` reports `PLAN_SLOT_MISMATCH` (exit 1) for a plan task whose document states another owner or sprint than the schedule holds. A value no line of the document states is not judged.
- `check` also reports `PLAN_SLOT_MISMATCH` for a task the schedule does not hold when its own lines state only an owner or only a sprint, unless the `**Sprint:**` of the plan header supplies the missing sprint. A task with no slot line of its own is never reported, nor is a finished task the schedule does not hold.
- `check` runs the ticket rules of config `conformance` (`max_points`, `titles`) for every scheduled open ticket and exits 1 on a break (`TICKET_RULE` lines). Before, they ran only under `check --conformance` and only for plan tasks.
- `conformance.titles.forbid_words`: plain words or names a title may not hold (whole words, any letter case).
- `check` and `check --conformance` name an option of `max_points` or `titles` that cannot be read (a pattern that is not valid, a text where a list or a number belongs). `check` prints one `error: CONFIG` line, runs the rest and exits 1; `check --conformance` exits 2, and so do `check --all` and `record tracker sync --apply`, which run the same rules: a config with such an option blocks them until it is corrected. Before, an option of the wrong type was ignored.
- `check --json` holds the `PLAN_SLOT_MISMATCH`, `TICKET_RULE` and `CONFIG` lines (`slotMismatchList`, `ticketRuleList`, `configErrorList`) with their counts.
- `ingest source`: `--unit` is repeatable, so several repositories (or projects, subscriptions, tenants) load in one run. A unit named that no source has is reported beside the ones that loaded (exit 1, `missing_units` in `--json`); when none is found the run is still exit 2 and writes nothing.
- `ingest source --no-wait`: stop with exit 4 when another run is writing the graph.
- `ingest source jira --saved FILE...`: load a saved Jira result (the answer of the Atlassian connector, or of a REST search, written to a file) through the same loader as a read with a token. Given the same issues with every field, their comments and their change history, it writes the same work item, detail, sprint, link and person rows. It sends no request and needs no credential. A field an issue does not carry keeps its stored value (custom fields one by one), a copy older than the stored row is not stored, a comment, worklog or change history list cut short is merged into the stored one, nothing is marked gone, issues of another site than `sources.jira.site_url` are refused, and what the file cannot say is listed as `gap CODE` lines, as `gaps` in the `--json` data and as open items.
- `ingest saved --sys jira`: the output and the `--json` data list what the file did not carry as gaps (`older`, `summary`, `status`, `assignee`, `updated`, `resolved`, `links`, `sprint`, `story_points`, `history`).
- `ingest source azure` reads the deployment history of every App Service app, Function app and deployment slot (one read-only request each): when it was deployed, by which tool, the author the record names, and the build and commit a pipeline task wrote into it. New history kind `deployment`. A history that cannot be read is an open item of that app. `sources.azure` needs no new setting and no new permission (Reader).
- `ingest source ado` stores one row per finished pipeline run of the last 90 days (new history kind `pipeline_run`), from the builds list it already read.
- `trace ID --deployments` finds an app by name or id in any letter case, as `--changes` finds a repository.
- `trace <app>` prints the deployments of an app, newest first, each as `pipeline` (with the run), `manual` (no pipeline run explains it) or `unknown` (it names a build the graph does not hold), and the open item of an app whose history could not be read. `docs/QUERY.md` states the rule.
- `ingest source azure` reads the slot swaps of every app that has a deployment slot from the activity log (read-only, 90 days at the first load, then from the last read on): each finished swap is a deployment of the slot it swapped into, with its time and its caller, and `trace <app>` lists it as `SlotSwap from <slot>`. A subscription whose activity log is refused is an open item with the reason. No new setting and no new permission (Reader). The first load asks more: measured, 132 requests in 2 minutes for a subscription with 19 such apps, 445 requests in 8 minutes for one with 22 busier ones; a later run asks one request per app.
- `docs build` writes `company-roadmap.md` when `docs.areas` in `config.json` names product areas: per area the epics and, per epic, the tickets by sprint with status, points, owner and title, the planned finish and the forecast finish (the percentiles of the epic's last open task in the runs of `plangraph forecast`). A task or an epic with no tracker ticket is listed under `Gaps` and is not in the tables, and so is an open epic with no tasks. Open work with no sprint is counted on the line of its epic beside both finishes. A `docs.areas` entry that cannot be read as written is named on the page. Past 300 lines the page is one line per epic with a page per epic (`company-roadmap-epic`). It is rebuilt after `ingest fetch` like every generated document, and `docs check` says when it is stale.
- `docs.include` accepts `tracker_links`: each tracker key of the company roadmap is then a link under `sources.jira.site_url`. Without it no address is printed. `docs export company-roadmap` carries the links to a mirror.
- `trace ID --deployments` and `trace ID --changes --since DATE [--until DATE]`: two answers that stand alone. The first prints what was deployed to an app and when (the lines `trace <app>` already prints, without the edges; the app by resource id or by name). The second prints what changed in a repository over a period: the commits dated in it and the pull requests opened or closed in it, with their authors as person ids and exact counts. Both show 10 or 15 rows of a kind (100 with `-v`) and say how many more there are.
- Both answers end with a `refreshed:` line: the finish time of the last run of each source the rows come from (`azure` and `ado`; `git` and `ado` or `github`), whether it was a full or a delta run and how many errors it reported, or `never refreshed`. `--json` carries it as `refreshed`.
- MCP server: two read-only tools, `deployments` (`app`, `verbose`) and `changes` (`repo`, `since`, `until`, `verbose`), with the same text. The server now has nine read-only tools; the bound of its `tools/list` reply is 3,500 characters (3,497 measured; it was 2,700).

### Changed

- A plan write (`record link needs`, a task move, any command that writes plan text) updates the index in place. Before, every such write copied the whole index, history included, into a new file: about 9 s on an index of 1.2 GB, under 1 s now. The result equals a full rebuild, table by table.
- `check`, `status` and `maintain build` no longer read every history file again after a plan write: the store check keeps its history scan until a history file changes (13.5 s down to 1.8 s on the same graph).
- A read that starts while a build is committing waits for it (about three seconds at most) instead of failing with `the index has a SQLite journal file beside it`. This is true of plangraph's own index readers, not of `bin/plangraph-solve`, which still refuses at once.
- `ingest plan`: a task's Consumes text is read in full. A later task of the same plan is a dependency like an earlier one (before, it made no link); a task of another plan (`sp:SLUG/ID`) and a tracker key written there become links, as on an `**Extends:**` line; `Tasks 1, 2 and 4 to 6` names every task of the list, and a number that may be a task or a count (`Task 2, 3 helpers`) is a warning; the text in brackets after a reference is the reason of the link, and references inside brackets are read only where the text around them names none; words that say there is no dependency (`independent of Task 4`, `Task 4 is not needed`) drop the references they govern. A reference or a backticked name that would close a loop, also with a stored link the plan did not write, makes no link; it is printed, like a reference that names nothing known, when the plan is read, without `-v`.
- `ingest plan DIR` reads a second time the plans that named a task of a plan read after them, so a reference to another plan of the folder is linked whichever file is read first. A link read from a backticked name can still be left out, with a warning, when a stored link of a plan updated later in the same run would close a loop with it; a second run links it.
- A plan named by its full file name (`sp:LONG-FILE-NAME/ID`) resolves to its shortened key, in Consumes and in `**Extends:**`.
- `check`: `NEEDS_DROPPED` is an error (exit 1) while the task that needs a dropped one is scheduled and open. It was a note. A link the plan text states on a dropped task, in any form (a task number, a key, a tracker key, a backticked name, `**Extends:**`), is kept, so the check keeps failing until the text changes.
- The fingerprint of a plan task leaves its `**Assignee:**` and `**Sprint:**` lines out, so a move never makes a task stale. A stamp taken before stays valid while the task's section is unchanged.
- `ingest source ado`: a repository without a branch (nobody has pushed to it, or only tags) is reported as a warning: one `gap` open item that names it, in the coverage report. Before, its row was written as now, but nothing said that its branch statistics were left out. It is still not an error, and the command still exits 0.
- `ingest source`: one run writes a graph at a time. A second run started meanwhile waits for the first and says so once. Before, the later run to finish overwrote the watermarks and identity observations of the other, and a person only the other run had seen was marked gone. The waiting line and the `--no-wait` refusal name the lock file.
- `ingest source` without the identity cache (the cache folder deleted, or a fresh clone): a run that reads only a part (`--unit`, or one source) no longer marks the people it did not see gone, and closes no identity open item, until `ingest source all --full` has read everything; it names what is in the way (a clone that is not here, access denied, a source that is not configured any more, a filter such as `sources.github.since` or `sources.jira.jql`).
- `ingest source ado --unit ...` no longer reads the project list and the repository list of every project first: it asks once per project named.
- `ingest source git --unit ...` and `ingest source docs --unit ...` start git only in the clones of the repositories named, once a whole run has seen them. Before, every clone under the roots was asked its name first.
- A graph that holds the two new kinds makes `plangraph check` of 4.6.2 and older report `WRONG_KIND` for `history/deployment` and `history/pipeline_run`. Those versions still read and write the graph; update them to make the report go away. The data format stays 6.
- The session card says `no forecast (needs 3 finished sprints of this plan: plangraph record history)` where it said `finish unknown (needs 3 finished sprints)`.
- A tracker sprint counts as the plan's own only up to the last sprint of the schedule, or after it while the sprint numbers run on without a gap. A plan whose schedule ends at S1 beside a tracker that closed `Sprint 7` no longer derives that sprint; `record history --tracker-sprint ID` still does.
- `forecast` and `check --pace` print one line when `history.jsonl` holds rows numbered apart from the plan's sprints. The rows are still counted: the file is the owner's. A graph on which 4.6.2 or older ran `record history --write` or `ingest source jira` can hold such rows (`"source":"tracker"`), and the card, `check --pace`, `forecast` and the company roadmap count them until you delete those lines; then run `plangraph record history --write`.

### Fixed

- `conformance.titles.max_length` counts the letters of a title as `check` compares them: a letter with an accent typed as two code units counted twice.
- `maintain compact --keep-versions` said `kept the current one` when `schedules/CURRENT` names no version on disk. It removes nothing then, as before, and now says so and why.
- The temp files of a killed packing of a workspace graph (`tmp_pack_*` in `objects/pack`, as large as the batch) stayed until git's own collection. One older than an hour is removed by the next command that commits.
- A workspace graph (`setup init --workspace`) was never packed once a run of git's own automatic packing had been killed. The commit of a hook started that packing in the foreground on Windows, the hook's time limit killed it, and the lock it left (`objects/maintenance.lock`) made git skip every later run without a word (measured: 36,874 loose objects, 1.39 GiB and no pack after 789 commits). The commit no longer starts git's packing. After the commit, a command that is not a hook packs the repository itself when it holds 6,700 loose objects or 50 packs: one batch of at most 20,000 objects or 128 MiB a command, with one line on stderr first. A lock of that kind older than an hour is removed.
- The temp file of an index build that was killed (as large as the index) stayed until the next build. `maintain refresh`, which every session start runs, now removes it also when the index is fresh.
- `try` and `record repair` (with `--find` and `--relieve`) refused or never offered a sprint the schedule already used when `end_sprint` in `config.json` was lower (`OUT_OF_RANGE`). The range now ends at the later of `end_sprint` and the last placed sprint, as `forecast` already did.
- `record link needs A B --remove` refused a stored link when one of its ends had been dropped (`no such ticket`).
- `record rename`, `ingest plan --was` and `ingest plan --renumber` left a dropped task on its old key, with the links other plans hold on it (`--renumber` of a dropped task was refused). It is renamed with the others.
- `ingest saved --sys jira`: an issue whose `fields` left `summary`, `updated`, `resolutiondate` or `issuelinks` out (a slimmed connector result) blanked those values in the cache. A field the file does not carry now keeps its cached value. A row that was blanked is restored by the next result that carries the field.
- `ingest saved --sys jira`: a copy older than the cached one replaced it, and the same issue twice in the input (a full and a slim copy) blanked the summary, the assignee or the story points. An older copy now only fills what the cached row does not know (gap `older`), and the copies of one issue are applied oldest first.
- An issue held by both the fetch cache and the history tier was chosen by two different rules: `check --drift`, `flow` and `status --identities` always took the cache row, the other readers the row seen later. Every reader now uses one rule: the row seen later, the history row on the same day, and an empty summary, status or updated is filled from the other row. The history row now carries the issue's `blocks` links as the cache row does.
- `ingest source`: the id of a person no source gives a name was made of the email, login or id (`person:git-ana-acme-example`) also with `identity.store_identifiers` false, so an email could be read from a committed row. A new such person gets an id made of a hash. A person who has an id keeps it, so nothing changes in an existing graph and nobody is there twice.
- The finish forecast counts only finished sprints of the plan's own sprint numbering. A tracker sprint numbered apart from the sprints of the schedule (`ST Sprint 1070` beside a plan of S7 to S13) was counted as the plan's pace: the session card, `check --pace`, `forecast --by module`, the portfolio and the `progress` document gave finish sprints such as `S1090`, and `record history --write` (also run by `ingest source jira`) wrote those sprints into `history.jsonl`, from where `forecast` and the company roadmap printed them. Such a sprint is now left out, also from the pace of each product module (a module with tickets of both boards was given a period for every number between them). `record history`, `check --pace` and `forecast` print one line that says how many sprints were left out, their range and how to count one anyway (`record history --tracker-sprint ID`, unchanged). `docs/FORECAST.md` states the rule.

## [4.6.2] - 2026-12-24

### Fixed

- `ingest source ado`: a range of pull requests with more comment text than one history file holds (8 MB) failed the repository on every run. The largest pull requests of that range are stored without their threads, and an open item says so.
- Workspace graph: an `index.lock` left by a killed git run made every later automatic commit fail. A lock older than an hour is removed.
- `ingest source azure`: a function app whose function list answers 400, or never answers, failed its whole subscription. It is now an open item of that app.

## [4.6.1] - 2026-12-23

### Fixed

- Windows: a Jira token saved with `cmdkey` or in the Credential Manager app was never read (only the PasswordVault was asked), so Jira failed with `keychain returned an empty or multi-line secret`. No saved entry is now reported as no credentials.
- `ingest source ado`: a pull request answer of more than 64 MiB failed the repository. Up to 256 MiB is read, and a larger one is a `limit` open item instead of an error.
- `ingest source git`: a month with more commit detail than one history file holds (8 MB) failed the repository. The largest commits of that month are stored without file paths, and an open item says so.

- A Markdown table cell from a source (open items, coverage, Entra and Jira tables) keeps its column when its text holds a backslash before a pipe, and Confluence comments nested in comments no longer leave text behind.

### Changed

- CI runs the small-scope checks of `test/assure` with reduced bounds.
- `ingest source git` reads up to 6 clones at a time, and `ingest source ado` 4 repositories and 6 pull requests each, with at most 12 requests in flight.

## [4.6.0] - 2026-12-23

### Fixed

- `ingest source ado`: a delta run asked for the status `closed`, which Azure DevOps does not have, so closed pull requests were refused and never updated. It now asks for `completed` and `abandoned`.
- `ingest source ado`: an empty repository is no longer an error, a dropped connection is retried, and the three reads of one pull request run together.
- The consent hook has 15 s before it counts as failed (5 s was not enough on a busy Windows machine and blocked a file write).
- `ingest source git`: a repository's mark over 20,000 characters was saved and never loaded again, so a large repository had its whole history read on every run. Save and load now keep the same limit (4 MB), and a mark over it is reported as an open item.
- `ingest source`: a unit no longer fails with `could not take lock` while a session hook rebuilds the index; the write is retried.

### Changed

- `ingest source git`: a clone whose refs did not change is not read at all, for up to a week (`--full` reads it anyway).
### Added

- CodeQL and OpenSSF Scorecard run on each push to `main` and weekly.
- `SECURITY.md` names three more limits: one maintainer, the Azure client is tested on fixtures only, the Node floor.

## [4.5.1] - 2026-12-23

### Added

- `record tracker sync --preview` lists the `tracker.create_fields` constants every create also sends.
- `--apply` names a required create field that the creates do not carry (create metadata), before anything is sent.

### Changed

- `tracker.create_fields` takes only a simple value, `{"id": ...}` or `{"value": ...}` per custom field, and never the sprint or story point field.

### Fixed

- An issue with a sprint history is read in its active sprint, else the earliest future one, else the latest closed one, not in the last or highest listed. Fetch the tracker again to correct an existing cache.

## [4.5.0] - 2026-12-23

### Added

- `record link needs CONSUMER PRODUCER [--why TEXT] [--lag N]` adds one plan edge or sets its gap; `--remove` takes it out, and the tracker's copy of the link does not bring it back.
- A `**Due:** YYYY-MM-DD` line on a task: the solver places it by the sprint that holds the day, and `check` reports `DUE_MISSED`.

### Changed

- `record verify` is refused while a file the task lists is not in the repository; `--allow-missing` overrides.
- `check --paths`, `check --done`, `check audit` and `record verify` see the clones below the folder.
- `record repair` leaves what the moved task needs in place when other tickets can make the room.

### Fixed

- The solver honours a `**Lag:**` on a link that a longer path also implies.
- A task's `**Lag:**` reaches its links from the tracker and by hand.
- Re-reading a plan document no longer brings back a task removed with `record drop`.
- A link the plan restates is stored once, so `maintain build` no longer fails.

## [4.4.1] - 2026-12-23

### Changed
- The portable tests on the lowest supported Node run in 4 shards, not 2: at 16 minutes it was the longest job of a pull request.
- A release pull request (one that changes the version) also runs the full Windows suite, beside the other checks, and records it by the tested tree; the release run finds the record and does not repeat it after the tag.

### Fixed
- `check` reported `CENSUS_STALE` forever in a workspace with clones: it listed only the project repository while the census covers every clone.
- A repository entry an older version recorded for the graph directory is removed by the next setup scan.
- Takeover leaves saved plan documents unread whenever tasks are linked to tracker issues, not only after `ingest adopt`.
- `record tracker sync` takes the Sprint and story point field ids from the fetched field list when the config names none.

## [4.4.0] - 2026-12-23

The six findings of a second field report are fixed, and large plans (tested at 171 repositories, 200,000 history rows and 40,000 tickets) are much faster.

### Added
- `maintain compact --keep-versions N` removes old schedule versions that git already holds, keeping the current one and the newest N.
- `setup takeover --plans`: read saved plan documents into a plan adopted from the tracker.

### Faster on large plans
- A transaction of 64 or more files is flushed once (group commit) before its commit point, not file by file: 5,000 new node files took 36.3 s and now take 2.5 s; 200,000 history rows 310 s and now 21 s (macOS).
- Re-syncing 171 repositories with nothing new takes 11.6 s instead of 33 s: each lists only its own history folder.
- `ticket`, `status`, `map`, `brief` and the flow marks read links, references, requirements and repositories from the index instead of parsing every node file. On 20,000 tickets `ticket` went from 1.59 s to 0.43 s and `status` from 1.25 s to 0.49 s.

### Fixed
- `ingest adopt --criteria` loaded nothing: criteria written as bullets or checkboxes had no id. Each now gets a stable one (`PRJ-AC1201`), is linked to its task (also one adopted earlier), and one summary line replaces a warning per file.
- `setup takeover --exclude` never reached the steps (only `--no-fetch` was passed on). The list is kept in `config.json` `workspace.exclude`, every step and reader honours it, and repositories an earlier run recorded from an excluded folder are removed.
- Takeover no longer reads saved plan documents into a plan adopted from the tracker: they are listed with their task counts, and `--plans` reads them.
- `ingest links` and `ingest modules` read every clone below the project folder, not only the project repository.
- `check audit` finds a task's code through commits that name its tracker key, says how many tasks it could not check, and no longer counts cross-cutting rules as criteria.
- The takeover `baseline` step failed on a rules document with criteria-like lines: rules documents are no longer re-read as requirement documents.

## [4.3.0] - 2026-12-22

Setup reads the whole workspace, a plan can be adopted from tracker issues, the plan is audited against the code, and CI and releases are faster.

### Changed (release speed)
- The CI coverage job (28 minutes on one runner, the longest job) runs as 4 slices. Each keeps its raw V8 coverage, and the `unit` job merges the ranges with `c8` (`scripts/coverage-shard.ts`; lcov reports cannot be merged). `c8` counts branches differently from Node, so the merged floors are 99/94/98 and 90/80 per file, measured from a full run.
- Research basis: of the last 59 CI runs, 19 failed and a failed run took 48 minutes against 23 for a success, so failure costs more than any slow job. Ten of the 19 failed in the registry-wide tests (golden, explain budget, fuzz shapes, TOKENS.md, alignment, callers), found 25 to 48 minutes into CI; three in the mutation run; the macOS smoke job often ended at its time limit (4.2.2 found the cause: no `macos-latest` runner was given).
- `scripts/related-tests.ts` (the pre-push hook) always runs the contract tests, uncapped, when a source, skill, hook, doc, README or package file is staged. They are found by content (a test that iterates the command registry, or checks exported functions for production callers), never by a name list. The 80-test fan-out cap used to sample them away, so they first failed in CI. Touching one command file now selects alignment, golden, json-envelope, hostile-fuzz, contract, readme, packaging, callers and surface-commands.
- The macOS smoke job installs uv (the locked solver path every Linux job uses) and `test/smoke.sh` caps its solver step at `SMOKE_SOLVER_CAP` seconds (default 300), so a hang there fails with the step's name.
- The CI mutation job runs 3 slices (`scripts/mutate.ts --shard I/N`, balanced by the recorded duration of each mutant's tests: 91 mutants and 1,349 s each). `--files a.ts,b.ts` runs only the mutants of those files (for a local check of what you changed), `--dry-run` prints what a selection would run. `mutation` keeps the name of the required check.
- The release gate accepts the pull request run that tested the exact tree being released: the new `green` job of `ci.yml` records an artifact named `ci-green-<tree>` (same-repository pull requests only), and `release.yml` finds it by the tag's tree and the repository id. A release no longer waits for the post-merge run on main.
- The full Windows suite balances its 10 shards with a per-file overhead (`ci-tests.ts windows --shard I/10 --overhead 50`): one shard of 198 small files took 16 minutes while the others took 5. The estimate is about 6 minutes each.

### Added
- `ingest source jira` uses the connected alias's query when `sources.jira` is not set, so one scope drives it and `ingest fetch`; both print the scope. `ingest jira pull` looks up the Sprint and story point fields and returns both.
- `ingest adopt` also reads blockers from the history tier.
- `**Lag:** N` on a task: its links start N whole sprints after what it consumes (verifier, what-if, solver). A title that names a duration with no lag warns. The index gains a `lag` column (index schema 2: run `plangraph maintain build`).
- `plangraph ingest infra`: Terraform, Kubernetes, Compose and CI environments of every repository as resource rows. A ticket is linked to a resource when a commit that names its key changed the file.
- `ingest adopt --criteria`: the acceptance criteria section of each issue's description (`ingest source jira`) becomes a document under the generated-documents folder and is loaded as requirements.
- `check audit --run` also lists the criteria that no test file and no commit message names.
- `plangraph check audit [--run]`: the plan against the code.
- `setup takeover` derives modules, ticket-to-repository links and infrastructure, censuses every clone, and ends with a table of graph layers, each with the command that fills it when empty.
- `plangraph ingest adopt (--epic KEY... | --all-open) [--include-closed] [--write]`: plan tasks from the fetched tracker issues the plan lacks. A preview unless `--write`. It creates `sp:adopt-<epic>/<KEY>` tasks under an epic ticket with the points, a tracked_by link, blocker edges between adopted tasks, the assignees as plan people (mapped), and the owner and sprint. Safe to run again.
- Sprint rows carry `boards`: the number each tracker board gives a plan sprint (two boards on the same weeks, `Alpha 78` and `Beta 10`, are one plan sprint with both numbers). A tracker sprint name resolves by its dates, then by this map (board name plus number), then by the bare number. `sprintStateOf`: a sprint number with no row is `future`, never closed.
- `setup takeover` finds every clone below the project folder (`<root>/<group>/<repo>`, depth 2 or 3), skips a second checkout of one origin and the graph directory, reads their plans and requirement documents, and takes `--exclude FOLDER`.
- `plangraph ingest plan DIR` (or several `PLAN` files): ingests every `.md` plan in one run and rebuilds the index once, not after each plan. A failing plan is named and does not stop the rest. `--was`, `--renumber` and `--ledger FILE` still take one plan.
- `capacity`/`first_sprint`: the solver says so in its result line when `first_sprint` is not set but the plan already places work in later sprints (free tickets could land in a past sprint).
- `check --paths` lists the files of every git repository directly under a workspace folder that is not itself a repository (a path matches as `REPO/path` or `path`).

### Fixed
- `record schedule tracker --sp` read no story points from the history tier (they are stored as a number; the reader accepted strings only), and `check --links` ignored the cache's string points. One reader, `pointsOf`, now serves every producer. `--sp` says why when it sets nothing.
- The graph directory (a private git repository in workspace mode) is no longer recorded as a project repository by takeover or `repo scan --all`.
- `setup init` names the sandbox or folder permissions when `.plangraph/` cannot be created (EPERM, EACCES), and the consent tools say that `folder` is the git root.
- `**Points:** 8 (estimate)` now reads as 8 points. Any other `Points:` value that is not a number prints a warning at ingest (it was dropped silently, and the solver failed later with "have no sp").
- `ingest plan --reassign` also moves an existing schedule row to the sprint the plan names (task or plan header `**Sprint:**`); it kept the old sprint before. A `--sprint` default never moves a placed task.
- `**Assignee:**` accepts letters of any script (`Josué Rojas`). A refused `Assignee`, `Ticket`, `Repo`, `Requirements` or `Points` value is always printed with its task and value, not only under `-v`.
- `plangraph-solve-run` (POSIX launcher): a Windows path from uv is converted with `cygpath` when it exists; otherwise the message names the Node launcher instead of "no Python found". The no-Python message says a prerelease interpreter (3.14.0rc1) does not count.
- The solver's "directory outside the repository" refusal names the path and the root it was measured against (the git toplevel of the working directory, else the working directory).

## [4.2.2] - 2026-12-22

4.2.1 was tagged but never published (its release run could not finish: the macOS job was never given a runner, and a timing test was too tight). 4.2.2 is the same fix with those two things repaired.

### Fixed
- `ingest plan` brought a dropped task back (see 4.2.1): a task removed with `record drop` has a tombstone and no ticket, and re-reading its plan document created the ticket again. A tombstoned task is now skipped.
- The speed check of the graph layout is a growth ratio (4x the tasks under 12x the time), not a fixed time that a loaded or coverage-instrumented runner could miss.
- The macOS smoke job runs on `macos-15-intel` and the weekly macOS suite on `macos-26`: on 2026-12-22 the `macos-latest`, `macos-14`, `macos-15` and (in the pull request run) `macos-26` labels were never given a runner, so the job waited until its limit and was cancelled; `macos-15-intel` was given one in a probe.

## [4.2.1] - 2026-12-22

### Fixed
- `ingest plan` brought a dropped task back. A task removed with `record drop` has a tombstone and no ticket, but its section stays in the plan document, so reading the document again created the ticket again (without story points, which also made the solver refuse the model). A tombstoned task is now skipped, and a ledger that still names it is no longer an error.

## [4.2.0] - 2026-12-22

The plan can be seen: one offline page with the dependency network, the load of every person in every sprint, and the epics.

### Added
- `plangraph graph --html`: writes the whole plan as one self-contained HTML page on stdout (`plangraph graph --html > plan.html`). Five views: the graph (every task a node, every dependency a line, hubs big, epics gathered, the links of the selected task bright), the sprint board (sprints as columns, people as lanes, a node per task coloured and marked by status and sized by points, the links of the selected task drawn on demand), the load board (points per person per sprint against the cap and the minimum, finished work hatched, over-cap and under-minimum cells flagged), the epic network and a table of the same tasks. Search, filter by epic, person, sprint and status, click a task for its owner, points, sprint, blockers and dependants, focus a neighbourhood, collapse an epic into one node, pan and zoom, light and dark. It needs no network and no library, carries a Content-Security-Policy that names the hash of its one script, treats every ticket text as data, never writes, and gives the same bytes for the same plan. See `docs/VISUALS.md`.

### Fixed
- A test that starts the Python solver on a slow Windows runner waited 15 seconds and failed; it now waits 60.

## [4.1.1] - 2026-12-21

Plan documents are read more completely, a split task's dependencies follow its parts, and titles can be rewritten in bulk.

### Added
- `plangraph record retitle --from FILE`: gives plan tasks new titles by rewriting the heading line in each plan document and ingesting it again. A dry run unless `--write`.
- `**Files:** none (reason)` in a plan task declares that it touches no file; the reason is kept and `check --conformance` accepts it.

### Fixed
- `record tracker sync` read a ticket's current sprint wrongly: it sorted sprint names as text (`Sprint 6` above `Sprint 10`) and let an old closed sprint win over the open one the ticket is in. The current sprint is now the active one, else the highest open one, else the latest closed.
- New config `tracker.epic_prefix` (for example `"NUG: "`) is put before the name of every epic the writer creates, so created epics follow the naming of the tracker's existing ones.
- `check --drift` reports `DRIFT_TITLE` for tasks only, as the writer renames tasks only.
- `record tracker sync --apply` could not create issues in a project that requires a custom field on create (a required select such as a scope). The new config `tracker.create_fields` (custom field ids to the value to send, for example `{"customfield_10045": {"value": "ACME - Acme Scope"}}`) is sent on every create; the writer still checks the field names against the project's create form and refuses one it does not offer.
- `record tracker sync` read the owner and sprint of each task from ticket columns that data format 6 no longer fills, so no sprint or assignee was ever pushed. It now reads them from the current schedule. An epic gets no assignee, and a tracker assignee is compared to the plan owner through the identity map.
- `record tracker sync --map-users` also tries the display names the identity map gives each owner (a plan owner `ana` is looked up as `Ana Costa`).
- The history tier now carries each Jira issue's sprint id and parent, and each sprint's id, name and days. `record tracker sync` maps a plan sprint to a tracker sprint that no fetched issue sits in yet (a future sprint) through them, so its issues are no longer left out of the push.
- `status --velocity`, `record history` and the module forecast sum closed tracker sprints that run the same days (two boards) into one sprint.
- `record tracker sync --apply` renames an issue when `title` is pushed, and `--revert` restores the old title (tested against the fake tracker).
- `record split` names the split tasks that still carry a reopening.
- A decision made on an older id of an edited requirement no longer leaves a suspect link once the same target is accepted or rejected for the current id.
- Two Jira boards that run the same two weeks under different names (`Sprint 9` and `Sprint 77`) are one plan sprint. The sprint number now comes from the days the sprint runs when the tracker gave them (the history tier carries each sprint's start and end), by the plan's own sprint row with those days, else the lowest number among the names; without dates the name's number is used as before. This applies to `check --drift`, `record schedule tracker`, `record tracker sync`, the sprint rows and the plan sprint of a ticket.

### Changed
- `record split` redoes the dependencies of a split task part by part: the tracker's "blocks" links decide which part a consumer waits for, and with none every part is needed. A finished consumer gets no new edge to an unfinished part. A re-ingest no longer brings back the whole-task edge.
- The plan reader now finds files written as nested bullets under `- Create:`, as `- Create / Modify:` pairs, as `- Create (only if ...):`, under `**Files (note):**`, as labelled bullets with several paths, and Next.js routes such as `[id]`.
- `check --conformance`: the load window starts at `first_sprint`; the tracker epic of each plan is required only with `epics: {"require_tracker": true}`; `done_over_open` takes an `accepted` map with a reason for each pair.

## [4.1.0] - 2026-12-21

A plan can now be checked against the owner's rules in one command, split into one task per tracker issue, and renamed in the tracker.

### Added
- The tracker writer (`record tracker sync --apply`) refuses while the plan breaks a rule of its `conformance` section, so the tracker is never changed to match a plan that fails its own rules; `"block_apply": false` lifts it. `check --all` runs the conformance rules too, and the plan skill tells the agent to run the gate.
- `plangraph check --conformance`: runs every rule named in the config `conformance` section and exits 1 on any violation. The rules are `load` (each person-sprint between the minimum and the cap plus a window, the last sprint's minimum excepted), `handoff` (a dependency between two people puts the consumer in a later sprint), `epics`, `parent` (each linked issue sits under the tracker epic of its plan), `one_to_one` (a task has one issue and an issue one task), `max_points`, `titles` (a listed first verb, no forbidden pattern, a length cap), `files` (each task lists files or has a stated exemption), `requirements` (none uncovered, no unwaived fragment, no suspect link) and `done_over_open`. Each line says what the rule proves and what it cannot.
- `plangraph record split --from-tracker` builds the split list from the tracker (issues titled `<title> (part n of m)` under one parent, their points, and the step ranges their text names), so no hand-made file is needed.
- `plangraph record split --from FILE`: splits plan tasks, one plan task per tracker issue. It rewrites the plan documents (the first part keeps the id and body, later parts are `Task N.pK`), ingests them again, links each part to its tracker key, copies the schedule and adds a `split` edge from every consumer. A dry run unless `--write`.
- `title` in config `tracker.push` (off by default): the preview shows the plan title against the issue title, the writer renames existing issues and the revert log restores the old title.
- `check --drift` reports `DRIFT_PARENT` (an issue under another epic than its plan's) and, when `tracker.push` names `title`, `DRIFT_TITLE`; both enter the push list.
- The tracker parent of each issue is read from the history tier, so `parent` in `tracker.push` now also moves an issue that sits under the wrong epic.

## [4.0.0] - 2026-12-21

Data format 6: a task's status is no longer stored in the plan; it is read from the tracker when the index is built. The status commands are faster, and the plan graph and the history can be walked as one.

### Changed
- Data format 6. The plan used to keep a copy of each ticket's tracker status (`jira_status`, in `runs/fingerprints/`) and of its `owner` and `sprint` in the ticket nodes. The copy is gone: the status is derived when the index is built, from the newest tracker observation of the linked issue, the owner's reopening (`record reopen`), a `record verify` proof newer than the tracker's last change, and a done marker (`impl_status: done`) for a task the tracker does not close. `status`, `forecast`, the solver input and every other reader get the same words as before. Commands that only refreshed the copy (`record fingerprints --from-cache`, `record schedule tracker --status`) now store nothing and say so. `record drop` and `record review` read the derived status, so a Done ticket is still never dropped.
- `check --drift` reports DRIFT_DONE only for a task the owner reopened while the tracker says Done: the plan holds no status of its own that could disagree with the tracker.
- A graph of format 3, 4 or 5 is moved with `plangraph maintain migrate` (see UPGRADING.md). The 5 to 6 step removes the stored copies, so no command runs it unattended, `--dry-run` lists what it would change, and it refuses before writing when a ticket or a task's status would not survive. An older plangraph refuses a format 6 graph with one line.
- `status` and `check` no longer parse every node file and every history shard on each run: `maintain build` keeps that scan in `cache/store-problems.json`, keyed on the size, times and inode of every file under `nodes/` and `history/`, and the commands reuse it only while all of them are unchanged (a file touched in the last 2 seconds before the cache was written is never trusted; the small batch files under `events/`, `runs/` and `schedules/` are always read live). On a 220 MB graph `status` went from 1.85 s to 1.07 s and `check` from 2.66 s to 1.81 s with byte-identical output.
- `forecast` is about 35 percent faster (the per-sprint usage of the simulation is kept in plain arrays instead of maps); its output is unchanged, for every seed.

- `plangraph maintain migrate` with a git restore point no longer refuses because of an untracked file the migration does not change (a private `history/` folder kept out of git on purpose). It still refuses when a tracked file has uncommitted changes, or when an untracked file is one the migration would rewrite, and `--backup DIR` is unchanged.

### Added
- The 5 to 6 migration step (`status-contract`) and its checks: the same tickets, and the same derived status for every task, before and after.
- `trace ID --plan --files` adds files as nodes (a plan task lists them, a commit changed them). A file listed by several plan tasks is an `inferred` link, a file only one task lists is `declared`.
- `impact ID --plan [--side up|down|both] [--depth N]` answers "if this task slips, what slips with it": the tasks that need it and the tasks it needs over the plan's `needs` links, with points, owners, sprints and totals; a tracker key resolves to its plan task.
- `check --done` counts the tasks a person or an audit read (`record verify`) apart, as `verified by reading`, and `record reopen --unfound` never reopens one of them for a file search.
- `scripts/bench-commands.ts` (`npm run bench:commands -- --repo DIR`): the warm median, fastest and slowest time of `status`, `check`, `forecast` and a `trace --plan` in a repository, to repeat a speed claim or see a slowdown. A command that fails stops the run: an error is never timed.

## [3.10.0] - 2026-12-20

Closing a sprint no longer makes a plan infeasible because of Done work that waits on an open producer.

### Added
- Config `done_consumer_links: "ignore"` (default `strict`): a Done consumer that waits on an open producer no longer makes the solver INFEASIBLE once its slot is in a closed sprint. The links are left out of the model, `check` still warns with `DONE_OVER_OPEN`, and the meta counts them as `done_over_open_ignored`.

## [3.9.0] - 2026-12-20

A plan task with no tracker link can show its best title match on a path, labelled as a suggestion.

### Added
- `trace ID --plan --suggest` adds, for a plan task with no tracker link, its best title match among the history work items as an `inferred` edge with its score (`links.strip` and `links.min_score` apply; a tie gives none). Nothing is stored.

## [3.8.0] - 2026-12-20

One traversal across the plan and the history, with a confidence class on every edge and the weakest class on every path.

### Added
- `trace ID --plan [--owners] [--rel R]... [--type T]...` walks the plan links and the history edges as one graph. Each edge has its class and where it comes from; each node has the weakest class on the path that reached it. A tracker issue shared by several plan tasks makes its link `inferred`. Read-only, stores nothing, loaded only by this option.

## [3.7.0] - 2026-12-20

A verified task can say when it needs reading again, and closing the extra issues of a split task no longer counts its points twice.

### Added
- `record verify` keeps the commit the code was read at; `check --done` lists the verified tasks whose listed files changed in a later commit (read these again), so a re-audit reads only what changed.
- `record tracker sync --close-violators --zero-extra-points` sets the points of each open extra issue to 0 before closing it, so closing the extras of a split task does not count the same work as delivered twice; the old points stay in the revert log.

## [3.6.1] - 2026-12-20

Tasks whose code is built and merged can be marked so the tracker follows, and the split-issue report lists only what the tracker owner still has to close.

### Added
- `record verify KEY... --evidence TEXT [--undo]` marks tasks whose code was read and is built and merged as Done in the plan, with the evidence kept as a `code_verified` proof; the status refresh keeps them Done until a later change to the tracker issue, and `record tracker sync` moves the issue to Done. `check --links` no longer lists a task whose extra issues are all closed (delivered history) as a violator, and keeps the first open part.

- The `forecast` warning (plan asks more per sprint than was delivered) now names where the open work ends at the delivered pace alone, with its P85 sprint, next to the plan's last sprint.
- A `check --drift` DRIFT_DONE finding says `later part KEY still open` (text and a `why` field in `--json`) when the task has another tracker issue still open; it claims no reason otherwise.

### Changed
- The `explain` text prints the exit meanings in short form to stay within its token budget; `--json` keeps the full names.

## [3.6.0] - 2026-12-19

One task is one tracker issue, and plangraph now says so when the tracker disagrees: it lists the tasks several issues claim, the issues no task owns, the Done claims with no code behind them, and the plan's asks against the pace actually delivered. It can also write the plan's differences back to the tracker through a separate, gated writer, and it traces code to tickets and back.

### Added
- `ingest source github` reads pull requests of the repositories listed in `sources.github` (read-only; trust with `setup connect github --repo owner/name`), so a pull request that names a ticket key becomes a link.
- `forecast` is about eight times faster on a large graph (per-ticket facts are resolved once per simulation); its output is unchanged.
- `impact --file PATH` lists the tickets whose commits changed a path and the plan tasks that list it; `ticket` gains a `files:` line (distinct paths, most touched) from its commits. Query-time only: no new data, no index change.
- `trace` and `impact` accept a plan key or a bare tracker key and say `resolved X -> jira:KEY`; `impact --file` lines carry the plan task, owner, status and requirements; `trace` edge lines name both ends (edges that share one end looked like repeats).
- `check --paths` lists the files open tasks name against the repository: present, new (at most one new directory level), or two or more directory levels that exist nowhere, which is the mark of a guessed path in a drafted plan. `check --commits` also reports the share of branches whose name carries a ticket key.
- `check --done` gives each Done task a verdict from the files the plan lists, the files in the repository and the commits that name its tracker key: built, partial, not_found, or unchecked (no file list, and epics, are never judged). `record reopen --unfound [--cascade]` reopens the not_found ones with the reason kept as a proof record, and refuses while a Done task needs one of them unless `--cascade` reopens those too. `check` also names a Done task that needs an open producer (`DONE_OVER_OPEN`, information only), and a status refresh from the tracker keeps a task open when its reopening is newer than the tracker's last change.
- `record tracker sync` pushes the plan's differences to the tracker through a separate writer (`lib/jira/write.ts`; the read client stays read-only). `--preview` (the default) lists every create (epic first), update of the `tracker.push` fields (default sprint, assignee, points, parent epic), named or violator transition and flagged delete with before and after, sends nothing and prints a preview id; `--apply --preview-id ID` sends exactly that set, `--limit N` the first N, in batches of ten that stop on the first error, with backoff on 429 and 5xx, the labels `plangraph-created` and `plangraph-id-<hash>`, a read-only search by label before every create, a re-read before every update (skipped when the tracker changed after the preview), a dated log of keys and previous values under `cache/tracker-writes/` and `--revert LOG`. Writing is gated in code: the write token is its own variable (`PLANGRAPH_TRACKER_WRITE_TOKEN`), the site must be trusted, and an absent or empty config `tracker.authorize` (operations, projects, `max_changes`) refuses every write. Assignee ids come from `--map-users`, a read-only user search into a git-ignored map; an unmapped assignee is refused.
- Proof records: `record reopen` and `record fingerprints --from-flow` keep what was found as `x-plangraph.proof` extension nodes (the kind of proof, the time and the reason), and `ticket` lists them. They are extension nodes, so the format version does not change and an older release opens the graph.
- `check --hygiene`: plan hygiene codes `UNSIZED`, `CLOSED_SPRINT_OPEN` (with a suggested `record repair` line, no automatic move) and `CAPACITY_MISSING`; read-only, not part of `--all`; `status` prints the counts.
- `check --pace`: the delivered median against the heaviest planned sprint (ratio, sprints it rests on, warning above 20 percent). The throughput forecast and the progress line say `unreliable: prior only` with fewer than 3 finished sprints, state how many sprints they rest on, and print no finish sprint while the plan asks more than 1.5 times the delivered pace.
- `check --links` lists which tracker issues belong to which plan task by title: the tasks several issues claim (one task is one issue, so the tracker owner closes the rest), the issues no task owns, the lowest-score matches to review and the points that differ. `record link plan --from-links [--write]` links the suggestions with no map file. `links.strip` (a title pattern the tracker appends), `links.min_score` and `links.ignore` in config.json tune it; no pattern is built in. A rerun of `--track-map` now reports the other parts of an already linked task as extra, never as conflicts.
- `setup githooks --commit-msg` writes an optional `commit-msg` hook that warns (or, with `commit_key.mode` set to `block`, refuses) a commit message with no ticket key. `check --commits [RANGE]` reports the share of commits that name a key, per author, and the unkeyed subjects; it exits 1 only below `commit_key.min_share`.
- Migration engine for steps that need more than one file. A step may declare `prepare(dir)` (read-only; its context reaches `select` and `transform`), `verify(before, after, ctx)` (messages abort the migration, in a dry run too, with nothing written and no restore point made) and `dropsData`. Automatic migration never runs a chain that holds a `dropsData` step: it says to run `plangraph maintain migrate`, and `setup takeover` refuses instead of rebuilding. A step with `prepare` makes the `--backup DIR` copy hold every source file, not only the changed ones. `maintain migrate --restore DIR` puts a copy back, byte-identical, in one staged transaction; a migrated report prints the undo command. No registered step uses the hooks yet, so no graph changes.
- Cross-plan dependencies: a task line `**Extends:** sp:SLUG/N, ABC-12` writes needs edges to tasks of other plans or to tracker keys (resolved through a node, else the xref table, else a `UNRESOLVED` warning); a cross-plan cycle is refused with its path; `check` notes `EXTENDS_SUGGESTED` when two plans list the same file and nothing orders them.
- Windows smoke: `test/plan-dir.test.ts` now checks that `--dir` with a glob character (`a*b`) is refused at once (exit 4, fixed message) and joined the Windows smoke list, to find a reported stall on Windows; none was found by reading the code.
- Tender audit workflow. `spec rejudge --changed` lists the accepted decisions whose statement changed since they were made (read-only; an edited statement has a new id, so its old decision is stale), as the statement reads now. `spec label` serves a stratified sample (one module at a time, no verdict) of accepted statements still to label, and `spec label REQ --as covered|partial|not_covered|not_testable` records one label. `spec audit report` prints `NOT PUBLISHABLE: n labels of 30, lower bound x` until the publish rule passes.
- A report states the tracker snapshot it read: `docs report --jira FILE --as-of DATE` names the snapshot id (the first 12 hex digits of the file's SHA-256) and date in the report, and `ReportData.snapshot` carries them. The local (no tracker) provider is deferred.

### Fixed
- A list item (numbered or dashed) cut by a page marker with blank lines around it now joins its rest, as a paragraph already did.

## [3.5.0] - 2026-12-18

Spec coverage can say what is delivered, with two honest bounds, and stops showing a headline percentage that no audit backs.

### Added
- Delivered layer (offline, deterministic). `status --spec` and `spec delivered [--module M] [--state S]` give each statement a delivered state computed from the chain statement, accepted project requirement(s), tickets: `not_specified`, `specified`, `dropped`, `ticketed`, `in_progress`, `conflicted`, `claimed_done`, `code_evidenced`, `verified`. The newest tracker observation (history tier `work_item`, else the tracker cache) beats the plan's `jira_status`, which is a cache; a plan that says done while the tracker says not is `conflicted` and in neither bound, a tracker done the plan has not seen follows the tracker and is counted as `plan_lags`. A Won't Do, Duplicate or Cannot Reproduce resolution is `dropped`, never delivered, even with status Done. `code_evidenced` needs a done signal plus a merged pull request or a commit that names the ticket's tracker key in the history tier (a revert, merge-only or docs-only commit does not count); tracker Done without code is `claimed_done`, reported as `unverified` and never merged into delivered; `verified` needs the flow's own proof. A statement takes the weakest state of its tickets. Lower bound: `code_evidenced` and `verified`; upper bound: `claimed_done` too. The word lists are data (`lib/spec/delivered.json`, English and Spanish) and `spec.delivered` in `config.json` replaces them. No commit found means unverified, never not delivered; a graph with no commit or pull request rows says so.
- `spec audit sample | record | report`. `sample --n N --out FILE [--seed S] [--module M] [--state covered|partial|specified|any] [--format tsv|json]` writes a deterministic sample of accepted decisions for a second reader: statement, cited node texts, the judge's quotes, empty label columns and an opaque `frozen` token; never the first verdict. `record SHEET [--by NAME]` validates the whole sheet (fixed messages, nothing written on a bad one) and stores the labels in `spec/audit.jsonl` with the statement and node fingerprints, so a changed text makes a label stale. `report [--by NAME]` prints the precision of `covered` (labelled covered over labelled testable), its Wilson 95% interval, n, the matrix of decision against label, the stale count and whether the publish rule is met. `by` is any labeller, a person or a model.
- Publish rule, in code. `status --spec` prints `% covered` and `% delivered` only with at least `spec.audit.min_labels` (30) testable labels from a drawn sample and a Wilson lower bound of the precision of `covered` of at least `spec.audit.threshold` (0.85). Otherwise the headline is `% with evidence (unaudited)` and a line says what is missing (no audit, too few labels, or the lower bound with the numbers).

### Changed
- The first line of `status --spec` keeps the count columns and no longer carries a percentage; the percentage moved to the new `headline:` line. In the per-module table the percentage columns are named `covered-ev`, `done-ev` and `delivered-ev` while the headline is not published. `status --spec --json` gains `headline`, `delivered`, per-module `delivered` and `audit`. The verifier-pass text of the plan skill now points to the audit loop and the code-enforced rule.

### Measured
A scratch copy of a real project graph (683 statements, covered 243, 1,035 commit rows with 604 naming a work item, no pull request rows; no text of it is in the repository). The layer ran offline on the copy.
- States: not_specified 111, ticketed 555, in_progress 3, claimed_done 8, code_evidenced 6, conflicted 0, dropped 0, verified 0. Delivered lower bound 1 statement (0%), upper bound 5 (1%) of 683. 4 covered statements are unverified (done by the tracker, no code linked). Of the 363 tickets the statements reach, 287 took their status from the history tier, 0 from the cache, 0 from the plan, and 76 had neither a tracker observation nor a plan status (read as ticketed: the layer could not tell). 9 of the 363 were done in the tracker and not in the plan (plan lags); none was reopened. The plan as a whole is 52 done tasks behind the tracker, and only 9 of those are reached by a tender statement. 1 ticket has a revert-prefixed commit: a revert does not cancel earlier evidence in this version.
- Audit, with the labels of a second model reader (not a human) recorded as sheets not drawn by `sample`: 26 covered of 35 testable on the 40-row audit sample, 74.3%, Wilson 95% interval 57.9% to 85.8%; two verification passes on 88 rows each: 70 of 87 (80.5%, 70.9% to 87.4%) and 60 of 75 (80.0%, 69.6% to 87.5%). All below the 85% lower-bound rule: that copy publishes `% with evidence (unaudited)`. The decisions in the copy had already been downgraded after those audits, so the precision among decisions that still read covered is higher by construction; the figure to compare with a first pass is the one over every label.
- Not validated: the bounds formula (no study validates a percent-delivered formula), the share of done work with no explicit key in this project, and the code evidence against human labels.

## [3.4.0] - 2026-12-18

Spec coverage stops counting headings as requirements and finds the node a project wrote for a statement by the lines it cites.

### Added
- Fragments. `spec ingest` marks a list item with no verb and at most 4 words as a fragment (`form` `fragment`): a heading or a name that may not be a requirement. It stays a node with the same id and is COUNTED like any statement: a heading-like short item is a waive candidate, never an automatic exclusion. `status --spec`, `spec gaps` and `spec ingest --fragments` list fragments as `fragment (waive?)`; `spec waive REQ --why TEXT` leaves one out for good. `spec.fragments.exclude: true` leaves fragments out of every count and percentage, `statements.fragment_words` sets the limit per document (0: no detection) and the lexicon's `fragment_max_words` is the default.
- Statements record `end`, the last line they span, when it is later than `line`.
- Citations. A project requirement that cites the lines of a statement in its own text (`(E L1269-1270)`, `lines 12 to 15`, `línea 12`) is listed first by `spec propose` as band `cited`, marked `exact` (the statement holds the whole range) or `range` (the range meets several statements: each gets the candidate, nothing is guessed), with the signal `cites L1269-1270`. Cited rows are extra: the lexical 15 are unchanged. The words that mark a citation are data (lexicon keys `cite_markers`, `cite_joiners`, `cite_to`, and `spec.link.cite` in the config), and `spec.link.cite.labels` says which document a label such as `E` is about, so a citation counts only for its own document. `spec accept --from-proposals` never takes a cited row at `--min high`; `--min cited` takes only exact ones. A page is not a line: `p. 12` is not read.
- The plan skill's judging protocol (`skills/plan/references/spec-coverage.md`) gets the verifier pass: a second, independent pass sees only the statement and the cited node texts, downgrades to partial when a named sub-requirement is not stated, and proposes a waiver for what is not testable; a first-pass covered is provisional until verified; the agreement rate is reported with its Wilson interval; "% delivered" is not published while verified precision is below 85%, "% with evidence" is.

### Measured
Real tender of 683 statements judged by hand against 3,100 project requirements (604 statements judged; no text of it is in the repository).
- Fragment detector, against the headings and fragments the judges flagged (27 statements: 23 by a note, 5 that an independent rater called not testable, 1 in both; 40 with every `waive_candidate`), on the 604 judged. Sweep over the word limit, precision and recall of the 27: 3 words 0.25 and 0.22; 4 words 0.24 and 0.41; 5 words 0.19 and 0.41; 6 words 0.19 and 0.44; 8 words 0.14 and 0.48; 12 words 0.10 and 0.52. The default is 4, the F1 maximum; more words only add short feature names the judges treated as requirements. At 4: against the 40 broad flags precision 0.24 and recall 0.28; against the 5 not testable labels recall 0.80 (4 of 5) and precision 0.09. Of the 27, 10 are cut sentences that hold a verb (a no-verb rule cannot reach them) and 6 are longer list items. Three of four fragments flagged were real requirements: a heading-like short item is a waive candidate, never an automatic exclusion, which is why fragments are counted by default. The measurement is Spanish only; English takes the same default.
- `status --spec`: with fragments counted (the default) the numbers are those of 3.3.0, 683 requirements, covered 243 (36%), partial 329, pending 11, no task 100, plus a line saying 52 are fragments (waive candidates). With `spec.fragments.exclude` it is 631 counted, covered 214 (34%), partial 314, pending 11, no task 92: 29 of the 52 fragments were covered, 15 partial, 8 no task, which is why excluding them by default would have hidden real work.
- Citations, on the 524 judged covered or partial statements: 97 (18.5%) have an evidence node that cites their line (27 exact, 70 range); 26 of those were not in the 3.3.0 top 15 and are found by the cited band. 235 of the 683 statements (34%) have a cited candidate (66 with an exact one). Of 301 cited pairs, 212 (70%) are range; of 154 distinct citations, 59 (38%) meet more than one statement. Of the cited pairs on judged statements, 101 of 276 (37%) are evidence nodes, exact and range alike: a citation says where to look, not that the node covers the statement.

### Changed
- `--min` of `spec propose` and `spec accept --from-proposals` takes `cited` besides `low`, `medium`, `high`. A cited candidate counts as a proposal that waits in `status --spec`.
- Short list items with no verb (including those of a title list such as `Alcances`) are marked as fragments and listed as waive candidates; they stay counted.

## [3.3.0] - 2026-12-18

Spec coverage gets evidence: the judge sees full texts, records several targets with verbatim quotes, and a weak inference can no longer count as covered.

### Added
- `spec propose --json` carries `statements` (full statement text, module title) and, per candidate, its full `text`; a ticket candidate its `title`, a project requirement its `pool` and the complete list of tickets it reaches (`{key, title}`). `--full` prints the human output uncut, with the titles of the reaching tickets. The human list keeps 5 project requirements per statement (and says how many it left out); `--top K` sets the count.
- Project requirements are proposed 15 per statement (`spec.link.bridge_top_k`, default 15, 1 to 20) with a lower score floor (`spec.link.bridge_min_score`, default 0.08, never above `min_score`). Measured on a judged module of a real project (47 judged statements, 62 evidence nodes): the share of evidence nodes within the top 15 of their statement rose from 59 to 61, and the mean reciprocal rank of the first evidence node from 0.671 to 0.729.
- `spec accept REQ TARGET [TARGET...]`: several targets in one call, recorded together or not at all. `--quote TARGET=TEXT` (repeatable, one per target) is checked as an exact excerpt of the target's current text (after NFC and white-space collapse only); a mismatch exits 2, names the target, never echoes the quote and writes nothing. The quote, the target fingerprint (`tfp`) and `--confidence low|medium|high` (default medium) are stored in the decision row.
- Lexicon data: `stem_passes` (1 to 3) lets the stemmer strip several suffixes in a row; Spanish ships 3. Project requirements of one source document form a pool that the module prior can prefer, as the plan's epics already did for tickets.

### Changed
- `spec accept --confidence low` is refused for a full acceptance and for `--complete` (exit 2): record a weak inference as `--partial`, or reject it.
- One decision per statement and target: accepting again, or rejecting, replaces the earlier row instead of adding another. A file with duplicates from 3.2.0 reads as its latest row per pair; no migration.
- The spec-coverage reference of the plan skill is now a judging protocol: decompose into facets, a verbatim quote per facet, abstain without one, never judge from a ticket title, low confidence is never covered, audit a sample of accepted rows.

## [3.2.0] - 2026-12-18

Spec coverage: a requirements document is read per module and covered with tickets, deterministically.

### Added
- Spec coverage, deterministic and without a model: `spec init` (a draft profile for a requirements document), `spec ingest` (requirement nodes with module, stage, line, strength and fingerprint, plus `spec/modules.jsonl`), `spec propose` (TF-IDF candidates, print only), `spec accept`, `spec reject`, `spec waive`, `spec gaps`, `status --spec` and `check --spec`. Modal words, stop words and suffixes are data (`lib/spec/lexicon/`, English and Spanish, more through `spec.lexicons.extra`); a document is described by a `spec.documents` profile in `config.json`. Confirmed links are `satisfies` links with `why: spec-confirmed` and a text fingerprint; an edited statement makes its links suspect. The data format is unchanged (docs/FORMAT.md section 16). The ask, plan and setup skills know the commands. Statements before the first module form a `(general)` module; numbered lists with no modal verb are read under lead lines (`Alcances`, `Objetivo Específico`), at the start of a module, or as a module's only content; declared and heading module names merge by their content words; the proposer adds a module-to-epic prior, a character-four-gram bridge between languages and the tracker words of the history tier; a verbless item list under a normative lead line is folded into that statement as its `fields` (`spec ingest --attributes` lists them); a sentence cut by a page marker is joined; `spec propose` also ranks the project's own requirements (with the tickets they reach), `spec accept REQ PROJECT-REQUIREMENT` bridges a tender statement to them, coverage and done follow the chain (`specified` when no ticket satisfies the project requirement) and `status --spec` shows four layers per module; spec requirements are left out of the requirement counts, the traceability matrix and `ingest trace`.

## [3.1.5] - 2026-12-17

Status, forecast and check now say what the plan lags behind, an older plangraph refuses a newer graph in one clear line, and the burn-up no longer waits for snapshots.

### Fixed
- `status`, `status --modules` and `forecast` counted only the plan's own done and said nothing about the tracker: the effective status of a ticket is the plan's `jira_status` when it has one, so a ticket Jira closed while the plan still says `To Do` was open everywhere, and `status` printed `0 from tracker cache` even with 52 such tickets (the line also called the history tier a "cache"). The rule is unchanged; the views now name the lag: `the tracker says 52 more tasks (266 pts) are Done, still open in the plan: plangraph check --drift` (`status --json` has `done.lag`). The `done` line says where each number comes from: the plan snapshot, or the tracker's fetch cache or history tier.
- `OPEN_IN_CLOSED_SPRINT` named no next step. It now names `plangraph try KEY --find` (the sprints a task can move to), `plangraph record repair KEY --sprint N` (apply, `--dry-run` previews) and, for all of them, `first_sprint` plus `plangraph-solve-run`; `status` mentions the closed-sprint tasks once.
- `plangraph 3.0` read a graph written by 3.1 and printed `WRONG_SHARD` and `the index was built by a different plangraph`. Cause: 3.1.0 changed where history rows are sharded (`work_item_detail`, `commit_ref`, `edge`, new kinds) and stamped the index, without raising the data format, so 3.0 saw format 4 and read it. The data format is now 5 (step `4 -> 5`, no file changes; a format 4 graph is migrated in place by the first command, as format 3 is) and `min_reader` is 5, so 3.0 to 3.1.4 refuse a graph this version touched with their own `TOO_NEW` line. Those binaries cannot be changed: a graph that no 3.1.5 command has touched still gives them `WRONG_SHARD`.
- `format.json` carries `written_by` (the plangraph version that wrote it). This plangraph meeting a newer graph prints one line, `this plangraph (X) is older than the graph (written by Y): update the plugin`, from every command and from `maintain migrate`; `check` prints it as a warning when the graph is newer at the same data format.
- The burn-up said `needs 2 daily scope snapshots (have 0)` although the history tier holds the Jira work items with their created and resolved dates. `forecast` now derives scope and done points per day from them when fewer than 2 snapshots exist (`deriveScope`: deterministic, offline, today's points and last resolution, epics left out) and says so; real snapshots replace it once there are two. The measured scope growth the forecast resamples is still taken from snapshots only: a creation date is when an item entered the tracker, which for an imported backlog is not growth.
- `ingest source jira` now writes today's scope snapshot (`runs/scope/`) like `ingest fetch` does, so the burn-up fills from the first run; before, only `ingest fetch` did, and it needed the fetch cache file.
- The daily scope snapshot of `ingest fetch` was written once and then never again: the pre-write check refused the existing `runs/scope` directory as "not a regular file" and the error was swallowed, so the burn-up could not reach 2 snapshots. The check now accepts the directory (and still refuses a symlink or a file there).
- `status --velocity` said `tracker cache` for data that also comes from the history tier.

## [3.1.4] - 2026-12-17

A format 3 graph is migrated, not rebuilt, and one Jira ingest now feeds every reader of tracker data.

### Fixed
- `plangraph setup takeover` wiped a format 3 graph (`nodes`, `schedules`, `runs`, `history`, `meta.jsonl`) and rebuilt it from the plan documents, which discarded the plan people, the schedule versions, the story points, the plan-to-Jira links and the audit verdicts. Format 3 differs from format 4 only by the `history` marker, so a real 3 to 4 migration step now exists (`lib/migrate/steps.ts`, it rewrites no file) and `takeover` uses it. Only a graph below format 3 is still rebuilt.
- The first command that meets a format 3 graph migrates it in place (`lib/migrate/auto.ts`; one line on stderr; the restore point is a copy in the temporary directory, no commit in the repository). Before, every command refused it.
- The done count, `status --velocity`, `forecast`, `record schedule tracker`, `check --drift` and the impact views read tracker data from a legacy cache that no 3.x command fills, so a graph built with `ingest source jira` showed 0 done and too few finished sprints. They now also read the Jira work items of the history tier (`src/commands/history-obs.ts`, through `newestObs`): status, story points, assignee and sprint.
- A Jira assignee is mapped to a plan person with no question when it is unambiguous: the display is a person's id or name, or its first name belongs to exactly one plan person and one display. Anything else stays a question for `identity propose`, and what the owner confirmed always wins (`autoIdentities`, never stored).
- On Windows, several plangraph processes at once (a batch load, a hook refresh and a manual build) made an index build fail with `EPERM` at the final rename and leave `plangraph.sqlite.tmp-<pid>` files behind: each builder held the old index open (it copies unchanged tables from it) while another tried to replace it. A build now runs under `.txn/index-build.lock`, so builds never overlap; the swap of an explicit `maintain build` retries for about ten seconds instead of one (a build made while the store lock is held, after a write, keeps the one second budget and leaves the old index stale rather than make every other writer wait), and when it still fails the error says another process holds the index and that the old one is intact; a failed build closes its temp file before deleting it (an open file cannot be deleted on Windows); and the sweep of crashed builds also removes their `-journal` files.
- On Windows the store lock itself failed under parallel writers: a lock file the previous owner had just deleted stays delete-pending, and creating it then fails with `EPERM` (or `EACCES`, `EBUSY`), not `EEXIST`, so `acquireLock` threw instead of waiting and that writer's work was lost (a parallel `ingest requirements` lost a document's requirements). It is now retried like a held lock, and a permission error that never clears is still thrown as itself once the retries are spent.
- `check --drift`, `flow acts` and the identity view also read the history tier, so a plan ticket that Jira closed is reported as `DRIFT_DONE` and a Jira sprint that differs from the plan as `DRIFT_SPRINT` with no tracker cache.
- `ingest source jira` writes the derived sprint rows to `history.jsonl` after it succeeds (add-only: a row the owner wrote is kept), so the forecast has the finished sprints without a separate `record history --write`.

## [3.1.3] - 2026-12-17

3.1.2 was tagged but never published: its Windows run found two of the new tests assume POSIX. This release is 3.1.2 plus that fix.

### Fixed
- The unreadable-file catalog test is skipped on Windows, where a file cannot be made unreadable with chmod.
- The migrate report tests pass the preload to `node --import` as a file URL, which Windows requires.

## [3.1.2] - 2026-12-17 (not published)

3.1.1 was tagged but never published: its coverage job failed the per-file branch floor on eight files added in 3.1.0. This release is 3.1.1 plus tests for those branches.

### Fixed
- Tests now cover the error and empty-input paths of the build settings, the catalog, Confluence and SharePoint sources, the zip reader, document rows and the migrate command, so every file clears the per-file coverage floor.

## [3.1.1] - 2026-12-17 (not published)

3.1.0 was tagged but never published: the Windows run of its release found a test that cannot run there. This release is 3.1.0 plus that fix.

### Fixed
- `test/mcp-consent-stdio.test.ts` starts the MCP server with a minimal environment and a temporary `HOME`, which the Windows run does not honour; it is listed as POSIX-only, and the approval tools are documented as not yet run on Windows.

## [3.1.0] - 2026-12-16 (not published)

Enterprise work: contracts and service links, documents outside repositories, approval that works in every permission mode, data durability, a fast commit gate.

### Added
- `find` returns the text around a text match (`excerpts` in `--json`, one indented line per part in text); `ticket -v` prints each comment up to 2000 characters.
- `commit_ref` rows carry `paths`, the files the commit changed (a rename gives the new name, at most 200 per commit), read from the same git output that gave `files_changed`. `find PATH` lists the commits that touched a path.
- `sources.docs.files`: extra text files outside any clone are read as the unit `local/files`.
- `sources.openapi` also reads AsyncAPI (JSON), protobuf `.proto` and GraphQL SDL; `api_operation.method` adds RPC, SEND, RECEIVE, QUERY, MUTATION and SUBSCRIPTION.
- `sources.catalog`: Backstage `catalog-info.yaml` (its own strict YAML subset reader), CODEOWNERS (last match wins), CycloneDX SBOMs and JSON Lines edge files, all as declared edges. `HistorySink.existingIds` takes an optional `lane` so a source sweeps only its own rows. docs/sources/CATALOG.md.
- `sources.symbols`: reads SCIP index files (`index.scip`) the owner or CI produced; new `symbol` kind and `implements` edges between symbols of one index; classified by descriptor suffix, so it works for any language; `find`, `trace` and `impact` cover symbols. plangraph never runs an indexer. docs/sources/SYMBOLS.md.
- `sources.confluence`: reads Confluence Cloud pages of the configured spaces as `doc` rows and `documents` edges through the trusted Jira site connection (read-only, allowlisted routes); delta by modification watermark with a periodic key pass for deleted and moved pages. Shared document seam `lib/sources/docrow.ts`. docs/sources/CONFLUENCE.md.
- `sources.sharepoint`: SharePoint and OneDrive documents through Microsoft Graph delta, read-only, text from `.md`, `.txt`, `.csv` and `.docx`; trust target `sharepoint:<tenant>` (`setup connect sharepoint --tenant GUID`); the Azure client can download Graph file content, retries 503 for it and reports 410 as `gone`. docs/sources/SHAREPOINT.md.
- MCP approval tools (`trust_site`, `connect_site`, `approve_alias`, `init_workspace`, `apply_hardening`) that Claude Code prompts for on every call in every permission mode, including `bypassPermissions`; they work inside the Bash sandbox. `plangraph setup harden --managed` prints a managed-settings.json for administrators and writes nothing.
- `plangraph maintain migrate` (dry run, backup, staged apply, index rebuild); the step registry holds no step yet, because the current format is the latest.
- The index is stamped with `application_id` and `user_version`; a different stamp says to run `maintain build`.
- Releases ship a CycloneDX SBOM, attested next to the tarball (`scripts/sbom.ts`).
- The history tier scales to a million rows: ingest lookups read per shard from the index or one streamed shard at a time, never a whole kind, and marking rows gone rewrites only the shards that hold them. At 1M rows one git unit takes 0.4 s and 284 MB instead of 50 s and 776 MB. `scripts/history-scale.ts` measures it (docs/HISTORY.md, limits at scale).
- `sources.jira.jql`: a condition added to every issue search as `project = "KEY" AND (jql)`, for a project several customers or teams share; a stored ticket that leaves the filter is marked gone.

### Changed
- Scope snapshots moved from `cache/scope.jsonl` to the committed `runs/scope/`; an old file is moved on the next fetch.
- A gated command that cannot spend its token (the sandbox blocks the write) or has none inside Claude Code names the MCP approval tool and the terminal command.
- The commit gate is biome and typecheck only (seconds); the related tests run at push and in CI. The pre-push selection caps a central file at 80 test files (`--all` lifts it).

### Fixed
- `setup init --workspace` no longer needs a consent token: it runs a local `git init` and sends no credential, and the token write failed inside the Claude Code sandbox.

## [3.0.1] - 2026-12-16

Found by the first run on a real company (171 repositories, Azure DevOps, four Azure subscriptions, six Entra directories).

### Fixed

- A workspace root that is not a git repository can now approve a Jira alias: the approval is keyed by the graph repository inside `.plangraph` (`setup connect jira` was refused with "works only inside a git repository").
- History shards stay under the 8 MiB limit on large estates: commits are sharded by repository, month and one of 8 hash buckets; edges by type and two hex characters of the id hash; ticket detail by 50 tickets. A graph written by 3.0.0 has the old layout: rebuild it with `plangraph setup reset` and ingest again.
- Azure: three or more resources with one name and type (plans or alert rules across resource groups, sub-resources named `default`) no longer share a row id: the resource group tells them apart, then a short hash of the ARM id. The whole subscription load was refused before.

## [3.0.0] - 2026-12-15

Major release. Data format 4 only (no 2.x compatibility): rebuild an older graph with `plangraph setup takeover`. Adds the workspace graph, the history tier, six read-only sources and the `find`, `trace`, `impact` commands. The plugin hook and the binary ship together, so the new consent kinds are approved automatically.

### Added

- Trust, consent and network layer for the Azure sources (3.0, P5a): `lib/fetch/az.ts` is a GET-only client for `dev.azure.com`, `management.azure.com` and `graph.microsoft.com` (https, exact hosts, no redirects, 429 handling, 64 MiB cap, a refusal of secret-bearing paths and of Graph application requests without a safe `$select`) that takes its access token from the user's own `az account get-access-token` (in memory only, redacted, never written), is bound to one trusted target by a proof, and pages Azure DevOps, ARM and Graph lists without letting an answer choose the host. New trust targets `ado:ORG`, `azure:SUBSCRIPTION`, `entra:TENANT`; `setup connect ado --org ORG`, `azure --subscription GUID` and `entra --tenant GUID` (one consent, no credential option); `az` joins the allowlisted child environments; three hosts added to `plugin.json` `network.hosts`; `docs/AZURE.md`. The readers that use the client come later.
- History tier (3.0, core): data format 4. `history/<kind>/<shard>.jsonl` holds 25 kinds of rows (tickets with full text, repositories, commits, pull requests, pipelines, cloud resources, identity directories, documents, decisions, edges with evidence and confidence) as sorted JSON Lines with an envelope (`v`, `kind`, `id`, `src`, `seen`, `first_seen`, `h`, `gone`, `x`). `docs/HISTORY.md` is the schema; `lib/history/` has the kind registry, the validators, the canonical hash and the shard writer (`writeHistoryRows`, `readHistory`, `listHistoryFiles`). `plangraph check` validates shards (`BAD_LINE`, `WRONG_KIND`, `BAD_SCHEMA`, `UNSORTED_SHARD`, `BAD_HASH`, `DUPLICATE_ID`, `WRONG_SHARD`, `OVERSIZE`, `SYMLINK`, `NOT_CANONICAL`), `maintain fmt` rewrites them canonically, `setup reset` removes them. No command writes history yet (the source adapters come later in 3.0).
- Index: one advisory table `h_<kind>` per kind with the registry's index columns, streamed from the shards one line at a time, reloaded one shard at a time and patched in place when only history changed. 156,381 rows (8,000 tickets with 10 KB details, 130,000 commits, 10,000 edges) build in about 3 s, a one-shard change in about 0.1 s, with a peak of about 210 MB (measured on Windows, `test/history-scale-timing.test.ts`).
- Workspace graph (3.0, first part): the workspace root is the first directory above the working directory with `.plangraph/format.json` or a `.plangraphrc` (a working directory inside `.plangraph` resolves to its parent), else the nearest `.git`, then the working directory; `bin/plangraph-solve` and the hook fast path follow the same rule.
- `plangraph setup init --workspace`: the graph directory becomes its own private git repository (behind the approval dialog, like `setup harden --apply`), `/.plangraph/` goes into the parent's local `.git/info/exclude`, and every command that writes ends with one local commit `plangraph: <command> (<a> added, <c> changed, <g> gone)` (`workspace.autocommit: false` turns it off; never pushed; never in another repository).
- `plangraph ingest absorb PATH`: merge the nodes of a child graph by id with `absorbed_from`; a different version of an id stays and becomes an open item of class `conflict` naming both content hashes; the child is only read, and running it twice changes nothing.
- `plangraph ingest source SRC [--unit ID] [--full] [--dry-run] [--root PATH]...`: the one command that reads the six sources (`jira`, `git`, `docs`, `ado`, `azure`, `entra`, or `all`) into the history tier, read-only. Settings are the new `sources` and `identity` keys of `config.json` (docs/sources/CONFIG.md). A service is read only for a target `setup connect` trusted; git and docs read the clones under the workspace root or `--root`. Per source one `source_run` row (counts, errors, reconciliation against what the source reports), the open items merged into one register (an item a source stops reporting is closed as resolved), the identity pass (people, `identity.store_identifiers` default false, person ids renamed across the rows when two identities merge), `docs/plangraph/coverage.md` and a rebuilt index. Watermarks and identity observations are kept in the git-ignored cache; a second run reads only what is new and changes no data row; `--full` ignores the watermarks; `--dry-run` lists the units. Exit 1 for a failed unit or a count that does not reconcile, 3 for a source that cannot be used, 4 for a target that is not trusted (docs/sources/INGEST.md).
- Azure CLI on Windows: `az` is started as `cmd.exe /d /s /c` over the absolute path of `az.cmd`, only when every argument and the path are plain characters (`lib/fetch/az-exec.ts`); Graph `$count` is asked with `ConsistencyLevel: eventual` (the one header `AzGetOptions` adds, Graph only).
- The history sink keeps one repo row for a repository both the Azure DevOps and the git lane describe: the Azure DevOps lane owns the fields both state, in either order, so a rerun of either changes nothing.
- `plangraph record archive TYPE ID --reason TEXT [--undo] [--dry-run]`: archive an extension node (reserved field `valid_to` and `archived_reason`, the node and its links stay) or restore it.
- `plangraph record delete TYPE ID [--dry-run]`: delete an extension node and the links it holds; refused while another row links to it.
- `plangraph setup reset [--yes] [--config]`: wipe the graph (nodes, events, runs, schedules, meta, cache, index) after confirmation; keeps `format.json` and `config.json` unless `--config`.

### Changed

- Data format 4 is the only format 3.0 reads or writes: a graph of format 1 to 3 is refused with "rebuild it with plangraph setup takeover" (`TOO_OLD`). There is no migration command and no compatibility shim; 3.0 is a clean break (`docs/STABILITY.md`). `format.json` of a new graph holds the marker `"history":1`.
- Index builds write the schema in one transaction (the 25 history tables and their indexes are about 100 statements; each was a synced commit, 1.4 s on Windows) and use 64 KiB pages when more than 4 MiB of history is loaded.

### Removed

- The 2.x migration (3.0 has no compatibility with 2.x, decision 11): `maintain fmt` no longer moves audit stamps out of nodes or raises `format.json` (its `--json` has no `migrated` or `formatRaised`), `scripts/upgrade-check.ts`, `npm run upgrade:check` and the CI upgrade gate are gone, and `check` no longer groups old-stamp nodes into one line.

### Fixed

- `setup takeover` rebuilds a graph of an older data format from its sources (it was refused before it could run); `setup doctor` names that remedy instead of `maintain fmt`.
- Documentation that stopped being true with the Azure client: SECURITY.md, README, docs/LAUNCH.md, docs/CONTRACT.md, CONTRIBUTING.md, docs/GETTING-STARTED.md, docs/JIRA.md and docs/MCP.md said there was one HTTP client or no other network path; they now name `lib/fetch/az.ts`. SECURITY.md said the consent token lives 120 seconds; the code (`TOKEN_TTL_MS`) says 30, and the text now does too.
- `setup takeover`: a file in `docs/superpowers/plans/` that has no task headings (an overview or an approval document) no longer fails the whole plans step and blocks the rules step. It is named in the run's skipped list and kept as a document; the other plans are read as before. Any other failure of a plan file still fails the step.

## [2.16.1] - 2026-12-15

2.16.0 was tagged but its release workflow did not publish: the full Windows suite that gates a release failed on one run, and the release job needs it, so nothing was published for 2.16.0 (the gate worked as designed), and the repository does not allow a tag to be moved. 2.16.1 carries the fix and everything 2.16.0 listed.

### Fixed

- On Windows, eight commands writing at once could fail with `EPERM` from `readlink` on the lock file: a lock another process holds open refuses `readlink` with a sharing violation, which was read as an error and not as a live lock. The check that refuses a link at the lock path now treats `EPERM`, `EBUSY` and `EACCES` as no link (`lockPathIsLink` in `lib/store.ts`); the create that follows reports a held lock as before.

## [2.16.0] - 2026-12-15

### Added

- Windows is a supported platform. CI runs the platform-specific test files on `windows-latest` (Node 26, one job) on every push and pull request, and the full portable suite there (ten shards, `windows.yml`) for every release (`release.yml` needs it), weekly and on demand. `bin\plangraph.cmd` and `bin\plangraph-solve-run.cmd` start the CLI and the solver without a POSIX shell. The Jira credential is also read from the Windows Credential Manager (`PasswordVault`, through `powershell.exe`). An organisation allowlist of fetch sites is read on Windows from `%ProgramFiles%\ClaudeCode` only.
- `lib/platform-fs.ts` holds the file rules that differ by platform: `renameReplaceSync` (a rename over a file that antivirus or an indexer holds open is retried), `sameFile` (the file identity: dev, inode and change time on POSIX, the NTFS file index on Windows) and `openNoFollow` (an `lstat` refusal and an identity check where there is no `O_NOFOLLOW`). `lib/relpath.ts` gives paths in messages with `/` on every platform.

### Changed

- CI: the full macOS suite (3 shards) runs weekly and on demand, and one `macos-smoke` job runs on every push; the compatibility matrix runs Node 26.0.0 only; the mutation job skips pull requests that only change documents; the release workflow waits (up to 25 minutes) for the CI run of the tagged commit before it starts its own.

### Fixed

- On Windows the index recorded the 64-bit file index of every source file in a column SQLite cannot hand back past 2^53, so no incremental build could read the previous index and every build was a full one. It keeps the low 52 bits.
- On Windows a command closes its read handle on the index before the index is rebuilt over it (a rename over an open file fails there), and a file where a directory belongs (`EEXIST` from `mkdir`) is a data error like `ENOTDIR` on POSIX.
- On Windows the census confined paths with a `/` prefix against paths the file system spells with `\`, so every file was reported as escaping the repository; graph and portfolio directories accept absolute `C:\` paths; git's `C:/x` repository root is turned into a native path.
- The trust file, the Jira registry, the lock, the census, the hardening files and the auto-refresh read no longer follow a link on Windows.
- The Python solver compares the file identity like the TypeScript side on Windows.

## [2.15.1] - 2026-12-14

### Changed

- `plangraph setup connect github --repo OWNER/NAME` now also lists the repository under `fetch.github` in the same all-or-nothing step, so the fetch reads what was trusted with no hand edit of config.json. When `ingest fetch` finds nothing to fetch and the checkout's `origin` is a github.com repository, it prints the exact connect line for it.

- docs/BENCHMARK.md and the README report a live benchmark pass on a real 1,518-ticket plan: the injected prompt-hook facts gave the same accuracy (n=22) with about 55 percent fewer input tokens and 33 to 39 percent lower cost than the baseline. One plan, one repeat, the session card not included.

## [2.15.0] - 2026-12-14

### Changed

- The pre-commit hook runs biome, the typecheck and the related tests one after the other, with 8 test files at a time (it ran one file at a time before, on a 12-core machine: 20 to 35 minutes per commit). A new `pre-push` hook runs the tests related to what is pushed. Both always add the cheap tests of repository-wide rules (document wording, private names, package and CI files), which no import reaches and which failed after a push when a change touched only text.
- The release workflow reuses the green CI run of the tagged commit and runs CI itself only when there is none (a `gate` job reads the workflow runs; `verify` runs when it finds none). It saves about 20 minutes per release.
- The macOS tests run in 3 shards and each portable Node job in 2, balanced by the recorded duration of each test file (`scripts/test-timings.json`, `node scripts/ci-tests.ts GROUP --shard I/N`) instead of by file count. One macOS shard took 14.5 minutes and the other 6.5.

## [2.14.1] - 2026-12-14

2.14.0 was tagged but its release workflow failed, so nothing was published for it, and the repository does not allow a tag to be moved. The cause was the upgrade gate: once 2.14.0 was tagged, the gate tested it as "the newest release", and its new check wanted that release to refuse the data it had just written. This release is 2.14.0 with the gate fixed.

### Fixed

- `record open-item` rebuilds and writes `OPEN-ITEMS.md` under a lock of its own. Two commands running at once could write an older rebuild over a newer one, or have the second write refused with "the destination changed while it was being written" (seen on the Linux runner in the eight-parallel-registers test).
- `npm run upgrade:check` asks a release to refuse the migrated data only when that release writes an older data format than the checkout. A release that writes the same format reads it, as it should.

## [2.14.0] - 2026-12-14

### Changed

- The data format is 3 (it was 2). `plangraph maintain fmt` moves the audit stamps out of the nodes and then raises `format.json` to `format_version 3`, `min_reader 3`; new graphs are created at 3. The tool still reads format 2. Why: an older plangraph that opened the migrated data did not fail, it read it wrongly. On a real graph of 1,518 tickets, 2.10.4 reported 26 strict-rule violations where the data had one before the migration, because it looks for `jira_status` in the nodes and did not find it. A tool that only knows format 2 now refuses the directory with "upgrade the plangraph tool".
- `setup doctor` says when the data format is below the one this tool writes and names the command that raises it.
- `maintain fmt` prints a line when it raised the format, and `--json` carries `formatRaised`.
- The upgrade gate (`npm run upgrade:check`) also checks the other direction: after the upgrade, the release that wrote the data must refuse it with the "newer than this tool supports" message.

## [2.13.1] - 2026-12-13

2.13.0 was tagged but its release workflow failed on a coverage floor, so nothing was published for it, and the repository does not allow a tag to be deleted or moved. This release carries the same change plus the fixes below.

### Changed

- The session card and the intent facts are injected under `auto` (`INJECT_VALIDATED` is `{ card: true, intent: true }`). Before, they were built but never shown. The card is injected once per session for every graph; the intent facts only on a graph above the size rule (150 tickets, and 5 modules or one finished sprint). The plugin options `card` and `prompt_hook` set to `off`, `PLANGRAPH_AUTO=off`, `CI`, `activation: off` and the user file `~/.config/plangraph/auto` still turn them off. The paid benchmark was not run, so the benefit is not measured (docs/AUTOMATION.md).

### Fixed

- `check --stale`, `record fingerprints` and the other commands that compare with `HEAD` say "this repository has no commit yet, so there is nothing to compare with" (hint: commit once, or pass `--ref REF`) in a repository without a commit, instead of git's own `Needed a single revision`.
- `plangraph scenario --drop-epic` with an epic that has no ticket left an empty run directory under `cache/scenario/`; a refused request now leaves none.

## [2.12.2] - 2026-12-13

### Added

- `npm run upgrade:check` (`scripts/upgrade-check.ts`, a CI job): builds a project with each released tag (v2.9.2, v2.10.4, v2.12.0 and the newest) and opens it with this checkout; `maintain fmt`, `maintain build`, `check` and `status` must succeed afterwards. It reproduces the 2.12.0 break when pointed at that release.
- `npm run ci:local`: the CI conditions (`CI=true`, coverage floors, serial slow group, upgrade gate) in one command.
- `scripts/acceptance.ts PROJECT_DIR`: runs the release's commands on a copy of a real project and times them. `UPGRADING.md` states the support policy.
- `plangraph setup takeover` lists schedule owners without a person node as a gap.
- `plangraph record link person --from-owners` adds a person row for every owner of the current schedule that no person row names yet (the id is the owner string, or its lowercase hyphenated form; capacity is the configured cap), and the `OWNER_UNKNOWN` finding now points to it. Before, each missing owner needed its own `record link person REF PERSON --name NAME` call.

### Changed

- `plangraph check` prints one line for all nodes that still hold old audit stamps (`-v` names each node) instead of one `BAD_SCHEMA` line per node; on a 1,500-ticket graph that was more than 1,500 lines.

## [2.12.1] - 2026-12-13

### Fixed

- Upgrading a graph written by 2.10.x or earlier: those releases kept the audit stamps (`audited_at`, `fp_*`, `jira_updated`, `jira_status`, `rules`, the fingerprint of each plan entry) inside every ticket and epic node, and 2.12.0 rejected such nodes with `BAD_SCHEMA` and no way to fix them short of editing every file by hand. `plangraph maintain fmt` now moves the stamps into `runs/fingerprints/` and rewrites the nodes without them; a fingerprint row that already exists is never overridden, and a second run changes nothing. `check` names `maintain fmt` as the remedy. Found by running 2.12.0 on a real 1,518-ticket graph (1,573 nodes migrated).
- Housekeeping: dev tools bumped (biome 2.6.10, knip 6.54.0, lefthook 2.3.2, setup-node 7.2.0, setup-uv 10.4.2), 36 exports that nothing imported are no longer exported, tests no longer depend on a developer's `CI` variable, slow-runner timing bounds and a fixture race fixed.

## [2.12.0] - 2026-12-10

### Added

- Product modules: `plangraph ingest modules` derives modules from manifests, CODEOWNERS, directories and optional co-change into `modules.jsonl` (owner edits are kept) and links every ticket to a module with a confidence.
- Progress: `status --modules` prints percent done per module by points and by count with the unsized share; `status --module ID` prints one module's brief; `status --portfolio [ALIAS...]` prints one line per project. Tracker done counts come from the tracker cache, so a graph built from plan files and a tracker reports the same number as the tracker.
- Forecast: `forecast --by module` gives P50, P85 and P95 per module and takes the project finish from the slowest module; measured scope growth is part of the forecast.
- Scope: `cache/scope.jsonl` records open, done and total points at every fetch; `scope-changes.md` shows what changed.
- Live documents: `modules.md`, `progress.md` and `scope-changes.md`; `docs build --auto` rebuilds existing documents without touching a hand edit and `ingest fetch` runs it; `docs check --ci` prints one line per region. Documents compare fingerprints before rendering, so an unchanged graph costs seconds.
- Drift against code: `check --drift --code` compares the tracker's done tickets with merged code.
- Zero setup: a local git-excluded graph is created at first open, refreshed by fingerprint, with kill switches (`PLANGRAPH_AUTO=off`, `.plangraph-off`, `~/.config/plangraph/auto`, the options `activation`, `auto_refresh`, `card`, `prompt_hook`, and `CI`); injection into prompts stays off until it is validated (`docs/AUTOMATION.md`).
- Skills name `ingest modules`, the module questions, live documents and the knowledge-layer path (`ingest saved --sys generic --source LABEL`).

### Changed

- `status` prints a `done N/M tasks (A from plan snapshot, B from tracker cache)` line.
- The two coverage figures are labelled: `status --modules` counts a ticket mapped at any confidence; `ingest modules` and `modules.md` count medium confidence or better.

## [2.11.0] - 2026-12-10

First release.

plangraph is a Claude Code plugin that keeps a project's plan as a small graph in git: requirements, decisions, tasks and tickets, people, repositories and history, one small text file per node. Node 26.0 is the floor (`engines.node` is `>=26.0`).

### Added

- Surface: fifteen commands (`census`, `graph`, `status`, `ticket`, `check`, `forecast`, `scenario`, `try`, `flow`, `ingest`, `record`, `docs`, `setup`, `maintain`, `explain`), five skills (`setup`, `plan`, `ask`, `work`, `report`) and seven read-only MCP tools (`PLANGRAPH_MCP=on` or the plugin option `mcp`). `plangraph explain` prints the current list.
- Plan data: one text file per node in the graph directory, a derived and git-ignored SQLite index (`plangraph maintain build`) with a content digest, a source fingerprint and exact schema checks, and the seven graph files (people, sprints, epics, repos, capacity, links, xrefs). An index built by a different plangraph is refused with `the index was built by a different plangraph`; one `plangraph maintain build` rebuilds it.
- Planning: `plangraph-solve-run` places tickets in sprints with OR-Tools (stable re-solve that moves as few tickets as possible, `--fresh` for a full re-plan), `check --independent` verifies a schedule without the solver, and `try` (what-if), `scenario` (capacity scenarios, `--scale`, `--without PERSON`, `--drop-epic KEY`, named capacity sets), `forecast` (`--velocity LO,HI`, `LOW-CONFIDENCE` range from one to four finished sprints) and `status --versions|--changes|--today|--sprint N --review` answer scope and schedule questions.
- Records: `record rename|node|drop|capacity|sprint|size|audit|schedule tracker|link|verdict|fingerprints|repair|history|learning|open-item`; `maintain schedule FILE PREV --meta --reason`; `ingest plan --was OLDPATH|--renumber MAP.json`; `maintain units` and `record audit DIR` for ticket audits.
- Checks: `check` reports `OPEN_IN_CLOSED_SPRINT`, `OWNER_UNKNOWN`, `NEEDS_DROPPED`, stale verdicts (`--stale`, `--stale --impact`), drift against a tracker (`--drift`) and, as information, a cap below what a person already delivered in a sprint (`CAP_BELOW_DELIVERED`). `config.handoff_delay` (0 to 3, default 1) sets how many sprints a producer of another owner must be ahead.
- Spec traceability and documents: `ingest` (requirements, trace, docs, registers, errata, rules and history), `flow status`, and `docs build|check` generate the roadmap, status, requirement trace, architecture, onboarding, decision index, release notes and the change-impact report; `docs report --audience client` writes a one-page report without ticket keys. Generated documents are identical on every run.
- Takeover: `setup takeover` classifies the files of an existing repository, reads history, documents, plans and a tracker, and ends with a gap report. `setup init --agents [FILE]` writes the plan-question steer between plangraph markers in `AGENTS.md`.
- Trackers: Jira (scoped API token or Data Center, trusted-site list, approved alias) and GitHub through the user's own `gh`, read through fetchers that never write to the tracker; observations are advisory and never write tickets, edges or schedule.
- Hooks and MCP: the SessionStart card (`maintain card --fast`: index only, at most 4 s, no fetch) with a `work:` line, an optional prompt hook that resolves a tracker key to its plan ticket, and a PreToolUse consent hook registered with `onFailure: block`. The MCP server finds the project plan from `PLANGRAPH_PROJECT_DIR`, every tool has the bare `{"type":"object"}` output schema and every reply carries `{ key, exit }` as `structuredContent`.
- Security: gated writes behind consent tokens, `plangraph setup harden` (optional Claude Code sandbox settings block, `--apply` merges it behind the approval dialog), allowlisted environments for every child process, no telemetry, and the limits stated in `SECURITY.md`. `bin/plangraph-solve-run` works inside Claude Code's sandbox (private uv cache under `TMPDIR`).
- Quality gates: typecheck, lint, per-file coverage floors, mutation checks, a documentation-example test and the release workflow in `.github/workflows/release.yml`.
