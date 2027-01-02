# Extending plangraph

How to add a source, a history kind, an answer, a secret rule or a check code: the files to change and the tests that tell you when one is missing. [CONTRIBUTING.md](../CONTRIBUTING.md) has the checks and the rules of the code (failing test first, no new network path without an allowlist test, sanitize and fence untrusted text).

The parts:

```text
lib/sources/<id>/        one read-only adapter per source
lib/sources/port.ts      the port: Source, HistorySink, SourceRun, OpenItemDraft
lib/history/kinds.ts     the registry of history kinds and edge types
lib/history/query-*.ts   the answers over the index
lib/secrets/rules.ts     what is removed before a row is stored
lib/**/check.ts          the check codes
src/commands/            the commands; src/mcp.ts the MCP tools
```

## Add a source

1. **Adapter** in `lib/sources/<id>/` implementing `Source` (`lib/sources/port.ts`): `plan` returns the units, `load` maps what it reads to row drafts and hands them to the sink. It never writes storage, starts no process except through an injected runner, and holds no secret. Pass `complete: true` to `sink.put` only when every row of the unit was read; report what was not read as an `OpenItemDraft` (`access`, `limit`, `gap`, `unverified`, `conflict`), never silently.
2. **Settings** in `lib/sources/config.ts`: add the id to `SOURCE_IDS`, an interface, a `parse<Name>` that calls `r.obj(value, 'sources.<id>', [known keys])` (so an unknown key is a problem), and the line in `parseSourcesConfig`.
3. **Step** in `lib/sources/build.ts` (`buildSteps`): return `unconfigured('sources.<id>')` when absent; a service needs a trust proof (`trusted`, `connectLine`) and gets its client from `SourceDeps`. Put the step in the returned array in the order it must run (git and docs come first, so later sources can tie rows to repositories). A new client goes in `SourceDeps` and `src/source-deps.ts`, and a new trust target in `lib/fetch/trust.ts` with its `setup connect` form in `src/commands/connect.ts`.
4. **Command** text in `src/commands/ingest-source.ts` (`USAGE`, `summary`).
5. **Docs**: `docs/sources/<NAME>.md` (what it reads, permissions, every key with type, default and example, limits, errors), a row in the table of `docs/sources/CONFIG.md` with its keys, `docs/sources/INGEST.md` (source list, order, trust), `docs/README.md`, the `ingest source` row of the README, `CHANGELOG.md`.
6. **Tests**: `test/sources-<id>.test.ts` with fakes only (no network); the source list in `test/sources-config.test.ts`; `test/docs-coverage.test.ts` fails until every key is documented.

## Add a history kind

1. A `def({...})` in `lib/history/kinds.ts`: fields, id rule, `checkId`, `shard` (from fields that never change, so a row does not move), index columns. The validator, the shard files and the index tables are derived from it.
2. `docs/HISTORY.md`: a numbered section `### 3.N` in registry order with every field and its required flag, the id rule and the columns; update the count in section 3.
3. If the kind is a node of the graph, its label and state in `lib/history/query-core.ts`; if `find` should search it, its entry in `lib/history/query-find.ts`.
4. A sample row in `test/helpers/history-gen.ts`.
5. `test/history-docs.test.ts` states the number of kinds (31): update it. It fails when the document and the registry differ.
6. A release that changes the index tables must say in `UPGRADING.md` to run `plangraph maintain build`. Rows only gain optional fields, kinds and edge types within `v` 1 ([STABILITY.md](STABILITY.md)).

## Add an edge type or an answer

- **Edge type**: add it to `EDGE_TYPES` in `lib/history/kinds.ts` and to `docs/HISTORY.md`; write it as an `edge` row with evidence and a confidence (`declared`, `deterministic`, `inferred`).
- **Answer** over the index: a module `lib/history/query-<name>.ts` (read-only, bounded, untrusted text fenced), called from `src/commands/history-data.ts` or the command that answers (`src/commands/history-answers.ts`). Bound every list and say how many were left out.
- **A new command or option** goes in the registry of `src/registry.ts` through its module in `src/commands/`; add it to the README tables and `docs/HANDOFF.md` (`test/readme.test.ts` and `test/alignment.test.ts` check this).
- **An MCP tool**: `src/mcp.ts` (the tool list, argument checks, argv), `docs/MCP.md`. The `tools/list` reply has a 4,000 character bound (`test/mcp-tools.test.ts`) and tools are read-only.
- Document the answer with a worked example that you produced by running it (`docs/QUERY.md` or the source page).

## Add a secret rule

1. A rule in `RULES` of `lib/secrets/rules.ts`: a `name`, lower-case `hint` words (a text without one is not tried), a regular expression with the group `v` for the part to replace (or `spans`), and `accept` to leave placeholders and code alone. A new rule must not take quadratic time on a long line.
2. In `test/secrets.test.ts` add a planted case to `PLANTED` (build the fake value in pieces so the secret scan does not fire) and look-alike text to `KEPT`.
3. Name the rule in the table of `docs/HISTORY.md`, Secrets.

Nothing else is needed: the history writer, `check` (`SECRET_IN_HISTORY`) and `maintain scrub` all use `lib/secrets/redact.ts`.

## Add a check code

1. Where it belongs: history shards `lib/history/check.ts` (`HistoryCode`), node and batch files `lib/store2/check.ts` (`ViolationCode`, `FIXES`, `WARNING_CODES`), graph rules `lib/graph/integrity.ts` (`IntegrityCode`), the independent verifier `lib/verify.ts`, tracker drift `lib/graph/drift.ts`, plan checks `src/commands/queries.ts`.
2. The line names what to do. Decide whether it fails (`check` exits 1) or warns, and say it once, not per row without bound.
3. Add the row to `docs/CHECK-CODES.md` (and `docs/FORMAT.md` section 4 or `docs/HISTORY.md` section 15 for file codes; `test/history-docs.test.ts` lists the history ones).
4. A test that plants the problem and reads the line. `test/docs-coverage.test.ts` fails until the code is documented.

A code is part of the stable surface: a minor release adds codes and never renames or repurposes one ([STABILITY.md](STABILITY.md)).
