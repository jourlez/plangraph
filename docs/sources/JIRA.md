# The Jira source

`lib/sources/jira` reads Jira Cloud into the history tier (docs/HISTORY.md). It is a source adapter: it reads, maps what it reads to row drafts and hands them to a sink. It never writes to Jira, never stores a credential and never touches storage itself.

## Settings and permissions

```text
plangraph setup connect jira --host acme.atlassian.net --jql "project = ACME" --alias acme
plangraph ingest source jira
```

```json
{ "sources": { "jira": { "projects": ["ACME", "WEB"], "jql": "cf[10045] = \"Acme\"", "overlap_minutes": 30 } } }
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `jira.site_url` | `https://` origin | the address of the alias | the address used for browse links; required in scoped mode |
| `jira.projects` | list of project keys | the projects the query names, else every project the account can read | only these projects are loaded |
| `jira.jql` | JQL condition without `ORDER BY`, at most 1000 characters | the query of the connected alias | narrows every issue search |
| `jira.remote_links` | boolean | `true` | read the remote links of each issue |
| `jira.reconcile` | boolean | `false` | in a delta read, also find moved and deleted issues |
| `jira.overlap_minutes` | 0 to 1440 | 10 | minutes subtracted from the watermark |

The site must be trusted and connected on this machine, and the credentials are those of the alias (docs/JIRA.md). The account needs to browse each project; see below for workflows.

## What it reads

Every read is a GET (or one of the two read-only POSTs, `search/jql` and `search/approximate-count`) on the allowlist in `lib/jira/client.ts`. Reads run one after the other. A 429 is waited out by the client: it sleeps at least the `Retry-After` time (through the injected sleep), tries at most 4 times more and stops when the wait is longer than 120 seconds or the quota is used up.

| Read | Path | Used for |
|---|---|---|
| search | `POST /rest/api/3/search/jql` (`nextPageToken`, no total) | work items, with `fields=*all` and `expand=changelog` |
| count | `POST /rest/api/3/search/approximate-count` | `SourceRun.expected` |
| issue | `GET /rest/api/3/issue/{key}` | checking a stored key that search no longer returns |
| changelog | `GET /rest/api/3/issue/{key}/changelog` | only when the search answer holds fewer histories than its total |
| comments, worklogs | `GET /rest/api/3/issue/{key}/comment`, `/worklog` | only when the search answer holds fewer than its total |
| remote links | `GET /rest/api/3/issue/{key}/remotelink` | every issue (the search answer does not carry them); `remoteLinks: false` turns it off |
| catalogs | `GET /rest/api/3/field`, `/status`, `/workflows/search` (`expand=values.transitions`) | field, workflow rows, status categories |
| projects | `GET /rest/api/3/project/search`, `/project/{key}/versions` | project and release rows, the plan |
| boards, sprints | `GET /rest/agile/1.0/board`, `/board/{id}/sprint` | board and sprint rows |
| users | `GET /rest/api/3/user/search` | on the allowlist for callers; the adapter itself reads users from the issues |

Cloud only. A Data Center client is refused when the source is created.

Reading workflows takes more than browsing: Jira wants Administer Jira, or Administer projects or View (read-only) workflow on the project. A refused list (403 or 401), an empty one, and a status reference the answer does not list are each a `gap` open item of the subject `jira-workflows:<tenant>`, not an error; the stored workflow rows stay. Any other failure is an error.

## Units and kinds

`plan` returns one `catalog` unit (field and workflow rows) and one `project:<KEY>` unit per project (project, release, board, sprint, work_item, work_item_detail and edge rows). People are never written as rows: each user is passed to `ctx.person` and rows name the returned person id.

| Kind | Id | Notes |
|---|---|---|
| work_item | `jira:<KEY>` | `src.field_ids` maps custom field display names to ids; `derived` holds time in status, cycle time and reopen count from the change history; `x["jira.former_keys"]` lists keys it had before a move |
| work_item_detail | `jira:<KEY>` | description, every comment, every change history entry, attachments, worklogs, remote links, `media_refs` |
| sprint, board, release, project, workflow, field | `jira:<native id>` or `jira:<KEY>` | releases do not carry `work_items`: the `fixed_in` edges are the list |
| edge | `<type>\|<from>\|<to>` | `blocks`, `duplicates`, `relates` from issue links; `parent_of` from parent, epic and sub-tasks; `in_sprint`; `fixed_in`; `references` from remote links (an Azure DevOps pull request gets its history id, any other address `url:<address>`); `supersedes` from a moved key to the old key. Evidence is `declared` and the same from both sides of a link, so an edge seen twice is one row |

Every draft is checked with `validateRow(kind, row, { draft: true })` before it is handed over. A draft that fails is not written; the run records the problem in `errors`.

## Rich text

`adfToMarkdown` (lib/sources/jira/adf.ts) converts Atlassian Document Format to markdown deterministically. The name and version, `adf-md/1`, go in `src.conv` of the work item and detail rows; any change to its output bumps the version. Text is kept as written (markdown characters are not escaped). Inline media become `![media:<attachment id>]`: the media node is matched to an attachment by its id, then by its alt text against the file name, and otherwise keeps its own id. Node types the converter does not know keep their text and are listed in an open item.

## Attachments

Rows keep metadata only: id, file name, size, mime type, author, time, content address and a class (`image`, `video`, `text`, `other`). Images and videos are never mirrored. Text attachments are marked for mirroring (`x["jira.mirror_pending"]` on the detail row, one open item per project) but their content is not downloaded: Jira answers a content request with a redirect to a media host, and the adapter does not follow redirects. Mirroring needs a separate step that fetches through a strict allowlist of media hosts and validates every redirect.

## Modes

- Full (default): every issue of the project. When the read is clean (no error, no page bound reached), the adapter compares the stored ids (`sink.existingIds('work_item', 'jira:<KEY>-')`) with what Jira returned. For each stored id that was not returned it asks Jira for the key: a 404 means deleted, an answer under another key means moved. Both are marked gone (`work_item` and `work_item_detail`) and listed in `SourceRun.excluded`; a move also writes the `supersedes` edge. A key Jira still has is left alone and reported as an open item; but with a `jql` condition it is marked gone, because it left the scope.
- Delta: pass `since` (an ISO time or a function of the unit id). Only issues with `updated >=` the watermark, minus `overlapMinutes` (default 10), are read; the time is written in the user's time zone with minute precision (when the zone is unknown, UTC and one more day of overlap). Nothing is marked gone unless `reconcile: true`, which adds one key-only pass over the project first. `source.watermark(unitId)` returns the newest `updated` of the last clean load.
- A load with any error never marks anything gone, so a partial read cannot remove rows.

## A saved result

`plangraph ingest source jira --saved FILE...` loads issues another tool already fetched (the answer of the Atlassian connector, or of a REST search, written to a file) through this same adapter and the same mappers: `lib/sources/jira/saved.ts` stands where the client is and answers the adapter's reads from the file. It sends nothing, reads no credential and needs no trusted site. The rows are filed under the alias `jira.tenant` names, the site address comes from the `webUrl` of the issues (else `sources.jira.site_url`), and `sources.jira.projects` still limits the projects.

Accepted shapes: `{issues: {nodes: [..]}}` (the connector), `{issues: [..]}`, `{nodes: [..]}`, a bare array, one issue. The connector nests custom fields under `fields.customFields` by display name, each `{id, value}`: they are put back under their ids, and the names are the field catalog of the run (the Sprint field is the entry named `Sprint`, story points `Story Points` or `Story point estimate`, the epic `Epic Link`). An issue's `changelog.histories`, `fields.comment.comments` and `fields.worklog.worklogs` are the whole list unless their `total` is higher. The copies of an issue that is in the input more than once are applied oldest first, each under the rules below, so an old full copy beside a newer slim one overwrites nothing that was stored between them. A copy without an `updated` counts as the oldest and is left out when the issue is stored.

An issue needs a summary, a status, a created and an updated time to become a row. Given the same issues with every field, their comments and their change history, the work item, detail, sprint, edge and person rows are the ones a read with a token writes (`test/jira-saved-loader.test.ts` compares them row for row).

Issues whose `webUrl` names another site than `sources.jira.site_url`, or issues of two sites in one run, are refused (exit 2) and nothing is written.

These rules keep a partial file from damaging what is stored (`lib/sources/jira/keep.ts`):

- A copy older than the stored row (`updated`) is not stored at all: not the row, its detail, its links or its sprints.
- A field an issue does not carry keeps its stored value. A field that is present, even `null` or an empty list, replaces it. Custom fields follow this rule one by one, by field id. An empty Epic Link says nothing about the parent.
- A comment, worklog or change history list the file cuts short is merged into the stored one by id, and the count is the one Jira reports. Time in status, cycle time and the time the status was entered are computed again only when the change history is whole; else they stay. The keys an issue had before a move are only added to.
- When the status changes and the file does not give its category, the old category is not kept: another issue of the file, or a stored workflow, gives it; else the row says `new` (the field is required) and the issue is in the `status_category` gap. The id and the entry time of the old status are not kept either.
- A row marked gone counts as stored: an issue that comes back keeps what the file does not say.
- Every unit is a delta: nothing is marked gone, no watermark is stored, no open item of an earlier run is closed.
- The catalog unit is not planned, and no project, release, board, field or workflow row is written: a saved result would only make them poorer.

What the file cannot say is listed, never left out silently: one `gap CODE` line each in the output, `gaps` (`{code, count, text}`) in the `--json` data, and one open item per project (`jira-saved-<code>:<KEY>`, class `gap`) that the next read with a token closes.

| Code | Meaning |
|---|---|
| `incomplete` | issues without a summary, a status, a created or an updated time: no history row (`plangraph ingest saved --sys jira FILE` still puts what they say in the cache) |
| `older` | issues whose stored row is newer than a copy in the file: nothing of that copy is stored |
| `changelog`, `changelog_cut` | issues with no change history in the file, or with fewer entries than Jira reports: the stored entries stay (the ones in the file are added), and so do time in status and cycle time until the history is whole |
| `comments`, `comments_cut` | issues with no comment list, or with fewer comments than Jira reports: the stored comments stay, the ones in the file are added |
| `worklog_cut` | the same for worklogs (no worklog list at all is in `fields`) |
| `status_category` | a status without its category that no other issue in the file gives (see the rule above) |
| `sprint_field` | no custom field the result names as `Sprint`: the stored sprints stay |
| `remote_links` | always: a saved result carries no remote links, so no `references` edge comes from it |
| `fields` | the other fields some issue does not carry, with a count per field: the stored value of each stays |
| `catalog` | always: the field catalog, workflows, the project row, releases, boards, and sprints none of the issues is in |
| `removed` | always: an issue deleted or moved in Jira is not detected |

## Paging

Search pages with `nextPageToken` only. If a token is refused, repeats, or a page that is not the last has no token, paging restarts from the last key read with a lower bound only (`key > "<last>"`, `ORDER BY key ASC`). Moved and deleted keys leave gaps, so the adapter never uses a key range and never relies on a total. `pageSize` is at most 100; `maxPages` bounds each pass.

## Errors and what to do

| What you see | What to do |
|---|---|
| refused, the site is not trusted | run the `plangraph setup connect jira` line printed with it |
| skipped, `the connected query names no project` or `the site address is not known` | set `sources.jira.projects` or `sources.jira.site_url` |
| `auth` (401), `forbidden` (403) or an anonymous identity | check the token and the auth mode (docs/JIRA.md); `plangraph setup doctor` |
| `rate_limit_wait`, `rate_limited`, `quota` | wait until the time in the message and run again; nothing was marked gone |
| `bad_request` on the search | the `jql` condition is not valid for that project |
| `search paging stopped (...)` | the pass was not read to its end; run again. It is retried up to 50 times from the last key read |
| `work_item jira:KEY: ...` | that one issue could not be mapped and was left out |

## Example

A work item row of a synthetic project (shortened):

```json
{"kind":"work_item","id":"jira:ACME-12","key":"ACME-12","summary":"Add export","status":"In Progress","status_category":"indeterminate","project":"ACME","updated":"2027-01-01T10:00:00.000Z"}
```

## Limits and open items

- Rows are handed over with `complete: false` and the adapter marks gone only the work items it verified; sprints, releases, links and edges that disappear from Jira are not marked gone.
- The approximate count can differ from the number of issues read; a difference is an open item, not a failure.
- Board filter queries (`filter_jql`), watchers, votes and the development panel are not read.
- Credentials are passed to the client by the caller (`src/jira-tenant.ts` stays the one place that resolves them); nothing in this adapter reads the environment.
