# Azure DevOps source (`lib/sources/ado/`)

Reads one Azure DevOps organization, read-only, and produces row drafts of the history kinds `project`, `repo`, `pipeline`, `pipeline_run`, `pull_request` and `edge`. It does no I/O of its own: every request goes through an injected client (`azRunner(proof, deps).get` from `lib/fetch/az.ts` for a trusted `ado:ORG` target, a fake in tests), and every row goes to an injected `HistorySink`. Authentication, the host allowlist, GET-only and the refusal of secret paths are `lib/fetch/az.ts` (see `docs/AZURE.md`).

```ts
import { adoSource } from '../lib/sources/ado/index.ts';
const ado = adoSource({ org: 'ORG', get: azRunner(proof, deps).get, projects: ['platform'], watermark: (unit) => stored[unit] });
for (const unit of await ado.plan(ctx)) { const run = await ado.load(unit, sink, ctx); /* run.watermark, run.openItems, run.errors */ }
```

## Settings

```json
{
  "sources": {
    "ado": {
      "org": "acme-org",
      "projects": ["Platform"],
      "caps": { "recent_runs": 100 },
      "keys": { "ignore": ["UTF", "SHA", "CVE"] }
    }
  }
}
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `ado.org` | text (letters, digits, hyphens, at most 50) | required | the organization |
| `ado.projects` | list of project names, as the organization spells them | every project the login can list | only these are read |
| `ado.branch_stats` | boolean | `true` | read the branch statistics of each repository (one request each) |
| `ado.definitions` | boolean | `true` | read the YAML text of each pipeline (one request each) |
| `ado.caps.threads` | integer, 1 to 100 times the default | 100 | threads kept per pull request |
| `ado.caps.comments_per_thread` | integer, same range rule | 100 | comments kept per thread |
| `ado.caps.comment_chars` | integer, same range rule | 4000 | characters kept per comment |
| `ado.caps.commits_per_pr` | integer, same range rule | 500 | commit ids kept per pull request |
| `ado.caps.recent_runs` | integer, same range rule | 50 | runs listed on the pipeline row |
| `ado.caps.definition_bytes` | integer, same range rule | 262144 | characters of pipeline YAML kept |
| `ado.caps.description_chars` | integer, same range rule | 100000 | characters of a pull request description kept |
| `ado.keys.pattern` | regular expression | `\b[A-Z][A-Z0-9]+-\d+\b` | what a ticket key looks like in branch names, titles, descriptions and commit messages |
| `ado.keys.tracker` | text | `jira` | the tracker of those keys |
| `ado.keys.ignore` | list of prefixes | `UTF`, `ISO`, `SHA`, `CVE`, `RFC`, `TLS`, `SSL`, `AES`, `MD`, `HTTP`, `NET`, `PEP` | prefixes that are never keys. A list you give replaces this one |

## Permissions and consent

```text
az login
plangraph setup connect ado --org acme-org
plangraph ingest source ado
```

The signed-in Azure CLI account needs read access to the projects: code (repositories, pull requests, policies) and build (pipelines and builds). The organization must be trusted on this machine (`ado:acme-org`); without that the step is skipped as refused and no token is asked for (docs/AZURE.md).

## Units

| Unit id | What a load writes |
|---|---|
| `project:NAME` | the `project` row, every `repo` row of the project (with branch statistics, branch policies and pipeline ids), every `pipeline` row (with YAML text and run summaries), one `pipeline_run` row per finished build of the last 90 days |
| `prs:NAME/REPO` | every `pull_request` row of the repository and the `edge` rows of those pull requests |
| `denied:ORG` | no rows: `plan` returns it when the project list could not be read (401, 403 or 404), and its load is one `access` open item. Any other failure (the network, a server error) fails the source with its message |

A disabled repository has no `prs:` unit (its pull request endpoints answer 404); its `repo` row carries `disabled: true`.

A repository without a branch (the list gives it no `defaultBranch`: nobody has pushed to it, or only tags) is a warning, not an error. Its `repo` row is written without branch statistics, which are not asked for (the service answers 400 `VS403403` there), and the project load adds one open item `{class: 'gap', subject: <repo id>}`. The load stays complete, `run.errors` stays empty and the command exits 0. The open item closes on the first full load after a branch was pushed.

`plan(ctx, only)` with unit ids (`ingest source --unit`) returns those of them that exist, in the same order, from one request per project named: `GET _apis/projects/NAME` for a `project:` unit and the project's repository list for its `prs:` units. It never reads the project list, so there is no `denied:` unit: a project that answers 404 has no unit, and any other failure (401, 403, a network error) is the `error` of the units it was asked for: they are not loaded, the source run names the error and the command exits 1, and the units of the other projects load. A project or repository typed in another case than the organization's has no unit.

## Ids

| Kind | Id |
|---|---|
| project | `azure-devops:ORG/PROJECT` |
| repo | `azure-devops/ORG/PROJECT/REPO` |
| pipeline | `azure-devops:ORG/PROJECT/pipeline/DEFINITION_ID` |
| pipeline_run | `azure-devops:ORG/PROJECT/run/BUILD_ID` |
| pull_request | `<repo id>#<number>` |
| edge | `<type>\|<from>\|<to>` |

Repository ids (and so pull request ids) are lower case, as the git source writes them, so the two sources have one row per repository. The ids of projects and pipelines keep the spelling of `ado.org` and of the project. Before 4.8.2 the repository ids kept it too: a load marks those rows gone (a repository with any of them is read whole once).

## What is read (api-version 7.1, all GET)

| Endpoint | Used for |
|---|---|
| `_apis/projects`, `_apis/projects/NAME` | units, project row (`$top`/`$skip`) |
| `PROJECT/_apis/git/repositories` | repo rows, repository guid lookup |
| `.../repositories/ID/stats/branches` | `branches {count, stale_90d, protected}`, `last_commit` (default branch head) |
| `PROJECT/_apis/policy/configurations` | `repo.policies.items` (project-wide and repository-scoped), `branches.protected` (enabled and blocking, exact name or `prefix/*`) (`continuationToken`) |
| `PROJECT/_apis/pipelines`, `PROJECT/_apis/build/definitions/ID` | pipeline name, repository, `yaml_path`, `triggers` |
| `.../repositories/ID/items?path=YAML&includeContent=true` | `pipeline.definition` (YAML text, 256 KiB cap) |
| `PROJECT/_apis/build/builds?statusFilter=completed&minTime=NOW-90d` | `runs` (30 and 90 days), `recent_runs` (last 50), by finish time (`continuationToken`); every build of the answer is also one `pipeline_run` row |
| `.../repositories/ID/pullrequests?searchCriteria.status=...` | pull request list (`$top`/`$skip`, 1000 a page) |
| `.../pullrequests/N/threads`, `/commits`, `/workitems` | `threads`, `comment_count`, `commit_shas`, linked work items |

Never requested: variable groups, service connections, secure files, tokens (`lib/fetch/az.ts` refuses these paths as well). Of a build definition only the name, folder, queue status, repository reference, YAML file name and trigger types and branch filters are copied: its `variables` are never copied. Policy settings are copied without their scope list; none of the policy types read carries a credential.

## Rows

- **repo**: `host`, `org`, `project`, `name`, `url`, `default_branch`, `disabled`, `size_bytes`, `last_commit`, `branches`, `pipelines`, `policies`. The adapter does not know `commit_count`, `contributors`, `build`, `packages` or `readme_text`: the git source writes them. A sink that replaces a whole row on `put` must merge fields from different sources by id.
- **pipeline**: `runs` is two windows `{window_days: 30|90, total, succeeded, failed, last_run, last_result}`; `x["ado.success_rate_30d"]` and `x["ado.success_rate_90d"]` are succeeded divided by total (absent when there were no runs). When builds could not be read, the row has no `runs` at all (never a wrong zero). `x["ado.queue_status"]` is `enabled`, `paused` or `disabled`.
- **pipeline_run**: one row per finished build the builds list returned: `pipeline`, `project`, `org`, `build` (the build id), `number`, `result`, `started`, `finished`, `commit` (`sourceVersion`, when it is a commit hash), `branch`, `reason`, `requested_for` (a person id from `ctx.person`). A build the paged list returns twice is one row and counts once in the totals. The rows are what a deployment record is matched against (`docs/QUERY.md`, "Deployments of an app"), so they are written with `complete: false` and never marked gone: a run that has left the 90 days, or the last 50 of its pipeline, is still a fact. Classic releases are not read (their API is on another host, which the client does not contact); a deployment made by one names the build it deployed, and that build is matched.
- **pull_request**: `state` is the raw status (`active`, `completed`, `abandoned`); `author` and each reviewer are person ids from `ctx.person` (group reviewers are skipped); `source_branch`/`target_branch` without `refs/heads/`; `closed`; `threads` (system comments and deleted ones dropped); `comment_count` counts every real comment even when `threads` is capped; `commit_shas`; `merge_commit`. `x['ado.comment_text_truncated']` and `x['ado.description_truncated']` mark a text cut at its cap. `x["ado.is_draft"]`, `x["ado.merge_status"]`, `x["ado.threads_truncated"]`, `x["ado.commits_truncated"]` appear when true or known. Caps (`AdoOptions.caps`): 100 threads, 100 comments a thread, 4,000 characters a comment, 500 commits. What is cut from the stored pull requests of a repository (threads left out for the size of a history file or past the cap, comments, comment text, commits, description) is one `limit` open item, `pr-cuts:<repo id>`, that names the pull requests (30 of a kind, then a count). It is read from the stored rows, so a delta run still names the older ones.
- **edge** (type `references`, `confidence_history` empty: the link pass owns it):
  - pull request to work item. A link the source states (the `workitems` endpoint, or `workItemRefs` on the pull request) is `deterministic` with evidence `pr_link`; a key found only in the source branch (`branch_name`), the title or description (`name_match`) or a commit message of the pull request (`commit_key`) is `inferred`. A work item named by a link and also in the text keeps both kinds of evidence on one edge. Only the id of a linked work item is read, not its text. Azure Boards ids are `azure-boards:N`; tracker keys are `jira:KEY` (`keys.tracker` and `keys.pattern` change this).
  - pull request to commit: every commit of the pull request, `deterministic`, evidence `pr_link`. The `commit_ref` row itself comes from the git source and may not exist (the edge then points at a commit that is not stored).
- Branch policies are attributes of the repo row, not edges: no edge type fits a policy.

Secrets found in pipeline YAML, comments and descriptions are removed before the text is cut and stored (docs/HISTORY.md, Secrets).

## Limits

| Limit | What happens past it |
|---|---|
| the builds of the last 90 days, 100 pages of 1000 per project | the load of the project names an error: no `runs` on its pipeline rows, no `pipeline_run` rows, nothing marked gone |
| the caps above | text or lists are cut; cuts to pull requests are one `limit` open item, `pr-cuts:<repo id>` |
| an answer larger than 256 MiB | a `limit` open item; the rows that need the answer are left out, nothing is marked gone, no watermark passes a pull request list that was too large |
| 4 units, 12 requests and 6 pull requests at a time; 120 s per request; 429 retried with `Retry-After` (at most 4 times, a wait over 120 s stops) | a request that still fails is in `errors` |
| a history file of one month is full | the sink trims the largest rows; `pr-cuts` names pull requests left without threads |

## Errors and what to do

| What you see | What to do |
|---|---|
| `plangraph setup connect ado --org ...` in a refused step | the organization is not trusted: run that command |
| `access` open item (`Read access to ... of the project`) | give the signed-in account that access, or list only the projects it can read in `ado.projects` |
| `denied:ORG` with an access item | check `az login`, the account's tenant and the spelling of `ado.org` |
| an `errors` line `<unit>: <what>: <code> <status>: ...` | that part failed; the run keeps the old rows and watermark, so run again |
| `gap` open item "has no branch" | push a first branch or remove the repository |

## Example

After `plangraph ingest source ado`, one pipeline of a synthetic organization is a row like this (shortened):

```json
{"kind":"pipeline","id":"azure-devops:acme-org/Platform/pipeline/12","name":"api-ci","repo":"azure-devops/acme-org/platform/api","yaml_path":"/azure-pipelines.yml",
 "runs":[{"window_days":30,"total":8,"succeeded":7,"failed":1},{"window_days":90,"total":21,"succeeded":18,"failed":3}],
 "x":{"ado.success_rate_30d":0.875,"ado.success_rate_90d":0.857,"ado.queue_status":"enabled"}}
```

## Incremental loads and gone

`AdoOptions.watermark(unitId)` returns the watermark of the last complete load. A `prs:` unit with a watermark reads the open pull requests plus those closed at or after it (`searchCriteria.queryTimeRangeType=closed`), writes with `complete: false` and never marks anything gone. The run returns the next `watermark` (the load start minus `overlapMs`, default one hour) only when nothing failed. `full: true` ignores watermarks.

A full load whose every request succeeded passes `complete: true` to `put` and marks stored ids it did not see as gone (`repo` and `pipeline` per project prefix; `pull_request` and its `edge` rows per repository). Any error, any unreadable endpoint, any excluded draft makes the load partial: `complete: false` everywhere, nothing marked gone, no watermark.

## Reconciliation

`run.expected` is the source's own count: for a project, 1 plus the listed repositories plus the listed pipelines; for a repository, the pull requests its list returned. `run.fetched` is the rows of those kinds that passed `validateRow(kind, row, {draft: true})`. A draft that fails is left out and named in `run.excluded`, so a mismatch is visible and blocks gone-marking.

## Access

A 401 or 403 never throws. Each becomes an `OpenItemDraft` `{class: 'access', subject, text, needs}` (once per subject and need), the load continues with what it can read, and `run.complete` is false. Other failures (network, bad JSON, rate limit stop, paging stop) go to `run.errors`. A 404 on branch statistics or a YAML file is expected (disabled repository, YAML in another repository) and not an error.

## Tests

`test/sources-ado-runs.test.ts` (the `pipeline_run` rows), `test/sources-ado-map.test.ts` (mappers against `test/fixtures/history/recorded/ado/`) and `test/sources-ado-load.test.ts` (end to end on `test/fixtures/acme/ado/` through the real `makeAzClient` with a fake `fetch`, helper `test/helpers/ado-world.ts`). The acme ADO shapes are marked assumed; the recorded ones are real. The build definition detail, the build list with `definition.id`, the `items` content answer and the branch statistics values in the helper are built from documented shapes, not recorded: a live read-only probe should confirm them.
