# `plangraph ingest source`

```text
plangraph ingest source SRC [--unit ID]... [--full] [--dry-run] [--no-wait] [--root PATH]... [--saved FILE]... [--json] [-v]
SRC: jira | git | docs | settings | openapi | sql | catalog | symbols | confluence | sharepoint | ado | github | azure | entra | all
```

The one command that runs the fourteen source adapters ([JIRA](JIRA.md), [GIT](GIT.md) (git and docs), [SETTINGS](SETTINGS.md), [OPENAPI](OPENAPI.md), [SQL](SQL.md), [CATALOG](CATALOG.md), [SYMBOLS](SYMBOLS.md), [CONFLUENCE](CONFLUENCE.md), [SHAREPOINT](SHAREPOINT.md), [ADO](ADO.md), [GITHUB](GITHUB.md), [AZURE-SOURCE](AZURE-SOURCE.md), [ENTRA](ENTRA.md)) against a graph. It reads, it never changes a source. Settings are in `config.json` (`docs/sources/CONFIG.md`). The code is `lib/sources/run.ts` (the run), `lib/sources/build.ts` (settings, trust and adapters), `src/source-deps.ts` (the real Jira client and Azure clients) and `src/commands/ingest-source.ts` (the command).

| Option | Meaning |
|---|---|
| `SRC` | one source, or `all` (in the order jira, git, docs, settings, openapi, sql, catalog, symbols, confluence, sharepoint, ado, github, azure, entra: git and docs come first so Azure DevOps, Azure and Entra can tie their rows to repositories already there) |
| `--unit ID` | load only the unit with this id (`catalog`, `project:ACME`, a repository id, `prs:project/repo`, a subscription or tenant GUID); repeatable, so several repositories load in one run (`--unit prs:platform/acme-api --unit prs:platform/acme-web`). When no source has any of the units named the run is exit 2 and writes nothing. A source that could not look a unit up (refused, or no answer) reports that error with exit 1; its units are not called missing; a unit named that no other source has is listed as not found while a source did not answer. When some are found they load, each of the others is named in a line (`missing_units` in `--json`) and the run is exit 1 |
| `--full` | ignore the watermarks: read everything and store the new watermarks |
| `--dry-run` | list the units each source would load and write nothing, not even the cache. Planning reads the source's catalogue (the project list, the repositories), never a row of data |
| `--no-wait` | when another `ingest source` run is writing this graph, stop at once with exit 4 instead of waiting for it (see "One run at a time") |
| `--root PATH` | for `git`, `docs`, `settings` and `all`: read the clones under this folder instead of the configured roots (with `all`, also those of `openapi`, `sql`, `catalog` and `symbols`); repeatable |
| `--saved FILE` | for `jira` only: load a saved Jira result (the answer of the Atlassian connector, or of a REST search, written to a file) through the same loader, with no request, no credential and no trust decision; repeatable. Needs `jira.tenant` in `config.json`; not with `--full`. What the file cannot say is printed as `gap CODE` lines and is `gaps` in the `--json` data (`docs/sources/JIRA.md`, "A saved result") |

It is a writing command (`writes: text`, `guard: strict`): in a workspace graph it ends with the usual single local commit. Nothing is pushed.

## Trust

A service is read only for a target `plangraph setup connect` trusted, with the person's own sign-in; the command adds no consent step of its own.

| Source | Needs | How the client is made |
|---|---|---|
| `jira` | the site decided by `jira.tenant` and trusted (`setup connect jira`) | the existing read-only client of `lib/jira/client.ts`, credentials resolved only after the trust proof (`src/jira-tenant.ts`) |
| `ado` | `ado:ORG` | `azRunner` over the user's own `az` (`lib/fetch/az.ts`, `lib/fetch/az-exec.ts`) |
| `azure` | `azure:GUID` for each subscription | the same, bound to the subscription |
| `entra` | `entra:GUID` for each tenant | the same, a Graph token for the tenant |
| `confluence` | the same Atlassian site and trust decision as `jira` | the Jira client, limited to the Confluence read paths |
| `sharepoint` | `sharepoint:GUID` (`setup connect sharepoint --tenant GUID`) | `azRunner`, a Graph token for the tenant |
| `github` | `github:owner/name` for each repository (`setup connect github --repo owner/name`) and the token variable `sources.github.token_env` | `lib/sources/github/api.ts` |
| `git`, `docs`, `settings`, `openapi`, `sql`, `catalog`, `symbols` | nothing: local `git` and files only, no network | `lib/gitsafe.ts` |

A target that is not trusted is refused with the command that connects it (`plangraph setup connect ado --org ORG`, ...) and no request is made for it. A source that has some trusted targets reads those and refuses the rest. `az` on Windows is started as `cmd.exe /d /s /c` over the absolute path of `az.cmd`, only when every argument and the path are plain characters; nothing from a repository, a registry or an answer is spliced into a command line (`lib/fetch/az-exec.ts`).

## Exit codes

| Code | Meaning |
|---|---|
| 0 | every unit loaded and every count reconciles |
| 1 | a unit threw or reported errors, a count does not match what its source reports (the rows read are written, nothing it did not read completely is marked gone), or one of several units named was not found |
| 2 | bad usage, a bad `config.json`, a source that is not configured (`ingest source azure` alone), an unknown unit |
| 3 | a source that cannot be used here: no credential, no site address (`ingest source jira` alone; inside `all` it counts as failed, exit 1) |
| 4 | a target that is not trusted, a link or path the writes refuse, `--no-wait` while another run holds the lock, or a wait for it longer than 60 minutes (nothing was read) |

The `--json` envelope carries `data`: `dry_run`, `unchanged`, `failed`, `refused`, `missing_units` (the units named that no source has, when others were found), `saved` and `gaps` (with `--saved`), `sources` (per source: `mode`, `units`, `rows_read`, `written {added, changed, same, gone}`, `open_items`, `errors`, `reconcile {ok, expected, actual, messages}`), `planned`, `skipped`, `refusals`, `identity` and `coverage`.

## One run at a time

A run reads the watermarks and the identity observations from the cache when it starts and writes them when it ends, and it decides which people and which open items exist from what it holds. Two runs at the same time would each write back what it read at its own start: the watermark of the other run is lost, and a person only the other run saw is marked gone. So a run that is not a dry run holds a lock, `.txn/ingest-source.lock` in the graph folder, from before it reads its caches until its last write.

- A second run started meanwhile waits. It prints one line on the error stream (`another ingest source run (pid N) is writing this graph: waiting for it to finish (--no-wait stops instead); its lock file is FILE (remove it only when no such run exists)`), tries again twice a second, and then runs as usual: it reads the caches the first run wrote, so nothing of either is lost.
- With `--no-wait` it stops at once with exit 4, names the lock file and has read nothing. A scheduled task that must not pile up uses this.
- A dry run writes nothing, so it takes no lock and is never held up.
- The lock is the store's own kind (`lib/store.ts` `acquireLock`: the process id and a token). A lock left by a run that was killed is taken over once its process is gone and the file is 30 seconds old; the lock of a live run is never taken, however long the run is. The wait itself gives up after 60 minutes (exit 4). When the process id was given to another program after a crash, the lock looks live: check that no `ingest source` runs, then remove the file the message names. While the lock of a dead run is younger than 30 seconds, the waiting line and the `--no-wait` refusal say that (`an earlier ingest source run (pid N) ended without releasing its lock`) and not that a run is writing.

## Loading some units

With `--unit` each source's `plan` is told which unit ids will load (`lib/sources/port.ts`), and a source that can find them without listing everything does:

| Source | A plan for units named | A whole plan |
|---|---|---|
| `ado` | one request per project named: the project itself for `project:NAME`, its repository list (which the load reads anyway) for `prs:NAME/REPO`. The project list is not read. A name counts only in the organization's own spelling; a project outside `sources.ado.projects` costs no request | the project list, then the repository list of every project |
| `git`, `docs` | one git process per repository named, in the clone the last whole plan read that repository from (remembered in the watermark cache as `git-clone:<repo id>` and `docs-clone:<repo id>`). When an id was never seen, the folder is gone or holds another repository now, or the run is `--full`, every clone is named as in a whole plan | one git process per clone under the roots |
| the others | the whole plan; the run loads only the units named | the same |

A run of some units never counts as a full read of its source: it closes only the open items of the units it read in full.

A failure while looking up the units named belongs to those units: a project of `ado` whose repository list answers 403 is an error of its `prs:` units (exit 1), and the other projects named load. When the whole plan of a source fails, its error is reported and no unit is called missing, since that source may have it.

## What a run does

1. Per source, in order: build the adapter (trust, client), `plan` its units, `load` each unit through the history sink. A unit that throws or reports errors does not stop the others.
2. Per source, one `source_run` row (`run:<source>:<start>`): counts, mode (`delta` when any unit read only what changed), errors, and the reconciliation: the sum of what the units that read in full report (`expected`) against what they loaded, minus what the adapter left out (named). A delta unit is not compared.
3. The open items found are merged into one register (`lib/insight/openitems.ts`, rows of kind `open_item`, id from class and subject, so a rerun updates instead of duplicating). An item is closed as `resolved` only when the unit that reported it was read **in full** again and no longer reports it; a unit that failed, a delta read or another source never closes it, nor does a load that could not read the part the item is about (the slot swaps of an app whose activity log was refused). `x["insight.source"]` and `x["insight.unit"]` remember where an item came from.
4. The identity pass (below), the `mentions` edges from documents to the repositories and resources they name ([QUERY.md](../QUERY.md)), the coverage report and a rebuilt index.

## People

Adapters get a person id from `ctx.person` while they map a row, before the final grouping is known (`lib/sources/identity-store.ts`). An identity that the last pass already grouped gets its final id at once. A new identity gets an id of its own (the slug of its name, `-2` for a second person of the same name). After the last source the pass (`lib/insight/identity.ts`, rules in docs/INSIGHT.md) groups every identity ever observed; a person id that changed because two identities turned out to be one is **renamed in every row** that names it (typed fields and `x` extensions alike; an edge is rewritten under its new id and the old one marked gone; lists that now name one person twice are folded). If an identity that was one person is split by a human override, the rows that name the shared id cannot be told apart: they are left as they are and a `gap` open item says to reload with `--full`. People who vanished are marked gone.

When the graph holds people and the cache holds no observations (the cache folder was deleted, or the repository was just cloned), a run knows only whom it saw itself. Until a run reads everything, nobody is marked gone for not being seen (only a person who became another one is) and no identity open item is closed; the run says so and names up to four things that are in the way. `plangraph ingest source all --full` ends that state when it read everything:

- it ran without `--unit` and `--root`, and no source failed, was refused, was not usable or did not reconcile;
- every unit was read whole: no access was denied, no clone is shallow, no answer was too large, the deployment history of every Azure app could be read, and its activity log was read for the whole 90 days (`--full`), not from the last read on;
- no setting leaves rows out: with `sources.github.since`, or a Jira query (`sources.jira.jql` or the connected one) that does more than name the projects read, the people outside it are never seen, so the state stays and the run names the filter. To settle it, run once without the filter;
- nothing with history was left out: a source that ran before or has rows but is not configured or finds nothing to read, a repository with commits and no clone here, a repository with pull requests a Jira project with issues or an Entra tenant that no unit covers. A source that never held anything is not in the way.

Other `limit` open items (a list shortened in a row, for example) are not in the way: the people were seen. Once everything was read, a person the run did not see is marked gone only when no live history row names them: a deployment or a pipeline run the service no longer lists keeps its author.

`identity.store_identifiers` (default false) decides what a `person` row holds. False: names and aliases only, and every email, login or id that would appear in a name, an alias or an open item is replaced by a hash (`#` and 8 hex). The observations the pass needs (names, emails, logins, ids) are kept in the git-ignored cache `cache/source-identities.json` (mode 0600), never in a row; delete the file to forget them. A person no source gives a name gets an id made of the system and the same hash (`person:git-1a2b3c4d`). Before, that id was made of the email, login or id itself; a person who has such an id keeps it, so no row changes and nobody is there twice. With `store_identifiers` true the id is made of the identifier.

## Caches

Both files live in `cache/`, which the graph's `.gitignore` excludes, mode 0600:

| File | Content |
|---|---|
| `source-watermarks.json` | what each adapter read last: Jira `updated` per project (`jira:TENANT:UNIT`), the refs of a clone (`git:REPO`, `docs:REPO`), the Azure DevOps pull request mark (`ado:ORG:UNIT`) |
| `source-identities.json` | the identity observations and the last grouping |

A watermark of the docs, jira, confluence, ado, github and sharepoint sources is stored with a stamp of the settings that shape its rows (`settings-of:...`): after such a setting changes, the source reads whole again. They are derived: deleting them costs a full read (`plangraph ingest source all --full`; see "People" for the runs before it), never a wrong row. A run that finds a watermark reads only what is new; `--full` ignores them.

A clone whose refs (names, tips, default branch) did not change since its mark is not read at all: its `git:REPO` mark ends in `#DIGEST.TIME`, and the clone is read again after 7 days so branch ages stay current. A history write that finds the store lock held by another process (a hook rebuilding the index) is retried.

## Coverage

`docs/plangraph/coverage.md` (the `docs.out` directory) is rewritten at the end of every run that loaded something: counts per kind and source with the date, the latest run of each source with its status, the exclusions, and the open items with the exact access needed (docs/INSIGHT.md). A source is `failed` when its latest run has errors or its count does not reconcile.

## Rerun

A second run of an unchanged world changes no data row: the sink keeps a row whose content did not change, and a repository that both the Azure DevOps and the git lane describe has one row whose contested fields (the remote's name and address, the default branch, the head commit, the branch counts) are always the Azure DevOps lane's, whichever lane ran last. Only the run log (`source_run`) records that the run happened. The summary says `nothing changed`.

## Run it on a schedule

`ingest source git` reads only the clones that changed, so it can run often. `ingest source ado` costs requests for every open pull request, so run it less often. plangraph never contacts a git remote: fetch first. Both commands run from the workspace folder. Two tasks that overlap are safe: the later one waits for the earlier one (add `--no-wait` to skip that turn instead).

- Windows, Task Scheduler: `schtasks /create /tn plangraph-git /sc minute /mo 30 /tr C:\tools\refresh-git.cmd` and `schtasks /create /tn plangraph-trackers /sc hourly /mo 4 /tr C:\tools\refresh-trackers.cmd`. The first script fetches each clone (`git -C CLONE fetch --all --prune`) and runs `plangraph ingest source git`; the second runs `plangraph ingest source ado` and `plangraph ingest source jira`.
- macOS and Linux, cron: `*/30 * * * * /path/refresh-git.sh` and `0 */4 * * * /path/refresh-trackers.sh`.

A task that runs as your user reads the same keychain and Azure CLI sign-in as you do. To share the graph, commit its folder (the history files are made for git, `cache/` is ignored) and push it to a private repository: it holds names and the text of work items.

## Errors and what to do

| You see | Do this |
|---|---|
| `not configured` (exit 2) | add the section named to `sources` |
| `refused ...: not trusted yet` (exit 4) | run the `setup connect` command it prints |
| `... count does not match the source` | run again with `--full`; nothing not read completely is marked gone |
| `another ingest source run ... is writing this graph` | wait, or use `--no-wait`; remove the lock file only when no run exists |

## Tests

`test/ingest-source-e2e.test.ts` runs the sources through `main()` against the acme world with injected fakes (the trust file is real, in a temp directory): reconciliation, `check`, the count per kind, the rerun, watermarks, `--full`, `--dry-run`, `--unit`, `--root`, refusals, failures, privacy. `test/ingest-source-units.test.ts` covers several units in one run, `test/ingest-source-lock.test.ts` the run lock (two runs in one process, and the command line against a lock another process holds); `test/sources-plan-only.test.ts` counts the requests and git processes of a plan for units named. `test/sources-run.test.ts`, `sources-config.test.ts`, `sources-identity-store.test.ts` and `az-exec.test.ts` cover the pieces.
