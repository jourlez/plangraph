# The openapi source

Read-only adapter behind the source port (`lib/sources/port.ts`). It reads OpenAPI documents you name and the code of the clones, never a network, and links repositories to the API operations they use.

| Source | Code | Kinds written |
|---|---|---|
| `openapi` | `lib/sources/openapi/` | `api_operation`, `edge` (type `uses`) |

## Configuration

```json
{"sources": {"openapi": {"specs": ["services/orders/obj/Orders.Api.json"], "scan_clients": false}}}
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `specs` | list of file paths | none | OpenAPI documents as JSON. A relative path is taken from the workspace root. A YAML document, a missing file, a link or a file over 32 MiB is skipped with an open item. |
| `roots` | list of folders | `sources.git.roots` | clones to read for consumers, as for `git` |
| `scan_clients` | boolean | `false` | also read the code of every clone for string literals that end with an operation path (see below) |
| `max_scan_files` | integer | 3000 | code files read per repository when scanning |

A source with no `openapi` key is not configured: `ingest source all` skips it.

## What it writes

- `api_operation`: one row per operation of each document (method, path template, operation id, summary, tags, deprecated, title, version, servers). The spec key is `<repo id>:<path in the repo>` when the file lies inside a clone, else `local/specs:<absolute path>`. Rows for operations a document no longer holds are marked gone.
- `uses` edges, repository to operation, from two signals:
  - **Kiota lock** (`kiota-lock.json` anywhere in the repository's default branch): its include and exclude patterns choose the operations (all of the document's operations when there is no include pattern). Confidence `declared`. Evidence: the lock file's path. The lock's `descriptionLocation` is not compared with the document you named, so keep `specs` to the APIs the repository could consume.
  - **Route literal** (`scan_clients: true`): a string literal in a code file (`cs`, `vb`, `fs`, `ts`, `tsx`, `js`, `jsx`, `java`, `kt`, `py`, `go`, `rb`, `php`, `swift`, `rs`, `scala`, `dart`) that ends with the operation's path once parameters are folded (`{id}`, `${id}`, `{0}`, `:id` all become `{}`) and a base URL or route prefix is ignored. Confidence `inferred`: it is a heuristic, not a parser, so it can match an unrelated string and misses a path built from pieces. A path must have two segments or seven characters, and a static segment, to be matched. Evidence: up to five file paths.

Questions this answers: `find /api/orders` (the operations), `trace <operation id>` and `impact <operation id>` (which repositories use it, through the `uses` edges).

## Not done

- YAML documents (the ASP.NET build-time document is JSON).
- `OpenApiReference` items in project files and `nswag.json`: they name a document but not operations, so they cannot give operation-level edges.
- Runtime evidence (Application Insights `AppDependencies`, API Management) and `oasdiff` change impact: researched in docs/research/2026-12-16-symbols-source.md, not built.
