# Research: code knowledge in plangraph (symbols, files, services, comments)

Status: research, nothing built. Date: 2026-12-16. Question: plangraph is an enterprise tool meant to speed the development cycle and raise code quality for an agent working across many repositories. What code knowledge should it hold, and how, without plangraph maintaining a parser per language?

Marks: **[measured]** run here; **[code]** read from plangraph's own source; **[primary]** official doc, spec or source code; **[paper]** read in the paper itself (arXiv HTML), through a fetch tool that summarises, so spot-check before quoting a number externally.

## Decision

1. **Do not build a code index for navigation.** Claude Code's code intelligence plugins already give the agent a read-only `LSP` tool and diagnostics after edits, with official plugins for 12 languages including C# (`csharp-ls`) and TypeScript; ecosystems maintain the servers. plangraph adds nothing by copying that, and pays a per-language cost to try.
2. **plangraph owns what a language server cannot see:** other repositories, history, tickets and services. Build, in order: full comment text; changed paths per commit; extra documents; a check that each repo's language has its code intelligence plugin; service contracts from OpenAPI.
3. **Symbols (SCIP): worth a small, optional source, for interface and implementation edges only.** The C# trial found them (2,284 in-repo interface implementations in nopCommerce, against about 100 in TypeScript repos), the reader is 30 lines, and an index decodes in 250 ms. It stays optional because plangraph cannot run the indexer (the source port forbids starting a process) and the agent already has live LSP for navigation. Evidence that graphs help agents is real but small, and none of it measures C#.

## 1. Tickets and comments [code + measured]

- Comments are stored in full: `work_item_detail.comments[].body` (`lib/history/kinds.ts:97`).
- `plangraph ticket KEY --json` already returns them in full under `history.detail.comments`: a probe with an 800-character comment returned all of it (3,500-byte JSON). Text output cuts each comment to 100 characters (`src/commands/history-query.ts:65`) and the section to 12 lines (60 with `-v`) (`src/commands/surface.ts:137`).
- `find` reports which comment matched (`"where":["comment:1"]`) but not its text (`lib/history/query-find.ts:103`).
- Fix: `find` returns the matching comment's text (or an excerpt around the match), and `ticket -v` prints comments in full. No new data needed.

## 2. Files [code]

- `commit_ref` stores `files_changed`, `insertions`, `deletions` as counts, not paths (`lib/history/kinds.ts`, kind `commit_ref`). plangraph cannot answer ticket to file, file to owner or "what changes together".
- Fix: store paths per commit (bounded per commit), and add `touches` edges commit to file and file to module. Language-independent: it comes from git.

## 3. Live code navigation: Claude Code LSP [primary]

- A plugin declares `lspServers` in `plugin.json` (a path, an inline map, or an array) or a `.lsp.json` at its root. Required: `command`, `extensionToLanguage`. Optional: `args`, `transport` (`stdio`, `socket`), `env`, `initializationOptions`, `settings`, `workspaceFolder`, `startupTimeout`, `shutdownTimeout`, `requestTimeout`, `restartOnCrash`, `maxRestarts`, `diagnostics`. The plugin does not install the binary; `command` must be on `PATH`. [components](https://code.claude.com/docs/en/plugins/components.md), [manifest reference](https://code.claude.com/docs/en/plugins/manifest-reference.md)
- The `LSP` tool: definition, references, type information at a position, symbols in a file, workspace symbol search, implementations of an interface, call hierarchy; it stays inactive until a code intelligence plugin is installed, and in cloud sessions language servers are not started. Nothing in the docs covers several repositories at once; only a per-server `workspaceFolder`. [tools reference](https://code.claude.com/docs/en/tools-reference.md), [code intelligence](https://code.claude.com/docs/en/plugins/code-intelligence.md)
- Official plugins (`anthropics/claude-plugins-official/plugins`): clangd, csharp, gopls, jdtls, kotlin, lua, php, pyright, ruby, rust-analyzer, swift, typescript. `csharp-lsp`: `{"csharp-ls": {"command": "csharp-ls", "extensionToLanguage": {".cs": "csharp"}}}`.
- Consequence for plangraph: `setup doctor` reads `repo.languages` (already stored) and names the missing plugin and binary. A plugin may declare `lspServers`, so plangraph could also recommend or ship the entry; it cannot install the binary.
- Alternatives read from source: Serena (tools `find_symbol`, `find_referencing_symbols`, `find_implementations`, `find_type_hierarchy`, …; C# through the Roslyn language server it downloads) duplicates the LSP tool. Aider's repo map (`aider/repomap.py`): tree-sitter tag queries, a file graph with edges referencer to definer weighted `sqrt(refs)`, personalised PageRank, 1,024-token default budget; name-based, not type resolved. GitHub stack-graphs is archived (last push 2025-09-09).

## 4. Does code structure help agents? [paper]

| Source | Graph or tool | Result vs baseline | What the ablation isolates |
|---|---|---|---|
| RepoGraph 2410.14684 | line-level def/ref graph, tree-sitter, Python | SWE-bench Lite +2.0 to +2.7 points on four methods (Agentless 27.33 to 29.67) | 2-hop context fell below baseline (26.00) |
| LocAgent 2503.09089 | file/class/function graph, Python AST | file Acc@5 94.16 vs Agentless 79.56; Pass@1 27.92 vs 26.31 | removing entity search costs 20 to 25 points; removing graph traversal 2 to 5 |
| CodexGraph 2408.03910 | Neo4j graph, agent writes Cypher | SWE-bench Lite 22.96, equal to AutoCodeRover; 102k tokens vs 76k | translation agent removed: 27.90 to 8.30 EM |
| Agentless 2407.01489 | no graph: tree, per-file skeleton, embeddings | 32.00% resolved at $0.70 | skeleton beat full file: 58.33% vs 53.67% at $0.02 vs $0.15 |
| SGAgent 2602.23647 | tree-sitter graph, 7 edge types | 51.3% vs Agentless-1.5 41.0% | without graph 44.0% (table; text says 5.3 points, does not match) |
| SWE-Master 2602.03411 | LSP (pyright) | +1.4 to +2.0 points on two base models | clean LSP ablation |
| 2608.13568 (LSP and tokens) | pyright, pylsp; Python and TypeScript | Opus chose LSP 0% for localization; Sonnet +118% tokens, Haiku −26%; reference F1 0.706 to 0.778 | 5 to 6 tasks per class |
| 2611.07286 (how agents should see code) | AST, call graph, dependency graph as MCP tools, Claude Code with Haiku 4.5 | SWE-bench Pro 44.3 to 50.6% vs 49.0% (within noise), tokens −17 to −26%; call graph lost on SWT-bench (37.9 vs 44.7) | forced map query confounds |
| Cursor semantic search (engineering blog) | embeddings | +12.5% offline accuracy over grep; +2.6% code retention in A/B on repos over 1,000 files | vendor data |
| Anthropic context engineering post; Sourcegraph | just-in-time grep, no index; Sourcegraph dropped embeddings | no published comparison | |

Reading: gains are real but small (about 1 to 7 points), come mostly from cheap lookup (entity search, skeletons) rather than deep graph walks, and broad graph context can cost more than it gives. Every graph result is Python (one Java); no C# evidence exists in anything read.

## 5. Symbols via SCIP [primary + measured]

- Format checked against the current [`scip.proto`](https://github.com/scip-code/scip/blob/main/scip.proto) (962 lines): `Index.documents = 2`, `external_symbols = 3`; `Relationship.is_reference = 2`, `is_implementation = 3`, `is_type_definition = 4`, `is_definition = 5`; Kind values Class 7, Constant 8, Interface 21, Method 26, Parameter 37, Property 41, TypeAlias 55.
- Indexers maintained (GitHub API, 2026-12-16): scip-dotnet, scip-typescript, scip-python, scip-code/scip all pushed within the last two days.
- A 30-line dependency-free protobuf reader decoded 56 MB in 115 ms. [measured]

| Repo [measured] | Files | Index time | Size | Symbols | Property | Constant | Parameter | Top-level declarations | `is_implementation` edges |
|---|---|---|---|---|---|---|---|---|---|
| plangraph | 1,055 | 17 s | 56 MB | 125,581 | 49,652 | 42,070 | 25,811 | about 3,700 | 62, all `extends Error` |
| a Next.js web app (`apps/web`) | 1,388 | 26 s | 39 MB | 78,005 | 46,950 | 15,037 | 10,207 | about 3,700 | 159, all `extends Error` |

- TypeScript code rarely writes `implements` (structural typing), so the edge that matters most carries almost nothing there.
- C# trial [measured, unsandboxed, scip-dotnet 0.2.16, .NET SDK 11 and 10]. Two repos, restore online:

| Repo [measured] | `.cs` files | Index time | Size | Non-local definitions | Types | Methods | `is_implementation` edges (all) | in-repo edges | in-repo edges to interfaces |
|---|---|---|---|---|---|---|---|---|---|
| ardalis/CleanArchitecture (net11.0, 5 src projects plus tests) | 91 in `src` | 58 s with restore | 0.5 MB | 534 | 103 | 148 | 293 | 14 | 5 |
| nopCommerce (net10.0, whole solution, 3,686 `.cs` files) | 3,686 | 182 s with restore | 48 MB | 54,225 | 4,185 | 11,871 | 14,502 | 8,476 | 2,284 |

  - C# is where the edge pays off: in nopCommerce 2,284 implementations of in-repo interfaces (`IConsumer<T>` 600, `IEntityBuilder` 148, one `IXModelFactory` per factory), against 62 and 159 `extends Error` edges in the two TypeScript repos. This is the "what implements this client interface" question a multi-service analysis asks.
  - The decode of the 48 MB nopCommerce index took 248 ms.
  - scip-dotnet does not set `SymbolInformation.kind` (kind histogram empty), so a reader must classify by the symbol's descriptor suffix (`#` type, `).` method, `.` term) or by `enclosing_symbol`. External edges (to `System`, `FastEndpoints`, `SharedKernel`) are 42% to 97% of all implementation edges and must be dropped or kept as external names.
  - Setup needed, none of it plangraph's: `dotnet` on `PATH` (scip-dotnet runs `dotnet restore` itself and failed with `Win32Exception (2) ... process 'dotnet'` without it), the SDK a repo's `global.json` pins (the sample pinned 11.0.101), and network to nuget.org. A hand-picked project (`Web.csproj`) indexed only its own 25 files; pass the `.sln` or `.slnx` for the whole solution.
  - Sandbox note: all three blocks (.NET networking `GetDomainName: -1`, MSBuild server, BuildHost) disappear outside the sandbox; the earlier hangs were sandbox, not scip-dotnet.

## 5b. Does a symbols source need per-language code? [measured]

One reader, three languages, no changes to it: the same dependency-free decoder read the index of TypeScript (scip-typescript), C# (scip-dotnet 0.2.16) and Python (scip-python, psf/requests, 19 files, 20 s with `npx`, 0.99 MB; 983 non-local definitions, 48 types, 268 methods, 63 `is_implementation` edges of which 33 are in-repo inheritance, decode 13 ms).

- What is language-neutral: the file format, the occurrence and relationship messages, and the symbol string's descriptor suffixes (`#` type, `().` method, `.` term; `scip.proto` Descriptor.Suffix). Classifying by suffix worked on all three. Neither scip-dotnet nor scip-python sets `SymbolInformation.kind` (empty histogram), so a reader must not depend on `kind`.
- What is not: the indexers. Each language has its own, maintained by its ecosystem, run by the project's owner or CI. plangraph carries no code for any language; adding a language means pointing `sources.symbols.indexes` at another `.scip` file.
- Pitfall found: my measurement script counted "in-repo edges to interfaces" with an `I[A-Z]` name pattern, which is a C# naming convention and gave 0 for Python. The source must keep every in-repo `is_implementation` edge (extends, implements) and not guess from names.
- What it still costs to maintain: the reader against `scip.proto` changes (the proto is versioned; fields are only added), and the user's chore of producing a fresh index. Nothing per language.
- The alternative with no index at all is the live language server (Claude Code's LSP plugins): zero plangraph code, but one workspace and no history. The two do not exclude each other.

## 6. Services: OpenAPI [primary + measured]

- Provider side: `Microsoft.Extensions.ApiDescription.Server` with `OpenApiGenerateDocumentsOnBuild=true` writes the document at build time to `obj/{ProjectName}.json` (or `OpenApiDocumentsDirectory`), JSON only; it runs the app's entry point with a mock server. [docs](https://learn.microsoft.com/en-us/aspnet/core/fundamentals/openapi/overview?view=aspnetcore-10.0)
- Consumer markers: Kiota writes `kiota-lock.json` [measured with kiota 1.39.0] with `descriptionLocation`, `descriptionHash`, `clientClassName`, `clientNamespaceName`, `language`, `includePatterns`, `excludePatterns` and more. `dotnet openapi add url` writes `<OpenApiReference Include="file" SourceUrl="url">` (aspnetcore release/9.0 `BaseCommand.cs:169-186`; the tool is gone from `main`). OpenAPI Generator's `.openapi-generator/FILES` and `VERSION` do not record the input spec. Refit and hand-written clients leave no marker: only route strings matched to the spec's `urlTemplate`s.
- Runtime: Application Insights `AppDependencies` has `AppRoleName`, `Target`, `Name`; the OpenTelemetry Azure Monitor exporter sets `Name` to `"METHOD /concrete/path"` (no template) (`AzMonListExtensions.cs:379-394`). Needs Log Analytics Reader on a workspace-based resource.
- APIM: ARM lists APIs, operations (`method`, `urlTemplate`) and backends (`url`) read-only at api-version 2024-05-01; it never lists callers. Role: API Management Service Reader (`Microsoft.ApiManagement/service/*/read`). Backend responses can carry `credentials`; redact.
- Change impact: `oasdiff changelog --format json` [measured, v1.45.0] gives `id`, `text`, `level` (3 error, 2 warning), `operation`, `operationId`, `path` (template), `section`, source positions. Joined to consumer edges it answers "which repos break if this operation changes".
- For a multi-service case with dozens of hand-written clients: provider operations from the spec are reliable; consumer edges need route-string matching or `AppDependencies`. Both are format-level, not per language.

## Build order

1. `find` returns matched comment text; `ticket -v` prints comments in full.
2. Changed paths per commit, `touches` edges, co-change.
3. `docs` reads configured extra files (checklists, artifacts).
4. `setup doctor` names the missing code intelligence plugin per repo language.
5. `openapi` source: provider specs (build output or APIM), consumers from `kiota-lock.json` and `OpenApiReference`, route-string match for hand-written clients, `oasdiff` changes as impact input; `AppDependencies` as an optional observed-edge source.
6. Optional `symbols` source reading `index.scip` (config: index paths): keep types and their in-repo implements edges, drop members and locals, classify by descriptor suffix. Measured size for a 3,686-file solution: 4,185 types, 2,284 interface edges.

## Still open (each with the reason)

- C# beyond two public repos: nothing measured on a private multi-service solution; a custom client interface itself is untested. Run `scip-dotnet index <solution>.sln` there to confirm.
- `AppDependencies.Name` from the classic Application Insights SDK (only the OpenTelemetry exporter was read), and from a live call: needs a real resource.
- Exact APIM operation names behind the `service/*/read` wildcard: inferred from the wildcard.
- CGM (2505.16901) appendix C.7 and OpenDev (2603.05344) appendix B were not reached.
