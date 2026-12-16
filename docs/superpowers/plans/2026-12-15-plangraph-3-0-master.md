# plangraph 3.0 Master Plan (index of sub-plans)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans. This document decomposes the release into sub-plans. Each sub-plan gets its own task-level plan file (with complete code and tests) written immediately before it is executed, because each one depends on what the previous one proves. All nine are mandatory for the one 3.0 release.

**Goal:** plangraph 3.0 produces one workspace graph holding the whole estate (tickets with full text, repositories, commits, pull requests, pipelines, cloud resources, identity directories, documents, decisions, plans), with source, date and confidence on every fact.

**Architecture:** the design in `docs/superpowers/specs/2026-12-15-plangraph-3-0-workspace-graph-design.md`: a private nested repository at the workspace root, a committed history tier of sorted JSON Lines shards next to the existing plan tier, one SQLite index, read-only source adapters behind a port with injected runners, and history-aware queries.

**Tech Stack:** TypeScript on Node 26, `node:sqlite`, `node:test`, zero runtime dependencies, the project's CLI runner in `test/helpers/cli-fixture.ts`.

## Global Constraints

- Node 26 or newer, no runtime dependencies (CONTRIBUTING.md).
- Every behavior change starts with a failing test; every security change is proven by reverting the fix and watching the test fail (CONTRIBUTING.md).
- No 2.x compatibility (spec decision 11): 3.0 reads and writes format 4 only, no migration command, no shims; data written by 3.x must open with later 3.x.
- All adapters are read-only (GET only); no secret value, no credential and no binary attachment is ever stored.
- Text from sources is untrusted: sanitize and fence before output (`lib/sanitize.ts`).
- Claims in docs must be proven by tests or marked unverified.
- A new command touches every enumerating test and document listed in P8; each command task updates them in the same task.
- Work happens on branch `feat/node-archive-delete-reset` today and on a dedicated branch for 3.0; nothing is pushed or released by the agent.
- No Windows symlink or solver test can be proven locally; they are proven in CI.

## Sub-plans

| # | Sub-plan | Deliverable | Depends on | Acceptance |
|---|---|---|---|---|
| P1 | Workspace graph | `findWorkspace(cwd)`; `setup init --workspace` (nested `git init`, `.gitignore`, parent `.git/info/exclude`); automatic local commits; `ingest absorb` with conflict open items; consent gate for `git init` | none | a workspace under a plain folder and under a git repo both behave; the parent repo stays clean; a child graph is untouched after absorption |
| P2 | History tier core | `docs/HISTORY.md`; validators in `lib/history/`; canonical shard read and write; the `history/` directory in the store (reset, fmt, compact, check, build); streaming index load; per-kind tables with indexes; format 4 only; measured build time | P1 | the acceptance dataset (about 8,000 work items, 130,000 commit rows, 10,000 edges) builds under a measured bound; a format 3 graph is refused with a clear message |
| P3 | Jira full depth | extended read-only allowlist; adapter for work items, details, sprints, boards, releases, projects, workflows, fields; delta and full reconcile; per-ticket change history | P2 | recorded fixtures reproduce complete comments and histories; reconciliation fails on a wrong count; no description or comment is truncated |
| P4 | Git, documents and `--root` | `--root` on `ingest git`, `ingest links`, `ingest plan`; every commit header; commit rows; manifests to packages and frameworks; document kinds with text; plan-key namespacing across repositories | P2 | two repositories under one workspace load into one graph; same-slug plans from two repositories do not collide |
| P5 | Azure DevOps | trust generalization (`ado:ORG` through trust, connect, consent, classify, PROVIDERS, KNOWN_SYS, harden, plugin.json); `az rest` runner with host allowlist; repos, pull requests with comments, pipelines and run summaries | P2, P4 | capability probe passes or is recorded as an open item; recorded fixtures load; the credential choke point test still passes |
| P6 | Azure and Entra | resources, function names, runtime, Monitor metrics (30 and 90 days), accounts and their readability; directories, app registrations, user flows, access policies; the regeneration proof against the owner's sign-in clients document | P5 | unreadable subscriptions become `account` rows and open items with the exact error; the sign-in clients document regenerates from stored rows |
| P7 | Identity, edges, reconcile | identity map and `person` rows; edge builders with evidence and confidence history; promotion and demotion; `maintain reconcile`; `coverage.md`; automatic open items | P3, P4, P5, P6 | the seven acceptance queries have the data they need; a wrong count and a lost evidence case are tested |
| P8 | Queries and surfaces | `find`, `trace`, `impact`; `ticket`, `graph`, `status` read history; skills text; MCP behavior; the top-level command count 15 to 18 in every pinned place | P7 | the seven acceptance queries pass on the synthetic organization |
| P9 | Acceptance, docs, release | the `acme` fixture and acceptance suite; scale test; security docs sweep (every sentence in spec section 6.6); upgrade note (rebuild, no migration); CHANGELOG; version in five places; full gates | P1 to P8 | all gates green in CI; the seven queries answered by hand on the real graph |

## Pinned places for any new command (checked in every command task)

`src/commands/surface.ts` (and `impl.ts` if routed), `src/commands/explain.ts` JOBS, `test/alignment.test.ts` (the top-level count and `BY_HAND`), `test/golden.test.ts` plus `test/golden/*.txt` (run with `UPDATE_GOLDEN=1` and review), `test/json-envelope.test.ts` SHAPES, `test/hostile-fuzz.test.ts` SHAPES, `test/mutation-kills-cli.test.ts` snapshot, `test/readme.test.ts` plus README tables, `test/packaging.test.ts` (TOKENS block via `node test/bench-tokens.ts`), `docs/TOKENS.md`, `docs/LAUNCH.md`, `docs/CONTRACT.md`, `docs/FORMAT.md` when storage changes, `CHANGELOG.md`.

## Order of execution

P1, then P2, then P3 and P4 (independent), then P5, then P6, then P7, then P8, then P9. Before P1 starts, its task-level plan is written (complete code and tests) and the plan is reviewed against the spec.

## Self-Review

1. **Spec coverage:** workspace graph (P1), history tier and index (P2), Jira full depth (P3), git, documents and `--root` (P4), Azure DevOps (P5), Azure and Entra (P6), identity, confidence and reconciliation (P7), queries (P8), acceptance and release (P9). Every section of the spec has an owner.
2. **Placeholders:** none in this index; each sub-plan's complete code is written in its own file before execution, which is deliberate, not a gap.
3. **Consistency:** names used here (`findWorkspace`, `ingest absorb`, `maintain reconcile`, `--root`, `find`, `trace`, `impact`) are the names used in the spec.
