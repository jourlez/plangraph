# `plangraph ingest source`

```text
plangraph ingest source SRC [--unit ID] [--full] [--dry-run] [--root PATH]... [--json] [-v]
SRC: jira | git | docs | ado | azure | entra | all
```

The one command that runs the six source adapters (`docs/sources/JIRA.md`, `GIT.md`, `ADO.md`, `AZURE-SOURCE.md`, `ENTRA.md`) against a graph. It reads, it never changes a source. Settings are in `config.json` (`docs/sources/CONFIG.md`). The code is `lib/sources/run.ts` (the run), `lib/sources/build.ts` (settings, trust and adapters), `src/source-deps.ts` (the real Jira client and Azure clients) and `src/commands/ingest-source.ts` (the command).

| Option | Meaning |
|---|---|
| `SRC` | one source, or `all` (in the order jira, git, docs, openapi, catalog, symbols, confluence, sharepoint, ado, azure, entra: git and docs come first so Azure DevOps, Azure and Entra can tie their rows to repositories already there) |
| `--unit ID` | load only the unit with this id (`catalog`, `project:ACME`, a repository id, `prs:project/repo`, a subscription or tenant GUID). A unit that no source has is exit 2 and writes nothing |
| `--full` | ignore the watermarks: read everything and store the new watermarks |
| `--dry-run` | list the units each source would load and write nothing, not even the cache. Planning reads the source's catalogue (the project list, the repositories), never a row of data |
| `--root PATH` | for `git`, `docs` and `all`: read the clones under this folder instead of the configured roots; repeatable |

It is a writing command (`writes: text`, `guard: strict`): in a workspace graph it ends with the usual single local commit. Nothing is pushed.

## Trust

A service is read only for a target `plangraph setup connect` trusted, with the person's own sign-in; the command adds no consent step of its own.

| Source | Needs | How the client is made |
|---|---|---|
| `jira` | the site decided by `jira.tenant` and trusted (`setup connect jira`) | the existing read-only client of `lib/jira/client.ts`, credentials resolved only after the trust proof (`src/jira-tenant.ts`) |
| `ado` | `ado:ORG` | `azRunner` over the user's own `az` (`lib/fetch/az.ts`, `lib/fetch/az-exec.ts`) |
| `azure` | `azure:GUID` for each subscription | the same, bound to the subscription |
| `entra` | `entra:GUID` for each tenant | the same, a Graph token for the tenant |
| `git`, `docs` | nothing: local `git` only, no network | `lib/gitsafe.ts` |

A target that is not trusted is refused with the command that connects it (`plangraph setup connect ado --org ORG`, ...) and no request is made for it. A source that has some trusted targets reads those and refuses the rest. `az` on Windows is started as `cmd.exe /d /s /c` over the absolute path of `az.cmd`, only when every argument and the path are plain characters; nothing from a repository, a registry or an answer is spliced into a command line (`lib/fetch/az-exec.ts`).

## Exit codes

| Code | Meaning |
|---|---|
| 0 | every unit loaded and every count reconciles |
| 1 | a unit threw or reported errors, or a count does not match what its source reports (the rows read are written, nothing it did not read completely is marked gone) |
| 2 | bad usage, a bad `config.json`, a source that is not configured (`ingest source azure` alone), an unknown unit |
| 3 | a source that cannot be used here: no credential, no site address (`ingest source jira` alone; inside `all` it counts as failed, exit 1) |
| 4 | a target that is not trusted, or a link or path the writes refuse |

The `--json` envelope carries `data`: `dry_run`, `unchanged`, `failed`, `refused`, `sources` (per source: `mode`, `units`, `rows_read`, `written {added, changed, same, gone}`, `open_items`, `errors`, `reconcile {ok, expected, actual, messages}`), `planned`, `skipped`, `refusals`, `identity` and `coverage`.

## What a run does

1. Per source, in order: build the adapter (trust, client), `plan` its units, `load` each unit through the history sink. A unit that throws or reports errors does not stop the others.
2. Per source, one `source_run` row (`run:<source>:<start>`): counts, mode (`delta` when any unit read only what changed), errors, and the reconciliation: the sum of what the units that read in full report (`expected`) against what they loaded, minus what the adapter left out (named). A delta unit is not compared.
3. The open items found are merged into one register (`lib/insight/openitems.ts`, rows of kind `open_item`, id from class and subject, so a rerun updates instead of duplicating). An item is closed as `resolved` only when the unit that reported it was read **in full** again and no longer reports it; a unit that failed, a delta read or another source never closes it. `x["insight.source"]` and `x["insight.unit"]` remember where an item came from.
4. The identity pass (below), the coverage report and a rebuilt index.

## People

Adapters get a person id from `ctx.person` while they map a row, before the final grouping is known (`lib/sources/identity-store.ts`). An identity that the last pass already grouped gets its final id at once. A new identity gets an id of its own (the slug of its name, `-2` for a second person of the same name). After the last source the pass (`lib/insight/identity.ts`, rules in docs/INSIGHT.md) groups every identity ever observed; a person id that changed because two identities turned out to be one is **renamed in every row** that names it (typed fields and `x` extensions alike; an edge is rewritten under its new id and the old one marked gone; lists that now name one person twice are folded). If an identity that was one person is split by a human override, the rows that name the shared id cannot be told apart: they are left as they are and a `gap` open item says to reload with `--full`. People who vanished are marked gone.

`identity.store_identifiers` (default false) decides what a `person` row holds. False: names and aliases only, and every email, login or id that would appear in a name, an alias or an open item is replaced by a hash (`#` and 8 hex). The observations the pass needs (names, emails, logins, ids) are kept in the git-ignored cache `cache/source-identities.json` (mode 0600), never in a row; delete the file to forget them.

## Caches

Both files live in `cache/`, which the graph's `.gitignore` excludes, mode 0600:

| File | Content |
|---|---|
| `source-watermarks.json` | what each adapter read last: Jira `updated` per project (`jira:TENANT:UNIT`), the refs of a clone (`git:REPO`, `docs:REPO`), the Azure DevOps pull request mark (`ado:ORG:UNIT`) |
| `source-identities.json` | the identity observations and the last grouping |

They are derived: deleting them costs a full read, never a wrong row. A run that finds a watermark reads only what is new; `--full` ignores them.

A clone whose refs (names, tips, default branch) did not change since its mark is not read at all: its `git:REPO` mark ends in `#DIGEST.TIME`, and the clone is read again after 7 days so branch ages stay current. A history write that finds the store lock held by another process (a hook rebuilding the index) is retried.

## Coverage

`docs/plangraph/coverage.md` (the `docs.out` directory) is rewritten at the end of every run that loaded something: counts per kind and source with the date, the latest run of each source with its status, the exclusions, and the open items with the exact access needed (docs/INSIGHT.md). A source is `failed` when its latest run has errors or its count does not reconcile.

## Rerun

A second run of an unchanged world changes no data row: the sink keeps a row whose content did not change, and a repository that both the Azure DevOps and the git lane describe has one row whose contested fields (the remote's name and address, the default branch, the head commit, the branch counts) are always the Azure DevOps lane's, whichever lane ran last. Only the run log (`source_run`) records that the run happened. The summary says `nothing changed`.

## Run it on a schedule

`ingest source git` reads only the clones that changed, so it can run often. `ingest source ado` costs requests for every open pull request, so run it less often. plangraph never contacts a git remote: fetch first. Both commands run from the workspace folder.

- Windows, Task Scheduler: `schtasks /create /tn plangraph-git /sc minute /mo 30 /tr C:\tools\refresh-git.cmd` and `schtasks /create /tn plangraph-trackers /sc hourly /mo 4 /tr C:\tools\refresh-trackers.cmd`. The first script fetches each clone (`git -C CLONE fetch --all --prune`) and runs `plangraph ingest source git`; the second runs `plangraph ingest source ado` and `plangraph ingest source jira`.
- macOS and Linux, cron: `*/30 * * * * /path/refresh-git.sh` and `0 */4 * * * /path/refresh-trackers.sh`.

A task that runs as your user reads the same keychain and Azure CLI sign-in as you do. To share the graph, commit its folder (the history files are made for git, `cache/` is ignored) and push it to a private repository: it holds names and the text of work items.

## Tests

`test/ingest-source-e2e.test.ts` runs all six sources through `main()` against the acme world with injected fakes (the trust file is real, in a temp directory): reconciliation, `check`, the count per kind, the rerun, watermarks, `--full`, `--dry-run`, `--unit`, `--root`, refusals, failures, privacy. `test/sources-run.test.ts`, `sources-config.test.ts`, `sources-identity-store.test.ts` and `az-exec.test.ts` cover the pieces.
