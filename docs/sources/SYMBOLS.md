# The symbols source

Read-only adapter behind the source port (`lib/sources/port.ts`). It reads SCIP index files (`index.scip`, format: [scip.proto](https://github.com/scip-code/scip/blob/main/scip.proto)) that you or your CI produced, and stores the declared types, methods and terms with the in-index `implements` links. It is optional.

| Source | Code | Kinds written |
|---|---|---|
| `symbols` | `lib/sources/symbols/` | `symbol`, `edge` (type `implements`) |

**plangraph never runs an indexer.** The source port forbids starting a process, and an indexer needs the project's toolchain, its restore step and often the network. You produce the file; plangraph reads it. The reader is language-neutral: it knows the SCIP format and the symbol string grammar, not any language. Supporting another language means pointing `indexes` at another `.scip` file.

This source is for questions a language server cannot answer: which symbols exist across many repositories, and what implements an interface, over time and in the same graph as tickets and services. For navigation inside one workspace use the live language server (`setup doctor` names the plugin each repository needs); the two do not exclude each other. Reasoning and measurements: `docs/research/2026-12-16-symbols-source.md`.

## Configuration

```json
{"sources": {"symbols": {"indexes": ["services/orders/index.scip"], "members": false, "max_symbols": 200000}}}
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `indexes` | list of file paths (required, at most 100) | none | SCIP index files. A relative path is taken from the workspace root. A missing file, a link, a file over 256 MiB, or a path containing `#` or `|` is skipped with an open item. |
| `roots` | list of folders | `sources.git.roots` | clones used to find the repository an index lies in (as for `git`) |
| `max_symbols` | integer 1 to 2,000,000 | 200000 | symbol rows kept per index; types come first, then methods, then terms, each by symbol string. A cut is an open item (class `limit`). |
| `members` | boolean | `false` | also keep members: symbols inside a type, a method or a term (methods and fields of a class, nested types) |

A source with no `symbols` key is not configured: `ingest source all` skips it. Run it with `plangraph ingest source symbols`.

## Producing an index

Run the official indexer at the project's root, by hand or in CI, and keep the result where `indexes` points. Each command writes `index.scip` in the current folder; check the indexer's README for the current flags.

| Ecosystem | Indexer | Command |
|---|---|---|
| TypeScript, JavaScript | `@sourcegraph/scip-typescript` | `npx @sourcegraph/scip-typescript index` (`--yarn-workspaces`, `--pnpm-workspaces` for monorepos, `--infer-tsconfig` for plain JavaScript) |
| Python | `@sourcegraph/scip-python` | `npx @sourcegraph/scip-python index . --project-name=orders` (run it in an environment where the dependencies are installed) |
| C#, .NET | `scip-dotnet` | `dotnet tool install --global scip-dotnet`, then `scip-dotnet index Orders.sln` (pass the `.sln` or `.slnx` for the whole solution: a single `.csproj` indexes only its own files; `dotnet` and the pinned SDK must be on `PATH`, and the restore needs the package feed) |
| Java, Scala, Kotlin | `scip-java` | `scip-java index` in the build's root (Maven, Gradle, sbt) |
| Go | `scip-go` | `scip-go` in the module |
| Rust | `rust-analyzer` | `rust-analyzer scip .` |

Other indexers exist (C and C++, Ruby, PHP, Dart): any tool that writes a SCIP file works.

CI example (GitHub Actions, one job per repository; the artifact or a copy step puts the file where the machine that runs plangraph reads it):

```yaml
- run: dotnet tool install --global scip-dotnet
- run: scip-dotnet index Orders.sln
- uses: actions/upload-artifact@v4
  with: { name: scip-index, path: index.scip }
```

An Azure Pipelines step is the same two commands followed by `PublishPipelineArtifact`. Re-run it when the code changes: plangraph reads the file as it is and does not know that it is stale.

An index inside a configured clone (for example `obj/index.scip` of a repository) is tied to that repository (`repo` on every row, and the key is `<repo id>:<path in the repo>`); any other file has the key `local/indexes:<absolute path>`.

## What it writes

- `symbol`: one row per declaration that is not local. Fields: the index key, the SCIP symbol string, the name, `symbol_kind` (`type`, `method`, `term`), `member`, the file of the declaration, `repo`, the enclosing symbol, the language the indexer names for the document, `implements` (at most 20) and the start of the documentation (300 characters). Id: `<index key>#<symbol string>`; two documents that declare the same symbol (a partial class) give one row, the first path wins and the relationships are united.
- `edge` of type `implements`, symbol to symbol, confidence `deterministic` (the indexer resolved it), evidence kind `scip_relationship`. Only between two rows of the same index. A target outside the index (a framework interface, a base class from a package) has no row: its name stays in `implements` as `<package>:<descriptors>`, for example `System.Runtime:System/IDisposable#`.
- Rows and edges of an index that the next read no longer holds are marked gone. An index whose bytes and settings did not change since the last read is skipped (a content hash is kept with the other watermarks; `--full` reads everything).

Questions this answers: `find OrderService` (by name, symbol text or documentation), `trace <interface id> --types implements` and `impact <interface id>` (what implements it).

## What it keeps and drops

- Kept: types (`#`), methods and functions (`().`), terms (`.`: constants, fields, properties), when the symbol is not local and not inside another symbol (unless `members` is on).
- Dropped: `local N` symbols (private to a file), parameters, type parameters, namespaces, meta and macro descriptors, and anything that does not follow the symbol grammar (counted in an open item).
- The class of a symbol comes from the descriptor suffix of its string, **not from `SymbolInformation.kind`**. scip-dotnet and scip-python do not set `kind` at all (every symbol reads 0), and scip-typescript sets it; a reader that trusts `kind` sees nothing for C# and Python. In-index implements edges are kept as the indexer wrote them (extends and implements): there is no naming guess such as `I`-prefixed interfaces.
- TypeScript indexes carry few `implements` edges (structural typing); C# and Java carry many.

## Limits

- Index file: 256 MiB. Larger indexes are skipped with an open item (index one solution, not the monorepo). A 56 MiB TypeScript index reads in about 0.25 s here.
- Per index: 1,000,000 documents, 200,000 symbol records per document and 2,048 bytes per symbol string; what is over these is dropped and counted in an open item. Only the first 64 relationships of a symbol and the first 1 KiB of its documentation are read (300 characters are stored, 20 `implements` entries), without a count.
- A damaged, truncated or non-SCIP file changes nothing: it is an open item (class `gap`) and the rows of the last good read stay.
- Ids are at most 1,000 characters: a symbol whose id would be longer is dropped (and counted).

## Permissions, errors and an example

Read access to the index files, and `git` to name the clone an index lies in; no network, no credential, no trust decision.

| What you see | What to do |
|---|---|
| `gap` `The SCIP index file does not exist or cannot be read` | correct `sources.symbols.indexes` or run the indexer again |
| `gap` `Not a readable SCIP index` or `holds no SCIP documents` | the file is truncated, empty or not SCIP: produce it again; the rows of the last good read stay |
| `limit` over the size or symbol cap | index one project, or raise `max_symbols` |
| `unverified` `symbol strings did not follow the SCIP symbol grammar` | those symbols were ignored; report it to the indexer |

A row of a synthetic C# index (shortened):

```json
{"kind":"symbol","id":"local/orders:obj/index.scip#scip-dotnet nuget . . Acme/OrderService#","index":"local/orders:obj/index.scip","repo":"local/orders",
 "symbol":"scip-dotnet nuget . . Acme/OrderService#","name":"OrderService","symbol_kind":"type","file":"src/Orders/OrderService.cs","language":"C#",
 "implements":["scip-dotnet nuget . . Acme/IOrderService#","System.Runtime:System/IDisposable#"]}
```

## Not done

- Occurrences (references and call sites), call graphs and type hierarchies beyond `implements`: the index holds them, plangraph does not store them (the live language server answers them).
- Running an indexer, or finding an index in a repository without being told its path.
- Marking rows gone when an index file is removed from `indexes` or from disk: that unit is no longer planned, so its rows stay until you remove them from the history.
- Cross-index links (an interface in one index implemented in another): only symbols of the same index are joined.
