# The openapi source

Read-only adapter behind the source port (`lib/sources/port.ts`). It reads API contracts you name (OpenAPI, AsyncAPI, protobuf, GraphQL) and the code of the clones, never a network, and links repositories to the HTTP operations they use.

| Source | Code | Kinds written |
|---|---|---|
| `openapi` | `lib/sources/openapi/` | `api_operation`, `edge` (type `uses`) |

## Configuration

```json
{"sources": {"openapi": {"specs": ["services/orders/obj/Orders.Api.json"], "scan_clients": false}}}
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `specs` | list of file paths | none | contract files: OpenAPI or AsyncAPI as JSON, protobuf `.proto`, GraphQL SDL (see below). A relative path is taken from the workspace root. A YAML document, a missing file, a link or a file over 32 MiB is skipped with an open item. |
| `roots` | list of folders | `sources.git.roots` | clones to read for consumers, as for `git` |
| `scan_clients` | boolean | `false` | also read the code of every clone for string literals that end with an operation path (see below) |
| `max_scan_files` | integer | 3000 | code files read per repository when scanning |

A source with no `openapi` key is not configured: `ingest source all` skips it.

## Contract formats

The format is chosen by the extension, else by the content: `.proto` is protobuf; `.graphql`, `.graphqls`, `.gql` are GraphQL; a JSON object with an `asyncapi` field is AsyncAPI; any other JSON is OpenAPI; a file with no extension is sniffed (`syntax =`, `package`, `service` for protobuf; `type`, `schema`, `extend`, `directive` for GraphQL). Each operation is one `api_operation` row; the `path` field holds the address of the operation in the format's own terms, and the `method` field (`docs/HISTORY.md`) says which:

| Format | `method` | `path` | Other fields |
|---|---|---|---|
| OpenAPI 3.x, Swagger 2 | `GET`, `PUT`, `POST`, `DELETE`, `PATCH`, `HEAD`, `OPTIONS`, `TRACE` | the path template | as before |
| AsyncAPI 3.x (JSON) | `SEND` or `RECEIVE` (the operation's `action`) | the address of the channel the operation refers to (`#/channels/...` only) | `operation_id` is the key in `operations`; summary, tags and servers as written |
| AsyncAPI 2.x (JSON) | `RECEIVE` for `publish`, `SEND` for `subscribe`, from the application's point of view (the 3.0 meaning) | the channel name | `operation_id` when the document has one |
| protobuf `.proto` | `RPC` | `/<package>.<Service>/<Method>` (the gRPC path; no package: `/<Service>/<Method>`) | `operation_id` `<package>.<Service>.<Method>`, tags the service and `client-streaming` / `server-streaming`, summary `Request -> Response`, `deprecated` for `option deprecated = true` |
| GraphQL SDL | `QUERY`, `MUTATION`, `SUBSCRIPTION` | `<Type>.<field>` of the root type (`Query`, `Mutation`, `Subscription`, or the types a `schema { query: X }` block names; `extend type` is included) | `operation_id` the field name, the description as summary, `@deprecated` as deprecated |

The protobuf and GraphQL readers are small, strict readers of the operation names only: comments and strings are handled, messages, enums, options, input types and the like are skipped by balanced braces, nothing is evaluated and no `import` is followed. A file that does not read strictly is refused whole with the reason as an open item. Nesting over 64, more than a million tokens and more than 5000 operations are capped. Not read: AsyncAPI and OpenAPI in YAML, AsyncAPI traits and message payloads, `$ref` to another file, protobuf `extend` and `oneof` contents, GraphQL federation directives.

Consumers: only the HTTP formats have them. The route-literal scan and the Kiota lock match the OpenAPI operations only. A `.proto` import or a generated client of a service package is not a marker this source reads, so there are no consumer edges for AsyncAPI, protobuf or GraphQL; asking `impact` of such an operation shows the repository that holds the file and nothing downstream.

## What it writes

- `api_operation`: one row per operation of each document (method, path template or its equivalent above, operation id, summary, tags, deprecated, title, version, servers). The spec key is `<repo id>:<path in the repo>` when the file lies inside a clone, else `local/specs:<absolute path>`. Rows for operations a document no longer holds are marked gone.
- `uses` edges, repository to operation, from two signals:
  - **Kiota lock** (`kiota-lock.json` anywhere in the repository's default branch): its include and exclude patterns choose the operations (all of the document's operations when there is no include pattern). Confidence `declared`. Evidence: the lock file's path. The lock's `descriptionLocation` is not compared with the document you named, so keep `specs` to the APIs the repository could consume.
  - **Route literal** (`scan_clients: true`): a string literal in a code file (`cs`, `vb`, `fs`, `ts`, `tsx`, `js`, `jsx`, `java`, `kt`, `py`, `go`, `rb`, `php`, `swift`, `rs`, `scala`, `dart`) that ends with the operation's path once parameters are folded (`{id}`, `${id}`, `{0}`, `:id` all become `{}`) and a base URL or route prefix is ignored. Confidence `inferred`: it is a heuristic, not a parser, so it can match an unrelated string and misses a path built from pieces. A path must have two segments or seven characters, and a static segment, to be matched. Evidence: up to five file paths.

Questions this answers: `find /api/orders` (the operations), `trace <operation id>` and `impact <operation id>` (which repositories use it, through the `uses` edges).

## Not done

- YAML documents (the ASP.NET build-time document is JSON).
- Consumers of AsyncAPI, protobuf and GraphQL operations (no marker is read; see Contract formats).
- `OpenApiReference` items in project files and `nswag.json`: they name a document but not operations, so they cannot give operation-level edges.
- Runtime evidence (Application Insights `AppDependencies`, API Management) and `oasdiff` change impact: researched in docs/research/2026-12-16-symbols-source.md, not built.
