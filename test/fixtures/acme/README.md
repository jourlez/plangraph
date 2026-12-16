# acme: the synthetic test organization

A small, seeded, fully synthetic organization for testing adapters and the seven acceptance queries without any company data.
Nothing here is real: names, ids, hosts and text are invented. The clock is fixed (`ACME_ASOF` = 2026-06-15T00:00:00Z, day 0 = 2026-03-02).

Everything is produced by `test/helpers/acme.ts`. The JSON files in this folder are its checked-in output (never edit them by hand):
regenerate with `node -e 'import("./test/helpers/acme.ts").then(m => m.writeAcmeFixture("test/fixtures/acme"))'`.
`test/acme-fixture.test.ts` fails if a file drifts from a fresh render, if two runs differ, or if a forbidden string appears.

Generator functions: `buildAcme()` (the world), `renderAcmeFixture()` / `writeAcmeFixture(dir)` (the files below), `buildAcmeRepos(dir)` (the two git repositories,
built into a temp dir by the tests, never committed), `computeExpected(world)`, `deployedAs(world, repo, app)`, `searchPage` / `issueChangelogPage` / `pageByToken` / `jiraIssue` (paging and lookup helpers).

## Files

| Path | What it is | Shape |
|---|---|---|
| `jira/issues.json` | 61 work items in `ACME` and `WEB` (Jira Cloud REST v3 issue payloads: ADF description plus `_markdown.description`, issuetype with hierarchyLevel, status category, resolution, priority, people with accountId, labels, components, fixVersions, versions, parent, subtasks, issuelinks in both directions, Sprint `customfield_10020`, Story Points `customfield_10026`, attachments of image, video and text, watches, comment page). `movedKeys` lists the moved-key gap: `ACME-17` is missing from the sequence and became `WEB-20`. | recorded-style |
| `jira/comments.json` | The comment endpoint payload per key (`byKey`) and a markdown variant per comment id (`markdownByKey`). | recorded-style |
| `jira/changelogs.json` | Full histories per key, oldest first. `ACME-30` has 130 entries; everything else at most 100. | recorded-style |
| `jira/search-first-page.json` | First page of a search with `expand=changelog` and `nextPageToken`; `ACME-30` shows 100 of 130 histories (truncation). | recorded-style |
| `jira/remotelinks.json`, `worklogs.json` | Remote links (pull requests, one wiki page) and worklogs. | recorded-style |
| `jira/projects.json`, `boards.json`, `sprints.json`, `versions.json`, `statuses.json`, `workflows.json`, `fields.json`, `issuelinktypes.json` | Projects, boards, sprints per board, releases, statuses per issue type, workflows, field catalog (id, name, custom, schema), link types. | recorded-style |
| `ado/*.json` | Azure DevOps: projects, repositories (one disabled = retired), pull requests (with linked ticket refs), threads, pipeline definitions, runs, and `repo-manifests.json` (files of repos that are not built as git repos). | **assumed** |
| `azure/subscriptions.json`, `resources/<sub>.json`, `sites/<app>.json`, `metrics/<app>-30d.json` and `-90d.json` | ARM listing, per-app site, web config, app settings and functions, Monitor `FunctionExecutionCount` daily totals. `resources/classic.json` is the unreadable subscription (`AuthorizationFailed` error body). | **assumed** |
| `azure/recorded-settings.json` | Recorded states of production settings (query 7). | **assumed** |
| `entra/directories.json`, `entra/<dir>.json` | Directories `retail`, `wholesale`, `help` (brands) and `retail-test`, `sandbox` (test): applications (spa, api, native, help-desk, system) with client ids, sign-in audience, redirect URIs, `nativeAuth`, required permissions; service principals with flags; consented permission grants; user flows with attached apps; Conditional Access policies. | **assumed** |
| `identity-truth.json` | Ground truth of people: Jira account ids, names and emails, including the person with two names and two emails, a bot and an external identity. | n/a |
| `expected.json` | Answers to the seven queries, computed by `computeExpected`. | n/a |

Files marked **assumed** carry a top-level `"_shape": "assumed"` (documented Azure Resource Manager, Monitor, Azure DevOps and Graph shapes from knowledge, not from a recorded probe).
When recorded payloads exist under `test/fixtures/history/recorded/<ado|azure|entra>/` the generator should be changed to match them and the marker dropped.
Pipeline run `version` and pull request commit ids in `ado/` are derived hashes, not real git hashes of the built repositories.

## Git repositories (built by `buildAcmeRepos(dir)`)

- `acme-api`: .NET style. `src/Acme.Api/Acme.Api.csproj` (net6.0, pins `acme.Services.Encryption` 2.4.1 on `main`), `CODEOWNERS`, `docs/adr/0001..0004`, `docs/superpowers/plans/2026-04-15-acme-5-encryption-upgrade.md`, `azure-pipelines.yml` (deploys `prod-acme-api`), `src/Acme.Api/appsettings.json` (two sign-in directories). 38 commits, 5 branches (an unmerged `feature/ACME-5-encryption-v3` pinning 3.0.0-beta.1 on net8.0), 2 merges, 3 tags.
- `acme-web`: Node, `package.json` and a lockfile stub, no .NET. 24 commits, 3 branches, 2 tags.
- Commit subjects or bodies name tickets (`ACME-n`, `WEB-n`). Authors: Ana Torres under two names and two emails, Dara Novak and Chen Wei with two emails, one bot (`acme-ci[bot]`), one external (`Pat Vendor`).

## The seven acceptance queries

| # | Query | Where the answer comes from |
|---|---|---|
| 1 | Repos pinning `acme.Services.Encryption`: version, framework, live or retired | `.csproj` files of the default branch (`simulateRepo` files, `ado/repo-manifests.json` for repos not built as git), state from `isDisabled` in `ado/repositories.json`; stale pins on other branches listed under `otherBranches`. |
| 2 | Production apps on net6 in-process with 30-day executions | `azure/sites/*.json` (tag `env=prod`, kind `functionapp`, `FUNCTIONS_WORKER_RUNTIME=dotnet` is in-process, `netFrameworkVersion=v6.0`) and summed `azure/metrics/*-30d.json`. `prod-acme-etl` is dormant (0 in 30 days, activity in 90). `coverageGaps` names the unreadable subscription. |
| 3 | Everything connected to `ACME-5` and `WEB-3` | Jira comments count and links, `ado/pullrequests.json` `workItemRefs`, commits naming the key in both repos, ADR and plan files naming the key. |
| 4 | Is `acme-api` deployed as `prod-acme-api` | `azure-pipelines.yml` `appName` (declared), a succeeded prod run on `main` in `ado/pipeline-runs.json` (observed), resource tag `repo=acme-api` (declared), the name stem (inferred). Class `confirmed`. `control` shows `acme-web` has none. |
| 5 | Tickets mentioning "encryption" in text or comments, with assignees | `jira/issues.json` summary and `_markdown.description`, `jira/comments.json` markdown. `ACME-9` matches only through a comment; `ACME-38` is unassigned. |
| 6 | Sign-in directories and apps used by the API | `appsettings.json` of `acme-api` (tenant and client ids), resolved to `entra/<dir>.json`, cross-checked with app settings of `prod-acme-api`. Uses retail and wholesale, not help. |
| 7 | Recorded production setting state | `azure/recorded-settings.json`: latest `Encryption__Mode` of `prod-acme-api`, compared with `sites/prod-acme-api.json`. |
