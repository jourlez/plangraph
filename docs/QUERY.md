# Querying the history

The history tier ([HISTORY.md](HISTORY.md)) holds work items, commits, pull requests, repos, pipelines, resources, documents, directories and the edges between them. `lib/history/query.ts` is a library of read-only functions that answer questions over it. It has no command and prints nothing; a command, a skill or a test calls the functions and renders the result.

## 1. Opening

The functions take an open index handle. Open it read-only, which is the default of `openIndex`:

```ts
import { INDEX_FILE, openIndex } from '../src/db.ts';
import { find, trace } from '../lib/history/query.ts';

using db = openIndex(path.join(graphDir, INDEX_FILE), { dir: graphDir });
const hits = find(db, 'PROJ-12').hits;
const around = trace(db, hits[0].id, { depth: 2 });
```

Any object with `all(sql, ...params)` and `get(sql, ...params)` works (the type is `Db`). The functions only run `SELECT`. The index is derived from the shards, so a query sees what the last `maintain build` loaded.

## 2. Functions

| Function | Answers |
|---|---|
| `find(db, text, { kinds?, limit?, live? })` | Which rows match this text? Ranked across every kind. |
| `trace(db, id, { depth?, types?, direction?, maxNodes?, maxFanout?, includeGone? })` | What is connected to this id, through which edges, with what confidence? |
| `impact(db, id, { depth?, side?, maxNodes?, maxFanout? })` | Where does a change to this id reach, and what feeds it? |
| `ticket(db, key, { recent? })` | One ticket with its detail and everything linked to it. |
| `repoView(db, idOrName, { recent?, tickets? })` | One repo: packages, pins, pipelines, deployments, commits, tickets. |
| `deployment(db, repo, app)` | Is this repo deployed as this app, and what is the evidence? |
| `select(db, kind, where?, { limit?, includeGone?, orderBy? })` | The rows of one kind whose index columns equal the given values. |
| `coverage(db)` | What the index holds and what it could not read. |

### find

One text, every kind that can be searched (work items, repos, commits, pull requests, pipelines, packages, resources, accounts, documents, decisions, directories, app registrations, user flows, access policies, projects, sprints, boards, releases, people, workflows, fields). The text is one phrase; it is matched case-insensitively for ASCII. The ranks, best first:

| Rank | Meaning |
|---|---|
| `id` | The text is a row's id, or its key: a ticket key (`PROJ-12`, in either case), a repo, package or resource name, a commit sha, a client id, a tenant id. |
| `key` | The text starts an id or a key. A range read on the index, no scan. |
| `label` | The text is inside the row's title: a ticket summary, a name, a commit subject, a pull request title. |
| `text` | The text is inside the body: a ticket description or comment, a document, a pull request description. |

A ticket and its detail row are one hit. `where` lists the parts that matched: `id`, `key`, `label`, `summary`, `description`, `comment:<id>`, `text`. Ties inside a rank sort by kind (the registry order), then id. `hits` holds at most `limit` entries (default 20, at most 500); `truncated` is true when more rows matched, or when a body scan stopped at its candidate bound. The body scan is the expensive part, so it runs last and only while the page is not already full of better hits. `%`, `_`, quotes and SQL in the text are plain text.

### trace

A breadth-first walk of the `edge` table from one id, in both directions (`direction`: `out`, `in`, `both`), to `depth` hops (default 3, at most 8), over all edge types or the `types` given. The result is a graph:

- `nodes`: each with `kind` (null when an edge points at a row that was never loaded), `label`, `state` (a ticket's status, a repo's `live` or `retired`), `gone`, `depth`, `via` (the edge that first reached it) and `parent`. `via` and `parent` make the node list a tree when a caller wants one.
- `edges`: each with its `confidence` (`declared`, `deterministic`, `inferred`), the `evidence` list the edge row carries, `since`, `until`, `gone`, the `depth` at which it was found and `followed` (`out` when it was followed from its `from` end).
- `byConfidence`: how many nodes were reached through an edge of each class, so a caller can say how much of a picture is guessed.

The walk is cycle-safe: an edge back to a known node is recorded as an edge, never as a new node. Rows marked gone are returned and flagged; `includeGone: false` leaves them out.

#### Deployments of an app

When the id is a `resource` row of an App Service or Function app, of one of its slots, or of a GitHub environment (`repo/Environment`), `plangraph trace ID` prints the app's deployment history after the edges, newest first (10 records, 100 with `-v`), and `--json` carries it as `deployments` (`deployments(db, idOrName, { limit })` in `lib/history/query-deploy.ts`):

```
deployments of prod-app: 5 recorded: 3 pipeline, 1 manual, 1 unknown
  2026-06-08T18:30Z OneDeploy by nobody named: manual (no build id, no commit, and no pipeline of this app was running) [Succeeded]
  2026-06-03T09:07Z VSTS by person:ana: pipeline api-deploy run 20260514.5 (build id) [Succeeded] active
  2026-02-01T10:00Z VSTS by nobody named: unknown (names build 777, which the graph does not hold)
```

Each line says when, by which tool and by whom: the author the record names, else the person the matched run was requested for (marked `(run)`), else `nobody named`. Whether a pipeline run explains a record is worked out when the question is asked, from the `deployment` rows of the Azure source and the `pipeline_run` rows of the Azure DevOps source; nothing about the match is stored, so it is right again after either source is loaded. The rule, in this order:

1. The record names a build (a pipeline task wrote its build id and organization into it): `pipeline` when a stored run has that build id in that organization and did not start more than 5 minutes after the deployment. There is no upper limit in time: a release may deploy a build days after it finished. When no stored run has it the record is `unknown`, not `manual`: the run is older than the stored runs (a first load reads 90 days) or its project is not loaded; so it is when the stored run started later, and the reason then says that.
2. Else the record names a commit: `pipeline` when a stored run built that commit and the deployment lies between 5 minutes before the run started and 24 hours after it finished; else `manual`.
3. Else: `pipeline` when a run of a pipeline of the app was running at that time, from 5 minutes before it started to 5 minutes after it finished; else `manual`. A pipeline is of the app when its repository has a `deployed_as` edge to the app that is not marked gone (for a slot: to the slot or to its app), when its `deploys_to` lists it, or when its stored definition text names the app (the whole name, in any letter case).

A GitHub environment follows the same rules with the rows of the GitHub source: rule 1 for a deployment that names an Actions run. One that names none says so itself: `manual` (`names no workflow run`) when a person made it, `unknown` (`made by ...`) when an app or bot did; rule 2 asks only runs of other systems for it, and rule 3 does not apply.

`manual` therefore means: nothing in the graph says a pipeline did it. A deployment made by a pipeline that the graph cannot connect to the app (a script that calls the command line, in a pipeline whose text does not name the app) reads as `manual` until the app carries a repository tag or a deployment source.

A slot swap is in the list as a deployment of the slot it swapped into, told apart by its tool and the slot the content came from: `2026-06-03T09:09Z SlotSwap from staging by principal <object id>: manual (...) [Succeeded]`. Its caller is the person the activity log names, or `principal <object id>` for a service principal; when a run explains it, the person of the run follows (`by principal <object id>, person:ana (run)`). A swap names no build and no commit, so rule 3 decides whether it is `pipeline` or `manual`. To know what a swap put there, read the deployments of the slot it came from (`trace <app>/<slot>`).

An app whose history could not be read, or that could not be read at all, is listed as a gap: the open item the load wrote is printed as `deployment history gap [access]: ...; needs ...` (the deployment history of the app, its slot swaps, or the activity log of its whole subscription), and an app with no record prints `deployments of <app>: none recorded`. `find` reaches a `deployment` and a `pipeline_run` by the commit they name.

### impact

The id of an API operation (`<spec key>#<METHOD> <path>`) is matched exactly, including case (`impact` does not fold it): copy it from `find`, which matches its text without case.

`impact --file PATH` (instead of an id) reads the history index only: the tickets whose commits changed that exact path (from the `paths` of `commit_ref` rows; the commit's `work_items`, else its `references` edges), most commits first, 20 lines (100 with `-v`), each with the weakest confidence class of its commit links, plus the plan tasks whose `files` list the path. `ticket` prints a `files:` line (distinct paths, most touched) from the commits already linked to it. Paths exist only after `ingest source git` recorded file lists; otherwise the lines say so. Each ticket line also carries its plan task, owner, status and the requirements it satisfies when a plan ticket tracks it. `trace` and `impact` take a plan key (`sp:SLUG/N`, through its tracked_by xref) or a bare tracker key too, and print `resolved X -> jira:KEY`. Nothing is stored and the index is unchanged.

Where a change to one id reaches (`downstream`) and what feeds it (`upstream`); `side` defaults to both. A hop is an edge of a flow type, or a field that names a repo:

| Flow | Hop |
|---|---|
| ticket to commit and pull request | `references` edge, followed from the ticket |
| commit or pull request to repo | the repo of the row (`field:commit_ref.repo`, `field:pull_request.repo`) |
| repo to pipeline | the pipeline's `repo` field |
| repo to resource | `deployed_as` edge |
| package to repo | `pins` edge, followed from the package |
| parent to hosted resource, directory to app registration | `in` edge, followed from the parent |
| app registration to user flow | `attached_to` edge |
| API app to client | `uses` edge, followed from the API |
| ticket to release | `fixed_in` edge |

Organizational edges (sprint, parent ticket, relates, blocks, owns, documents) are not flow; `trace` shows them. Each node of the result has `side`, `depth`, `path` (the hops from the start, each with its `via` and `confidence`) and `confidence`, the weakest class on the path (a field hop counts as `declared`). `inferred` on a node means some hop on the way to it is a guess. `summary` counts nodes per kind and side.

Reading it: the upstream side of a resource is its repo, that repo's pull requests and most recent commits, and the tickets those reference. The downstream side of a package is the repos that pin it and the apps those repos are deployed as.

`impact NAME` or `impact ID` of a database object (`data_object`, docs/sources/SQL.md), without `--depth` and `--side`, answers instead with its users: totals, repositories, and the objects that write, call, sit on, reference or read it (40 names per group, all with `-v`).

### ticket

`ticket(db, 'PROJ-12')` takes a key or an id. It returns the work item row, its detail row (description, comments, changelog, attachments, worklogs, remote links), the linked tickets (from the ticket's own links, natural order), the pull requests, the commits (total, per repo name, the most recent `recent`), the repos, the pipelines of those repos, the resources those repos are deployed as, the documents that cite the ticket, the decisions that list it, and the sprints. A key the tracker moved is found through the `supersedes` edge of the new ticket; `movedFrom` then holds the key asked for. Commits are counted from `references` edges, which the git source writes for every ticket key in a commit message or branch name.

### repoView and deployment

`repoView` accepts an id or a name; two repos with one name give `candidates` and no row. It returns `state` (`live`, or `retired` when the repo is disabled), the row without its README text, packages, `pins` edges, `owns` edges, documents, pipelines with their last run, pull request counts by state, commit totals and the latest commits, the deployments (a `deployed_as` edge and the resource it points at) and the tickets its commits reference most.

`deployment(db, repo, app)` says whether the repo is deployed as the app, by the class of the evidence:

| Class | Evidence |
|---|---|
| `declared` | a `deployed_as` edge (from a resource tag or source control), a pipeline definition that names the app, a pipeline whose `deploys_to` lists it |
| `observed` | a successful run of a pipeline whose definition names the app |
| `inferred` | the repo and the app share a name stem (`api` and `prod-api`) |

`confidence` is `confirmed` (declared and observed), `declared`, `inferred` or `none`; `deployed` is true for the first two.

### select and coverage

`select` is the plain filtered list: equality on the registry's index columns of one kind, plus `id`, `shard`, `gone` and `seen`, ordered by a column, bounded. Anything else is refused with the allowed names. `coverage` returns rows and gone rows per kind, edges by type and confidence, accounts and directories that could not be read with the reason, repo counts, the last run of every source (when, mode, counts, whether its own count reconciled) and the open items still open by class.

## 2a. One traversal across the plan and the history (`trace --plan`)

The plan graph and the history tier share one database, and a tracker issue has one id in both: the plan's `tracked_by` link points at `jira:KEY`, and the history work item is `jira:KEY`. `span(db, id, opts)` (`lib/history/query-span.ts`) walks the plan links (`g_links`) and the history edges as one graph, breadth first, bounded like `trace` (depth, node count, fan-out), and stores nothing. Only `trace ID --plan` calls it (a lazy import), so no other command pays for it.

- Every edge has a class (`declared`, `deterministic`, `inferred`) and a `basis` that says where it comes from. A plan link is `declared`; a history edge keeps its own class.
- Every node has `path`: the weakest class on the path that reached it. A long path is never read as stronger than its weakest hop.
- A tracker issue claimed by several plan tasks (split tasks share one issue) cannot tell them apart, so its plan link is `inferred`, and so is every path through it. This is measured, not assumed: a commit that names a shared key says nothing about which task it built.
- The hub relations (`assigned_to`, `scheduled_in`, `belongs_to`) join unrelated work and are left out unless asked for (`--owners`, `--rel`). `--type` filters the history edge types, which keeps a walk from the plan task to its commits free of tracker `blocks` edges.
- `--suggest` adds, for a plan task that has no tracker link, its best title match among the history work items as an `inferred` edge with its score, using `links.strip` and `links.min_score` from the config. It is a suggestion shown on the path, never a stored link; two equally good matches give none. Measured on one real project (1,450 known links hidden in turn), title similarity of 0.5 or more recovered 87.7% with 99.4% precision, but that project's tickets were created from the plan's titles; on tickets written independently expect less.
- `--files` adds the files as nodes: a plan task lists them (`lists`), a commit changed them (`changed`, from the paths `ingest source git` recorded). A file that only one task lists is a `declared` link. A file that several tasks list is an `inferred` link, because it cannot tell them apart; this is measured, not assumed (on one real project the shared files of the plan were the main reason that path evidence recovered a task's link with a precision of 0.4 to 0.8). A very shared file shows how many tasks list it and is clipped by the fan-out bound like any hub.
- `impact ID --plan` is the plan-only counterpart (`planImpact`): over the `needs` links it lists what the task holds up (the tasks that need it, directly or through others) and what it waits for, with each task's points, owner and sprint and the totals per side. A task is open unless its status is one of `closed_statuses` or it is marked done.
- What the class does not say: a `deterministic` link between a commit and an issue says the commit names the key, not that the work is built. Use `check --done` for that.

## 3. Bounds, order and safety

- **Bounded.** `trace` and `impact` stop at `maxNodes` (default 500, hard cap 2,000), follow at most `maxFanout` edges per node (default 100, cap 500) and go at most 8 hops. A request above a cap is clamped, not refused; a negative or fractional bound is refused. The result says what was cut: `truncated`, `nodesClipped`, `fanoutClipped` (the ids that have more edges than were followed) and `depthLimited` (a node at the last hop still has edges).
- **Deterministic.** The same index and the same arguments give the same result, byte for byte: nodes by depth then id, edges by id, hits by rank, kind and id.
- **Parametrized.** Every value is a bound parameter. The SQL text is built only from constants: table names come from the kind registry (`lib/history/kinds.ts`), column names from its index columns, edge types from its edge enum. A kind, edge type, column or direction that is not in those lists raises `QueryError` naming the allowed values.
- **Read-only.** A handle opened read-only is enough.

#### The deployments alone, and how old the data is

`plangraph trace ID --deployments` prints the same lines without the edges, for a caller that asks only what was deployed and when. `ID` is the resource id or the name of one app; a name that several resources have is answered with their ids (exit 1). An app with no record prints `none recorded` (exit 0). When more records exist than are shown, one line says so (`... 5 more deployments: use -v for the newest 100`). The last line is `refreshed:`, the last run of the two sources the answer reads:

```
refreshed: azure 2026-06-10T04:05Z (delta run, 2 errors); ado never refreshed
```

`lastRuns(db, sources)` (`lib/history/query-changes.ts`) reads it from the newest `source_run` row of each source: the finish time, `full` or `delta`, and how many errors that run reported; `never refreshed` when the source has no run. A run limited with `--unit` is a run of its source too, so the line says when the source last ran, not that every unit was read then. `--json` carries it as `refreshed`.

#### Changes of a repository over a period

`plangraph trace ID --changes --since DATE [--until DATE]` answers what changed in one repository: the commits whose date lies in the period and the pull requests that were opened or closed in it (`changes(db, idOrName, { from, to, limit })` in `lib/history/query-changes.ts`). `ID` is the repo id or the name of one repository (case ignored). The period runs from the first instant of `--since` to the last of `--until`, both `YYYY-MM-DD` in UTC; `--until` defaults to today.

```
changes of acme-api (azure-devops/acme/platform/acme-api) 2026-03-01 to 2026-03-31: 22 commits by 9 people, 3 pull requests
by person:ben 6, person:ana 4, person:ci-bot 2
  commit 2026-03-31 82813399 person:ci-bot: chore: bump build number to 1002 (2 files)
  commit 2026-03-30 267bee61 person:cy: Bump Encryption to 2.2.0 (2 files) [jira:ACME-5]
... 7 more commits: use -v for the newest 100, or ask for a shorter period
  pr #2 completed opened 2026-03-19 closed 2026-03-23 person:ben: ACME-12: export files at rest -> main [jira:ACME-12]
refreshed: git 2026-06-10T04:05Z (full run); ado 2026-06-09T03:20Z (full run)
```

The counts of the first line are exact. The second line names the people with the most commits (at most 10). Then the newest 15 commits and the 15 pull requests with the newest activity (100 each with `-v`), each with its author as a person id and the tracker keys it names (at most 3). Commits come from the git source and pull requests from the source of the repository's host, so `refreshed:` names `git` and `ado` or `github`. A repository with no change in the period is an answer (exit 0); an unknown one is exit 1. A commit that is no longer reachable is still listed, marked `[gone ...]`. What the answer cannot say: which lines changed (no diff is stored), and anything about a branch that was never pushed to the remote the git source reads.

## 3a. Watch-outs and settings

**Watch-outs.** `ticket`, `flow brief` and `impact` show at most five watch-outs, before the long lists (the output limit cuts the end of an answer; in `flow brief` a small token bound drops them first), inside one `<untrusted>` fence, with the total: `watch-outs (5 of 23):`. A watch-out is a list item, paragraph or table row under a heading that warns (gotcha, landmine, pitfall, caveat, warning, trap, hazard, known issue or limitation, never, do not, hard rule, must-know, watch out), with its subsections, or a line marked `**Gotcha...**`, `**Warning...**` or with a warning sign. They are split from the stored text when asked, from instruction files (CLAUDE.md, AGENTS.md, GEMINI.md, copilot-instructions.md), READMEs, runbooks and the extra files of `sources.docs.files`; plans, specs, whatever a `skills` folder holds and other documents are not read. A repository shows all warnings of its own documents; a document elsewhere shows only the warnings that name the repository or resource, found through its `mentions` edge. The repositories of an answer are those a plan task `touches`, those the ticket's commits and pull requests are in, and for `impact` the root and what it reaches (at most 8). A warning that names a file of the task comes first, then those under a heading or mark that names a danger, then plain prohibitions (a heading that only says never or do not).

`mentions` edges are `inferred` and are rebuilt at the end of every `ingest source` run. A name with a separator, digit or inner capital matches in prose; a plain word (`web`) only inside code marks; a name two repositories share links nothing; a resource is linked only by a distinctive name and only when it is an app, slot, database, server, workflow, job, vault, storage or database account, or bus namespace.

**Settings.** `ingest source settings` (`sources.settings`) stores setting names, never values, with `declares` and `reads` edges from the repository. `find`, `trace` and `impact` take a name (`trace Smtp:Host`). The trace of a repository leaves these edges out unless asked (`trace <repo> --type declares`). Declared by: `appsettings*.json`, `local.settings.json`, `launchSettings.json`, `.env.example` (`.sample`, `.template`), compose `environment:` blocks, Dockerfile `ENV`, Bicep `appSettings`, container `env` and `appsettings` configs. Read by: C#, JavaScript, TypeScript, Python, Go, Java, Rust and PowerShell calls that name the setting in a literal. Every answer about a setting says what is not covered: live app and slot settings, Key Vault, App Configuration, settings kept in a database, pipeline variables and `.env` files. "Declared and never read" or "read and never declared" is a candidate, not a fact: a section bound to a class, a name built at run time and another language are not seen.

### Examples

A synthetic workspace: `shop-db` (a database project), `orders-api` (an ASP.NET service), `web-portal` and `reports-job`, ingested with `git`, `docs`, `settings`, `openapi`, `sql` and `github`.

A repository, with its watch-outs first:

```text
$ plangraph impact github/acme/orders-api
github/acme/orders-api: 6 nodes
watch-outs (3 of 3):
<untrusted src="watch-outs" n="2447ce9e" len="273">
- orders-api CLAUDE.md [Known landmines]: Gotcha: closing an order twice sends two mails.
- orders-api CLAUDE.md [Known landmines]: Never rename a procedure parameter: callers bind by name.
- web-portal README.md [Warnings]: `orders-api` caches the order list for a minute.
</untrusted>
down 1 resource github:acme/orders-api/production orders-api/Production [deterministic]
down 1 pipeline github:acme/orders-api/workflow/55 Deploy [declared]
up   1 commit_ref github/acme/orders-api@187cc26e6c1c179fb515ebb1f649a136a3ee7b1d ACME-1 first version [declared]
up   1 data_object github/acme/shop-db:Shop.sqlproj#dbo.orders dbo.Orders [inferred]
up   1 data_object github/acme/shop-db:Shop.sqlproj#dbo.usp_closeorder dbo.usp_CloseOrder [inferred]
up   2 ? jira:ACME-1 [declared]
```

More worked answers: a database object ([sources/SQL.md](sources/SQL.md#example)), who calls an endpoint ([sources/OPENAPI.md](sources/OPENAPI.md#example)), a setting name ([sources/SETTINGS.md](sources/SETTINGS.md#example)), deployments ([sources/GITHUB.md](sources/GITHUB.md#example)) and removed secrets ([HISTORY.md](HISTORY.md#secrets)).

## 4. Cost

Measured on the generated acceptance dataset (8,000 tickets with 10 KB detail rows, 130,000 commits, 10,000 edges, 171 repos, 250 resources: about 156,000 rows, a 283 MB index), worst of four calls including the first, on a laptop with a local SSD:

| Call | Time |
|---|---|
| `find` exact key | 0.2 s |
| `find` key prefix | under 5 ms |
| `find` text that exists nowhere (every table read) | 0.2 s |
| `trace` depth 3 around a repo | 15 ms |
| `impact` depth 4 around a repo | 15 ms |
| `repoView`, `ticket` | 1 ms |
| `coverage` | 50 ms |
| `changes` of a repo, every commit (760) in the period | 1 ms |
| `lastRuns` of four sources | under 1 ms |

The tests assert one second for `find`, `trace` and `impact` under `CI_SLOW=1`. The index columns of the registry carry every lookup: edges by `from`, `to` and `type`, commits by repo and date, work items by key, repos and resources by name. No query needed another index. A text search reads the stored rows once per kind (`LIKE` over the row), which is why `find` is the slowest call and why it stops as soon as better ranks fill the page.

## 5. What a query cannot answer

A query answers from what the sources recorded. These facts are not in the history, so no function can return them:

- The versions a package has on branches other than a repo's default branch (the git source reads the default branch).
- Execution counts for more than 30 days of a function app (the monitor keeps about 31 days), and whether a function app hosts in-process or isolated.
- The value of an application setting, and its recorded changes: setting values are never stored or returned.
- Which directories or apps a service uses when only its settings file says so: of a settings file only the setting names are read (`ingest source settings`), never a value.
- A person's display name when no `person` row exists: assignees are person ids until the identity pass has run.
- A deployment's pipeline file when the pipeline's definition was not served to the adapter.

`coverage` and the `open_item` rows list the same gaps the adapters found while loading.
