# Stability from 2.0

**2.0 is the new baseline.** The command surface was redesigned in 2.0 (thirteen commands, seven read-only MCP tools, five skills) and the 1.x command names are gone, with no aliases: the migration table in [CHANGELOG.md](../CHANGELOG.md) maps every old name to its new form. The plan directory format did not change, so a 1.x plan directory is read as it is. From 2.0 on, the promise below counts from the 2.0 surface: what 2.0 names and prints is the baseline that 2.x only adds to.

This is the promise about the files plangraph writes in your repository and the commands that read them. It covers the plan directory ([docs/FORMAT.md](FORMAT.md)), the `--json` envelope, the command names and the exit codes. It does not cover the git-ignored, rebuildable files (`plangraph.sqlite`, `cache/`, the solver input): those can change in any release, and `plangraph maintain build` recreates them.

## The rule

- **Minor releases (2.x) only add.** A minor release may add a new optional field, a new node kind, a new relation, a new command, a new option, a new document generator, a new violation code, or a new key in the `--json` `data` object. It does not remove, rename or repurpose any of these, and it does not change what an existing field means.
- **A change that breaks a reader needs a major version.** Anything that would make a 2.0 tool misread, refuse or damage a directory written by a later 2.x tool, or the reverse, waits for 3.0. That includes: removing or renaming a field, changing a field's type or meaning, changing the canonical text of a node or batch file, changing a file name or path scheme, changing an id derivation, and raising `min_reader`.
- **Unknown data survives.** A reader never interprets a field it does not know and never drops it: an older tool that edits a node keeps the newer tool's fields, sorted with the rest (`docs/FORMAT.md` section 2). This is what makes "additive" safe.
- **Newer directories are refused for writing.** `format.json` holds `format_version` and `min_reader`. A tool that finds `format_version` above its own refuses to write; it reads only when `min_reader` is not above its own. The message says to upgrade the tool.
- **Pre-1.0 directories are not migrated.** A directory written before 1.0 (the one-file-per-kind layout, `format_version` below 2) is refused with `unsupported pre-1.0 directory: recreate it with plangraph setup takeover`. This is the one format break, made once, before 1.0. The 2.0 command renames are not a format break.

## `schema_version` per entity

A node or batch line may carry `schema_version`, a whole number of at least 1, which is the version of that one entity's own shape (not of the directory). A missing value means 1. The rules:

- A reader reads an entity with a higher `schema_version` than it knows, and keeps every field it does not understand. It never refuses an entity for being newer.
- A writer that adds a field to an entity kind in a minor release keeps `schema_version` unless the new field changes how existing fields are read; bumping it is how a later tool tells that it can rely on the new field being present and meaningful.
- Within a major version, a given `schema_version` of a kind never changes meaning. A reshaping that breaks readers is a new major version, not a new `schema_version`.

`format_version` (the directory) and `schema_version` (one entity) are separate on purpose: the first gates whether a tool may write at all, the second travels with each entity so one clone can hold entities of mixed ages.

## How a break would ship

If 3.0 ever has to change a shape, it follows the expand, migrate, contract sequence in `docs/FORMAT.md` section 6, over separate releases: the new shape is first read and written beside the old one, then a tested, idempotent migration rewrites data, then the old reading code goes. `min_reader` is raised only when an old tool would misread the new shape, so that it stops with "upgrade" instead of damaging data.

## What is stable, what is not

| Surface | From 2.0 |
|---|---|
| Plan directory layout, node and batch file syntax, reserved fields | stable under the rule above |
| `config.json` keys | additive; an unknown key is kept and ignored |
| Command names (the thirteen of 2.0, `census` added in 2.2, and their sub-commands), options and their meaning (2.3 adds `ingest registers`, `ingest errata`, `ingest rules`, `ingest history-reqs`, `status --verdicts` and the `documents` config key; `record verdict` is in the 2.0 table) | additive; a command or option is removed or renamed only in a major version. The 1.x names are gone since 2.0 and will not return as aliases |
| MCP tools (`ticket`, `status`, `graph`, `check`, `forecast`, `try`, `flow`) and skills (`setup`, `plan`, `ask`, `work`, `report`) | names stay; they are read-only (MCP) and model-invocable; a new tool or skill may be added in a minor release |
| `--json` envelope (`v`, `cmd`, `ok`, `exit`, `data`, `fresh`, `next`) | `v` changes only in a major version; `data` may gain keys |
| Exit codes 0 to 5 | stable |
| Violation codes of `plangraph check` | codes are not renamed or reused; new ones may appear |
| Plain-text output of commands | not a contract: wording and counts may change in a minor release. Use `--json` to parse |
| Generated documents (`docs/plangraph/`) | content may change; the `<!-- plangraph:begin ... -->` and `<!-- plangraph:end ... -->` region markers are stable |
| `plangraph.sqlite`, `cache/`, `cache/solver-input/` | not stable; derived and rebuilt |
| Library modules under `lib/` and `src/` | internal; not a public API |

## Where 2.2 and 2.3 broke the rule, and the rule from 2.3.4

2.2 and 2.3 did not keep the rule above in every place. The 2.2.0 changelog said that release "changes defaults ... with no compatibility shims"; that was a decision against this document, not an exception it allows. The places where a 2.2 or 2.3 release changed behaviour instead of adding to it, and what to do about each, are listed in [CHANGELOG.md](../CHANGELOG.md) under "Breaking changes in 2.2 to 2.3 and what to do" (2.3.4):

- 2.2.0 changed a default: `ingest trace` read `Covers`, `Serves` and `Spec` as coverage labels without the config key, in every form, so prose such as `Spec CA1 wording is ambiguous` became a link. 2.3.4 narrows the default to the bold forms (`**Covers:**`, `**Serves:**`, `**Spec:**` inside a task body); the plain forms need `requirements.coverage_labels`.
- 2.2.0 read plan-level coverage tables by cell position; 2.3.4 reads only tables whose header names a task column and a criteria column, and never a table inside a task body.
- 2.3.1 changed the value written for table errata from `state: candidate` to `state: open`. Every reader accepts both values, and a re-ingest turns a stored 2.3.0 `candidate` erratum row into `open`.
- 2.3.3, a patch release, stopped reading `K` decision ids by default (2.3.0 read them). A project with `K` ids sets `decisions.id_pattern`. Without it, a re-ingest of a table or bullet id-row list skips the `K` rows, so the old nodes stay but no longer follow edits to their rows (2.3.4 prints `UNREAD_ID` for each); a re-ingest of a generated link-entry list removes the old nodes with all their links and writes title-seeded nodes with no `ref`, so links added to the old ids are lost and errata that cite `K<n>` become `STALE_REF`.
- 2.3.0 to 2.3.3 `check` refused `refs` that was not a list of strings on every node kind and any `scope` other than `cross-cutting` on every requirement, so a store 2.1 accepted failed with `BAD_SCHEMA`. 2.3.4 checks `refs` only on `finding` nodes and `scope` only on `RULE-<n>` requirements; elsewhere they are unknown data and survive.

From 2.3.4 the rule is enforced again: a minor or patch release only adds, a changed default is a new option or a config key the owner sets, and a release that cannot avoid a break says so under "Breaking changes" in the changelog before it ships.

## 2.3: additive forms and output changes

The 2.3 commands and options (`ingest registers`, `ingest errata`, `ingest rules`, `ingest history-reqs`, `status --verdicts`, `status --findings conflict`), the `documents` config key, the node fields they write (`scope` on a requirement; `finding` nodes with `kind: conflict`; `decision` fields `status_text` and `spec_line`; register open items with `kind: register`; `evidence` nodes of kind `verdict`) and the new problem codes are additive under the rule above. The `setup takeover` step list gained `census`, `rules` and `history-reqs`, and the checkpoint a `steps` signature (an older checkpoint re-runs `docs` and every later step); `--from` and `--skip` accept them, and the old step names stay.

2.3.1 adds the `--as tables` option of `ingest errata`. Table errata findings are now written with `state: open` where 2.3.0 wrote `candidate`: a changed value, not an addition (see the section above). Every reader (`status --open`, `status --findings`, the takeover gap report) accepts both values; a stored 2.3.0 `candidate` erratum row becomes `open` on re-ingest and any other stored state is kept.

2.3.3 changes the defaults of decision reading: the default decision id is `(?:D|DEC|ADR)-?\d+` and excludes anything the project's criteria pattern accepts, so `K` ids (and ids such as `TES-02`) are not read by default (set `decisions.id_pattern`, for example `(?:K|D)\d+`); link entries need a `#fragment`; decision-list detection by content needs id rows or fragment entries, and a generated list whose entries are all unanswered is detected again. The new `decisions`, `errata` and `registers` config keys are additive (an unknown key is kept and ignored by older tools).

The change in how `ingest trace` reads plans is an output change, not a format change: it no longer guesses a spec from a word or an abbreviation, so a link that 2.2 wrote by a guess may not be written again, and some `AMBIGUOUS` or `UNRESOLVED` lines appear or go (the counts on one real project are in [CHANGELOG.md](../CHANGELOG.md)). Plain-text output is not a contract, and the links keep the same shape (`satisfies`, `why: "coverage"`). The derived caches `cache/census.json` and `cache/req-history.json` are not stable files and are rebuilt by their commands. What was not built is listed in the changelog (`STALE_COVERAGE` and `CODE_BEHIND_SPEC` in `check`, among others), so no output or code of 2.3 should be relied on for it.

## 2.4: additive forms

2.4.0 adds, under the rule above: the option `check --stale --impact` and the generated document `impact.md` (a new document generator; `--json` gains an `impact` key next to `lines`); the option `ingest trace --strict` (exit 1, the existing "negative answer" code, on reference problems); the optional `refs` field `fp_reqs` written by `record fingerprints` (unknown data to a 2.1 to 2.3 reader, which keeps it) and the stale reason `reqs` in the plain-text output of `check --stale` (no command prints the stale reasons in `--json` data); the optional `--json` fields `crossCutting` of `flow status` (on a row and as a count) and `requirements.crossCutting` of `status`; and the `requirements.coverage_labels` key that `setup takeover` writes when the key is absent (a config key, written once, never over a list the owner set). No enum value, field meaning, format version or id changes: a cross-cutting rule keeps the state name `orphan`, and `counts` and `byState` keep counting it. The plain text of `flow status`, `rtm.md` and the `status` summary changed for cross-cutting rules (plain text is not a contract). One reading is narrower, and is listed under "Changed" in CHANGELOG.md: a colon-less configured label line (`Spec CA1 wording is ambiguous`) is coverage only when its ref list ends with `.`, `:`, `;`, a dash, `(` or the line end; 2.1.1 to 2.3.4 linked such prose lines. It fixes false links of the kind 2.2.0 made, and it keeps the takeover from writing a list that turns prose into coverage. The coverage list the takeover writes is a config key the owner can read, edit or remove, and the takeover writes only the words the plans use (plain, or bold for a default) and prints that the plain forms are now read only for those words.

## 2.5: trust and consent

2.5.0 changes no data format and adds no state value. It changes where permission to fetch is kept: one list per user, keyed by the site (`trusted-sites.json` in `<CLAUDE_PLUGIN_DATA>/trust/` or the user config directory), and an optional organisation allowlist (`PLANGRAPH_ALLOWED_SITES`, `plangraph-allowed-sites.json` in the managed directory). The per-repository trust files of 2.4.0 and earlier are not read, so a target you trusted before must be trusted again (`setup trust`, or `setup connect`). `setup trust` and `setup doctor --fix --alias` exit 2 without a terminal unless they hold a consent token. `setup connect` and `maintain consent-hook` are new commands. Nothing in `.plangraph/` changes shape, a 2.4.0 tool reads what 2.5.0 writes and the reverse, and a store shared between them is unaffected: trust lives outside the store. See docs/TEAM-SETUP.md.

## 2.6: people, sprints and keyed author references

2.6.0 changes no plan file format and adds no state value. It adds, under the rule above: the option `record link person --name`, the options `record link plan --track-map FILE --id-pattern RE [--epic-pattern RE] [--write]`, the key `fetch.jira.sprint_field`, the observation fields `sprint_name` and `sprint_state` beside `sprint`, a `people` key in the status JSON, and the tracker fragment of `ticket`. It changes one local cache: git author references (`git:<16 hex>`) are now a keyed hash under `pseudonym.key` in the config directory instead of a plain sha256, so the first `ingest git` after the upgrade reads the whole log once, moves your confirmed `cache/identities.json` entries to the new references and drops the old ones. A 2.5 tool reading a cache a 2.6 tool wrote sees references it cannot match to its own, so it proposes the same people again; nothing in the plan is touched. `check --drift` compares a sprint by the number its name ends with instead of the tracker's sprint id.

2.6.1 changes only which commands the consent hook asks about (fewer false asks); no file, format or state value changes.

## Mixed tool versions on one store

A 2.x tool reads what a later 2.x tool writes, but it cannot always act on data shapes that appeared later. Known cases since 2.0.2:

- Plan task ids with a hyphen (`GEN-1`) and the keys made from them (`sp:<plan>/GEN-1`) are written by 2.1 and later. A 2.0.2 tool does not accept a key whose task id has a hyphen: its `record fingerprints sp:<plan>/GEN-1` reads the list as empty, which means every ticket, and records fresh fingerprints for all tickets. (The shortened slug of a plan file name over 48 characters is within the 2.0.2 key format, so 2.0.2 accepts those keys.) Before a 2.1 tool writes hyphenated task ids, upgrade every tool that shares the store to a release that accepts them (a 2.0.3 patch, when published, or 2.1 and later); until then, do not run `record fingerprints sp:...` with such keys on 2.0.2. From 2.1 a key list in which no key is valid is a usage error (exit 2) with nothing written.
- Coverage links that only the 2.2 and later default labels give (`**Covers:**`, `**Serves:**` and `**Spec:**` task lines, with no `requirements.coverage_labels` in config) and links that only coverage tables give (`via: table`, 2.2 and later) are removed as stale by a 2.1.x `ingest trace` on the same store (`removed N stale coverage link(s)`), and a 2.2 or later `ingest trace` puts them back. So `flow status`, `rtm.md` and the covered count flip with whichever tool ran last. Upgrade every tool that shares a store together; a project that wants the label links under 2.1.x too sets `requirements.coverage_labels` (2.1.1 reads it).
- 2.2.0 to 2.3.3 and 2.3.4 on one store flip links too: 2.2.0 to 2.3.3 link the plain label forms without config (`Covers: CA1`, `Spec CA1, CA2. ...`) and tables read by cell position (no task or criteria header, numbers under other columns), and a 2.3.4 `ingest trace` removes those links as stale (`removed N stale coverage link(s) (labels or table headers no longer read; ...)`), which the older tool's next trace puts back. Upgrade every tool together, or set `requirements.coverage_labels` and give the coverage tables headers so both versions read the same links.
- A 2.1 to 2.3 `record fingerprints` keeps the `fp_reqs` stamp a 2.4 tool wrote without refreshing it, so a later 2.4 `check --stale` may list a ticket with reason `reqs` for a criterion reworded since the 2.4 stamp; a 2.4 `record fingerprints` clears it. A 2.1 to 2.3 `check --stale` ignores the field.
- A 2.0.2 `ingest requirements X --prune` marks the criteria nodes it does not read as `dropped`; re-ingesting the document with 2.1 brings them back as `proposed`, and an earlier `accepted` status is lost.

## What is not verified

The rule above is a policy and the tests around it are narrow: `test/store2-pg.test.ts` checks that an unknown field is kept and sorted with the rest, `test/graph-files.test.ts` that `schema_version` and an unknown field survive a round trip, `test/store2-check.test.ts` that a malformed `schema_version` is reported, and `test/store.test.ts` that a directory with a newer `format_version` is refused for writing. No test replays a directory written by a 1.x release against the current tool, and nothing tests that a reader reads a `schema_version` above the highest one it knows beyond keeping the fields. 2.4.0 adds it: `npm run compat` (`scripts/compat-check.ts`, also the CI job `compat with the previous release`) extracts the highest release tag below the current version with `git archive`, and on two fixture projects lets the new release write a store that the previous one then reads, and the reverse; every command must exit 0 without `BAD_SCHEMA`, the reader's read-only commands must leave the store files byte-identical, and after each of its writing commands (`record fingerprints` with and without a key, a re-ingest, a real `ingest trace`, `record verdict`) every field the store held must still be there with its value. A patched previous release that drops a field fails it (a test), and in CI a missing tag or a shallow clone fails instead of skipping. It covers the previous release only, not every older one, and only the commands it names.
