# The sql source

Read-only adapter behind the source port (`lib/sources/port.ts`). It answers one question: what breaks if this table or procedure changes. It reads SQL Server database projects (`.sqlproj`) and the code of the clones, never a database or a network, and runs no code of the project.

| Source | Code | Kinds written |
|---|---|---|
| `sql` | `lib/sources/sql/` | `data_object`, `edge` (type `uses`) |

## Configuration

```json
{"sources": {"sql": {"projects": ["db/Shop.sqlproj"], "roots": ["."], "scan_clients": true, "branches": {"shop-api": "release/next"}}}}
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `projects` | list of `.sqlproj` paths | required | the database projects. A relative path is taken from the workspace root. Each must lie inside a clone under the roots. |
| `default_schema` | name | `dbo` | the schema of an unqualified name |
| `roots` | list of folders | `sources.git.roots` | clones to read, as for `git` |
| `scan_clients` | boolean | `false` | also read the code of every clone for what it uses |
| `max_scan_files` | integer | 10000 | code files read per repository |
| `max_file_bytes` | integer | 8388608 | a larger file is not read (an open item) |
| `branches` | repository name or id to branch name | none | the branch to read instead of the default branch, for a repository whose current code is elsewhere. A branch that is not in the clone is an open item and nothing is marked gone. |

**Permissions**: none beyond reading the local clones; only `git` runs and no database is opened.

Run it with `plangraph ingest source sql`. A source with no `sql` key is not configured: `ingest source all` skips it.

## What it writes

- `data_object`: one row per table, view, procedure, function, trigger, type, sequence and synonym a project's files create. The id is `<repo id>:<project path>#<schema.name>` in lower case. The project's file list is the classic `Build Include` list, or every `.sql` file of the folder for an SDK project; a file the project does not build is not read.
- `uses` edges between database objects (confidence `deterministic`), with the way of use in the evidence: `sql_read`, `sql_write`, `sql_exec`, `sql_trigger`, `sql_foreign_key`.
- With `scan_clients`, `uses` edges from a repository to an object: SQL written in a string literal (`sql_read`, `sql_write`, `sql_exec`), a string that is the object's name (`name_literal`), and an Entity Framework mapping (`ef_mapping`). Confidence `declared` for a mapping, else `inferred`. The evidence names up to three files per way. Test folders, vendored files and secret files are not scanned, and comments are not code.

## Asking

`plangraph impact shop.Orders` (a name, with or without the schema, or an id) lists the repositories, the database objects that write it, call it, sit on it, point at it by a foreign key or read it, and the repositories that only reach it through those objects. 40 names per group without `-v`. With `--depth` or `--side`, `impact` walks the graph as for any other id. The MCP server's `impact` tool gives the same text.

## Example

The repository `orders-api` runs a procedure that a view and a table of `shop-db` depend on:

```text
$ plangraph impact dbo.Orders
dbo.Orders (table): used directly by 2 database objects and 1 repositories; 1 more repositories reach it through those objects
database github/acme/shop-db:Shop.sqlproj; users per way: sql_write 1, sql_read 2
repository orders-api: sql_read (Data/OrderStore.cs)
through objects: reports-job (dbo.usp_CloseOrder)
writes (1): dbo.usp_CloseOrder
reads (1): dbo.vOpenOrders
refreshed: sql 2026-06-10T04:00Z (full run)

$ plangraph impact usp_CloseOrder
dbo.usp_CloseOrder (procedure): used directly by 0 database objects and 2 repositories
database github/acme/shop-db:Shop.sqlproj; users per way: sql_exec 2
repository orders-api: sql_exec (Data/OrderStore.cs)
repository reports-job: sql_exec (job.py)
refreshed: sql 2026-06-10T04:00Z (full run)
```

## Errors and what to do

| You see | Do this |
|---|---|
| a config problem naming `sources.sql.projects` | list at least one `.sqlproj` path |
| an open item ending `:missing` or `:large` | fix the file list, or raise `max_file_bytes` |
| an open item about a `branches` entry | fetch the branch into the clone, or correct the name |
| `nothing found for ...` (exit 1) | run `plangraph ingest source sql`; check the schema and the spelling |

## Open items

| Subject ends with | Meaning |
|---|---|
| `:dynamic` | modules that build and run SQL text: what they use is not known |
| `:unresolved` | names used that no project creates |
| `:generic` | a bare string equal to a name that is also an ordinary word (no underscore and under 14 characters): not linked |
| `:cross-database` | references to another database or server, not followed |
| `:duplicates`, `:missing`, `:large` | an object created by two files, a listed file that is not there, a file over the size limit |

## Limits

- The reader is a heuristic over tokens, not a SQL parser or compiler.
- A query built by an object-relational mapper from its classes is not followed: a repository that only queries through them shows as `ef_mapping` of the class that maps the table.
- A name put together from pieces at run time is not seen.
- Scripts kept in a repository for one-off work count as that repository's code.
- Turning `scan_clients` off, or removing a project, does not mark the rows of earlier runs gone.
