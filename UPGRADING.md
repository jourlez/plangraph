# Upgrading plangraph

3.0 reads and writes data format 4 only and migrates nothing from older formats (docs/FORMAT.md section 6; the migration command for later formats is below). A graph written by an older format is refused with `TOO_OLD`, and `plangraph setup doctor` names the same remedy: rebuild it from its sources with `plangraph setup takeover`. The takeover wipes the plan content of the old graph (config.json is kept), writes format 4 and runs the whole pipeline again.

A graph written by a newer format than the tool supports is refused with `TOO_NEW`: upgrade the plangraph tool.

## Migrating source data

Derived data (the index, `cache/`) is never migrated: `plangraph maintain build` rebuilds it, and an index with another stamp is refused with that command as the fix. Source data (nodes, events, runs, schedules, history, config) is migrated by `plangraph maintain migrate`, one step per format number. The registry (`lib/migrate/steps.ts`) holds no step today, because format 4 is the latest: on a format 4 graph the command prints "nothing to migrate" and writes nothing. From the release that first raises the format:

1. `plangraph maintain migrate --dry-run` lists the steps and the files each would rewrite. It writes nothing.
2. Commit your graph (the graph directory must be clean and nothing else staged), or choose a backup directory.
3. `plangraph maintain migrate`, or `plangraph maintain migrate --backup DIR`. It makes a restore-point commit (or copies the files that change to `DIR`), rewrites the files in one staged transaction, bumps `format.json`, rebuilds the index and says what it did. No file is deleted. To undo, `git reset --hard` to the restore point or copy the files back from `DIR`.
4. Run it again: it reports the format as current and changes nothing. `--to N` stops at a middle format.

A graph older than the oldest format the registry reaches has no path and is refused; rebuild it with `plangraph setup takeover`. A graph newer than the tool is refused: upgrade the tool. The policy (expand then contract inside a major version, retired names reserved) is in `docs/STABILITY.md`.

## Before a release

Run `node scripts/acceptance.ts PROJECT_DIR` on a real project that is kept outside this repository. It copies the project's `.plangraph/`, runs `maintain fmt`, `maintain build`, `check`, `status`, `forecast` and the session card on the copy, and fails when a command that must succeed fails or one is slower than its budget (20 s by default). The project itself is not written.
