# The Jira source

`lib/sources/jira` reads Jira Cloud into the history tier (docs/HISTORY.md). It is a source adapter: it reads, maps what it reads to row drafts and hands them to a sink. It never writes to Jira, never stores a credential and never touches storage itself.

## What it reads

Every read is a GET (or the one read-only POST, `search/jql`) on the allowlist in `lib/jira/client.ts`. Reads run one after the other. A 429 is waited out by the client: it sleeps at least the `Retry-After` time (through the injected sleep) and stops when the wait is longer than the client's limit.

| Read | Path | Used for |
|---|---|---|
| search | `POST /rest/api/3/search/jql` (`nextPageToken`, no total) | work items, with `fields=*all` and `expand=changelog` |
| count | `POST /rest/api/3/search/approximate-count` | `SourceRun.expected` |
| issue | `GET /rest/api/3/issue/{key}` | checking a stored key that search no longer returns |
| changelog | `GET /rest/api/3/issue/{key}/changelog` | only when the search answer holds fewer histories than its total |
| comments, worklogs | `GET /rest/api/3/issue/{key}/comment`, `/worklog` | only when the search answer holds fewer than its total |
| remote links | `GET /rest/api/3/issue/{key}/remotelink` | every issue (the search answer does not carry them); `remoteLinks: false` turns it off |
| catalogs | `GET /rest/api/3/field`, `/status`, `/workflow/search` | field, workflow rows, status categories |
| projects | `GET /rest/api/3/project/search`, `/project/{key}/versions` | project and release rows, the plan |
| boards, sprints | `GET /rest/agile/1.0/board`, `/board/{id}/sprint` | board and sprint rows |
| users | `GET /rest/api/3/user/search` | on the allowlist for callers; the adapter itself reads users from the issues |

Cloud only. A Data Center client is refused when the source is created.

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

- Full (default): every issue of the project. When the read is clean (no error, no page bound reached), the adapter compares the stored ids (`sink.existingIds('work_item', 'jira:<KEY>-')`) with what Jira returned. For each stored id that was not returned it asks Jira for the key: a 404 means deleted, an answer under another key means moved. Both are marked gone (`work_item` and `work_item_detail`) and listed in `SourceRun.excluded`; a move also writes the `supersedes` edge. A key Jira still has is left alone and reported as an open item.
- Delta: pass `since` (an ISO time or a function of the unit id). Only issues with `updated >=` the watermark, minus `overlapMinutes` (default 10), are read; the time is written in the user's time zone with minute precision. Nothing is marked gone unless `reconcile: true`, which adds one key-only pass over the project first. `source.watermark(unitId)` returns the newest `updated` of the last clean load.
- A load with any error never marks anything gone, so a partial read cannot remove rows.

## Paging

Search pages with `nextPageToken` only. If a token is refused, repeats, or a page that is not the last has no token, paging restarts from the last key read with a lower bound only (`key > "<last>"`, `ORDER BY key ASC`). Moved and deleted keys leave gaps, so the adapter never uses a key range and never relies on a total. `pageSize` is at most 100; `maxPages` bounds each pass.

## Limits and open items

- Rows are handed over with `complete: false` and the adapter marks gone only the work items it verified; sprints, releases, links and edges that disappear from Jira are not marked gone.
- The approximate count can differ from the number of issues read; a difference is an open item, not a failure.
- Board filter queries (`filter_jql`), watchers, votes and the development panel are not read.
- Credentials are passed to the client by the caller (`src/jira-tenant.ts` stays the one place that resolves them); nothing in this adapter reads the environment.
