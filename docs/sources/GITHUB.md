# The github source

Read-only adapter behind the source port (`lib/sources/port.ts`, code in `lib/sources/github/`). It reads the pull requests, environments and deployments of the repositories you list. Only `GET` requests to `https://api.github.com` are possible; redirects are not followed.

## Settings (`sources.github`)

```json
{"sources": {"github": {"repos": ["acme/orders-api"], "token_env": "ACME_GH_TOKEN", "since": "2026-01-01"}}}
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `repos` | list of `owner/name` | required | the repositories to read |
| `token_env` | environment variable name | required | the variable that holds the token. The token itself is refused as a value |
| `since` | date or time, such as `2026-01-01` | none | ignore pull requests last updated before it. Does not apply to deployments |
| `tracker` | tracker name | `sources.git.tracker`, else `jira` | the tracker the ticket keys belong to |
| `deployments` | boolean | `true` | read environments and deployments |
| `max_deployments` | 1 to 5000 | 500 | newest deployments read per repository |

## Permissions

A repository is read only after `plangraph setup connect github --repo owner/name` (or `setup trust github:owner/name`); an untrusted one is refused with that command and nothing is requested. The token needs **read** access to Pull requests, and for deployments to Deployments and Actions (a fine-grained token: those repository permissions as read). It is read at the first request, sent only in the `Authorization` header, and never printed, logged or written.

## What is read

| Request | Rows |
|---|---|
| `GET /repos/{owner}/{repo}/pulls?state=all` | `repo`, `pull_request`, `references` edges to ticket keys and to the merge commit |
| `GET /repos/{owner}/{repo}/deployments` and `.../deployments/{id}/statuses` | `deployment` |
| `GET /repos/{owner}/{repo}/environments` | `resource` of type `github/environment`, `deployed_as` edges |
| `GET /repos/{owner}/{repo}/actions/runs/{id}` | `pipeline`, `pipeline_run` for a run a deployment names |

Two units per repository, `prs:owner/name` and `deployments:owner/name` (`--unit` takes either). Pull request text is untrusted: control characters are stripped and long text is capped. Review threads, commits and changed files of a pull request are not read. A deployment's `payload` is never stored. How deployments are interpreted (which one is live, who made it) is in [INTEGRATIONS.md](../INTEGRATIONS.md#github-deployments-and-environments).

## Example

```text
$ plangraph trace orders-api/Production --deployments
deployments of orders-api/Production: 2 recorded: 1 pipeline, 0 manual, 1 unknown
  2026-06-03T10:00Z github-actions by person:tracker-0904c691: pipeline Deploy run 12 (build id) [success] active
  2026-06-02T10:00Z github-actions by person:tracker-0904c691: unknown (made by github-actions, which names no workflow run) [success]
refreshed: github 2026-06-10T04:00Z (full run)
```

A GitHub login is a person of the system `tracker` with no name or email, so it merges with another identity only through an equal login; otherwise tie them with `identity.merge` ([CONFIG.md](CONFIG.md#identity)).

## Limits

| Limit | When it is hit |
|---|---|
| 100 pages of pull requests (10,000) | an error in the unit; no watermark, nothing marked gone |
| `max_deployments` | a `limit` open item; older deployments are not read |
| 1,000 environments | a `limit` open item |
| a second page of statuses of one deployment | only the first 100 are read; a `limit` open item |
| statuses older than 90 days | GitHub no longer keeps them: the deployment has no state, a `limit` open item |
| an answer over 32 MiB, or 30 seconds | an error in the unit |

## Errors and what to do

| You see | Do this |
|---|---|
| `the environment variable X is not set or is empty` | set it in the shell that runs the command |
| an `access` open item: `GitHub answered 401/403/404 for ...` | give the token the read permission named, or check the repository name |
| a rate limit message with a reset time | run again after that time; nothing is retried, the next run continues |
| `refused ...: not trusted yet` | run the command it prints |
