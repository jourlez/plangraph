# Stability

**The current surface is the baseline.** What the current command surface, the nine read-only MCP tools and the five skills name and print is the baseline that later minor releases only add to.

This is the promise about the files plangraph writes in your repository and the commands that read them. It covers the graph directory ([docs/FORMAT.md](FORMAT.md)), the `--json` envelope, the command names and the exit codes. It does not cover the git-ignored, derived files (`plangraph.sqlite`, `cache/`, the solver input): those can change in any release, and `plangraph maintain build` recreates them. Everything that cannot be fetched or computed again is source data and is covered, which is why the daily scope snapshots live in the committed `runs/scope/` and not in `cache/` (`docs/FORMAT.md` section 5).

## 3.0 is a clean break

Release 4.0.0 reads and writes data format 6 only (`docs/FORMAT.md` section 6); 3.1.5 wrote format 5. It converts a format 3, 4 or 5 graph with `plangraph maintain migrate` (every file is kept, nothing is rebuilt; the 5 to 6 step removes the stored status copy and the `owner` and `sprint` of ticket nodes, so it is a major change under the rules below, runs only when the owner runs the command, and needs a restore point) and ships no compatibility shim: a graph of format 1 or 2 is refused with a message that ends "rebuild it from its sources with plangraph setup takeover", and only that graph is rebuilt, not converted (a rebuild discards the schedules, people and other data no document holds). The promise below holds in full for format 6: data written by any 3.x opens with every later 3.x, and the history tier (`docs/HISTORY.md`) is part of it (rows only gain optional fields, kinds and edge types within `v` 1).

## The rule

- **Minor releases only add.** A minor release may add a new optional field, a new node kind, a new relation, a new command, a new option, a new document generator, a new violation code, or a new key in the `--json` `data` object. It does not remove, rename or repurpose any of these, and it does not change what an existing field means.
- **A change that breaks a reader needs a major version.** Anything that would make a tool of one minor release misread, refuse or damage a directory written by a later minor release of the same major version, or the reverse, waits for the next major version. That includes: removing or renaming a field, changing a field's type or meaning, changing the canonical text of a node or batch file, changing a file name or path scheme, changing an id derivation, and raising `min_reader`.
- **Unknown data survives.** A reader never interprets a field it does not know and never drops it: an older tool that edits a node keeps the newer tool's fields, sorted with the rest (`docs/FORMAT.md` section 2). This is what makes "additive" safe.
- **Newer directories are refused for writing.** `format.json` holds `format_version` and `min_reader`. A tool that finds `format_version` above its own refuses to write; it reads only when `min_reader` is not above its own. The message says to upgrade the tool.

## Derived data is rebuilt, source data is migrated

- **Derived data is dropped and rebuilt.** The index carries `application_id` and `user_version` (`docs/FORMAT.md` section 5); a different stamp is refused with `plangraph maintain build`. No derived file has a migration.
- **Source data is migrated.** A release that must change the shape of a node, event, run, schedule, history or config file raises `FORMAT_VERSION` and ships an ordered, tested step `N -> N+1` for `plangraph maintain migrate` (`docs/UPGRADING.md`), with a dry run and a backup. A step that needs a fact from several files declares `prepare` (read-only) and `verify` (a message aborts the migration before anything is written); a step that removes stored data declares `dropsData`, is never run by the automatic migration and runs only under `plangraph maintain migrate` with a restore point (a git commit, or `--backup DIR`, restored by `plangraph maintain migrate --restore DIR`). Today there is none.
- **Expand, then contract, inside a major version.** A new field or file is added first and readers accept both shapes; the old shape is removed only in a major version, after tools that wrote it are no longer supported. A minor release never removes or reinterprets a field (the rule above).
- **Retired names are reserved.** A field name, kind, relation, command, option or violation code that was removed is not reused for something else (the protobuf rule: a retired field number or name stays retired), so old data and old tools never read a new meaning into it.

## `schema_version` per entity

A node or batch line may carry `schema_version`, a whole number of at least 1, which is the version of that one entity's own shape (not of the directory). A missing value means 1. The rules:

- A reader reads an entity with a higher `schema_version` than it knows, and keeps every field it does not understand. It never refuses an entity for being newer.
- A writer that adds a field to an entity kind in a minor release keeps `schema_version` unless the new field changes how existing fields are read; bumping it is how a later tool tells that it can rely on the new field being present and meaningful.
- Within a major version, a given `schema_version` of a kind never changes meaning. A reshaping that breaks readers is a new major version, not a new `schema_version`.

`format_version` (the directory) and `schema_version` (one entity) are separate on purpose: the first gates whether a tool may write at all, the second travels with each entity so one clone can hold entities of mixed ages.


## What is stable, what is not

| Surface | Promise |
|---|---|
| Graph directory layout, node and batch file syntax, reserved fields | stable under the rule above |
| `config.json` keys | additive; an unknown key is kept and ignored |
| Command names (`plangraph explain` lists them) with their sub-commands, options and their meaning | additive; a command or option is removed or renamed only in a major version. A removed name does not return as an alias |
| MCP tools (`ticket`, `status`, `graph`, `check`, `forecast`, `try`, `flow`, `deployments`, `changes`) and skills (`setup`, `plan`, `ask`, `work`, `report`) | names stay; they are read-only (MCP) and model-invocable; a new tool or skill may be added in a minor release |
| `--json` envelope (`v`, `cmd`, `ok`, `exit`, `data`, `fresh`, `next`) | `v` changes only in a major version; `data` may gain keys |
| Exit codes 0 to 5 | stable |
| Violation codes of `plangraph check` | codes are not renamed or reused; new ones may appear |
| Plain-text output of commands | not a contract: wording and counts may change in a minor release. Use `--json` to parse |
| Generated documents (`docs/plangraph/`) | content may change; the `<!-- plangraph:begin ... -->` and `<!-- plangraph:end ... -->` region markers are stable |
| `plangraph.sqlite`, `cache/`, `cache/solver-input/` | not stable; derived and rebuilt |
| Library modules under `lib/` and `src/` | internal; not a public API |

## What is not verified

The rule above is a policy and the tests around it are narrow: `test/store2-pg.test.ts` checks that an unknown field is kept and sorted with the rest, `test/graph-files.test.ts` that `schema_version` and an unknown field survive a round trip, `test/store2-check.test.ts` that a malformed `schema_version` is reported, and `test/store.test.ts` that a directory with a newer `format_version` is refused for writing. Nothing tests that a reader reads a `schema_version` above the highest one it knows beyond keeping the fields.
