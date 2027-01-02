# SharePoint source (`lib/sources/sharepoint`)

Reads the documents of SharePoint document libraries (and OneDrive libraries, through the address of the personal site) read-only, through Microsoft Graph, and writes `doc` rows (`docs/HISTORY.md`). The unit is a site; each document library (drive) of the site is read with driveItem delta, so a rerun reads only what changed. Facts below were checked against the Microsoft Graph documentation (driveItem delta, get content, Selected permissions overview, throttling guidance, get site by path).

## Settings

```json
{
  "sources": {
    "sharepoint": {
      "tenant": "00000000-0000-0000-0000-000000000000",
      "sites": ["https://acme.sharepoint.com/sites/engineering"],
      "caps": { "max_files": 5000, "max_text_bytes": 100000 }
    }
  }
}
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `sharepoint.tenant` | GUID | required | the directory the token is asked for |
| `sharepoint.sites` | list of `https://<name>.sharepoint.com/...` site addresses (also `.us`, `.cn`, `.de`) | required | each site is one unit |
| `caps.max_files` | 1 to 1000000 | 20000 | files read per document library |
| `caps.max_text_bytes` | 1024 to 2000000 | 200000 | bytes of text kept per document |

Ticket keys follow `git.projects` (else `jira.projects`) and `git.tracker` (docs/sources/CONFIG.md).

## Setup

1. Trust the tenant: `plangraph setup connect sharepoint --tenant GUID` (approved by you). This is a target of its own, `sharepoint:GUID`, so trusting the Entra reader does not trust document reading.
2. Add `sources.sharepoint` to `config.json` (`docs/sources/CONFIG.md`).
3. Sign in: `az login` (add `--tenant GUID`). The token is asked for with `az account get-access-token --resource https://graph.microsoft.com/` through the injected process runner. It lives in memory, is registered for redaction, and is never logged, stored or put in an error.

## Which identity reads, and the exact admin grant

Two ways to sign in, from the least privilege up:

**A. An app with `Sites.Selected` and a read grant per site (recommended).** Sign in to `az` as that app (`az login --service-principal --tenant GUID -u APP_ID ...`); its token carries the application roles. Reads are limited to the sites you grant.

1. In Entra, on the app registration, add the Microsoft Graph **application** permission `Sites.Selected` and grant admin consent. On its own it gives access to no site.
2. Grant the app read on each site. This call needs a caller holding `Sites.FullControl.All` (an admin, once, outside plangraph; plangraph never makes it):

```http
POST https://graph.microsoft.com/v1.0/sites/{site-id}/permissions
Content-Type: application/json

{ "roles": ["read"], "grantedToIdentities": [{ "application": { "id": "APP_ID", "displayName": "plangraph reader" } }] }
```

Use `GET /v1.0/sites/{hostname}:/{path}` to find the `site-id`. For one library folder or file instead of a whole site, use `Files.SelectedOperations.Selected` and the matching `.../permissions` call on that item (`read` role). All three steps must be done (consent, grant, a token with the scope); a missing one is a 403.

**B. Your own `az login` (delegated).** The token is the signed-in person's, limited by what that person can open and by the scopes of the Azure CLI's own app. Fallback only: if the signed-in account or the app needs a tenant-wide scope, the documented minimum is `Files.Read.All` (and `Sites.Read.All` for the site lookup). Prefer A.

Unverified: the Graph reference tables list `Sites.Read.All` and `Files.Read.All` as the least privileged permissions for the site lookup and delta; the Selected overview says Selected scopes cover the drive and item operations once granted. The site lookup with `Sites.Selected` was not exercised against a tenant here. If it is refused, the site is reported as an `access` open item (see below).

## What is read

| Call | Use |
|---|---|
| `GET /v1.0/sites/{hostname}:/{path}?$select=id` | resolve each configured site address (`https://host` alone is the root site: `/sites/{hostname}`) |
| `GET /v1.0/sites/{id}/drives?$select=id,name,driveType,webUrl` | the document libraries (`driveType` `documentLibrary` only) |
| `GET /v1.0/drives/{id}/root/delta?$select=...&$top=200` and every `@odata.nextLink` | the first read of a library, then the stored `@odata.deltaLink` |
| `GET /v1.0/drives/{id}/items/{item}/content` | the bytes of a text or Word file (below) |

Only GET is ever sent. `/content` answers `302` with a short-lived pre-authenticated URL: the client follows it once, only to a SharePoint or OneDrive file host (`*.sharepoint.com`, `.us`, `.cn`, `.de`, `sharepoint-df.com`, `1drv.com`, `microsoftpersonalcontent.com`; https, no user name, no port), and never sends the token there. Any other redirect is refused.

## Rows

One `doc` row per file; folders, packages and shared-in items (`remoteItem`) are not rows.

- **Id**: `sharepoint/<tenant>/<site>/<library>:items/<driveItem id>`. `repo` is `sharepoint/<tenant>/<site>/<library>` (site and library are lower-case slugs of the site address and the library name; two libraries of one name get a short hash of the drive id) and `path` is `items/<driveItem id>`. The `doc` id rule `<repo>:<path>` is kept, but the path is the stable item id, not the item path: Graph says to track delta items by id because a renamed folder does not return its children, so an id built from the path would break on a rename. The readable path is in `x["sharepoint.path"]` (from the web address, below the library root), the file name in `x["sharepoint.name"]`, and the address in `src.url`. A rename or move changes that row; it never creates a second one or marks one gone.
- Fields: `title` (file name without extension; the first Title paragraph of a `.docx`; the front-matter title or first `#` heading of Markdown), `size`, `last_modified`, `doc_kind` (from the path, as for repository documents), `headings` (Markdown headings; Word Heading 1-9 styles), `refs.work_items` (ticket keys named in the text, same rule and `sources.git.projects` / `tracker` as the docs source), `h_content` (sha256 of the full text), `text`.
- `src` is `{system: "sharepoint", tenant, native_id: <item id>, url: <webUrl>}`.
- **Text** only for `.md`, `.markdown`, `.txt`, `.csv` (up to 8 MiB read, `caps.max_text_bytes` kept, then `x["sharepoint.truncated"]`) and `.docx`. Every other type gets the row with title, size and modified time and no text. A file with a NUL byte under a text name gets no text. A password or key in the text is removed before it is stored, named by rule in `x["sharepoint.secret_hints"]` and listed as an `unverified` open item (docs/HISTORY.md, Secrets). At most 100 headings are kept.
- `x["sharepoint.no_text"]` says why a text-type file has none: `too_large`, `refused`, `denied`, `not_text`, `stopped`.

### .docx

A `.docx` is a zip. `zip.ts` is a minimal reader that reads exactly one entry, `word/document.xml`, with `node:zlib` and no dependency. It refuses a zip64, encrypted or multi-disk archive, more than 10000 entries, an entry whose declared inflated size is over 16 MiB, and inflates with a hard output limit, so an entry that lies about its size or a decompression bomb ends in a refusal and is never buffered. The compressed file is read up to 10 MiB. Text is taken from `w:t` runs, tabs and breaks; nothing is evaluated, no other part (macros, embedded files, comments, headers) is read. A refused document keeps its row without text and an `unverified` open item says why.

## Delta, watermark, gone

- The watermark is the `@odata.deltaLink` of each library, kept per library by the caller (`sharepoint:<repo>`, in the watermark file). It is stored only when the library was read to its end with every file handled. It is used only if it is a Graph link of that same drive.
- No watermark, or `ingest --full`: the whole library is read; rows of that library that were not returned are marked gone.
- With a watermark: only changed items come back; an item with the `deleted` facet is marked gone by its id. The same item twice in one answer: the last occurrence wins.
- `410 Gone` (a stale token): a full read starts again and is treated like a first read.
- A library that is no longer listed (deleted or renamed, which is a new repo id) has its rows marked gone, but only after the library list was read whole.

## Limits and failures

- `caps.max_files` (default 20000) files per library, and 100000 folders. Past it the library read stops, a `limit` open item says so, and no watermark is stored (the next run reads again). Memory is bounded by the cap.
- 429 and 503 wait at least `Retry-After` (up to four retries with backoff; a `Retry-After` over 120 s stops the run); SharePoint throttles with either and Graph with 429. The tool makes one `/content` call per changed text file, so a first read of a large library is slow by design. A download that gives up on throttling keeps the rows (without text), reports an error and stores no watermark.
- A site, library or file the identity cannot read is an `access` open item (`subject` the repo or row id, `needs` the grant above); a file that cannot be read keeps its row without text. Other failures go to `SourceRun.errors`. Nothing is marked gone for a library that was not read completely.

## Errors and what to do

| What you see | What to do |
|---|---|
| refused, `the tenant ... is not trusted for SharePoint` | run `plangraph setup connect sharepoint --tenant GUID` |
| `access` open item on a site | check the address, and the grant of "Which identity reads" |
| `access` open item on a library or a file | the identity cannot read it; grant it or leave it out |
| `errors`: `... answered without a deltaLink` or a download error | run again; no watermark was stored, so the library is read again |
| `errors` naming `rate_limited` or `rate_limit_wait` | wait and run again; later files of that library keep `x["sharepoint.no_text"]: "stopped"` |
| `no_token` or a message naming `az login` | sign in (`az login`, with the tenant) |

## Example

A synthetic library gives rows like this (shortened):

```json
{"kind":"doc","id":"sharepoint/00000000-0000-0000-0000-000000000000/engineering/documents:items/01ABC","path":"items/01ABC","title":"Release plan",
 "doc_kind":"other","size":18231,"refs":{"work_items":["jira:ACME-12"]},"x":{"sharepoint.name":"Release plan.docx","sharepoint.path":"Team/Release plan.docx"}}
```

## What is not done

- Permissions of the items are not read or stored: every readable file is stored for everyone who can read the graph. Detecting sharing changes needs `Sites.FullControl.All`, which a read-only tool does not ask for.
- No `documents` edges to tickets (the refs carry the keys); no PDF, Excel or PowerPoint text; no list items or pages; no folder rows.
- The `token=latest` form of delta (a link without the items) is not used: the source needs the items.
- OneDrive of a person is reached only by a configured personal-site address with the delegated sign-in; there is no enumeration of users.

## Tests

`test/sources-sharepoint.test.ts`: paged delta, deltaLink reuse (the second run reads and writes nothing), 410 resync, deleted item, rename, repeated item, caps, 429 and 503 Retry-After, denied site, drive and file, `.docx` from a hand-built zip, a zip bomb (honest and lying sizes), the download redirect rules, settings, the trust target and the build step. Doubles only: no network, no credential.
