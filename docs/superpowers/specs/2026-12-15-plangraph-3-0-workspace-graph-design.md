# plangraph 3.0: the workspace graph (design)

Date: 2026-12-15. Owner: the maintainer. Status: DRAFT for approval; every decision in section 2 was made by the owner, everything else is proposed. Facts marked "verified" were read in the code on 2026-12-15; "unverified" is named as such.

## 1. Goal, non-goals, principles

Goal: one graph per workspace that holds everything about an organization's software estate (every ticket with full text, repositories, commits, pull requests, pipelines, cloud resources, identity directories, documents, decisions, plans), with the source, the date and a confidence on every fact, queried by one CLI and one index, produced by plangraph.

Non-goals: replacing the systems of record; hosting anything; editing sources (every adapter is read-only); storing secrets or binary attachments.

Principles:
1. Text in git, derived index local. Nothing hosted.
2. Every row says where it came from, when, and a content hash.
3. A load is accepted only if it reconciles with the source's own counts.
4. Unknown and unreachable are recorded as open items, never guessed.
5. Ports and adapters: a source is an adapter behind one interface with injected dependencies (plangraph already injects runners and `ctx.fetchDeps`).
6. No compatibility shims: 3.0 is a clean major (decision 11), so the code stays simple.
7. Zero runtime dependencies, as today.

## 2. Decisions already made by the owner

| # | Decision |
|---|---|
| 1 | The world map is folded into plangraph; there is no separate engine. This is plangraph 3.0 (major) |
| 2 | The graph lives in a private local repository created at the workspace root, like `.claude/`. The user commits and pushes only if they want to |
| 3 | Commits in that repository are automatic and local; plangraph never pushes |
| 4 | Child graphs coexist; on a collision the parent absorbs everything from its children without deleting anything, so a child still works when opened alone |
| 5 | New read-only network adapters (Azure DevOps, Azure, Entra) are allowed if built on proven patterns: ports and adapters, injected dependencies, the existing trust and consent model |
| 6 | Full depth on every axis; images and videos are never mirrored; text attachments are mirrored; credentials and secret values are never collected; secret scanning is advisory only |
| 7 | Link confidence changes as evidence arrives and promotes automatically |
| 8 | Refresh runs on every merge to main plus one nightly full refresh (CI recipe, created only with separate approval) |
| 9 | The data schema is the v1.1 history schema in `docs/HISTORY.md` (copied from the owner's schema document, section 7 here) |
| 10 | The plugin is public; organization data never is |
| 11 | No compatibility burden: no 2.x project exists (this is the first use), so 3.0 does not read format 3, ships no migration command and keeps no compatibility shims. The owner's existing Portal plan graph (format 3) is rebuilt, not migrated. This overrides the CONTRIBUTING rule that data from a released version must open with the next one, for this major release only |

## 3. Architecture

```
<workspace root>/                       (a plain folder or a git repo; VS Code or Claude Code opens it)
  .plangraph/                           its own git repository (private, local); parent never sees it
    .git/
    format.json  config.json            format 4
    nodes/ events/ runs/ schedules/     plan tier, as today
    history/<kind>/<shard>.jsonl        history tier: sorted JSON Lines, committed
    cache/ plangraph.sqlite .txn/       derived, git-ignored
```

| Layer | Responsibility | New or existing |
|---|---|---|
| Workspace discovery | find the graph from any directory under the root | new (section 4) |
| Plan tier | tickets, requirements, decisions, schedules, people | existing |
| History tier | the full estate as sorted shards | new (section 5) |
| Sources (ports and adapters) | read-only loaders for Jira, Azure DevOps, Azure, Entra, git, documents | new (section 6) |
| Index | one SQLite built from both tiers | extended (section 5.3) |
| Identity and confidence | people map, edge classes with history | new (section 7) |
| Reconcile and coverage | counts against sources, open items, coverage report | new (section 8) |
| Queries | `ticket`, `graph`, `status` made history-aware; new `find`, `trace`, `impact` | extended and new (section 9) |

## 4. The workspace graph

### 4.1 Discovery (verified problem, proposed rule)
Today `findRoot` walks up to the nearest ancestor containing `.git` (src/context.ts), and `resolveBrainDir` (lib/fsafe.ts) refuses a graph directory outside that root. Two traps follow: a folder that is not a repository under the workspace would get its own graph, and a working directory inside the nested `.plangraph/` repository makes that repository the root.

New rule, `findWorkspace(cwd)`:
1. Walk up from `cwd`; the first directory that contains `.plangraph/format.json` or a `.plangraphrc` is the workspace root.
2. If `cwd` is inside a `.plangraph/` directory, the workspace root is that directory's parent.
3. If nothing is found, fall back to today's behavior (nearest `.git`), so 2.x projects work unchanged.
4. `--dir` and `PLANGRAPH_DIR` keep their precedence.

The confinement root for writes is the workspace root. The repository root used for mining git history is separate and set per operation (`--root PATH`, section 6.5).

### 4.2 Creation
`plangraph setup init --workspace` creates `.plangraph/`, runs `git init` inside it, writes its `.gitignore` for derived files, and, only if the workspace root is itself a git repository, appends `/.plangraph/` to the root's `.git/info/exclude` (local, never a tracked file). Verified experiment: without the exclude, a nested repository shows as untracked in the parent and `git add -A` warns "adding embedded git repository"; with the exclude the parent stays clean. The command requires the consent gate because it runs `git init`, which plangraph has never done.

### 4.3 Automatic local commits
Every command that changes tracked files in a workspace graph ends with one commit in the graph's own repository: `plangraph: <command> (<added> added, <changed> changed, <gone> gone)`. Author is the user's git identity, or `plangraph` when none is configured. Never pushed, never in a working repository, switchable with `workspace.autocommit: false`.

### 4.4 Absorbing child graphs
A descendant directory with its own `.plangraph/` is a child graph. At refresh (and `ingest absorb PATH`), the parent reads each child's plan tier and history read-only and merges it by id with provenance `absorbed_from`. Same id and same content: nothing changes. Same id and different content: the parent row is kept, the child's version is recorded as an `open_item` of class `conflict` with both hashes. Nothing is ever deleted or rewritten in a child, so a child opened alone keeps working. Idempotent.

## 5. The history tier

### 5.1 Layout and format
`history/<kind>/<shard>.jsonl`, one object per line, keys sorted, UTF-8, LF, rows sorted by id, each row with the envelope (`v`, `kind`, `id`, `src`, `seen`, `first_seen`, `h`, optional `gone`, `x`). Shard names are derived from the id so a refresh rewrites only the shards that changed (for example tickets by project and thousand). A shard stays under 8 MiB (the index cap is 64 MiB per file, verified). Canonical serialization is the same as the plan tier.

### 5.2 Kinds
The 18 kinds of the v1.1 schema plus the identity kinds `directory`, `app_registration`, `user_flow`, `access_policy`, and `project`, `workflow`, `field`. Reference: `docs/HISTORY.md` (to be written from the owner's schema document in sub-plan P2).

### 5.3 Index (verified limits that must change)
| Today | Limit | Change |
|---|---|---|
| `obs` cache table, primary key `(sys, xid)` | `MAX_OBSERVATIONS = 50,000`, no secondary index, lookups by `xid` alone are full scans | history tables per kind with the indexes the queries need; the 50,000 cap does not apply to history |
| Whole source text read into memory, rows inserted one by one | memory proportional to data | streaming line parse with prepared statements in one transaction |
| Index digest hashes every table on open | slow at 200,000 rows | per-file hashes (the `source_file` table already records them) decide what to reload |
| `MAX_SOURCE_BYTES = 64 MiB`, `parseJsonl maxLine = 1 MiB` | | shard cap 8 MiB; the longest row (a ticket with many comments) is bounded and tested |
| Build time: unmeasured. The existing bound is 24,000 ms for 5,000 tickets (test/hardening-perf-timing.test.ts) | | measure first in P2, then set a bound for the acceptance dataset (about 8,000 work items, 130,000 commit rows, 10,000 edges) |

The existing `cache/` tier stays for 2.x behavior and for sources that are not promoted.

## 6. Sources: ports and adapters

### 6.1 The port
```
interface Source {
  id: string;                              // 'jira' | 'ado' | 'azure' | 'entra' | 'git' | 'docs'
  kinds: readonly string[];                // history kinds it writes
  plan(ctx): Promise<Unit[]>;              // what to load (projects, repos, subscriptions)
  fetch(ctx, unit, cursor): Promise<{ rows: Row[]; next?: Cursor; notes: string[] }>;
  expected(ctx, unit): Promise<number>;    // the source's own count, for reconciliation
}
```
Adapters are pure given an injected `Runner`; real I/O lives in `src/fetch-runners.ts` (verified: this is how the Jira, GitHub and Confluence fetchers already work). Tests inject recorded fixtures.

### 6.2 Jira full depth
Reuse `lib/jira/client.ts` (read-only allowlist, manual redirects, 429 handling, 64 MiB body cap). Extend its allowlist `RULES` with GET for `issue/{key}/comment`, `issue/{key}/changelog`, `issue/{key}/remotelink`, `issue/{key}/worklog`, `field`, `project`, `status`, `board`, `sprint`, `user/search`, `search/jql` with `nextPageToken`. Per-ticket calls only for the change histories that search truncates (verified 2026-12-15: 31 of 200 sampled tickets, 1,266 of 7,799 overall). Verified rates: 16 ms per ticket; 7,799 tickets in about 100 seconds for the search pass.

### 6.3 Azure DevOps, Azure, Entra
Delegate authentication to the user's own login, the same pattern `ghRunner` uses for `gh`: a runner that executes `az rest --method GET` against an allowlist of hosts (`dev.azure.com`, `management.azure.com`, `graph.microsoft.com`) with the allowlisted child environment from `lib/childenv.ts`. plangraph never sees or stores a token for these sources. Trust targets: `ado:ORG`, `azure:SUBSCRIPTION`, `entra:TENANT`. Unverified: that the owner's login can read every endpoint in the plan (pull requests, pipelines, directories); P5 and P6 begin with a read-only capability probe.

### 6.4 Git and documents
Git history is read with `git -C <clone> log` (verified: `lib/history/git.ts`). Documents are read from clones.

### 6.5 `--root`
`ingest git`, `ingest links` and `ingest plan` gain `--root PATH`: the repository to read from. Today both the confinement root and the mining root are `ctx.root` (lib/history/git.ts lines 125-193, src/commands/integrations.ts `spFile`). The change separates them: writes are confined to the workspace root, reads come from `--root` (which must be inside the workspace root). Plan keys keep deriving from the file name; two plan files with the same slug from different repositories are refused unless `--root` is part of the key namespace (P4 decides: key prefix `sp:<repo>/<slug>`).

### 6.6 Trust and consent changes (verified code map)
| Place | Change |
|---|---|
| `lib/fetch/trust.ts` `canonicalTarget`, `src/commands/trust.ts` `SHOWN` | accept the new target shapes |
| `lib/consent/connect.ts` (`connectSubject`, `CONNECT_ALLOWED`), `lib/consent/classify.ts` `connectIn`, `src/commands/connect.ts` | generalize from Jira-only options |
| `lib/graph/files.ts` `KNOWN_SYS`, `lib/graph/provider.ts` `PROVIDERS` | register the new systems |
| `src/commands/sync-fetch.ts` `SYSTEMS`, `fetchTargets` | add branches or move to the port registry |
| `lib/consent/harden.ts` `excludedCommands`, `.claude-plugin/plugin.json` `network.hosts` | new commands and hosts |
| `src/jira-tenant.ts` `tenantCredentials` | stays the only credential choke point; `test/trust-boundary.test.ts` line 347 pins it |
| Docs that become false | SECURITY.md line 12 and the Jira read-only bullet, docs/JIRA.md lines 3 and 28, docs/LAUNCH.md item 5, README.md lines 75 and 406, docs/CONTRACT.md line 7, CONTRIBUTING.md rules, docs/GETTING-STARTED.md line 13, docs/MCP.md line 116. SECURITY.md also states a 120 s consent TTL while the code uses 30 s (existing error, fixed in P9) |

## 7. Data schema
Version 1.1 as approved: the envelope and 18 kinds plus the identity kinds, with the changes listed in the owner's schema document ("Changes in v1.1", changes 1 to 14). It is copied unchanged into `docs/HISTORY.md` in P2 and enforced by validators in `lib/history/`.

## 8. Identity, confidence, reconciliation

- Identity: one `person` per human, built from all git author names and emails plus tracker names; deterministic when the email local part matches across the organization's domains, inferred when only names agree, declared when a human says so. Inferred links are listed as open items for confirmation, never blocking.
- Confidence on every edge: `declared`, `deterministic`, `inferred`, with `confidence_history[]`; two independent evidence kinds, or a declaration, promote automatically; lost evidence demotes with a history entry.
- Reconciliation: each load compares its row count with `expected()` after listed exclusions and fails loudly otherwise. Known exclusions are data (Jira keys that were moved or deleted: 72 in ST, 1 in SE, 2 in SDH on 2026-12-15).
- Coverage report: generated `docs/plangraph/coverage.md` with counts per kind, source, date, exclusions and every unreachable source. Open items carry the exact access needed.

## 9. Queries and surfaces

- `ticket KEY`, `graph`, `status` read the history tier through the index, so they work for every ticket, not only planned ones. The MCP server exposes them already (seven read-only tools, verified), so agents get history without new MCP tools.
- New: `find TEXT` (full-text over summaries, descriptions, comments, documents if FTS is available in `node:sqlite`, otherwise indexed LIKE; unverified, tested in P2), `trace KEY|repo|resource` (everything connected with evidence and confidence), `impact repo|package@version` (what depends on it).
- Top-level command count is pinned at 15 (test/alignment.test.ts, README, `explain`); adding three makes 18 and every pinned place changes in the same task (list in the master plan, P8).

## 10. Format
- `FORMAT_VERSION` becomes 4 (lib/store.ts) and 3.0 reads and writes only format 4 (decision 11). A format 3 graph is refused with the existing `TOO_NEW`-style message plus the line "rebuild it with plangraph setup takeover"; there is no migration command.
- The history tier is part of format 4 from its first release; no `min_reader` juggling is needed.
- `docs/STABILITY.md` is updated to state that 3.0 is a clean break and what promise holds from 3.0 on (data written by 3.x opens with later 3.x).

## 11. Testing and acceptance
1. A synthetic organization fixture (`acme`) with a Jira export, two git repositories, an Azure listing and a directory export, all recorded; no company data in the repository.
2. The seven acceptance queries from the owner's shared-packages case study, answered on the fixture and then by hand on the real graph:
   1) repos pinning a vendor package with version, framework and live or retired state; 2) production apps on net6 in-process with 30-day executions; 3) everything connected to two named tickets; 4) whether a repo is deployed as an app, with evidence and confidence; 5) tickets mentioning a topic in text or comments, with owners; 6) which sign-in directories and apps an API uses; 7) the recorded state of a production setting.
3. Determinism (two loads, no diff), rebuild (delete the index, identical answers), reconciliation failure on a wrong count, no secret value stored, Windows. No compatibility tests with 2.x (decision 11).
4. Scale: the acceptance dataset builds under a measured bound.
5. Every command-enumerating test updated (alignment, golden, json-envelope SHAPES, hostile-fuzz SHAPES, mutation-kills-cli, readme, packaging TOKENS block, surface-commands).

## 12. Release gates
`npm run bulletproof:check`; `test:coverage` (floors 99/95/98 plus a per-file floor over `lib/`, `src/`, `mcp/`); `knip`; `upgrade:check`; `validate:plugin`; the mutation gate (unverified: whether a new `lib/` file must be listed in scripts/mutate.ts); `release.yml` requires the Windows suite in 10 shards and the version in five places. Locally unavailable on the owner's machine: Windows symlink tests and the solver suite (225 environmental failures on untouched `main`), so those gates are proven in CI.

## 13. Risks
Adapter scope is large; Entra and Azure reads depend on the owner's login permissions (unverified); index build time at 200,000 rows is unmeasured; widening the network surface changes the plugin's security promise (section 6.6); `--root` touches path resolution used across the code; the Windows symlink limitation hides some failures locally.
