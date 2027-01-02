# Upgrading plangraph

This plangraph reads and writes data format 6 only (3.1.5 to 3.10 wrote 5, 3.0 to 3.1.4 wrote 4; a format 3, 4 or 5 graph is migrated by `plangraph maintain migrate`, nothing is rebuilt) (docs/FORMAT.md section 6; the migration command for later formats is below). A graph written by an older format is refused with `TOO_OLD`, and `plangraph setup doctor` names the same remedy: rebuild it from its sources with `plangraph setup takeover`. The takeover wipes the plan content of the old graph (config.json is kept), writes format 6 and runs the whole pipeline again.

A graph written by a newer format than the tool supports is refused with `TOO_NEW` and one line, `this plangraph (X) is older than the graph (written by Y): update the plugin`. 3.1.5 raised the format to 5 because 3.1.0 had changed the history shard layout without raising it: plangraph 3.0 to 3.1.4 refuse a graph that 3.1.5 has migrated, instead of printing `WRONG_SHARD` for it. A graph that no 3.1.5 command has touched still reads wrongly in 3.0 (that binary cannot be changed); run any command with 3.1.5 first.

## 4.8.2

The data format stays 6; nothing is migrated.

Run once after updating:

1. With Azure DevOps repositories whose organization, project or repository name has capitals: `plangraph ingest source ado`. The lower-case rows are written and the rows with capitals are marked gone. Then `plangraph ingest source jira --full` if Jira issues link pull requests. A disabled repository is not read, so its pull requests keep their old ids.
2. `plangraph ingest source docs` once. It reads every clone again, so a `docs` setting changed before the update is applied.
3. With Azure DevOps projects or repositories that have spaces in their names and `ingest source azure`: run `plangraph ingest source azure`. It writes the `deployed_as` edges under the id git and ado use and marks the dashed ones gone.

For `jira`, `confluence`, `ado`, `github` and `sharepoint`, a setting changed *before* this update is not noticed: run `plangraph ingest source SRC --full` once if you did.

## 4.8.0

The data format stays 6; nothing is migrated.

Run once after updating:

1. `plangraph maintain build`. The history index gained a table for settings; a command that reads an old index says so (`ingest` rebuilds it too).
2. If `plangraph check` fails with `SECRET_IN_HISTORY` (a graph loaded before 4.8.0 can hold passwords): `plangraph maintain scrub` to see them, `plangraph maintain scrub --write` to remove them, then rotate the real ones. Copies made earlier keep the value ([docs/HISTORY.md](docs/HISTORY.md#secrets)).
3. To regroup people with the new merge rules: `plangraph ingest source all`, then `plangraph ingest source all --full` ([docs/INSIGHT.md](docs/INSIGHT.md)).

Behaviour that changed:

- A password or key is replaced by `[secret removed: <rule>]` before it is stored, and before a document's text is hashed or cut. Before, documents with one were reported and stored unchanged.
- `ingest source openapi` with `scan_clients` also reads `.html` and `.htm` and files up to 2 MiB, ignores letter case, needs two fixed segments in a path, and skips tests, `docs/` and hidden folders. Links that only a skipped file or a one-segment path gave are marked gone on the next run.
- `ingest source github` reads deployments by default: the token needs Deployments and Actions as read. `sources.github.deployments: false` turns it off. Pull requests beyond the first 100 are now read.
- `check` warns `PERSON_SHARE` when one person holds more than `identity.max_share` of the commits or names.
- The MCP server has an `impact` tool ([docs/MCP.md](docs/MCP.md)).

## Migrating source data

Derived data (the index, `cache/`) is never migrated: `plangraph maintain build` rebuilds it, and an index with another stamp is refused with that command as the fix. Source data (nodes, events, runs, schedules, history, config) is migrated by `plangraph maintain migrate`, one step per format number. The registry (`lib/migrate/steps.ts`) holds three steps (3 to 4 and 4 to 5 rewrite no file; 5 to 6, `status-contract`, removes data): on a format 6 graph the command prints "nothing to migrate" and writes nothing. The 5 to 6 step removes the stored status copy (`jira_status` in `runs/fingerprints/`) and the `owner` and `sprint` of ticket nodes; the status is then derived when the index is built, from the tracker, the owner's reopenings and a done marker (`impl_status: done`, added to a task whose stored Done the tracker does not confirm). It refuses, before writing anything, a graph where the same ticket set or any task's status would not survive. Because it removes data, no command runs it unattended: run `plangraph maintain migrate --dry-run`, then the real command with a restore point. The files it would rewrite and the data it removes are listed by the dry run. To move a graph to format 6 (release 4.0.0), in this order. An older plangraph refuses the migrated graph with the one line `this plangraph (X) reads data format 5 and the graph is format 6 (needs reader >= 6): update the plugin`, so every checkout and every teammate must update the plugin first or at the same time:

1. `plangraph maintain migrate --dry-run` lists the steps and the files each would rewrite. It writes nothing.
2. Commit your graph (the graph directory must be clean and nothing else staged), or choose a backup directory.
3. `plangraph maintain migrate`, or `plangraph maintain migrate --backup DIR`. It makes a restore-point commit (or copies the files that change to `DIR`), rewrites the files in one staged transaction, bumps `format.json`, rebuilds the index and says what it did. No file is deleted. To undo a copy, run `plangraph maintain migrate --restore DIR`: every file in `DIR` is written back byte-identical in one staged transaction (format.json included), nothing is deleted and the index is rebuilt. To undo a restore-point commit, run `git checkout <hash> -- <graph directory>` and then `plangraph maintain build`; the command prints both lines after a migration. A step that removes stored data (`dropsData`) is never run by the automatic migration: the first command that meets such a graph prints one line telling you to run `plangraph maintain migrate --dry-run` and then `plangraph maintain migrate`, and `setup takeover` refuses to rebuild it. A step whose own check (`verify`) fails stops the run before any file is written, in a dry run as well.
4. Run it again: it reports the format as current and changes nothing. `--to N` stops at a middle format.

A graph older than the oldest format the registry reaches has no path and is refused; rebuild it with `plangraph setup takeover`. A graph newer than the tool is refused: upgrade the tool. The policy (expand then contract inside a major version, retired names reserved) is in `docs/STABILITY.md`.

## Before a release

Run `node scripts/acceptance.ts PROJECT_DIR` on a real project that is kept outside this repository. It copies the project's `.plangraph/`, runs `maintain fmt`, `maintain build`, `check`, `status`, `forecast` and the session card on the copy, and fails when a command that must succeed fails or one is slower than its budget (20 s by default). The project itself is not written.
