# Upgrading plangraph

This plangraph reads and writes data format 5 only (3.0 to 3.1.4 wrote 4; a format 3 or 4 graph is migrated in place by the first command, nothing is rebuilt) (docs/FORMAT.md section 6; the migration command for later formats is below). A graph written by an older format is refused with `TOO_OLD`, and `plangraph setup doctor` names the same remedy: rebuild it from its sources with `plangraph setup takeover`. The takeover wipes the plan content of the old graph (config.json is kept), writes format 5 and runs the whole pipeline again.

A graph written by a newer format than the tool supports is refused with `TOO_NEW` and one line, `this plangraph (X) is older than the graph (written by Y): update the plugin`. 3.1.5 raised the format to 5 because 3.1.0 had changed the history shard layout without raising it: plangraph 3.0 to 3.1.4 refuse a graph that 3.1.5 has migrated, instead of printing `WRONG_SHARD` for it. A graph that no 3.1.5 command has touched still reads wrongly in 3.0 (that binary cannot be changed); run any command with 3.1.5 first.

## Migrating source data

Derived data (the index, `cache/`) is never migrated: `plangraph maintain build` rebuilds it, and an index with another stamp is refused with that command as the fix. Source data (nodes, events, runs, schedules, history, config) is migrated by `plangraph maintain migrate`, one step per format number. The registry (`lib/migrate/steps.ts`) holds two steps (3 to 4 and 4 to 5, neither rewrites a file): on a format 5 graph the command prints "nothing to migrate" and writes nothing. From the release that first raises the format:

1. `plangraph maintain migrate --dry-run` lists the steps and the files each would rewrite. It writes nothing.
2. Commit your graph (the graph directory must be clean and nothing else staged), or choose a backup directory.
3. `plangraph maintain migrate`, or `plangraph maintain migrate --backup DIR`. It makes a restore-point commit (or copies the files that change to `DIR`), rewrites the files in one staged transaction, bumps `format.json`, rebuilds the index and says what it did. No file is deleted. To undo a copy, run `plangraph maintain migrate --restore DIR`: every file in `DIR` is written back byte-identical in one staged transaction (format.json included), nothing is deleted and the index is rebuilt. To undo a restore-point commit, run `git checkout <hash> -- <graph directory>` and then `plangraph maintain build`; the command prints both lines after a migration. A step that removes stored data (`dropsData`) is never run by the automatic migration: the first command that meets such a graph prints one line telling you to run `plangraph maintain migrate --dry-run` and then `plangraph maintain migrate`, and `setup takeover` refuses to rebuild it. A step whose own check (`verify`) fails stops the run before any file is written, in a dry run as well.
4. Run it again: it reports the format as current and changes nothing. `--to N` stops at a middle format.

A graph older than the oldest format the registry reaches has no path and is refused; rebuild it with `plangraph setup takeover`. A graph newer than the tool is refused: upgrade the tool. The policy (expand then contract inside a major version, retired names reserved) is in `docs/STABILITY.md`.

## Before a release

Run `node scripts/acceptance.ts PROJECT_DIR` on a real project that is kept outside this repository. It copies the project's `.plangraph/`, runs `maintain fmt`, `maintain build`, `check`, `status`, `forecast` and the session card on the copy, and fails when a command that must succeed fails or one is slower than its budget (20 s by default). The project itself is not written.
