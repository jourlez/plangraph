# The Confluence source

`lib/sources/confluence` reads Confluence Cloud pages into the history tier (docs/HISTORY.md) as `doc` rows, the same kind the docs source writes for files of a clone. It is a source adapter: it reads, maps and hands rows to a sink. It never writes to Confluence, never stores a credential and never touches storage itself.

## Trust and access

Confluence is on the same Atlassian site as Jira, so it uses the same trust decision, alias and credentials (docs/JIRA.md: site trust, alias, credentials by environment-variable name, `plangraph setup connect jira ...`). Only a trusted site is read. A site that is not trusted skips the source (exit 4) and prints the exact `plangraph setup connect jira --host <site> --alias <name>` line. A request outside the read allowlist of `lib/jira/client.ts` is refused in code before any network call: the client allows only `GET` on `/wiki/api/v2/pages`, `/wiki/api/v2/pages/{id}`, `/wiki/api/v2/pages/{id}/labels` and `/wiki/api/v2/spaces` (and the older `/wiki/api/v2/spaces/{id}/pages`). Redirects are never followed.

The client runs as the calling user, so only pages that user may see are returned. A scoped token needs the read scopes `read:page:confluence` and `read:space:confluence` (verified against the Atlassian Confluence v2 OpenAPI file, 2026-12-16). No Jira scope is needed for this source and no write scope is ever used.

## Settings (`sources.confluence` in config.json)

| Key | Meaning |
|---|---|
| `spaces` | Required. Space keys to read (at most 100), for example `["ENG", "OPS"]`. One unit per key. |
| `max_pages` | Pages read per space (default 5000). A larger space keeps its most recently modified pages and gets a `limit` open item. |
| `body_format` | `storage` (default) or `atlas_doc_format`. |
| `max_text_bytes` | Bytes of text kept per page (default 200000, at most 4 MiB). A longer page keeps its start and carries `x["docs.truncated"]`. |
| `labels` | Read each page's labels, one call per page (default true). |
| `overlap_minutes` | Minutes subtracted from the watermark in a delta read (default 10). |
| `reconcile_days` | Days between key-only passes that find deleted and moved pages (default 7; 0 means every run). |

Ticket keys follow `sources.git.projects` or `sources.jira.projects` and `sources.git.tracker`, as the docs source does. The page link in `src.url` uses the Jira connection's site address or `sources.jira.site_url`.

## Rows

| Kind | Id | Fields |
|---|---|---|
| doc | `confluence/<tenant>/<SPACE KEY>:<page id>` (repo `confluence/<tenant>/<SPACE KEY>`, path `<page id>`, the kind's rule `<repo id>:<path>` holds) | `doc_kind` other, `title`, `headings`, `text` (plain text), `size`, `last_modified` (the latest version time), `refs.work_items`, `h_content`; `x["confluence.page_id"]`, `confluence.space`, `confluence.status`, `confluence.version`, `confluence.parent_id`, `confluence.labels`; `src.system` confluence, `src.url` |
| edge | `documents\|<doc id>\|jira:<KEY>` | `documents` page to ticket, evidence `doc_text`; goes gone when the page stops naming the ticket |

Storage format is converted by the bounded converter of `lib/fetch/confluence.ts` (comments, scripts and macros dropped, markup cut at 8 MiB). ADF (`atlas_doc_format`) is converted by `lib/sources/jira/adf.ts` (a body over 4 MiB is not read and gets a `limit` open item). Row shape and caps come from the shared seam `lib/sources/docrow.ts`, which any source that reads documents from a service can use. A password or key in the text is removed before it is stored (`[secret removed: <rule>]`, [HISTORY.md](../HISTORY.md), Secrets) and listed as an `unverified` open item.

## Reading and sync

Reads are serial: `GET /wiki/api/v2/pages?space-id=<id>&sort=-modified-date&body-format=<fmt>&limit=50`, then the `cursor` of `_links.next` (only the cursor is taken; an answer never chooses a host or a path). A 429 is waited out by the client at least for `Retry-After` and stops the unit when the wait is over its limit.

- Full (first run, `--full`): every page of each space. When the read is clean, stored pages that were not returned are checked one by one (see below).
- Delta: Confluence v2 has no changes feed and no filter by time, so pages are read newest modification first and reading stops after the page that holds a modification older than the stored watermark minus the overlap. The watermark is the newest modification of the last clean load, kept per unit in the run cache.
- Deleted and moved pages: a delta cannot see them. Every `reconcile_days` (and on every full read) a key-only pass lists the page ids of the space. For each stored page it no longer lists, the adapter asks `GET /pages/{id}`: a 404, a `trashed` or `deleted` status, or a different space marks the page and its edges gone. A page that still exists in the space is only reported (`unverified`); a 403 is an `access` open item. Nothing is marked gone when the read had an error or hit a cap.

## Limits and what is not done

- A space or label the account cannot see is an `access` open item; a restricted page does not stop the run.
- Labels are read only when a page is read; a label change that does not create a new page version appears after the next full read.
- Pages edited while a paged read runs can shift between pages of that run; the next run picks them up.
- Attachments, comments, blog posts, whiteboards and databases are not read. Page restrictions are not copied: the account's own view decides what is read.
- Confluence Data Center is not supported (the v2 REST API is Cloud only).
- Unverified against a real site (no call to a vendor system is made by tests): the spec lists only 400 and 401 for the list route, so the treatment of 403 and 404 is by design, not by documentation.
