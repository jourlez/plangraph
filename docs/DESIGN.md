# plangraph 2.0 surface: one core, thirteen commands, seven read tools, five skills

Owner-approved design (2026-11-28). Goal: the plugin is used seamlessly from plain requests; commands, MCP tools and skills align and never overlap.

## Principles (each backed by published evidence)

- Define every operation once, in the command registry (ports and adapters: the CLI, the MCP server and the skills are adapters over one core).
- Group by job, not by data kind; fold variations into flags (Docker 1.13 management commands; GitHub CLI: modifiers are flags).
- Few workflow-shaped tools that return meaningful context (Anthropic, "Writing effective tools for agents"); deep modules: `ticket KEY` answers everything about one ticket in one call.
- Overlap, not count, is what degrades tool selection (arXiv 2607.15593, AppSelectBench, MetaTool): no two commands or skills may do the same job.
- Plumbing is separate from everyday commands (git plumbing and porcelain): `maintain` holds what hooks and CI call.
- Read-only is a property of each operation (GitHub MCP read-only mode, `readOnlyHint`): the MCP tool list is exactly the registry's read operations an agent benefits from.
- Skills hold process, commands hold access (Anthropic skills explainer): a skill names commands, never adds one. Progressive disclosure: short bodies, long procedures in reference files.
- Gaps in the evidence: no study isolates description quality; no published guidance on overlapping skills (disjoint descriptions are our inference). The release is gated by measured routing, not by this document.

## The thirteen commands

| Command | Job | Risk | MCP tool |
|---|---|---|---|
| `ticket KEY` | everything about one ticket in one call | read | `ticket` |
| `status` | project view; `--sprint N`, `--person NAME`, `--ready`, `--blockers`, `--findings [KIND]`, `--open`, `--rules`, `--line` | read | `status` |
| `graph NODE` | relations from any node | read | `graph` |
| `check` | is the plan sound; `--independent`, `--drift`, `--stale`, `--docs` | read | `check` |
| `forecast` | will we finish; `--risk` | read | `forecast` |
| `try` | what-if, dry run | read | `try` |
| `flow` | `next`, `brief`, `status`, `actions` read; `claim`, `progress`, `done`, `link` write | mixed | `flow` (read forms) |
| `ingest` | bring data in: `git`, `links`, `requirements`, `plan`, `jira pull\|import\|text`, `fetch`, `saved`, `repos` | write | none |
| `record` | write knowledge: `link plan\|repo\|person`, `open-item`, `learning`, `fingerprints` | write | none |
| `docs` | `list`, `check`, `export` read; `build`, `report` write | mixed | none |
| `setup` | `init`, `takeover`, `doctor [--integrations]`, `trust`, `githooks`, `uninstall` | write | none |
| `maintain` | plumbing: `build`, `export`, `refresh`, `compact`, `fmt`, `resolve`, `schedule`, `units [--bundle]`, `card`, `hook` | write | none |
| `explain` | help for every command | read | none |

Old names are deleted everywhere (no aliases). `graph-materialize` (a v1 migration helper behind the pre-1.0 refusal) is deleted.

## Old to new (complete)

`ticket` `ready KEY` `neighbors` `chain` `context` -> `ticket KEY`. `ready --person/--sprint` -> `status --ready [--person N] [--sprint N]`. `map` -> `status`. `card` -> `status --line` (and `maintain card` for the hook). `blockers` -> `status --blockers`. `findings` -> `status --findings`. `sprint N` -> `status --sprint N`. `person NAME` -> `status --person NAME`. `open-items` (read) -> `status --open`. `rules` -> `status --rules`. `graph` -> `graph`. `check` -> `check`. `verify` -> `check --independent`. `sync --plan` -> `check --drift`. `stale` -> `check --stale`. `forecast` -> `forecast`. `simulate` -> `forecast --risk`. `whatif` -> `try`. `flow` -> `flow`. `flow-claim|progress|done|link` -> `flow claim|progress|done|link`. `ingest git|links|requirements` unchanged. `sp-ingest` -> `ingest plan`. `jira-pull|import|text` -> `ingest jira pull|import|text`. `sync-fetch` -> `ingest fetch`. `import` -> `ingest saved`. `repo scan` -> `ingest repos`. `sp-link` -> `record link plan`. `repo link` -> `record link repo`. `identity-map` -> `record link person`. `identity propose|list` -> `record link person --propose|--list`. `open-items --register|--close|--reopen` -> `record open-item`. `learn` -> `record learning`. `refs-update` -> `record fingerprints`. `docs list|check|export` unchanged. `docs-build` -> `docs build`. `report` -> `docs report`. `init` -> `setup init`. `takeover` -> `setup takeover`. `doctor` -> `setup doctor`. `integrations` -> `setup doctor --integrations`. `trust` -> `setup trust`. `githooks-install` -> `setup githooks`. `uninstall` -> `setup uninstall`. `build` -> `maintain build`. `export` -> `maintain export`. `refresh` -> `maintain refresh`. `compact` -> `maintain compact`. `fmt` -> `maintain fmt`. `resolve` -> `maintain resolve`. `schedule-load` -> `maintain schedule`. `units` -> `maintain units`. `bundle` -> `maintain units --bundle`. `hook-prompt` -> `maintain hook`. `explain` -> `explain`. `graph-materialize` -> deleted.

## The five skills

`setup` (take an existing project in, with or without Jira, start a new one, import one named source), `plan` (new project or expansion from requirements: superpowers plans, graph links, schedule, verify; replan, re-verify with cost preview; what-if applied; hands-off mode with the old autopilot authorization and hard stops), `ask` (every read: who owns, can it start, what blocks, load, forecast, consistency, what-if dry run), `work` (one ticket or many: brief, subagent, PR, evidence; the human approves requirements and merges), `report` (status per audience, generated documents, mirrors to Confluence, Google Docs, Notion, Claude Docs, Artifact). All model-invocable. Every skill that touches the plan ends with the upkeep routine: `maintain build`, `check`, `check --stale`, `docs check` (then `docs build`), record decisions and open questions. Jira is optional everywhere (connector present and tenant verified, else local `sp:` tickets). Jira stays read-only without the owner's AUTHORIZATION block.

## Proof gate (release blocker)

1. Alignment test: every skill command, MCP tool, hook command and doc table resolves to a registry operation; every command is used by a skill or a hook; MCP tools are exactly the registry's read operations marked for MCP; no two skill descriptions share a trigger phrase.
2. Routing probe: plain-sentence prompts run through the real `claude` binary; the new design must route at least as well as the 11-skill baseline measured first.
3. Size: the `explain` output and the MCP `tools/list` size are recorded in the CHANGELOG.
