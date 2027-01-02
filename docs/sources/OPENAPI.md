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
| `specs` | list of file paths, or of `{path, provider, strip_prefix}` | none | contract files: OpenAPI or AsyncAPI as JSON, protobuf `.proto`, GraphQL SDL (see below). A relative path is taken from the workspace root. A YAML document, a missing file, a link or a file over 32 MiB is skipped with an open item. `provider` and `strip_prefix`: see "Who calls an endpoint". |
| `roots` | list of folders | `sources.git.roots` | clones to read for consumers, as for `git` |
| `scan_clients` | boolean | `false` | also read the code of every clone for string literals that end with an operation path (see below) |
| `max_scan_files` | integer | 3000 | code files read per repository when scanning; a repository with more is named in an open item |
| `aspnet_routes` | list of `{provider, strip_prefix}` (at most 20) | none (off) | read the routes of these repositories from their C# files (see "ASP.NET routes") |

A source with no `openapi` key is not configured: `ingest source all` skips it. **Permissions**: none beyond reading the named files and the local clones; no network is used.

## Who calls an endpoint

```json
{"sources": {"openapi": {
  "specs": [{"path": "web-portal/specs/Orders.Api.json", "provider": "orders-api", "strip_prefix": "/api"}],
  "aspnet_routes": [{"provider": "billing-api", "strip_prefix": "/api"}],
  "scan_clients": true
}}}
```

- `provider` is the repository that serves the API, by name or id. Without it the repository that holds the document is taken to own the operations, which is wrong for a client that keeps a copy of the document of the API it calls. The provider is not read for callers of its own operations. A provider that is no clone under the roots (or a name two clones share) is an open item, and no owner is recorded.
- `strip_prefix` is the leading part of the paths that clients leave out because their HTTP helper adds it: with `/api`, the literal `'/orders/list'` calls `/api/orders/list`. Such a literal matches only from its start (a `${base}` in front is allowed), and what is left of the path must have two fixed segments. A literal that matches a whole path is never also read this way.
- Then `plangraph impact "<operation id>"` lists the repositories that call it (downstream), with the files in the evidence of each link (`--json`). `plangraph find /orders/list` finds the operation id.

### ASP.NET routes

`aspnet_routes` is for an API that commits no document. The reader takes the C# text of the provider's default branch and reads: `[Route]`, `[HttpGet]` and the other verb attributes of controllers (also inherited from a base class), templates built from string constants, `+`, `nameof` and interpolation, `[controller]`, `[action]` (without `Async`) and `[area]`, and direct `app.MapGet("...")` calls, also through a `MapGroup` kept in a variable of the same file. A parameter is written `{name}`: constraints, defaults, `?` and `*` are left out. Nothing is compiled or run. A route it cannot work out is counted in an open item and left out. Not read: conventional routing, route conventions that add a prefix, `UsePathBase`, groups passed to another method, `AcceptVerbs`, test projects. The rows have the spec key `<repo id>:aspnet-routes`; an operation that a configured document of the same provider already names is left to the document, and switching the reader off marks its rows gone.

### Example

`orders-api` declares its routes in C#, `web-portal` calls `'/orders/list'`:

```text
$ plangraph find /orders/list
label api_operation github/acme/orders-api:aspnet-routes#GET /api/Orders/list /api/Orders/list [label,path]
  path: /api/Orders/list

$ plangraph impact "github/acme/orders-api:aspnet-routes#GET /api/Orders/list"
github/acme/orders-api:aspnet-routes#GET /api/Orders/list: 1 nodes
watch-outs (1 of 1):
<untrusted src="watch-outs" n="f26d1a91" len="83">
- web-portal README.md [Warnings]: `orders-api` caches the order list for a minute.
</untrusted>
down 1 repo github/acme/web-portal web-portal [inferred]
```

The operation id is case-sensitive: copy it from `find`.

### Errors and what to do

| You see | Do this |
|---|---|
| an open item about a skipped document (YAML, missing, a link, over 32 MiB) | give a JSON document, or use `aspnet_routes` |
| an open item about a `provider` that is no clone under the roots | name the repository as it is cloned, or add its root |
| `nothing found for ...` (exit 1) | take the id from `find`; run `plangraph ingest source openapi` |
| no caller where you expect one | the path needs two fixed segments and must be one literal; see "Route literal" below |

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
  - **Route literal** (`scan_clients: true`): a string literal in a code or page file (`cs`, `vb`, `fs`, `ts`, `tsx`, `js`, `jsx`, `java`, `kt`, `py`, `go`, `rb`, `php`, `swift`, `rs`, `scala`, `dart`, `html`, `htm`, up to 2 MiB) that ends with the operation's path once parameters are folded (`{id}`, `${id}`, `{0}`, `:id` all become `{}`), in any letter case, with a base URL or route prefix ignored. Confidence `inferred`: it is a heuristic, not a parser, so it can match an unrelated string, misses a path built from pieces (`'/orders/' + id + '/lines'`), and does not tell `GET` from `POST` of the same path. A path must have two fixed segments to be matched. Not read: tests (`tests/`, `e2e/`, `__tests__/`, `*.test.*`, `*.spec.*`, `*Tests.cs`), `docs/` and hidden folders. With `aspnet_routes` set, a path that a C# repository declares itself, or declares something under, is not taken as its call to another application. When two providers have the same path, a literal links both. Evidence: up to five file paths.

Questions this answers: `find /api/orders` (the operations), `trace <operation id>` and `impact <operation id>` (which repositories use it, through the `uses` edges).

## Not done

- YAML documents (the ASP.NET build-time document is JSON).
- Consumers of AsyncAPI, protobuf and GraphQL operations (no marker is read; see Contract formats).
- `OpenApiReference` items in project files and `nswag.json`: they name a document but not operations, so they cannot give operation-level edges.
- Runtime evidence (Application Insights `AppDependencies`, API Management) and `oasdiff` change impact: researched in docs/research/2026-12-16-symbols-source.md, not built.
