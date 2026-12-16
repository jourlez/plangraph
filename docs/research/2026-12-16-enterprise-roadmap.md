# Research: a long-term enterprise architecture for plangraph

Status: research and plan, nothing built from it yet. Date: 2026-12-16. Sources: four research passes on primary vendor documentation and on this repository's own code, plus the measurements in docs/research/2026-12-16-symbols-source.md. Every claim carries its source; what could not be verified is listed in section 8. Numbers read by a fetch tool that summarises pages should be spot-checked before they are quoted elsewhere.

## 1. Principles

1. **Read signals that are stable and language-neutral; never run or parse code.** Git, committed specification files and standard interchange formats first.
2. **Own the connections, not the code analysis.** Navigation inside one workspace belongs to the language servers Claude Code already runs. plangraph owns what they cannot see: other repositories, history, tickets, documents and service-to-service links.
3. **One interface per kind of source, a thin adapter per vendor.** Add a vendor by adding an adapter, never by changing the core.
4. **Derived data is always rebuildable; source-of-truth data is migrated, never wiped.**
5. **Consent is a human decision at the moment of the action, bound to that action, and it must work in every permission mode and under the sandbox without a manual step.**
6. **A commit gate stays fast; slow proof moves to a merge queue.**

## 2. Signals: what to read, in order

| Signal | Source | Language-neutral | Read-only without running code | Stability | Verdict |
|---|---|---|---|---|---|
| Files per commit | git | yes | yes | very high | built |
| OpenAPI, AsyncAPI, protobuf, GraphQL schema files | repo files or build output | yes | yes | high (standards) | OpenAPI built; add the rest by the same pattern |
| Kiota lock files | repo files | client side | yes | high | built |
| `catalog-info.yaml` (`providesApis`, `consumesApis`, `dependsOn`) | repo files | yes | yes | medium (`apiVersion: backstage.io/v1alpha1`) | adopt as the declared-edge format |
| CODEOWNERS | repo files | yes | yes | high | adopt as the ownership signal (the page read covers GitHub; Azure DevOps support unconfirmed) |
| CycloneDX or SPDX SBOM | CI output | yes | yes if committed or fetched | high (CycloneDX is ECMA-424, version 1.7) | adopt as an importer |
| Project manifests (`.csproj`, `package.json`, `pom.xml`) | repo files | simple per ecosystem | yes | high | read the common ones (git source already reads packages) |
| SCIP index | CI-run indexers | yes, one schema | read yes; producing it needs a build | medium: no governance or versioning statement found in `scip-code/scip` | optional reader, pin the schema version |
| LSIF | legacy | yes | yes | spec still labelled "under construction" | skip |
| Runtime edges (OpenTelemetry service graph, Application Map) | running instrumented code | yes | no | OTel service graph connector is alpha | import an edge file only; do not collect telemetry |
| Tree-sitter or stack-graphs rules | per language | no | yes | stack-graphs archived by its owner on 2025-09-09, no reason stated | reject |

Evidence: Backstage relations and API types ([descriptor format](https://backstage.io/docs/features/software-catalog/descriptor-format)); Cortex and OpsLevel keep dependencies as declared YAML or API data ([Cortex](https://docs.cortex.io/ingesting-data-into-cortex/entities), [OpsLevel](https://docs.opslevel.com/docs/service-dependencies)); runtime tools need instrumented, running code ([Application Map](https://learn.microsoft.com/en-us/azure/azure-monitor/app/app-map), [OTel service graph](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/connector/servicegraphconnector/README.md)); Glean consumes SCIP and LSIF for most languages instead of keeping its own indexers ([Glean](https://github.com/facebookincubator/Glean)); Sourcegraph recommends running SCIP indexing in CI for complex builds ([auto-indexing](https://sourcegraph.com/docs/code-navigation/auto-indexing)); [stack-graphs](https://github.com/github/stack-graphs).

Pattern across the industry: catalogs run on declared edges, runtime tools on discovered edges. plangraph reads declared edges and accepts discovered ones as imports.

## 3. Code navigation

- Live navigation is the Claude Code `LSP` tool (definitions, references, implementations, call hierarchy, diagnostics), with official plugins for 12 languages. A plugin may declare `lspServers`; it never installs the binary. Not available in cloud sessions. ([code intelligence](https://code.claude.com/docs/en/plugins/code-intelligence), [components](https://code.claude.com/docs/en/plugins/components.md))
- What research on agents says: gains from graphs and language servers are real but small and model dependent; most of the benefit is cheap lookup, not deep traversal; every graph study read is Python or Java, none C#; the language-server token study found Opus chose the tool 0% of the time for localization and Sonnet used 118% more tokens (see symbols note, section 4).
- Decision: plangraph does not duplicate navigation. It (a) tells the owner which language server plugin and binary each repository needs (built in `setup doctor`), and (b) reads an optional SCIP file for cross-repository, historical questions. Measured: one unchanged reader decoded TypeScript, C# and Python indexes (symbols note, section 5b).

## 4. Documents outside repositories

One internal document-source interface (stable id, text, last modified, title, links, source); a thin adapter per vendor; MCP connectors or exported files can feed the same interface where a REST adapter is not worth it. Direct REST gives full control of delta and read-only scope; MCP connectors lower maintenance but inherit vendor tool churn and have no standard delta ([MCP resources](https://modelcontextprotocol.io/specification/2025-06-18/server/resources)).

| Order | Source | Read-only scope | Delta | Notes |
|---|---|---|---|---|
| 1 | Jira ticket detail | `read:jira-work` (or granular `read:comment:jira` etc.) | JQL `updated >=` with `nextPageToken`; bulkfetch 100 issues (1000 only without changelog and multi-value fields) | built for comments and changelog; same points-based rate limits from 2026-03-02 |
| 2 | Confluence Cloud | `read:page:confluence`, `search:confluence` | v2 `/pages` has sort and cursor, no changes feed found; CQL `lastmodified` in v1 search unverified | shares the Atlassian token and rate model; 65,000 points/hour global pool |
| 3 | Azure DevOps Wiki | `vso.wiki` | wiki is a git repository: clone and read through the existing git reader | nearly free; ETag per page otherwise |
| 4 | SharePoint and OneDrive (Graph) | `Sites.Selected` with a per-site read grant | `driveItem` delta with `deltaLink`, 410 on a stale token | least privilege needs an admin grant; sharing-change detection needs `Sites.FullControl.All`, too broad for a read-only tool |
| 5 | Google Drive and Docs | `drive.readonly` is a Restricted scope; `drive.file` covers only files the app opened | `changes.list` per user and per shared drive; export to `text/markdown` up to 10 MB | restricted scope may require a security assessment |
| 6 | Notion, Slack canvases | Notion read capability on shared pages; Slack history scopes | Notion has no delta; Slack throttles apps outside the marketplace to 1 request a minute and 15 rows | last, or through MCP or exports |

Sources: [Confluence scopes](https://developer.atlassian.com/cloud/confluence/scopes-for-oauth-2-3LO-and-forge-apps/), [Confluence rate limits](https://developer.atlassian.com/cloud/confluence/rate-limiting/), [Jira rate limits](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/), [Graph Selected permissions](https://learn.microsoft.com/en-us/graph/permissions-selected-overview), [SharePoint throttling](https://learn.microsoft.com/en-us/sharepoint/dev/general-development/how-to-avoid-getting-throttled-or-blocked-in-sharepoint-online), [Google scopes](https://developers.google.com/drive/api/guides/api-specific-auth), [Slack conversations.history](https://docs.slack.dev/reference/methods/conversations.history).

Permission handling (store only what the person may see) was not researched from primary sources; do not claim it until it has been.

## 5. Consent and security

Failure modes seen in practice, explained by the documentation:
- The hook runs outside the sandbox; the CLI is a Bash child inside it, so it cannot write the token directory (sandbox docs: commands write to the project folder and a temp folder; command hooks and local MCP servers run outside the sandbox).
- In `bypassPermissions` the hook has nobody to ask, so a token is minted with no dialog.
- A plugin cannot ship sandbox settings (`plugin.json` has no `sandbox` or `settings` key; unknown top-level keys are stripped). The fix through `sandbox.excludedCommands` is a per-machine step.
- `defer` ends the turn and works only with `-p`; in an interactive session the call goes through the normal permission flow.

Recommended design, from the documentation: expose each gated action (trust a site, connect, write the workspace repository, approve credentials) as a tool of the plugin's MCP server, with the tool's `_meta["anthropic/requiresUserInteraction"]` set to `true`. Claude Code then "shows that tool's permission prompt on every call Claude makes, even in `acceptEdits`, `auto`, and `bypassPermissions`", allow rules and a hook's `allow` do not skip it, and in `dontAsk` or `-p` runs it denies. Plugin MCP servers start with the plugin and run outside the sandbox, so the server performs the action itself and writes the trust record. The consent is the prompt on the call; no token file, no hook mint. The CLI refuses these actions and points to the tool. ([MCP: require approval for a specific tool](https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool), [permissions precedence](https://code.claude.com/docs/en/permissions#precedence-among-rules-hooks-and-mods), [sandboxing](https://code.claude.com/docs/en/sandboxing.md))

Enterprise layer, deployed through managed settings (administrator-only, MDM or server-managed): `permissions.disableBypassPermissionsMode: "disable"`; deny rules that cover the trust files and the trust commands (deny rules hold in every mode); `allowManagedHooksOnly` with the plugin force-enabled through `enabledPlugins`; `sandbox.allowUnsandboxedCommands: false`; a root-owned allowlist of sites as the trust source an agent cannot edit; OpenTelemetry events (`tool_decision`) as the audit trail ([monitoring](https://code.claude.com/docs/en/monitoring-usage#audit-security-events), [managed settings](https://code.claude.com/docs/en/managed-settings.md)).

Credentials: prefer OAuth 2.0 (3LO) for Atlassian over API tokens (Atlassian describes basic auth as less secure), and workload identity federation or the Azure CLI sign-in for Azure; store secrets through plugin `userConfig` with `sensitive: true` ([Atlassian](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/), [workload identity federation](https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation)). OWASP LLM Top 10 items that apply: LLM06 Excessive Agency, LLM01 Prompt Injection, LLM03 Supply Chain.

This design is untested. A spike must confirm the unknowns in section 8 before any code replaces the token.

## 6. Lifecycle, scale and the developer loop

Facts from the repository (file and line from the research pass):
- Format 4 reads no older data and has no migration (`lib/store.ts:10`; UPGRADING.md); the 3 to 4 bump forced a full rebuild of a real 4,000-file graph.
- The index carries no `user_version` or `application_id` (`src/db.ts`); a different build is detected by a fingerprint message and rebuilt, which is correct for derived data.
- Whole-kind reads load and sort every row in memory (`lib/history/shards.ts:102-106`, five callers); a changed shard is rewritten whole (`shards.ts:148-170`, up to 8 MiB per changed row). SQLite itself is far from its limits ([limits](https://www.sqlite.org/limits.html)).
- `cache/scope.jsonl` is git-ignored and called rebuildable, but `status --changes`, `forecast` and `scope-changes.md` read it and its series cannot be re-fetched (FORMAT.md section 5).
- The commit gate runs the tests related to staged files; `lib/consent/classify.ts` selects 206 of 599 test files, `lib/store.ts` 437; 215 test files spawn a process or the CLI; the hook is serial (`lefthook.yml`). Measured in this work: 7 to 25 minutes per commit, and twice a commit failed only after a 25 minute run.
- The marketplace entry has no `version`, `ref` or `sha`, so it tracks commits; releases have provenance attestation and checksums, but no SBOM and no dependency update bot ([host a marketplace](https://code.claude.com/docs/en/plugins/host-marketplace.md)).

Standard practice and the change:
- Schema: derived data is dropped and rebuilt, stamped with `application_id` and `user_version` ([pragma](https://www.sqlite.org/pragma.html)); source-of-truth data gets an ordered, tested `migrate N to N+1` with a dry run and a backup commit, expand then contract inside a major version, retired names reserved, as in protobuf ([proto3 rules](https://protobuf.dev/programming-guides/proto3/)); `min_reader` gating exists already, as in Git's repository extensions ([Git](https://git-scm.com/docs/repository-version)).
- Gate: fast static checks and smoke tests at commit; impact-selected tests at push or in CI behind a merge queue ([merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)). This part rests on practice, not on a fetched source.
- Distribution: tag releases, pin the marketplace entry by `ref` and `sha`, offer a stable and a latest channel through two marketplace entries; administrators control `autoUpdate`, `strictKnownMarketplaces` and `enabledPlugins` ([org](https://code.claude.com/docs/en/plugins/org.md)).

## 7. Roadmap

Phase 0: remove the daily cost and the known traps (days)
1. Pre-commit runs biome, typecheck and smoke tests only; related tests move to pre-push and CI.
2. Stamp the index with `application_id` and `user_version`.
3. Move `scope.jsonl` into committed data.
4. Tag releases, pin the marketplace entry by `ref` and `sha`; add an SBOM step and a dependency update bot.
5. Spike (one day): confirm the consent design on the unknowns in section 8.

Phase 1: the holes the field reports named (weeks)
6. Consent through a plugin MCP tool with `requiresUserInteraction`, plus the managed-settings layer, if the spike confirms it.
7. `maintain migrate` with dry run and backup, in place before the next format bump.
8. Confluence adapter and the document-source interface; Azure DevOps Wiki through the git reader.
9. Importers for `catalog-info.yaml`, CODEOWNERS and CycloneDX; AsyncAPI, protobuf and GraphQL schema files through the same pattern as OpenAPI.
10. Cap the related-test fan-out of central files.

Phase 2: scale and reach (quarter)
11. Read history from the SQLite tables instead of whole-kind JSONL loads; smaller shards or append segments.
12. Graph delta adapter for SharePoint; Google Drive adapter if the restricted-scope review is acceptable.
13. Optional SCIP `symbols` source (reader proven on three languages).
14. Import of runtime edge files.

## 8. Unknown or unverified

- Consent design: whether a hook `ask` shows a dialog in `bypassPermissions` (not stated in the docs read); whether `${CLAUDE_PLUGIN_DATA}` is writable inside the sandbox; whether the MCP approval prompt shows the tool input (host, folder); whether a plugin can ship a `settings.json`.
- Confluence: whether `/pages` can filter by modified time; the valid `body-format` values; webhook details.
- Jira webhook payload and expiry; Google domain-wide delegation; whether Microsoft or Google offer MCP connectors and what they expose; whether the Atlassian MCP server has a read-only mode; how to read Slack canvas content.
- Permission-aware ingestion (access-control mirroring): not researched from primary sources.
- SCIP: no governance or versioning policy found; release dates of scip-dotnet and scip-python not read.
- Dynatrace Smartscape page and Azure DevOps CODEOWNERS page returned 404.
- The commit-gate practice (impact-based selection, merge queue) has no fetched primary source beyond the merge queue page.
- NIST AI RMF and SP 800-53 mappings were not fetched.
