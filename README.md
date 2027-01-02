# plangraph

[![ci](https://github.com/jourlez/plangraph/actions/workflows/ci.yml/badge.svg)](https://github.com/jourlez/plangraph/actions/workflows/ci.yml)

plangraph is a Claude Code plugin that keeps a project's plan as a small graph in git: requirements, decisions, tasks and tickets, people, repositories and history, as one small text file per node. It takes over an existing repository (`plangraph setup takeover`) or starts from one plan document, answers plan questions with one local command that prints a few lines ("can this start?", "who owns this?", "what breaks if it moves to Ben?"), generates documents from the graph, and checks every answer against two exact rules (a handoff rule and a capacity rule). It never calls a model and never writes to Jira, GitHub or Confluence.

Status: 4.8.2: nineteen commands, ten read-only MCP tools, five approval tools, five skills, spec traceability (`ingest trace`) and document reconciliation: registers, decisions-made lists, errata, rules, requirement history and reviewer verdicts (`ingest registers|errata|rules|history-reqs`, `record verdict`, `status --verdicts`). Evidence is a citation check, and verdicts come from reviewers outside the tool. What was verified, and what was not, is listed in [docs/LAUNCH.md](docs/LAUNCH.md) and in [Known limits](#known-limits-and-roadmap). No token or accuracy benefit has been measured (see [Measured results](#measured-results)); nothing here claims one.

## Contents

- [What it does, and what it does not do](#what-it-does-and-what-it-does-not-do)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quickstart](#quickstart)
- [How it works](#how-it-works)
- [What runs on your machine](#what-runs-on-your-machine)
- [Commands](#commands)
- [Skills](#skills)
- [Configuration](#configuration)
- [Works with](#works-with)
- [The solver](#the-solver)
- [Measured results](#measured-results)
- [Security model](#security-model)
- [Quality](#quality)
- [Troubleshooting](#troubleshooting)
- [FAQ](#faq)
- [Known limits and roadmap](#known-limits-and-roadmap)
- [Development](#development)
- [Contributing](#contributing)
- [Security](#security)
- [Changelog](#changelog)
- [License](#license)

## What it does, and what it does not do

What it does:

- Stores the plan as small text files in your repository (`nodes/<kind>/` with one file per ticket, person, sprint, requirement, decision and so on, a line per field, canonical order; `events/`, `runs/` and `schedules/` for append-only batches), so plan changes are reviewed and merged like code with stock git: no merge driver, no setup per clone. `plangraph check` guards what git cannot, and `plangraph maintain resolve` repairs mechanical conflicts.
- Takes over an existing project in one resumable pipeline (`plangraph setup takeover`): scans repositories, accounts for every file (census), reads history, requirements, decisions, open-decision registers, errata, rules and plan documents, links them to the plan, lists where documents disagree, optionally fetches trusted trackers, builds and checks the graph, and ends with a gap report that lists every unknown instead of guessing it.
- Orchestrates work from the graph (`plangraph flow next`, `flow brief`, `flow claim`, `flow progress`, `flow done`): which task can start, a bounded brief for one task, and append-only events with evidence.
- Generates documents from the graph (`plangraph docs build`, `plangraph docs check`): roadmap, status, requirement trace, architecture, onboarding, decision index, release notes, the change-impact report (which tickets to review when a requirement changed) and one page per repository.
- Gives an agent a short overview and one-task digest (`plangraph status`, `plangraph ticket`) and keeps the index fresh through git hooks and `plangraph maintain refresh`.
- Answers plan questions with the `plangraph` command: `plangraph ticket KEY` gives everything about one ticket (details, whether it may start, what it needs, the longest chain behind it, its digest), `plangraph status` gives the project, a sprint, a person, the blockers and the open items, and `plangraph check --stale` lists the verdicts that are stale.
- Checks a plan, or a proposed move, against the strict handoff rule and the capacity rule, and lists every violation with a fix (`plangraph check`, `plangraph check --independent`, `plangraph try`).
- Finds the smallest set of moves that brings an overloaded person under capacity (`plangraph try --relieve`), and every valid slot for one ticket (`plangraph try KEY --find`). Both are read-only.
- Computes a schedule with an exact constraint solver (OR-Tools CP-SAT) and rechecks the result with an independent verifier (`plangraph-solve-run`).
- Lists only the readiness verdicts whose inputs changed (plan text, files, Jira, links, producers), so a re-audit covers what changed and nothing else (`plangraph check --stale`).
- Covers a requirements document with tickets, deterministically: `plangraph spec init FILE` drafts a profile (language, page markers, module lines or headings, stages), `spec ingest` reads the document into requirement nodes per module (flat extracted text in English or Spanish, or structured markdown; modal words are data in `lib/spec/lexicon/`), `spec propose` ranks candidate tickets with TF-IDF and prints them, the `plan` skill (or you) confirms each pair with `spec accept`, `spec reject` or `spec waive`, and `plangraph status --spec`, `spec gaps` and `spec delivered` answer how much of each module is covered and delivered (two bounds: code evidence only, and tracker done counted too); `spec audit sample|record|report` measures how often a first-pass cover is right, and `status --spec` prints `% covered` and `% delivered` only when that audit passes (otherwise `% with evidence (unaudited)`). Nothing is confirmed from a score, and an edited statement makes its links suspect (`check --spec`). See [docs/FORMAT.md](docs/FORMAT.md) section 16.
- Tracks product modules and progress: `plangraph ingest modules` derives modules from manifests, CODEOWNERS and directories; `plangraph status --modules` prints percent done per module, `plangraph status --module ID` one module's brief, `plangraph status --portfolio` one line per project, `plangraph forecast --by module` the finish range per module (the project finish is the slowest module), `plangraph check --drift --code` the tracker's done count against merged code, and `plangraph docs build --auto` and `plangraph docs check --ci` keep the `modules.md`, `progress.md` and `scope-changes.md` documents live. `status --modules` counts a ticket as mapped at any confidence; `ingest modules` counts medium confidence or better.
- Install is the only setup. A local graph is created in a git-excluded directory at first open and refreshed by fingerprint. The kill switches are `PLANGRAPH_AUTO=off`, `~/.config/plangraph/auto`, a `.plangraph-off` file, the options `activation`, `auto_refresh`, `card` and `prompt_hook` set to `off`, and `CI`; [docs/AUTOMATION.md](docs/AUTOMATION.md) lists them and how to undo the local graph. Nothing is injected into prompts until injection is validated.
- Injects, by default, a short plan card once per session and, on a graph above the size rule, owner and blockers of a ticket you name in a prompt; a read-only MCP server is opt-in. Each turns off with its option, and the skills and the `plangraph` command need none of them.

What it deliberately does not do (decision record: [docs/REUSE.md](docs/REUSE.md)):

- **No Jira writes.** The tool reads Jira only. Comments, transitions and new issues go through the Atlassian connector, and the skills only propose them for the owner to approve.
- **No publishing or sending.** `plangraph docs report` writes local files. Publishing goes through the Artifact tool, Claude Docs or Confluence; Slack messages are drafts a person sends.
- **No session memory, handoff or code navigation.** OpenWolf owns those, and plangraph only reads its files. Development workflow (brainstorming, plan writing, TDD, review) belongs to the superpowers skills, which the plugin recommends and never starts.
- **No model calls** in the tool itself.

## Requirements

**Supported platforms: macOS, Linux and Windows.** On Windows plangraph needs Git for Windows (git on the `PATH`; its `sh` runs the optional git hook scripts) and the same Node as elsewhere; the `bin\plangraph.cmd` and `bin\plangraph-solve-run.cmd` launchers start the CLI and the solver without a POSIX shell. Windows has no `O_NOFOLLOW` and no mode bits, so the file layer refuses a link with an `lstat` check before the open and compares the identity of the opened handle with it (the NTFS file index), and trust files rely on the ACL of your user profile; `docs/CONTRACT.md` says what is checked where. The Jira credential comes from the environment or from the Windows Credential Manager (`PasswordVault`, read through `powershell.exe`). An organisation allowlist of fetch sites is read from `%ProgramFiles%\ClaudeCode\plangraph-allowed-sites.json` only: a standard user cannot write there, and Node cannot read an ACL, so a file anywhere else is ignored. Verified means the suite and the real binary ran on macOS, on Linux and on Windows (`windows-latest`, Node 26) in CI: every push runs the platform-specific tests on Windows, and every release, a weekly run and a manual run the full suite there. The Claude Code hooks of the plugin run `node` directly, not a shell script. The optional git hook scripts that `plangraph setup githooks` writes are three-line POSIX `sh` wrappers (Git for Windows runs them with its own `sh`). A few tests that need POSIX file modes, FIFOs or shell shims are skipped on Windows, each with its reason in the test; WSL is not needed. Not verified: ReFS, FAT and network drives.

> **Which Node, how to get it.** Node.js 26.0 or newer (the floor; the index uses the built-in `node:sqlite`, which is still a release candidate in Node 26, so the floor is the one major this plugin is tested on, not a technical limit: the sources only need type stripping, stable since Node 24.12). Check with `node --version`. If it is older, install a current one with nvm (`nvm install 26`) or fnm (`fnm install 26`). The repository's `.node-version` file holds the Node major that development and CI use; `fnm use` reads it, and with nvm you pass the number yourself (`nvm use 26`).

| Requirement | Version | Needed for |
|---|---|---|
| Node.js | 26.0 or newer (the index uses the built-in `node:sqlite`) | everything |
| git | any recent version | the data, history, stale detection |
| Claude Code | 2.1.329 or newer (`engines.claude-code` is `>=2.1.329` in `plugin.json`) | the plugin: hooks, skills, `plangraph` on the Bash PATH |
| Python 3 with OR-Tools, installed through uv (recommended: uv installs pinned, hash-verified packages on the first run), or a Python 3.10 to 3.14 | OR-Tools has no wheel for Python 3.15 yet | the scheduling solver only (`plangraph-solve-run`); everything else works without it |
| `gh`, signed in | any recent version | optional: `plangraph ingest fetch` reads GitHub with your own token |

In short: Node 26.0 or newer, git, and Claude Code 2.1.329 or newer. (`engines.node` is `>=26.0` in `package.json`.) Live sessions were run on Claude Code 2.1.329. CI validates, installs and runs the installed CLI with 2.1.358, without a live session. There are no runtime npm dependencies.

**Telemetry: none.** The plugin collects and sends nothing about you or your project. This was checked by searching the code (`src/`, `lib/`, `bin/`, `mcp/`, `hooks/`) for network access: there are two HTTP clients: `lib/jira/client.ts` (read-only Atlassian requests, run only by `ingest jira pull`, `ingest jira text` and `ingest fetch` for a Jira target you named in `config.json` and trusted with `plangraph setup trust`) and `lib/fetch/az.ts` (GET-only requests to `dev.azure.com`, `management.azure.com` and `graph.microsoft.com`, with an access token the Azure CLI you are signed in to gives it, for an `ado:`, `azure:` or `entra:` target you trusted; see [docs/AZURE.md](docs/AZURE.md)). GitHub is read through your own `gh` by `ingest fetch` the same way, and the solver's first run downloads pinned packages through uv. Nothing else opens a socket. The check is a search of the source, not a network capture; see [docs/LAUNCH.md](docs/LAUNCH.md).

## Installation

### From GitHub, inside Claude Code

```text
/plugin marketplace add jourlez/plangraph
/plugin install plangraph@plangraph-marketplace
```

Restart Claude Code to load the hook, the skills and the commands.

The same steps from a terminal, with the `claude plugin` CLI:

```bash
claude plugin marketplace add jourlez/plangraph
claude plugin install plangraph@plangraph-marketplace
```

Add `--scope project` or `--scope local` to `claude plugin install` to install for one project instead of for your user (the default scope is `user`).

### From a local path

Clone the repository, then add the folder as a marketplace from its local path:

```bash
git clone https://github.com/jourlez/plangraph.git
claude plugin marketplace add ./plangraph
claude plugin install plangraph@plangraph-marketplace
```

Inside Claude Code the equivalent is `/plugin marketplace add <path to the clone>`, then the same `/plugin install` command.

### Updating

```bash
claude plugin marketplace update plangraph-marketplace
claude plugin update plangraph@plangraph-marketplace
```

Restart Claude Code to apply the update.

### Uninstalling

```bash
claude plugin uninstall plangraph@plangraph-marketplace
claude plugin marketplace remove plangraph-marketplace
```

`--keep-data` on `uninstall` keeps the plugin's data directory. Your graph data stays in your repository: the graph directory (`.plangraph/` by default) is plain text that you own.

To remove what the plugin added to a repository, run `plangraph setup uninstall` first: it removes the `.githooks/` scripts it wrote (if you did not edit them) and the `.gitignore` lines it added, and, after you confirm with `--yes` or a typed `y`, the local cache and the index. It never deletes `nodes/`, `events/`, `runs/`, `schedules/`, `config.json` or `format.json`; delete the graph directory yourself if you want the plan gone. To remove one person's data from the plan and its history, see [docs/ERASURE.md](docs/ERASURE.md).

### Turning the card, the prompt hook and the MCP server on or off

The injections were measured twice. On a synthetic plan of 30 tickets they did not help and one lowered accuracy. On a real plan of 1,518 tickets, with the prompt-hook facts injected, the model answered as accurately (no difference at n=22) with about 55 percent fewer input tokens and 33 to 39 percent lower cost than the baseline, and with about a fifth of the input tokens of pulling every fact by command (see [Measured results](#measured-results) and [docs/BENCHMARK.md](docs/BENCHMARK.md)). That is one plan and one repeat, and the session card was not part of it. The card and the prompt hook are on by default (the owner's decision), and the prompt hook keeps its size rule; the MCP server is off by default. The skills and the `plangraph` command (`plangraph status`, `plangraph ticket`) work without them.

The plugin declares three options:

| Option | Values | Default | What `on` does |
|---|---|---|---|
| `card` | `auto`, `on`, `off` | `auto` | `auto` injects the short plan card at session start (and runs the quiet refresh) |
| `prompt_hook` | `auto`, `on`, `off` | `auto` | `auto` adds them above the size rule, `on` always: owner and blockers of a ticket named in your prompt (UserPromptSubmit). The hook stays registered; with the option off it exits silently at once |
| `mcp` | `on`, `off` | `off` | `on` starts the read-only MCP server |

- Inside Claude Code: `/plugin configure plangraph@plangraph-marketplace`.
- At install time: `claude plugin install plangraph@plangraph-marketplace --config card=auto --config prompt_hook=on --config mcp=on`.
- Later, from a terminal: `echo '{"card":"auto","prompt_hook":"on","mcp":"on"}' | claude plugin configure plangraph@plangraph-marketplace --values-stdin`. Use `off` to turn one back off (`--config card=off`).
- For one shell or one machine: `PLANGRAPH_CARD=auto` (or `PLANGRAPH_CARD=off`; unset also means off), `PLANGRAPH_PROMPT_HOOK=on`, `PLANGRAPH_MCP=on`. The three are strictly opt-in: only the explicit value turns one on, and the code does not rely on Claude Code exporting the default. Claude Code exports the plugin options as `CLAUDE_PLUGIN_OPTION_CARD` and `CLAUDE_PLUGIN_OPTION_PROMPT_HOOK`.

### Verifying the install

1. Run `/plugin` in Claude Code (or `claude plugin list` in a terminal). `plangraph@plangraph-marketplace` should be listed as enabled. `claude plugin details plangraph` lists the skills, the two hooks and the MCP server.
2. In a Claude Code session, ask Claude to run `plangraph explain`. It prints the command list. `plangraph` is on the Bash PATH only inside Claude Code sessions with the plugin enabled; see [Troubleshooting](#troubleshooting) for terminal use.
3. In a project, run `plangraph setup doctor`. It checks Node, the data format and the solver runtime, and exits 0 when all are fine.

The GitHub and local-path installs, `configure`, `update`, `uninstall` and `marketplace remove` above were run with the `claude plugin` CLI of Claude Code 2.1.329 in an isolated configuration. The interactive `/plugin` menu was not exercised for this README.

For a whole team (who connects a tracker, what the administrator sets once, what CI needs, what the consent gate does and does not stop), see [docs/TEAM-SETUP.md](docs/TEAM-SETUP.md). Adopting it in another project takes one install and one pasted prompt: see [docs/ADOPT.md](docs/ADOPT.md). To run it across many projects (new, expanding, or inherited with or without Jira), paste or point a session at [docs/HANDOFF.md](docs/HANDOFF.md): it carries the playbooks, what to look for, the Jira rules and first-run prompts.

## Quickstart

Two ways in. Both are short here; [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md) walks the first one end to end.

- **An existing project** (a repository with history, documents and maybe a tracker): run `plangraph setup takeover` and read the gap report. Its commands, output and prose are in [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md).
- **A new plan from one document**: below.

Every command marked `# runs` in this README and in the getting-started guide is executed by `test/docs-examples.test.ts` in a temp copy of a small synthetic project (a git repository `widgets` with three commits, two authors and one plan document), and its output is compared with the block that follows. Inside Claude Code you normally ask in plain words and Claude runs these commands for you; the `setup` skill wraps `plangraph setup init` and `plangraph setup takeover`.

### A new plan in five minutes

The plan document is a superpowers-style implementation plan: `### Task N:` headings, a `Points:` line, a `Files:` list and an `Interfaces:` block that names what each task consumes and produces. Three tasks: a CSV formatter (task 1), an export query (task 2) and an HTTP handler that needs both (task 3).

1. Create the graph directory in your repository:

```bash
plangraph setup init   # runs
```

```text
initialised .plangraph: edit config.json, then fill the plan with `plangraph setup takeover` (an existing project) or `plangraph ingest plan PLAN` (a plan document), then `plangraph maintain build`
added /docs/plangraph/ to .gitignore
suggested lines for this repo's CLAUDE.md (printed only, nothing written):
## Plan questions
Use `plangraph` for plan questions (ticket, status, try, check); do not read .plangraph/*.jsonl or the index.
Run `plangraph explain` for the full command list.
to write the steer into AGENTS.md, run `plangraph setup init --agents`
```

   It writes `config.json`, `format.json` (format 2, entity storage), the generic learnings and a `.gitignore` for the cache, the index and the staging directory, and adds the generated documents directory to the repository `.gitignore` (the `added` line). It writes no `.gitattributes`, no git config and no CLAUDE.md (it prints the lines to add). Use `.plangraphrc` (`{"dir": "docs/plan-graph"}`) for another directory.

2. Ingest the plan document. `--owner` and `--sprint` place the tasks that have no slot yet:

```bash
plangraph ingest plan docs/superpowers/plans/2026-01-05-widget-export.md --owner Ana --sprint 1   # runs
```

```text
ingested sp:2026-01-05-widget-export: 3 tasks, 2 edges, 0 findings; scheduled 3 tasks
warning: seeded 3 tasks for Ana in sprint 1: 7 story points (capacity is not checked here)
```

   The ingest wrote one epic ticket and one ticket per task under `nodes/ticket/`, the two `needs` links of task 3 as `links` lines on that ticket, and a schedule version under `schedules/`. An edge means "consumer needs producer". From Jira, `plangraph ingest jira pull` or `plangraph ingest jira import` produce a snapshot (see [Works with](#works-with)); for a whole existing project, use `plangraph setup takeover`.

3. Build the index and check the plan:

```bash
plangraph maintain build   # runs
```

```text
built .plangraph/plangraph.sqlite: 4 tickets, 2 links, 0 evidence rows, 0 findings, 16 learnings
cache missing: committed graph only; run plangraph setup takeover
```

```bash
plangraph check   # runs
```

```text
scheduled 3 of 4 tickets | links 2 | strict-rule violations 0 | person-sprints over cap 0 | loop-free true | last sprint 1
```

```bash
plangraph check --independent   # runs
```

```text
OK plan valid (4 tickets)
```

   `check` and `check --independent` exit 1 on a violation. `check --independent` is a second, independent implementation of the same rules. The index holds 4 tickets (the epic and three tasks); `check` counts the 3 that are placed in a sprint.

4. See what Claude sees at session start, and ask the common questions:

```bash
plangraph maintain card   # runs
```

```text
plangraph 9158ae19 | 4 tickets, 2 links, S1-S1, 1 person
verdicts: <untrusted n="cd74b53e">4 unrated</untrusted>
over cap: none
work: 0 done, 2 can start now, 1 cannot start yet
graph questions: use plangraph (ticket, status, try, check); do not read .plangraph/*.jsonl
```

```bash
plangraph ticket sp:2026-01-05-widget-export/3   # runs
```

```text
== ticket
sp:2026-01-05-widget-export/3 | 2 SP | <untrusted n="792bfd65">plan S1 Ana</untrusted> | needs 2 | needed by 0 | <untrusted n="a471bcf9">HTTP handler</untrusted>
== ready
NOT READY sp:2026-01-05-widget-export/3
- waits for sp:2026-01-05-widget-export/1 (impl_status todo, planned S1 Ana)
- waits for sp:2026-01-05-widget-export/2 (impl_status todo, planned S1 Ana)
(statuses as of the last build: pass --jira snapshot.json for live ones)
== links
sp:2026-01-05-widget-export/3 needs (2): sp:2026-01-05-widget-export/1 S1/<untrusted n="dea210f0">Ana</untrusted>, sp:2026-01-05-widget-export/2 S1/<untrusted n="dea210f0">Ana</untrusted>
sp:2026-01-05-widget-export/3 is needed by (0):
== chain
longest chain behind sp:2026-01-05-widget-export/3: 1 hops, 0 handoffs, 2 critical paths
  sp:2026-01-05-widget-export/1 S1 <untrusted n="dea210f0">Ana</untrusted>
  sp:2026-01-05-widget-export/3 S1 <untrusted n="dea210f0">Ana</untrusted>
== context
context sp:2026-01-05-widget-export/3 <untrusted n="a471bcf9">HTTP handler</untrusted> | owner Ana | S1 | 2sp
blockers: sp:2026-01-05-widget-export/1, sp:2026-01-05-widget-export/2
```

```bash
plangraph status --ready sp:2026-01-05-widget-export/3   # runs exit 1
```

```text
NOT READY sp:2026-01-05-widget-export/3
- waits for sp:2026-01-05-widget-export/1 (impl_status todo, planned S1 Ana)
- waits for sp:2026-01-05-widget-export/2 (impl_status todo, planned S1 Ana)
(statuses as of the last build: pass --jira snapshot.json for live ones)
```

```bash
plangraph status   # runs
```

```text
plangraph status | 4 tickets (3 tasks, 1 epic), 0 repos, 1 person
owners: Ana 3
epics: sp:2026-01-05-widget-export 0/3
fresh: index 9158ae19, cache age unknown
done 0/3 tasks in the plan (0 from plan snapshot, 0 from the tracker's fetch cache or history tier)
```

   Text that comes from your data is printed inside `<untrusted>` fences, so the model treats it as data.

5. Test a move before making it. `plangraph try` is a dry run that changes nothing (`plangraph record repair` is the one that applies a repair):

```bash
plangraph try sp:2026-01-05-widget-export/1 --sprint 2   # runs exit 1
```

```text
NO: sp:2026-01-05-widget-export/1 -> Ana S2. CONSUMER_EARLY sp:2026-01-05-widget-export/3 (S1 Ana, needs S2). Fix: keep S2 (1 other shifts, 0 owner changes). touches: plan docs/superpowers/plans/2026-01-05-widget-export.m~
```

```bash
plangraph try sp:2026-01-05-widget-export/3 --sprint 2   # runs
```

```text
OK: sp:2026-01-05-widget-export/3 -> Ana S2. Ana S2 2/40. Frees 2 on Ana S1. touches: plan docs/superpowers/plans/2026-01-05-widget-export.m~
```

   Moving the formatter (task 1) to sprint 2 is refused, because task 3 needs it and stays in sprint 1. Moving the handler (task 3, which nothing needs) is fine.

6. Commit the text files (`git add .plangraph`). The index `plangraph.sqlite` and the cache are git-ignored and rebuilt by `plangraph maintain build`.

7. Check the setup and the companion tools with `plangraph setup doctor` (data format, Node version, solver runtime) and `plangraph setup doctor --integrations` (which of superpowers, OpenWolf, context7 and the rest are present). Their output depends on the machine, so the tests do not run them.

8. Keep the index fresh and see what else is there: `plangraph setup githooks` writes git hooks that run `plangraph maintain refresh --fast --quiet`; `plangraph docs build` writes the generated documents; `plangraph flow next` lists the tasks that can start. See [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md).

### Merging and re-auditing

**A fresh clone.** Nothing to set up: the plan is plain files and stock git merges them. Run `plangraph maintain build` to make the index. After a merge, run `plangraph check`; if git left conflict markers in a plan file, `plangraph maintain resolve` repairs the mechanical cases and `plangraph check` names the rest by file and line.

**Incremental re-audit.** `plangraph record fingerprints` records the inputs of each audited verdict (here, the plan task sections of an ingested superpowers plan). After the plan text changes, `plangraph check --stale --list` names exactly the verdicts to redo, and the `plan` skill (through `plangraph maintain units`) prepares agent work units for only those tickets and shows the cost before anything is spent. Add `--jira snapshot.jsonl` to include Jira changes.

### First day on an existing Jira board

Ten commands, in this order, in a repository whose Jira project already has issues (ECO and the paths are examples; `setup connect` asks for your approval):

```bash
plangraph setup connect jira --host example.atlassian.net --jql 'project = ECO' --alias eco   # 1 connect (one consent)
plangraph ingest fetch                                  # 2 fetch the issues into the git-ignored cache
plangraph setup takeover                                # 3 build the plan, requirements and the gap report
plangraph record link person jira:eco:ACCOUNT-ID alex --name "Alex"   # 4 record each person once
plangraph record link plan --track-map track.json --id-pattern '^T:([^/]+)/(.+)$' --write   # 5 link plan tickets to Jira keys
plangraph record schedule tracker                       # 6 dry run: owner and sprint from the tracker
plangraph record schedule tracker --write               # 7 record the schedule
plangraph check --drift                                 # 8 plan against tracker (exit 1 when they differ)
plangraph record history --write                        # 9 history.jsonl from the fetched sprints (dry run without --write)
plangraph forecast                                      # 10 a range, or exit 4 when it refuses (thin history, missing sizes)
plangraph status --sprint 5                             # 11 who has what in sprint 5
```

A mapping made under one alias (`jira:alpha:Gwen`) also holds for another alias that your registry file (`jira-sites.json`) points at the same Jira site (`jira:beta:Gwen`), and a hand-made `jira:Gwen` holds for every alias, so renaming an alias or adding a second one for the site does not orphan your people. Aliases of different sites never share a mapping, even when the display name is the same: map each with `plangraph record link person`. If two entries of one site name different people, none is used.

## How it works

### Data model

- **Text in git is the source of truth.** The graph directory holds one `.pg` file per node under `nodes/` (tickets, people, sprints, epics, repos, open items), append-only batch files under `events/` and `runs/`, immutable schedule versions under `schedules/`, and `config.json`, `format.json`, `meta.jsonl`, optional `history.jsonl` and `actuals.jsonl`. Each file is canonical: sorted lines, fixed spelling, trailing newline. Unknown fields are kept, never interpreted. The index, the observation cache and the solver input are derived and git-ignored. Details: [docs/FORMAT.md](docs/FORMAT.md).
- **The SQLite index is a throwaway derived file.** `plangraph maintain build` writes `plangraph.sqlite` atomically and records a fingerprint of the text it was built from and a digest of its own rows. When the text changes, every command that reads the index refuses (exit 4, one `error: the index is stale` line and `try: plangraph maintain build`) and prints nothing from it; only the session card (which says `STALE` itself) and `check` (which names damaged text) still run, and `--if-present` answers silently. A full `plangraph maintain build` took 3.5 s on a plan of 1,518 tickets and 6,559 links (warm file cache, 2026-12-09); after one edited node file it took 2.6 s. The index is git-ignored.
- **Merging.** There is no merge driver: git merges the files as text. Two branches that edit different nodes, or non-adjacent fields of one node, merge clean; adjacent lines conflict in that one file. A conflicted file is skipped (the card says `store: N problem files`), `plangraph check` lists it with file and line, and `plangraph maintain resolve` unions the collection lines and leaves scalar conflicts for you. A valid merge can still break a plan rule, so run `plangraph check` after a merge.
- **Format versions.** `format.json` holds `format_version` and `min_reader`. A tool refuses to write to a newer format.

### The two rules

**Strict handoff rule.** For a link "consumer needs producer": `sprint[consumer] >= sprint[producer] + (owner[consumer] !== owner[producer] ? 1 : 0)`. Another person's output must land in a strictly earlier sprint; the same person may do both in the same sprint.

**Capacity rule.** `config.caps[person] ?? config.caps.default` is a person's capacity in story points per sprint. The load of each person-sprint cell must fit within it.

**Frozen history.** Finished work is fact, not a constraint. A ticket is closed when its `jira_status` is `Done` or listed in `closed_statuses` (or, for a superpowers task, its `impl_status` is `done`). A ticket is frozen, and keeps its slot, when it is closed, its status is listed in `frozen_statuses`, it is frozen explicitly, or its sprint is below `frozen_before_sprint`. A link whose producer is closed is always satisfied, a link between two frozen tickets is never a violation, and a cell's capacity binds only its free load (`max(0, cap - frozen load)`). `plangraph check`, `plangraph check --independent`, `plangraph try`, `plangraph ticket` and the solver all read this one predicate (`lib/frozen.ts`). `plangraph maintain schedule` refuses a schedule that moves a frozen ticket. Full statement: [docs/CONTRACT.md](docs/CONTRACT.md).

### Data flow

```mermaid
flowchart LR
  subgraph repo["Your repository (git)"]
    T["graph directory<br/>nodes/ events/ runs/ schedules/ + config.json"]
  end
  J["Jira, GitHub, Confluence<br/>(read-only)"] -->|"plangraph ingest fetch / ingest jira pull / ingest jira import"| S["cache/ and snapshot.jsonl<br/>(git-ignored)"]
  G["git history, documents"] -->|"plangraph setup takeover / ingest"| T
  SP["superpowers plan"] -->|"plangraph ingest plan"| T
  T -->|"plangraph maintain build"| I[("plangraph.sqlite<br/>derived, git-ignored")]
  I --> C["plangraph commands<br/>(terse answers)"]
  I --> H["SessionStart and prompt hooks<br/>plangraph maintain card / maintain hook"]
  I --> SK["skills<br/>(call plangraph)"]
  I -.->|"opt-in"| M["MCP server<br/>ticket / status / graph / check / forecast / try / flow / deployments / changes"]
  T -->|"plangraph docs build"| D["docs/plangraph/<br/>generated documents"]
  I --> SO["plangraph-solve-run<br/>(CP-SAT + verifier)"]
  SO -->|"schedule.json, then plangraph maintain schedule"| I
  C -->|"record repair, maintain schedule"| I
  I -->|"plangraph maintain export"| T
  S --> C
```

Writes to the index (`record repair`, `maintain schedule`) become text only after `plangraph maintain export`, which refuses to run over a stale index so it never overwrites hand edits.

## What runs on your machine

Everything runs as you, unsandboxed, with your permissions. Read the code before you install it. The tool itself makes no model calls and sends no telemetry.

| What | Started by | When | Network |
|---|---|---|---|
| `node src/entry.js maintain card --if-present --refresh --fast` (timeout 10 s) | the plugin's SessionStart hook | session start, resume, clear, compact and fork, while the plugin is enabled; prints nothing unless the option `card` is `auto` (default `off`); with `--fast` the refresh rebuilds a stale index for at most 4 s and never fetches or writes documents | none |
| `node src/entry.js maintain hook` (timeout 5 s) | the plugin's UserPromptSubmit hook | each prompt, while the plugin is enabled; exits silently at once unless the option `prompt_hook` is `on` (default `off`); when on, prints at most 200 tokens, once per session per ticket | none |
| `node src/entry.js maintain consent-hook` (timeout 5 s) | the plugin's PreToolUse hook (Bash, Write, Edit, MultiEdit, NotebookEdit) | before each such tool call, while the plugin is enabled; prints `{}` unless the call grants trust, approves an alias, connects a site or writes a trust file, then asks you in Claude Code's permission dialog; it denies instead in any mode but `default`, `plan` and `acceptEdits` (so in `auto`, `dontAsk`, with no mode named, and in any mode it does not know); on a Node below the floor it denies every Bash, Write, Edit, MultiEdit and NotebookEdit call. Limit: the gate is best effort, and an agent that clears the `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` variables, or edits your trust file directly, is not stopped (SECURITY.md) | none |
| `plangraph`, `plangraph-solve-run` (in `bin/`, on the Bash PATH in Claude Code sessions) | you, or Claude through the Bash tool | when run | none, except the rows below |
| `git`, with an argument list and no shell | `plangraph` (for example `setup init`, `setup takeover`, `ingest git`, `setup doctor`, `check --stale`, `record fingerprints`, `maintain units`, `ingest plan`) | when those commands run | none |
| `uv --version` | `plangraph setup doctor` | when run | none |
| `op read`, `security find-generic-password` (macOS) or `secret-tool lookup` (Linux) | `plangraph ingest jira pull`, `plangraph ingest jira text` | only to read your Jira credential, in that order, when the environment does not hold it | none from plangraph; the helper is your own tool |
| HTTPS requests from `lib/jira.ts` | `plangraph ingest jira pull`, `plangraph ingest jira text` | only when you run them, for a site you trusted | `api.atlassian.com`, `<site>.atlassian.net`, or a Data Center host you allow (in a terminal or CI with `PLANGRAPH_JIRA_DC_HOSTS`; inside Claude Code the host your own registry names for the repository) |
| HTTPS requests from `lib/fetch/az.ts`, with the token of your own `az account get-access-token` (an allowlisted environment, in memory only, never written) | the Azure DevOps, Azure and Entra readers of `plangraph ingest fetch` | only when you run them, for an `ado:ORG`, `azure:SUBSCRIPTION` or `entra:TENANT` target you trusted; GET only | `dev.azure.com`, `management.azure.com`, `graph.microsoft.com`; the `az` process itself contacts Microsoft's sign-in service (not declared in `plugin.json`) |
| `uv run --locked --script bin/plangraph-solve`, or a Python venv with `pip install --require-hashes` | `plangraph-solve-run` | when run; packages are downloaded on the first run and cached | first run only: `pypi.org`, `files.pythonhosted.org`; and, if uv must download a Python, `github.com` and `release-assets.githubusercontent.com` |
| `gh api --hostname github.com --method GET ...` (with an allowlisted environment: no `GH_HOST`, no enterprise token) | `plangraph ingest fetch` (also in `takeover` without `--no-fetch`, and in `refresh` without `--fast`) | only for a GitHub target you named in `config.json` and trusted with `plangraph setup trust`; your own `gh` token | whatever `gh` contacts (`github.com`); the plugin opens no socket itself |
| `node mcp/entry.js` | Claude Code, from the plugin's `mcp/servers.json`; or your MCP client | only while the plugin option `mcp` is `on` (default `off`, see [docs/MCP.md](docs/MCP.md)) | none |

What the session hook does when `card` is `auto`: if the project has a plangraph index, it prints the plan card; otherwise it prints nothing. It exits 0 and prints nothing on any failure, so it never breaks a session. With `card` off (the default) it prints nothing.

`plugin.json` declares the nine network hosts above in `network.hosts`; that field is a declaration that `claude plugin validate` lists, and Claude Code neither allows nor blocks a host because of it (see the Claude Code plugin reference). The sandbox allowlist is the control (`plangraph setup harden`). plangraph sends no telemetry (see [Requirements](#requirements)). The plugin data directory is `$CLAUDE_PLUGIN_DATA`, or `~/.cache/plangraph` outside Claude Code; it holds the Node compile cache and, on the pip path, the solver venv.

## Commands

Commands and options used less often are in [docs/COMMANDS.md](docs/COMMANDS.md).

`plangraph` prints the smallest useful answer: counts first, lists capped (`-v` shows more), one line for a yes or no. `--json` prints one versioned envelope (`{"v":2,"cmd","ok","exit","data","fresh","next"}`) on any command. There are nineteen commands, each defined once in the registry; the CLI, the MCP server and the skills are adapters over it. `plangraph explain` lists them and `plangraph explain COMMAND` shows one (one to three words, for example `explain flow done`). Global options: `--json`, `-v`, `--dir DIR`, `--if-present`.

"Writes" is the registry's class: **none** (read-only), **index** (`plangraph.sqlite` only; run `plangraph maintain export` to keep it), **text** (files in the graph directory), **file** (an output file you name, `CARD.md`, the cache or a hook script). The risk is `read`, `write` or `destructive`. Every row below is one registered command; modifiers are flags, not new commands.

**Look: read-only answers.**

| Command | Purpose | Key arguments and flags | Writes |
|---|---|---|---|
| `plangraph ticket` | everything about one ticket in one call: status and owner, can it start and why, what it needs and what needs it, the longest chain, repos, requirements and decisions (sections `== ticket`, `== ready`, `== links`, `== chain`, `== context`), with at most five watch-outs of the repositories the task touches, also shown by `flow brief` and `impact` (warnings the authors wrote in instruction files, READMEs and runbooks) | `KEY`, `--depth N`, `-v` | none |
| `plangraph status` | the project: counts, epics with progress, owners and how fresh the index is, at most 500 estimated tokens; one view per flag | `--sprint N` (load per person), `--person NAME` (load per sprint), `--ready [--person N] [--sprint N]` (may these start), `--velocity` (finished tickets and story points per closed sprint, from the fetched tracker cache), `--blockers`, `--findings [KIND]` (`--findings conflict` lists the conflict findings), `--verdicts` (reviewer verdicts per spec: met, partial, missing, unverified, disputed, not reviewed), `--open` (open items and conflict findings; `--mine`, `--me`, `--sprint N`), `--rules [TOPIC] [--wolf]` (learned rules; `--wolf` reads OpenWolf repo rules), `--identities [--propose]`, `--line` (the one-line card), `--repo ID`, `--jira SNAPSHOT`, `--versions` (the schedule versions: name, date, author, reason), `--changes [--since NAME\|DATE] [--tracker\|--plain]` (what the last re-plan changed), `--today [--person P]` (the daily view), `--sprint N --review` (committed, done, added, carried over, say/do; `current` for N) | none |
| `plangraph graph` | nodes reachable from a key (id or `pg:` URI) with their relation path; `current` schedule version only; ids fenced, answer capped. With `--html` and no key, the whole plan as one offline page ([docs/VISUALS.md](docs/VISUALS.md)) | `KEY` (none with `--html`), `--html`, `--rel R,..`, `--depth N` (1-20), `--reverse`, `--type T`, `--format text\|mermaid\|dot` (export every edge between the reached nodes; Mermaid refuses above 500 edges or 50000 characters with exit 4, DOT warns above 5000 edges; ignored with `--json`) | none |
| `plangraph find` | one text across every history kind (ticket keys, repos, commits, pull requests, documents, resources), ranked: id, key, label, text; one line per hit with its kind, state and a `gone` mark; exit 1 when nothing matches (read-only; needs `ingest source`) | `TEXT`, `--kind K` (repeatable), `--limit N` | none |
| `plangraph trace` | the history edges around one id, each with its confidence class (declared, deterministic, inferred) and `gone` marks; `--plan` crosses into the plan graph (needs, satisfies, the tracker link, with `--owners` the owner) and gives each node the weakest class on its path (`--suggest` adds the best title match of a plan task with no tracker link as an `inferred` edge with its score; `--files` adds the files a plan task lists and a commit changed, and a file several tasks list is an `inferred` link); `--deployments` prints only what was deployed to an app and when, and `--changes --since DATE` the commits and pull requests of a repository in a period, each ending with a `refreshed:` line that says when its sources last ran ([docs/QUERY.md](docs/QUERY.md)); exit 1 when the id is unknown | `ID`, `--depth N` (1-8), `--type T` (repeatable), `--direction in\|out\|both`, `--plan`, `--owners`, `--suggest`, `--files`, `--rel R` (repeatable), `--deployments`, `--changes`, `--since DATE`, `--until DATE` | none |
| `plangraph impact` | what a change to one id reaches downstream and what feeds it upstream, with the weakest confidence on each path; for the name of a table or procedure, what uses it (docs/sources/SQL.md); exit 1 when the id is unknown | `ID`, `--depth N` (1-8), `--side up\|down\|both`, `--plan` | none |
| `plangraph impact --plan` | the same question for the plan: what a plan task (or the tracker key of one) holds up and what it waits for over the plan's `needs` links, with the points, owners and sprints of each task and the totals per side ("if this slips, what slips with it"); exit 1 when the task is unknown | `ID`, `--side up\|down\|both`, `--depth N` (1-8) | none |
| `plangraph impact --file PATH` | the other way, from code to tickets: the tickets whose commits changed that exact path (commits, newest date, authors, confidence of the link) and the plan tasks that list it; needs file lists from `ingest source git`; exit 1 when nothing names the path. `ticket` gets a `files:` line from the same lists | `--file PATH` (instead of `ID`) | none |
| `plangraph census` | a role for every file of the repository, from the last `ingest census`: counts per role (mined or indexed only) and `unaccounted: N`; with a FILE, its role, why, and the criteria, tasks and decisions that name it (ids inside a fence). Read-only: it never rebuilds the census | `[FILE]`, `-v` (every listed path) | none |

**Judge: is it sound, will we finish, what if.**

| Command | Purpose | Key arguments and flags | Writes |
|---|---|---|---|
| `plangraph check` | the strict handoff rule, capacity, loops and unplaced tickets of the plan (exit 1 on a violation) | `--independent [FILE]` (a second implementation of the same rules; BLOCKED is a warning unless `--strict`), `--drift` (plan files against the observation cache: `DRIFT_ASSIGNEE`, `DRIFT_SPRINT`, `DRIFT_DONE`, `DRIFT_LINK`, `DRIFT_PARENT` (the issue sits under another epic than its plan's), `DRIFT_TITLE` (only when `tracker.push` names `title`), `XREF_STALE`, `XREF_ORPHAN`), `--stale [--list] [--ref R] [--jira SNAPSHOT] [--full]` (verdicts that no longer match their inputs), `--docs` (generated documents are fresh), `--commits [RANGE]` (read-only: the share of commits that name a ticket key, per author, and the unkeyed subjects; exit 1 only below `commit_key.min_share`), `--conformance` (every rule of the config `conformance` section: load window, handoff, epics, parent, one task one issue, max points, titles, files, requirements, done over open; one count per rule, exit 1 on any violation), `--all`, `--enforce-min`, `--strict`, `--quiet` | none |
| `plangraph forecast` | delivery forecast from demonstrated throughput in `history.jsonl`: 1 to 4 finished sprints give a range labelled `LOW-CONFIDENCE n=N`, none refuses (exit 4); it warns when the planned load per sprint exceeds the delivered median by more than 20% | `--velocity LO,HI` (a range you give), `--risk` (Monte Carlo of the plan with noisy ticket sizes: `--runs N`, `--sigma X`, `--seed N`, `--limit N`) | none |
| `plangraph scenario` | compare capacity scenarios through the solver: one pass per capacity, one row each (status, end sprint, owner changes, notes); never changes the plan (working files under `cache/scenario/`); exit 1 on an infeasible or target-missing row, 2 on unsized tickets without `--default-sp`, 3 when the solver is not installed | `--caps 40,60,100` or named sets `"a=300,b=280;a=260"`, `--scale 0.8,1`, `--without PERSON`, `--drop-epic KEY`, `--end N`, `--time SECONDS`, `--default-sp epic-median\|N`, `--first-sprint N`, `--seed N` | file |
| `plangraph try` | dry run of one move or reassignment (exit 1 when unsafe); never changes the plan | `KEY --to NAME --sprint N`, `--relieve NAME --sprint N` (smallest set of moves to get under cap), `KEY --find` (every valid slot, ranked), `--earlier`, `--owner-change`, `--slip`, `--strict` | none |

**Run work: the task flow.**

| Command | Purpose | Key arguments and flags | Writes |
|---|---|---|---|
| `plangraph flow` | task flow, read-only: `next` (ready tasks), `brief KEY` (one task), `status` (requirement traceability), `actions` (tracker actions to take) | `next\|brief\|status\|actions`, `--for PERSON`, `--limit N`, `--req ID` | none |
| `plangraph flow claim` | append a `claimed` event for a task; exit 2 when another actor holds it (unless `--force`) or the task is unknown | `KEY`, `--by WHO`, `--force` | text |
| `plangraph flow progress` | append one state event for a task; an illegal transition, a task held by another actor (unless `--force`) or an unknown task exits 2 | `KEY`, `--to STATE`, `--evidence K:V`, `--note T`, `--by WHO`, `--force` | text |
| `plangraph flow done` | finish a task; evidence is required (exit 2 without); exit 2 when another actor holds the task (unless `--force`) | `KEY`, `--evidence K:V`, `--note T`, `--by WHO`, `--force` | text |
| `plangraph flow link` | record the tracker ticket made for a plan task as one xref (idempotent) | `TASK SYS XID` | text |

**Bring data in.**

| Command | Purpose | Key arguments and flags | Writes |
|---|---|---|---|
| `plangraph ingest` | local facts and plan nodes: `git` (module facts from history into the git-ignored cache), `links` (ticket links from commit and pull request keys), `docs` (decision nodes from ADRs and from decisions-made lists with `D1`-style ids; `K1`-style ids need `decisions.id_pattern`), `requirements` (requirement nodes from a document), `registers` (open items from open-decision register tables), `errata [--as tables]` (conflict findings from errata tables, state `open`; other candidates are leads, not facts), `rules` (cross-cutting rule requirements from a rules file), `history-reqs` (the revisions of each criterion from git; `history-reqs CRITERION [--spec STEM]` prints one), `trace`, `census` | `git\|links\|docs\|requirements\|registers\|errata\|rules\|history-reqs\|trace\|census`, `--repo ID`, `--since DAYS`, `--full`, `--prune` | text |
| `plangraph ingest infra` | infrastructure the repositories describe (Terraform, Kubernetes, Compose, CI environments) as resource rows | `[--dry-run] [--exclude FOLDER]` |
| `plangraph check audit` | the plan against the code: missing files, Done without code, open work that looks finished, wrong blockers, uncovered criteria; a preview unless `--run` | `[--run]` |
| `plangraph ingest adopt` | plan tasks from the fetched tracker issues the plan lacks: points, blockers, people, owner, sprint; a preview unless `--write`; safe to repeat | `(--epic KEY... \| --all-open) [--include-closed] [--criteria] [--sys jira:NAME] [--write]` |
| `plangraph ingest plan` | superpowers plan (or a folder of plans, one index rebuild) and ledger to tickets, edges, findings and refs (read-only on superpowers files) | `PLAN\|DIR [PLAN...]`, `--ledger FILE\|none`, `--owner NAME --sprint N`, `--reassign`, `--was OLDPATH` (the path a renamed document had), `--renumber MAP.json` (old task number to new) | text |
| `plangraph ingest fetch` | read-only fetch of the trusted targets named in `config.json` into the git-ignored cache; no targets, nothing to do. Fetched issues are observations, never tickets: for Jira one line says how many match a plan ticket (by key or by the task's `**Ticket:**` xref), how many are not in the plan, that the plan did not change, and the next commands (`maintain build`, then `check --drift`) | `--sys jira\|github\|confluence`, `--full`, `--strict` | file |
| `plangraph ingest jira pull` | read-only Jira snapshot (delta by default) | `--out FILE`, `--full` | file |
| `plangraph ingest jira import` | merge issue JSON fetched elsewhere (for example by the Atlassian connector) into a snapshot; no network, no credentials | `FILE...`, `--out FILE` | file |
| `plangraph ingest jira text` | full description and comments of tickets as text files (read-only) | `KEY...`, `--out DIR`, `--from-json FILE` | file |
| `plangraph ingest absorb` | merge the nodes of a child graph (`PATH/.plangraph`, below the workspace root) into this graph by id, read-only on the child: new ids carry `absorbed_from`, a different version of an id stays here and becomes an open item of class `conflict` naming both content hashes; running it twice changes nothing | `PATH` | text |
| `plangraph ingest source` | read a configured source into the history tier, read-only: `jira`, `git`, `docs`, `settings` (setting names, never values), `openapi` (endpoints and who calls them), `sql` (database objects and what uses them), `catalog`, `symbols`, `confluence`, `sharepoint`, `ado`, `github` (pull requests and deployments), `azure`, `entra` or `all` (settings under `sources` in `config.json`, docs/sources/CONFIG.md). Rows of the history kinds, one `source_run` row per source, the merged open items, people (`identity.store_identifiers` decides whether emails and logins are stored), `coverage.md` and a fresh index. A service is read only for a target `setup connect` trusted, with your own sign-in; git and docs read the clones under the workspace root or `--root`. Watermarks live in the git-ignored cache, so a second run reads only what is new and changes nothing; `--unit` is repeatable (several repositories in one run); one run writes a graph at a time, so a second run waits for the first or stops under `--no-wait`; exit 1 when a unit failed or a count does not reconcile, 3 when a source cannot be used here, 4 for a target that is not trusted or a refused `--no-wait` | `SRC`, `--unit ID`, `--full`, `--dry-run`, `--no-wait`, `--root PATH`, `--saved FILE` (jira: a saved connector or REST result through the same loader, no request; what the file cannot say is listed as gaps) | text |
| `plangraph ingest saved` | saved tool output (a Jira issue export, a superpowers plan, a `plangraph-ext-batch@1` batch) to observations in the git-ignored cache; advisory, never writes plan files, no network; a Jira field the file does not carry keeps its cached value and is listed as a gap | `--sys jira\|sp\|generic\|github`, `FILE...`, `--tenant ALIAS`, `--ledger FILE` | text |
| `plangraph ingest drop` | forget the cached rows and fetch cursor of one Jira alias label (`--sys jira:ALIAS`, `--dry-run` counts first), a leftover label that holds the same issues twice; the alias `jira.tenant` names is refused |
| `plangraph ingest repos` | derive repository rows from manifests, CODEOWNERS and tool versions (git only, no scripts run); the id is the directory name (`repo:NAME`), so a renamed clone is a new repository unless `--id` names it | `[PATH]`, `--all`, `--check` (exit 1 on drift), `--id NAME` (name one repository, for a clone whose directory is not its name) | text |

**Record knowledge.**

| Command | Purpose | Key arguments and flags | Writes |
|---|---|---|---|
| `plangraph record retitle` | give plan tasks new titles | `--from FILE [--write]` (FILE is `{"sp:SLUG/ID": "title"}`; rewrites the heading line in each plan document, then ingests it again; a dry run unless `--write`) | `ingest plan` |
| `plangraph record split` | split plan tasks so that one plan task is one tracker issue | `--from FILE | --from-tracker [--files inherit|none] [--write]` (FILE lists `{task, parts: [{title, points, jira, steps}]}`; `--from-tracker` builds the list from the tracker issues titled `<title> (part n of m)` that sit under one parent, with the step ranges their text names; a dry run unless `--write`) | `ingest plan` |
| `plangraph record link plan` | point a ticket at superpowers plan tasks | `TICKET PLAN`, `--tasks 1,3`; `--track-map FILE --id-pattern RE [--epic-pattern RE] [--write]` links many plan tickets to Jira keys from a `{id: KEY}` map the repository already has (dry run unless `--write`; a task split in Jira links its first key and reports the rest); `sp:SLUG/N --track ABC-123` records the Jira ticket it tracks | text |
| `plangraph record link needs` | add or take out one plan edge by hand, or record the tracker's "A blocks B" links the plan lacks as plan edges (`B needs A`, kind `tracker_blocks`); the tracker form is a dry run unless `--write` | `CONSUMER PRODUCER`, `--why T`, `--lag N`, `--remove`, `--from FILE [--dry-run]` (a JSON array of `{"consumer","producer","why","lag","remove"}`: every link in one write, nothing written when an entry is wrong; the reason of a link that is already there is kept), `--from-tracker [--write]` | text |
| `plangraph record link repo` | record a `touches` link between a ticket and a repository | `TICKET REPO [--conf N --why T]`, `--auto`, `--check`, `--all` | text |
| `plangraph record link person` | map one tracker or git ref to a plan person in the git-ignored identity map; `--name` adds the person when the plan names none yet | `REF PERSON [--name NAME]` | text |
| `plangraph record tracker sync` | push the plan's differences to the tracker: preview first (creates with the epic first, updates of the `tracker.push` fields, named transitions and deletes, each with before and after, nothing sent), then `--apply --preview-id ID` sends exactly that set; needs a separate write token and the owner's `tracker.authorize`, see docs/JIRA.md | `[--preview]`, `--apply --preview-id ID [--limit N]`, `--revert LOG`, `--map-users`, `--close KEY...`, `--set-status KEY... --to NAME`, `--delete KEY... --allow-delete`, `--close-violators`, `--delete-violators` | text |
| `plangraph record open-item` | write open items: close, reopen or register one, or import findings | `--close KEY KIND`, `--reopen KEY KIND`, `--register KEY KIND --owner O --due N --text T`, `--findings FILE\|-`, `--suggest-from-status`, `--write` | text |
| `plangraph record audit` | load the final verdict of every ticket audited by `maintain units` agents from the units folder; the re-verify file wins (`--dry-run` previews) | `DIR` |
| `plangraph record size` | give story points to tickets that have none, from a JSON file `{KEY: points}`; a ticket that already has points is never changed (`--dry-run` previews) | `FILE` |
| `plangraph record rename` | rename one ticket, or a plan (`sp:SLUG` renames its tasks too), and keep its schedule, links and evidence; the old key still resolves | `OLD NEW`, `--dry-run` | text |
| `plangraph record node` | create or update an extension node `x-SYS.KIND` with fields and links | `TYPE ID`, `--set k=v`, `--link REL=TARGET` | text |
| `plangraph record archive` | archive an extension node (sets `valid_to` and `archived_reason`; the node and its links stay) or restore it | `TYPE ID`, `--reason TEXT`, `--undo`, `--dry-run` | text |
| `plangraph record delete` | delete an extension node and its own links; refused while another row links to it | `TYPE ID`, `--dry-run` | file, destructive |
| `plangraph record drop` | drop a ticket or the open tickets of an epic from the plan without breaking the graph; finished tickets stay | `KEY\|EPIC --reason TEXT`, `--dry-run`, `--undo`, `--by WHO` | text |
| `plangraph record capacity` | record a person's points for a sprint or a range of sprints (time off, a hire); a row only lowers the cap | `PERSON`, `--sprint N[-M]`, `--cap POINTS`, `--note TEXT` | text |
| `plangraph record sprint` | record a sprint's dates and state when no tracker is connected | `N`, `--start DATE --end DATE`, `--state closed\|active\|future` | text |
| `plangraph record verdict` | record what a reviewer found for one criterion: `met`, `partial`, `missing` or `unverified`, with the file and test as proof; two different reviewers saying `met` are needed for it to count | `CRITERION STATUS [--file F[:L\|:A-B]] [--test T] --by REVIEWER [--note T]` (`--file` required for `met` and `partial`; up to 5 comma or semicolon separated values) | text |
| `plangraph record learning` | copy one OpenWolf repo rule into the plan's learnings (sealed run files under `runs/`) | `--from-wolf HANDLE\|"text"` | text |
| `plangraph record fingerprints` | record fresh input fingerprints in the ref fields of the tickets (`files`, `plans`, `fp_files`, `audited_at`) | `[KEY...]`, `--ref R`, `--jira SNAPSHOT`, `--full` | text |
| `plangraph record verify` | mark tasks whose code was read and is built and merged as Done in the plan, with the evidence kept as a proof record; `record tracker sync` then moves the tracker | `KEY...`, `--evidence TEXT`, `--allow-missing`, `--undo` |
| `plangraph record reopen` | set Done tasks back to open when their code cannot be found, with the reason kept as a proof record | `KEY...`, `--reason TEXT`, `--undo`, `--unfound`, `--cascade` |
| `plangraph record repair` | apply a what-if repair to the index (refuses a repair that would add violations) | the arguments of `try`: `--apply-plan`, `--relieve NAME --sprint N`, `--write` | index |

**Documents.**

| Command | Purpose | Key arguments and flags | Writes |
|---|---|---|---|
| `plangraph docs` | generated documents: `list`, `check` (one line per generator, exit 1 when a region is stale, edited or missing), `export ID` (neutral blocks for a remote mirror) | `list\|check\|export ID` | none |
| `plangraph docs build` | write the generated documents to `docs.out` (default `docs/plangraph/`, git-ignored by `setup init` unless `docs.commit` is true); `rtm.md` lists every stored requirement with its state and satisfying tickets (the text of the first 500); `impact.md` lists the requirements changed since the tickets were stamped, the tickets to review by epic and the downstream tickets; `company-roadmap.md` (written only when `docs.areas` names product areas) lists per area the epics and their tickets by sprint, status, owner and forecast finish, and the work with no tracker ticket as gaps; a hand edit inside a region is refused unless forced | `[ID...]`, `--force`, `--commit-ready` | text |
| `plangraph docs report` | write `report.md` and `report.html` (deterministic); with `--audience client` one page `client-report.md` (summary, timeline, done, next, scope changes, decisions needed) with no ticket keys; publishing is separate | `--out DIR`, `--jira SNAPSHOT --as-of YYYY-MM-DD`, `--audience client` | text |

**Set up.**

| Command | Purpose | Key arguments and flags | Writes |
|---|---|---|---|
| `plangraph setup init` | create the graph directory, config, generic learnings, the `.gitignore` lines and the entity-layout stamp | `--agents [FILE]` (also write the plan-question steer into `AGENTS.md` or FILE between plangraph markers), `--workspace` (make `<root>/.plangraph` its own private git repository: `git init`, the derived-file `.gitignore`, `/.plangraph/` in the parent repository's local `.git/info/exclude`, and one automatic local commit after every command that writes, after which the repository is packed when it holds 6,700 loose objects or 50 packs; behind the approval dialog), `--consent TOKEN` (added by the consent hook) | text |
| `plangraph setup takeover` | resumable takeover of an existing project: detect, scan, census, history, docs, plans, fetch, links, rules, trace, history-reqs, identities, baseline, build, check, map, docs-build, report (census classifies every file and writes the `documents` config key once; docs reads the files the census classified as requirements, decisions, registers and errata, up to 200 requirement documents and 300 plans; rules reads the rules files after links, before trace; trace links plan tasks to criteria; history-reqs reads the revisions of each criterion); checkpoints in `cache/takeover.json`; ends with a gap report that lists every unknown | `--from STEP`, `--skip STEP`, `--no-fetch`, `--json` | text |
| `plangraph setup doctor` | data format, Node and solver runtime checks (exit 1 on a problem); a `graph size:` line with the size of the graph directory and of each part of 1 MB or more, and a warning for a part that is past its bound (loose objects of the graph repository, schedule versions, the temp file of a stopped index build; info only); `--integrations` lists the companion tools that are installed or active (files only) instead | `--fix`, `--integrations` (`-v` adds connector name patterns and a token budget), `--alias A`, `--consent TOKEN` (added by the consent hook) | none |
| `plangraph setup trust` | allow `ingest fetch` to read one target with your own credentials, recorded in your own trust list outside the work tree | `SYS:TARGET` (`github:OWNER/NAME`, `jira:TENANT`, `confluence:TENANT/SPACE`, `ado:ORG`, `azure:SUBSCRIPTION`, `entra:TENANT`), `--consent TOKEN` (added by the consent hook; needed inside Claude Code or without a terminal on stdin) | file |
| `plangraph setup connect` | connect a tracker in one approved step: trust the site, write the alias (host, query and the NAMES of your credential variables, never a secret) to your own registry, approve it for this repository and leave only `"tenant"` (plus `sprint_field` and `full_reconcile_every`) in the committed `jira` block; all or nothing; each option once; `github`, `confluence`, `ado`, `azure` and `entra` only trust the target (the last three read with your own `az login` and take no credential option, [docs/AZURE.md](docs/AZURE.md)) | `jira --host H --jql QUERY --alias NAME [--email-env E --token-env T]`, `github --repo OWNER/NAME`, `confluence --host H --space ID`, `ado --org ORG`, `azure --subscription GUID`, `entra --tenant GUID`, `--consent TOKEN` (added by the consent hook) | file |
| `plangraph setup githooks` | write the post-commit, post-merge, post-checkout and post-rewrite scripts into `.githooks/` and print how to enable them; never changes git config | `--dry-run`, `--pre-commit`, `--commit-msg` | file |
| `plangraph setup harden` | print the optional Claude Code hardening block (Edit deny rules, sandbox on, `denyWrite` on the plangraph config directory and the settings file, the trust command excluded from the sandbox) and the one file it targets, `<account home>/.claude/settings.json`; `--apply` merges it there behind the approval dialog, keeping a backup and refusing a symlink or another user's file | `--apply`, `--consent TOKEN` (added by the consent hook; needed inside Claude Code or without a terminal on stdin) | file |
| `plangraph setup uninstall` | undo what `setup init` and `setup githooks` added: unmodified `.githooks/` scripts and the `.gitignore` lines the plugin wrote; after confirmation the local cache, the index and the staging directory; never deletes `nodes/`, `events/`, `runs/`, `schedules/`, `config.json` or `format.json` | `--yes` | file (risk: destructive) |
| `plangraph setup reset` | wipe the graph: nodes, events, runs, schedules, meta, cache and index; keeps `format.json` and `config.json` unless `--config`; confirmation or `--yes`; run `plangraph setup init` afterwards | `--yes`, `--config` | file, destructive |

**Maintain: plumbing that hooks and CI call.**

| Command | Purpose | Key arguments and flags | Writes |
|---|---|---|---|
| `plangraph maintain build` | text to index (atomic; stores the source fingerprint); adds a bare node for each person, sprint and epic the tickets and the schedule name; idempotent | | index |
| `plangraph maintain export` | index to canonical text (refuses a stale index) | | text |
| `plangraph maintain migrate` | convert the source-of-truth files to a newer data format, step by step; `--dry-run` lists the steps and the files and writes nothing; a backup comes first (a git restore-point commit, or `--backup DIR`); rebuilds the index; idempotent; never deletes; `--restore DIR` puts a `--backup` copy back | `--dry-run`, `--to N`, `--backup DIR`, `--restore DIR` | text |
| `plangraph maintain refresh` | rebuild a stale index, fetch trusted targets (not with `--fast`) and refresh the git-ignored live documents; silent, never fails with `--quiet` | `--fast`, `--budget SECONDS`, `--quiet` | file |
| `plangraph maintain compact` | merge sealed months of event and run files into one content-hashed file per month and kind; refuses outside CI (`CI=true` or `--ci`); `--keep-versions N` removes old committed schedule versions | `--ci`, `--dropped`, `--keep-versions N` | text |
| `plangraph maintain fmt` | rewrite every non-canonical entity file to its canonical form | | text |
| `plangraph maintain scrub` | find the passwords and keys the history and the caches hold, and remove them | `--write` | text |
| `plangraph maintain resolve` | repair merge-conflict markers in entity files when every conflicting hunk is a collection line (union and sort); scalar conflicts are left for a person | | text |
| `plangraph maintain schedule` | verify a schedule, keep the current plan under an archive name and load it (refuses to move a frozen ticket, a handoff violation or a partial schedule); prints what moved | `FILE PREV`, `--meta FILE`, `--reason TEXT`, `--by WHO` | text |
| `plangraph maintain units` | audit units (bundles plus input lists) for agents, with a cost preview; `--bundle` prints one ticket per section instead | `--stale` (with `--open-producers`) or `--keys A,B`, `--size N`, `--text DIR`, `--out DIR`, `--jira SNAPSHOT`, `--bundle KEY...` | file |
| `plangraph maintain card` | write or print the short plan summary for a session start | `--write` (`CARD.md`), `--line` (one line), `--refresh`, `--fast` (the hook form: index only, at most 4 s, no fetch, no documents) | file |
| `plangraph maintain hook` | the UserPromptSubmit hook: reads the hook JSON on stdin and prints owner and blockers of a ticket named in the prompt, once per session, at most 200 tokens | | file |
| `plangraph maintain consent-hook` | the PreToolUse hook: reads the hook JSON on stdin and asks the person (Claude Code's permission dialog) before trust is granted, an alias approved, a site connected or a trust file written; denies in any mode but `default`, `plan` and `acceptEdits`, including a mode it does not know | | none |

**Help.** `plangraph explain [COMMAND]` prints what each command does, from the registry: options, arguments, what it writes, exit codes. It writes nothing.

One more executable ships in `bin/`:

- `plangraph-solve-run --out schedule.json [--end N] [--time S] [--deterministic] [--seed N] [--freeze K1,K2] ...`: the solver (see [The solver](#the-solver)).

### Flags, dry runs and what each command writes

`plangraph check --hygiene` lists plan gaps without changing anything: `UNSIZED` tasks (no size and no tracker points), `CLOSED_SPRINT_OPEN` (an open task in a closed sprint, with the `record repair` line to run) and `CAPACITY_MISSING` (an owner with planned work and no cap in `config.json`; the default is never used silently). `plangraph status` shows the counts.
`plangraph check --pace` compares the delivered median of the finished sprints with the heaviest planned sprint still to come and warns when the plan asks more than 20 percent above it. The forecast, the session card line and the prompt hook say how many finished sprints an estimate rests on, print `unreliable: prior only` below 3, and name no finish sprint while the plan asks more than 1.5 times the delivered pace.

Flags go after the command: `plangraph status --json`, `plangraph check --drift`, `plangraph forecast -v`. The global options are `--json`, `-v`, `--dir DIR` and `--if-present`.

The dry-run rule: a command that writes by default keeps writing by default and takes `--dry-run` (`setup githooks`, `record repair`, `maintain export`, `ingest`). `--write` exists only on a command that proposes by default and writes when you add it (`record link plan --track-map`, `record link repo`, `record open-item`, `record schedule tracker`, `record history`, `maintain card`). `plangraph explain COMMAND` shows the options a command honours and its `writes` class; a read-only command (`writes: none`) never changes a file.

What each command writes, from the registry (`plangraph explain --json` lists the same `writes` and `risk` for every command):

| Writes | Commands | Where |
|---|---|---|
| none (read) | `check audit`, `census`, `check`, `docs`, `explain`, `find`, `flow`, `forecast`, `graph`, `impact`, `check commit-msg`, `maintain consent-hook`, `setup doctor`, `spec delivered`, `spec gaps`, `spec rejudge`, `status`, `ticket`, `trace`, `try` | nothing on disk |
| index | `maintain build` | `plangraph.sqlite` in the graph directory (git-ignored, rebuilt by `maintain build`) |
| text | `ingest adopt`, `ingest infra`, `record retitle`, `record split`, `record verify`, `record reopen`, `spec label`, `docs build`, `docs report`, `flow claim`, `flow done`, `flow link`, `flow progress`, `record tracker sync`, `ingest`, `ingest plan`, `ingest repos`, `ingest modules`, `ingest drop`, `ingest saved`, `ingest absorb`, `ingest source`, `maintain compact`, `maintain export`, `maintain fmt`, `maintain scrub`, `maintain migrate`, `maintain resolve`, `record fingerprints`, `record history`, `record learning`, `record link needs`, `record link person`, `record link plan`, `record link repo`, `record open-item`, `record schedule tracker`, `record verdict`, `setup init`, `setup takeover`, `maintain schedule`, `record audit`, `record capacity`, `record archive`, `record drop`, `record node`, `record rename`, `record repair`, `record size`, `record sprint`, `spec accept`, `spec audit`, `spec ingest`, `spec init`, `spec reject`, `spec waive` | plan text files (`nodes/`, `events/`, `runs/`, `schedules/`, `spec/`, `config.json`), or the generated documents for `docs build` and `docs report` |
| file | `ingest fetch`, `ingest jira import`, `ingest jira pull`, `ingest jira text`, `maintain bootstrap`, `maintain card`, `maintain hook`, `maintain refresh`, `maintain units`, `scenario`, `setup connect`, `setup githooks`, `setup harden`, `setup trust`, `spec propose` | the git-ignored cache (`ingest fetch`, `maintain refresh`, `scenario`, `spec propose`), the file or folder you name with `--out`, `CARD.md` with `--write`, `.githooks/`, your own config directory (`setup connect`, `setup trust`), or your Claude Code user settings file (`setup harden --apply`) |
| file, destructive | `record delete`, `setup reset`, `setup uninstall` | `record delete` removes one extension node file; `setup reset` wipes the graph (with `--yes`); `setup uninstall` removes what `setup init` and `setup githooks` added, and with `--yes` the cache and index |

### Census of every file

`plangraph ingest census` gives every file of the repository a role, so none is invisible: `spec`, `plan`, `register`, `decision`, `errata`, `rule`, `doc`, `code`, `test`, `config`, `generated`, `vendored`, `source`, `graph` or `other`, with a reason (`why`) and a `mined` flag. It lists tracked files and untracked files git does not ignore (`git ls-files`, run with an argument list), then ignored paths as `vendored` ("ignored by git"; a directory once, never walked), and a symlink as `other` ("symlink, not read"). Only the first 2 KiB of a text file is read, to see a generated marker. The invariant is `unaccounted: 0`: a file that cannot be read is `unaccounted` with a reason, never dropped, and `plangraph check` fails with `CENSUS_UNACCOUNTED` when the last census has one. The rows are derived data in `.plangraph/cache/census.json` (git-ignored, 0600, written atomically, a symlink refused), not nodes in the committed graph; run `ingest census` again to rebuild. The `graph` role is plangraph's own store (`.plangraph/`, not mined); `docs/plangraph/` is `generated`. `NO_ROLE` lines (role `other`) are listed only with `-v` or `--json`; `UNACCOUNTED` lines are always listed. `mined` is true for specs and plans, and for the requirement and register files the document classifier finds (rules and the `documents` config key: [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)); every other role is indexed only. `plangraph census FILE` lists what names a file: criteria and decisions by their `source` path, tasks by their plan `Files:` list or plan path. When a census exists, `check` also prints per role how many files nothing in the graph names (information, not an error).

### Documents beyond specs and plans

Decisions, open-decision registers, errata and rules are read by commands that name the files (`setup takeover` names them from the census): `ingest docs` (also decisions-made lists with `K1`/`D1` ids), `ingest registers`, `ingest errata`, `ingest rules`. Decisions-made lists also read the generated bullet shape (a bullet that starts with a link to the spec line, `L985`, then a bold title), errata tables with an `E<n>` first column are read in any file, and register ids such as `R-Q1` and `CT-Q1` are read; limits are in [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md). Errata and register rows link to the criteria they name; an errata row or a line with a conflict word becomes a conflict finding in state `candidate`, which is a lead for the owner, not a fact, and the command settles nothing. `plangraph status --open` and `status --findings conflict` list them. `ingest history-reqs` keeps the revisions of each criterion from git. `plangraph record verdict` stores what a reviewer found per criterion, and `status --verdicts` counts them; a criterion is `met` only when two different reviewers say so. The tool calls no model: verdicts come from reviewers outside it, and the evidence in `ingest trace` is a citation check (a file names the criterion), not proof that the code does what it says. Formats and every problem code: [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md). Not built yet: `STALE_COVERAGE` and `CODE_BEHIND_SPEC` in `check`, a "changed since" column in `rtm.md`, and a count in `status`.

## Skills

The plugin ships five skills: `setup`, `plan`, `ask`, `work` and `report`. All of them are model-invocable: you do not have to name one or type a slash command. Say what you want in a plain sentence ("take over this project", "who owns PROJ-12?", "work on PROJ-12", "write the status for the client") and Claude picks the skill from its description; `/plangraph:<name>` (for example `/plangraph:setup`) also works. Each skill names commands and never adds one: a skill holds the process, the commands hold the access. The descriptions share no trigger phrase and each names the sibling for what it is not for.

The supported automatic path is `plangraph setup init --agents`, which writes a short plan-question steer into `AGENTS.md` between plangraph markers; the prompt hook and the MCP server are opt-in because they measured worse ([docs/BENCHMARK.md](docs/BENCHMARK.md)).

Every skill pre-approves only read-only `plangraph` commands. The one exception is `work`, which also pre-approves the four append-only task writers `flow claim`, `flow progress`, `flow done` and `flow link`. Everything else that writes (`ingest`, `record`, `docs build`, `docs report`, `setup init`, `setup takeover`, `setup trust`, `maintain ...`, `record repair`) goes through a permission prompt. Every skill that touches the plan ends with the same upkeep routine: `maintain build`, `check`, `check --stale`, `docs check` (then `docs build`), and a record of decisions and open questions. Jira is optional everywhere: with the Atlassian connector present and the tenant verified it is read, otherwise tickets are local `sp:` tickets. Jira stays read-only unless the owner's written AUTHORIZATION block says otherwise ([docs/AUTOPILOT.md](docs/AUTOPILOT.md)).

| Skill | When it is used | What it does | Gate |
|---|---|---|---|
| `setup` | "take over this project", "start using this plugin here", bringing in an existing repository, a Jira backlog, saved plans or one named source | `setup doctor`, then `setup init` or `setup takeover`, the ingests that fit the source, `maintain build` and `check`, and a gap report of every unknown; Jira optional | writing commands go through a permission prompt; never writes to Jira |
| `plan` | a new project or feature, a requirements document, a replan, "run the autopilot" | recommends superpowers brainstorming and plan writing, then `ingest plan`, `record link`, the schedule and solver, `check --independent`, re-verification of only the stale tickets with a cost preview, an applied what-if (`record repair`), and hands-off mode with the written authorization and hard stops | writing commands go through a permission prompt; Jira only through the connector, as the AUTHORIZATION block allows |
| `ask` | every read: who owns a ticket, may it start, what blocks it, who is overloaded, when we finish, is the plan consistent, what happens if it moves | `ticket`, `status`, `graph`, `check`, `forecast` and the `try` dry run; one terse command instead of reading plan files | read-only; never `--write` |
| `work` | "work on KEY", "start the next task", "dispatch the tasks", a requirements document to build | one ticket or many: `flow next`, `flow brief`, a subagent per task, a pull request, `flow done` with evidence, `flow link` | you approve the requirements and merge the pull requests; append-only task events |
| `report` | a status for a client or sprint review, a per-owner update, the roadmap or decisions published, a mirror refreshed | `status`, `forecast`, `check`, `docs check`, `docs build`, `docs report`, `docs export`; proposes a Confluence, Google Docs, Notion, Claude Docs, Artifact or Slack-draft publication | nothing is sent or published without a yes; only generated files and `report.*` are written |

## Configuration

All pages are listed in [docs/README.md](docs/README.md); every `config.json` key is in [docs/CONFIGURATION.md](docs/CONFIGURATION.md) and every check code in [docs/CHECK-CODES.md](docs/CHECK-CODES.md).

### `config.json` (in the graph directory, committed)

| Key | Meaning | Default from `plangraph setup init` |
|---|---|---|
| `first_sprint`, `end_sprint` | planning window; no new work goes before `first_sprint` | `1`, `12` |
| `caps` | story points per person per sprint, with a `default` | `{"default": 40}` |
| `min_per_sprint` | minimum load per person per sprint (solver stage) | `{}` |
| `minimize_load_of` | a person whose total load the solver minimizes | `""` |
| `default_ref` | git ref for `plangraph check --stale` and `record fingerprints` | `"HEAD"` |
| `rules_version` | stale input: bump it when your audit rules change | `1` |
| `closed_statuses` | Jira statuses that count as closed (in addition to `Done`) | `["Done"]` |
| `frozen_statuses` | statuses whose tickets keep their slot | `["Done"]` |
| `frozen_before_sprint` | tickets in earlier sprints keep their slot | not set |
| `ignore_link_kinds` | link kinds skipped by the solver and the check | `[]` |
| `time_limit_seconds`, `workers` | solver budget and threads (clamped to 0 to 3600 s and 1 to 32) | `300`, `8` |
| `stage_order` | order of the solver's objectives | `["end_sprint","shortfall","load_of","peak_load","owner_changes"]` |
| `ref_heading` | heading pattern of a plan task, for stale fingerprints | `"^#{2,3} Task {id}:"` |
| `jira` | `cloud_id`, `jql`, `auth.mode` (`scoped`, `site-token`, `datacenter`), `base_url`, `sprint_field` | `{"base_url": "", "jql": ""}` |
| `requirements` | `criteria_heading` (regex for the heading above numbered criteria; the whole heading must match) and `id_pattern` (regex for a criterion id); each replaces its default and also applies to `ingest trace` coverage lines; `coverage_labels` (optional list of up to 8 task-line labels read like `**Spec coverage:**`, bold or plain at the line start (with a colon, or without one when a ref-like token follows); without the key `Covers`, `Serves` and `Spec` are read in the bold form only (`**Covers:** CA1` in a task body), an explicit list also reads the plain forms, and `[]` keeps only `**Spec coverage:**`); both are checked before use: a pattern that is not a string prints `BAD_CONFIG requirements.<key>`, and one that can backtrack for a long time (a repeated group holding a quantifier or an alternation, such as `(a+)+`; two neighbouring repeats or optional items that can trade characters, such as `\d+\d+`, `\d+(?:x)?\d+` or `\d{1,9}\d{1,9}`; backreferences, lookbehind; allowed are literals, classes, `\d \w \s`, `? * + {n,m}` on one atom or group, groups with literal alternatives, anchors and the `i` flag) prints `BAD_PATTERN`; the default is used either way. The allowed constructs are listed in [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) | `(?:\d+(?:\.\d+)*[.)]?\s+)?(?:acceptance criteria\|criterios de aceptaci[oó]n)`, `(?:[A-Z][A-Z0-9]{1,5}-)?(?:CA\|AC)-?\d{1,9}[a-z]?`, `["Covers", "Serves", "Spec"]` (bold form only) |
| `spec` | `documents` (profiles: `id`, `path`, `lang`, `strip`, `modules`, `statements`), `lexicons.extra`, `stages` (`[{id, doc?, deadline}]`, written by the owner), `link` (`top_k`, `min_score`, `bands`, `synonyms`, `bridge`, `prior`, `history`); every pattern passes the regex safety check, a bad one is skipped and named by position | not set |
| `owner_of_decisions`, `open_items` | owner and rules for open items ([docs/OPENITEMS.md](docs/OPENITEMS.md)) | not set |
| `regime_changes` | sprints where the team changed, for the forecast ([docs/FORECAST.md](docs/FORECAST.md)) | not set |
| `docs.areas` | the product areas of the company roadmap (`docs build` writes `company-roadmap.md` only when this is set): a list of `{"name": "Area", "projects": ["ABC"], "epics": ["sp:billing"]}`. An epic belongs to the first area whose `epics` lists its id or its tracker key, else to the area whose `projects` hold the tracker project of most of its tickets, else to `No product area`. An entry that cannot be read as written (no name, a repeated name, more than 20, `projects` that is not a list) is named at the top of the page | not set |
| `docs.include` | what a generated document may print: `names`, `tracker_text`, `authors`, and `tracker_links` (each tracker key of the company roadmap becomes a link under `sources.jira.site_url`; without it the key is plain text and no address is printed) | `["names","tracker_text"]`, or `[]` when `docs.commit` is true |
| `schedules.keep_versions` | how many schedule versions stay on disk beside the current one: after a command that writes and is not a hook, the older ones are removed, each only when git holds it unchanged (so `git log -- <graph>/schedules` brings it back); `0` keeps every version | `20` when the key is absent (`setup init` does not write it) |

`config.json` is committed and treated as untrusted: it can never make plangraph run a command, and it cannot aim a Jira credential at an arbitrary host: no credential is read for a site you did not trust yourself.

### Graph directory

`--dir DIR`, else `PLANGRAPH_DIR`, else `{"dir": "..."}` in `.plangraphrc` at the repository root, else `.plangraph`. It must be a relative path inside the repository; an absolute or escaping path is refused with exit 4.

### Environment variables

| Variable | Effect |
|---|---|
| `PLANGRAPH_CARD=off` | the session hook prints nothing (same as the plugin option `card = off`, the default, which Claude Code exports as `CLAUDE_PLUGIN_OPTION_CARD`) |
| `PLANGRAPH_PROMPT_HOOK=on` | the prompt hook answers (same as the plugin option `prompt_hook = on`, exported as `CLAUDE_PLUGIN_OPTION_PROMPT_HOOK`); unset or anything else, it exits silently |
| `PLANGRAPH_DIR` | graph directory (relative, inside the repository) |
| `CLAUDE_PLUGIN_DATA` | data directory for the Node compile cache and the solver venv (set by Claude Code; default `~/.cache/plangraph`) |
| `JIRA_EMAIL`, `JIRA_API_TOKEN` | Jira credential from your shell |
| `JIRA_OP_REF` | 1Password reference (`op://vault/item/field`) for the token |
| `JIRA_BASE_URL` | overrides `jira.base_url` for site tokens (ignored inside Claude Code) |
| `PLANGRAPH_JIRA_SITES` | pins the `*.atlassian.net` sites a site token may reach (inside Claude Code it only narrows) |
| `PLANGRAPH_JIRA_DC_HOSTS` | allowlist of Data Center hosts (never read from the repository; ignored inside Claude Code, where the host of your own registry counts) |
| `SOURCE_DATE_EPOCH` | fixed clock for every printed or stored date, for reproducible output |

### Exit codes

As printed by `plangraph explain`: `exit: 0 ok, 1 negative answer, 2 usage/data error, 3 env missing, 4 refused, 5 internal` (`--json` keeps the full names).

| Code | Meaning |
|---|---|
| 0 | ok |
| 1 | negative answer: `check`, `check --independent`, `try` or `setup doctor` found a problem, or `status --ready` has a ticket that cannot start |
| 2 | usage or data error: unknown command or option, bad argument, unreadable or invalid input, no index, corrupt index |
| 3 | environment missing: Node older than 26.0, Jira credentials or configuration missing or rejected |
| 4 | refused: a stale index (the text changed since the build: every index reader and `export` refuse it), a graph directory outside the repository, a write target that is a symlink or not a regular file, a `record repair` that would add violations, a schedule that moves a frozen ticket |
| 5 | internal error |

Every error prints `error: ...` on stderr and a last line `try: <exact command>`. `plangraph-solve-run` has its own codes (0 to 6), listed in [docs/SOLVER.md](docs/SOLVER.md).

## Works with

`plangraph setup doctor --integrations` reports which companion tools are present. Detection reads files only: it starts no process and uses no network. Connectors cannot be detected from a shell, so `plangraph setup doctor --integrations -v` prints the tool-name patterns the skills match against their own tool list. Evidence and states: [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).

| Tool | What plangraph does with it | Verified |
|---|---|---|
| superpowers | Skills recommend `superpowers:brainstorming` and `superpowers:writing-plans` and never start them. `plangraph ingest plan` reads a saved plan and its ledger into tickets; `plangraph record link plan` points a ticket at plan tasks. Superpowers files are never written. | Ledger layouts checked against the release sources of 6.1.1 to 7.0.2 and synthetic fixtures; no live superpowers run was ingested. |
| OpenWolf | Read-only. `plangraph status --rules --wolf` shows its repo rules in fences; `plangraph record learning --from-wolf` copies one rule you choose into plangraph's own learnings; the skills ask for one `plangraph status --line` line in the OpenWolf handoff. plangraph never writes under `.wolf/`. | Fixtures, plus a structural check against one real cerebrum and STATUS file; OpenWolf's hooks were not run. |
| Jira, bulk reads | `plangraph ingest jira pull` with a scoped read-only API token: no model tokens spent, data goes to disk. | Tested against a local mock server only; real Atlassian behavior (paging, rate limits, time zones) is not covered by the tests. See [docs/JIRA.md](docs/JIRA.md). |
| Atlassian connector | Single tickets and every Jira write. A connector result saved to a file is merged with `plangraph ingest jira import` (no network, no credentials). | Import tested on one real payload shape and synthetic fixtures. |
| Slack, Claude Docs, Artifact, Meetings, Google Drive connectors | Propose and confirm: a Slack message is a draft a person sends; reports go to an Artifact, Claude Docs or Confluence page only after a yes; meeting text is data and never stored. | Skill text and routing tests only; not run against live connectors. |
| context7 | Used only inside sizing or audit agents for library-dependent facts, never in the main flow. | Skill text only. |
| caveman, gitkraken | Reported as absent, installed or enabled. `plangraph setup doctor` notes that the gitkraken plugin logs prompts and tool results. | Fixtures only. |

### Jira setup (recommended)

1. Create an Atlassian API token **with scopes**, Jira, read scopes only: `read:jira-work`, `read:jira-user`, and for sprint data `read:sprint:jira-software`, `read:board-scope:jira-software`, `read:issue:jira-software`. Set a short expiry.
2. Put the site's cloud id (not a secret) in `config.json` as `jira.cloud_id`, and a bounded `jira.jql`.
3. Provide the credential from outside the repository. The first source found wins:
   - environment: `export JIRA_EMAIL=you@example.com JIRA_API_TOKEN=...`, typed in your own shell;
   - 1Password: `export JIRA_OP_REF=op://Vault/Jira/token`;
   - OS keychain: on macOS `security add-generic-password -s plangraph-jira -a "$JIRA_EMAIL" -w`, on Linux `secret-tool store --label plangraph-jira service plangraph-jira`.
4. Trust the site once, on your own machine: `plangraph setup trust jira:<cloud id>` (or `plangraph setup connect jira --host H --jql QUERY --alias NAME`, which also keeps the host out of the repository). Without it the pull reads no credential and names this step.
5. Run `plangraph ingest jira pull --out snapshot.jsonl`.

The credential is never written to a file, logged, or accepted as a command-line argument. Requests are HTTPS only, to a fixed host rule, through a read-only method and path allowlist, and redirects are never followed. For one or a few tickets, use the Atlassian connector instead (no token at all); [docs/JIRA.md](docs/JIRA.md) has a slim `getJiraIssue` call shape (marked unverified) and the bulk rule.

### The MCP server

`mcp/plangraph-mcp.ts` is a read-only MCP server (stdio, no dependencies) with ten tools: `ticket`, `status`, `graph`, `check`, `forecast`, `try` (dry run only), `flow` (the read form `flow next`), `impact` (what uses a table or procedure, or what an id affects), and the two history answers `deployments` (what was deployed to an app and when) and `changes` (the commits and pull requests of a repository in a period), each of which ends with the last run of its sources. They are exactly the registry's read commands marked for MCP and return the same text as the CLI (`deployments` and `changes` are `trace ID --deployments` and `trace ID --changes`); `status` and `flow` call the libraries and write nothing. The `tools/list` reply is bounded at 4,000 characters (3,860 measured). The plugin bundles it in `mcp/servers.json` (declared in `plugin.json`) behind the option `mcp` (`on` or `off`, default `off`). To turn it on: `/plugin configure plangraph@plangraph-marketplace`. Without the plugin:

```bash
claude mcp add plangraph -- node /absolute/path/to/plangraph/mcp/entry.js
```

The server runs only when the plugin option `mcp` is `on` or `PLANGRAPH_MCP=on` is in its environment (add `--env PLANGRAPH_MCP=on` to that command); unset or anything else, it answers with one "disabled" error and exits 0. It implements the handshake-era `initialize` flow and not `server/discover`. It was tested through its own test suite, not in a live Claude Code session. It duplicates the CLI, so keep it only if your own evaluation shows it is no worse. Details: [docs/MCP.md](docs/MCP.md).

## The solver

`plangraph-solve-run` assigns every ticket to one person and one sprint with OR-Tools CP-SAT, under the strict handoff rule, per-person capacity and frozen history.

- **Stages, in order** (lexicographic; each stage is constrained to the previous optimum): (1) end sprint, (2) shortfall below `min_per_sprint`, (3) load of `minimize_load_of` (or peak person-sprint load with `--balance`), (4) owner changes against the baseline. `stage_order` in `config.json` reorders them.
- **Start and check.** Two constructive passes, and the current plan when it is valid, give a verified starting point; the result is never worse than any of them. A separate verifier rechecks the result against the unreduced links; if it disagrees, nothing is written (exit 6).
- **Honest status.** `OPTIMAL` (proved), `FEASIBLE` (valid, with the gap and bound), `INFEASIBLE` (proved, with the links that cannot hold), `UNKNOWN`, `MODEL_INVALID`.
- **Determinism.** `--deterministic` uses one worker and a deterministic time limit, so repeated runs on the same input are byte-identical. Without it, multi-worker runs may differ (both valid).

```console
$ plangraph-solve-run --out schedule.json --deterministic --time 30
OPTIMAL: ends sprint 2 (target 4), owner changes 1 vs current, shortfall 0 SP; wrote schedule.json
$ plangraph check --independent schedule.json
OK plan valid (9 tickets)
$ plangraph maintain schedule schedule.json before-solve
loaded as current; previous plan kept as before-solve; run `plangraph maintain export` to save it as text
```

**First run downloads.** The solver dependencies (`ortools`, `numpy` and their dependencies) are pinned with hashes in `bin/plangraph-solve.lock` and `solver/solver-requirements.txt`. `plangraph-solve-run` uses `uv run --locked --script` (a stale lock fails rather than re-resolving), else a venv built with `pip install --require-hashes`, else a `python3` that already has OR-Tools, else it exits 3. Packages come from `pypi.org` and `files.pythonhosted.org`; if no Python 3.10 to 3.14 is installed, uv may download one from `github.com` (served from `release-assets.githubusercontent.com`). No ticket data leaves the machine. A cold first run took about 27 s on a fast connection in one measurement. On a 1,400-ticket plan each stage costs about 12 s of presolve with 8 workers. Details: [docs/SOLVER.md](docs/SOLVER.md).

## Measured results

On a synthetic plan of 30 tickets the default injections did not help. The final benchmark pass there (sonnet, haiku and an opus subset; 30 coding tasks, one repeat per cell; ruling in [docs/BENCHMARK.md](docs/BENCHMARK.md)) found no token or cost saving, no accuracy gain, and one harm: the default prompt hook lowered accuracy on multi-blocker questions (0.88 against 0.99 to 1.00). Every plugin arm added about 1k tokens to the first call.

On a real plan of 1,518 tickets (22 questions of the kinds the owner asks, haiku and sonnet, one repeat; a markdown rendering of the plan as the baseline) the model with the prompt-hook facts injected was as accurate (every interval overlaps, n=22) and used about 55 percent fewer input tokens and 33 to 39 percent less money than the baseline, at the same median time, and about a fifth of the input tokens of the plugin without injection, where the model pulls each fact with a command. That is one plan and one repeat; the session card was not part of the run, no coding tasks were run on it, and a difference of up to about 15 points in accuracy cannot be ruled out at this size. So the README claims a lower cost per answer on a large plan, measured once, and no accuracy gain anywhere.

What exists today, stated plainly:

- A pilot of 12 graph questions and 2 coding tasks on a synthetic 30-ticket plan, one run per cell. Accuracy was equal in both arms (12 of 12 and 2 of 2), and the plugin arm used more tokens and more money in that pilot, not fewer ([docs/BENCHMARK.md](docs/BENCHMARK.md), Pilot).
- A measurement of the fixed prefix the plugin adds to one API call, and the trim that followed (docs/BENCHMARK.md, Prefix overhead). One run per condition.
- Answer sizes of single commands on a synthetic 1,400-ticket plan in [docs/TOKENS.md](docs/TOKENS.md): estimates (characters divided by 4) of one answer, not of agent behavior.

To run an evaluation on your own plan, see [evals/README.md](evals/README.md) (`node evals/run-p.ts --dry-run` shows the exact commands without spending anything).

## Security model

**Threat model.** All repository content is untrusted: ticket text, Jira text, plan files, findings, OpenWolf files, `config.json`, `.plangraphrc`, and even a committed `plangraph.sqlite`. Teammates, Jira users and other tools can write any of it, including instructions aimed at an AI agent.

What is defended, each covered by tests:

- **Fencing and sanitization.** Free text reaches output only inside `<untrusted>` fences, one record per line, with control characters and newlines collapsed, angle brackets removed or replaced, and lengths capped (`lib/sanitize.ts`). A line can never carry a forged fence tag, and untrusted text never reaches a `try:` line.
- **Confined atomic writes.** Every state file is written through a temp file and a rename, confined to the repository, refusing symlink and non-regular targets (`lib/fsafe.ts`).
- **No-follow reads.** Graph data files are read with `lstat`, an `O_NOFOLLOW` open and an identity check (device, inode, change time) of the opened descriptor, size-capped.
- **Index integrity.** The index is opened only when its schema is exactly what `plangraph maintain build` writes, and its content digest matches; otherwise the command refuses with `plangraph maintain build` as the fix. A symlinked or non-regular index (for example a FIFO) is refused.
- **Sidecar refusal.** A SQLite journal or WAL file beside the index is refused before SQLite sees it, so a planted journal is never replayed.
- **No shell.** git and the credential helpers run with argument lists, after their refs and paths are checked (`lib/gitsafe.ts`). Config can never make plangraph run a command.
- **Bounded output.** Every list has a cap and a `... N more` marker; inputs have size limits.
- **The hook never fails the session.** `plangraph maintain card --if-present` prints nothing and exits 0 on any failure.
- **Jira.** HTTPS only, a fixed host rule, a read-only allowlist, no redirects, and credentials only from the environment, 1Password or the OS keychain.

**Residual risks**, from [docs/CONTRACT.md](docs/CONTRACT.md) and [SECURITY.md](SECURITY.md):

- Hooks and the commands in `bin/` run as you, unsandboxed, with your permissions.
- Every open is by path, so an intermediate directory component (for example `.plangraph` itself, or a directory above it inside the repository) swapped for a symlink between the realpath walk and the open is not detected for reads, and for writes it is detected only when it is the target's own parent directory. To use it, a local attacker needs write access to a directory on that path inside your repository and to win a race of a few system calls while a plangraph command runs.
- SQLite opens the index again by path after plangraph's own check, so a file swapped in between that check and SQLite's open is not detected (Node's SQLite binding cannot take a descriptor).
- The index digest is unkeyed: it detects direct edits and accidental tools, not a forger who edits rows and recomputes the digest the same way. The text files in git remain the source of truth.
- A crash in the middle of `maintain schedule` or `record repair` leaves a real journal, which is refused like a planted one; `plangraph maintain build` rebuilds from the text, and index-only changes not yet exported are lost.
- The swap check on reads relies on the change time for a file created after the original was deleted; a file created within the filesystem's timestamp granularity of the original's last change is not caught.
- Files you name on the command line (`--jira`, `--keys-file`, input JSON) still follow symlinks.
- The solver's first run downloads pinned, hash-verified packages; the packages themselves are not audited here.
- Windows: no `O_NOFOLLOW` and no mode bits; the guards are an `lstat` refusal and an identity check of the opened handle (the NTFS file index). Network drives, ReFS and FAT are not verified.

**Reporting a vulnerability.** Use GitHub private vulnerability reporting (enabled): the repository's Security tab, then Report a vulnerability. Do not put exploit details in a public issue. See [SECURITY.md](SECURITY.md).

**Supply chain.**

- No runtime dependencies. Dev-only tools (`typescript`, `@types/node`, `@biomejs/biome`) are exact-pinned in `package-lock.json` with integrity hashes and never shipped.
- Every GitHub Action in the workflows is pinned by commit SHA.
- Solver dependencies are pinned with hashes (uv lock and `pip --require-hashes`).
- CI runs secret scanning (gitleaks).
- The release workflow builds a reproducible source tarball from a version tag on `main`, publishes its SHA-256, and attests it with `actions/attest` (SLSA build provenance).

## Quality

- **Tests.** Node's built-in test runner, no framework. Run `node --test $(ls test/*.test.ts | grep -v solver)` for the main suite, `node --test test/solver.test.ts` for the solver (needs uv or an OR-Tools Python; a few minutes), `npm run smoke` for an end-to-end run, and `npm run validate:plugin` for the plugin layout. Fixtures are generated; no real people or company data.
- **Exhaustive small-scope checks.** `npm run assure` runs `check --independent`, `try`, relieve, find, merge, stale, ready, forecast gates and the canonical round trip against clean-room oracles on every instance up to small bounds (each file states its bounds). It is exhaustive within those bounds, not a proof beyond them.
- **Mutation testing.** `npm run mutate` runs hand-written mutants of known past defects; every one must be killed, on every push. `npm run mutate:all` generates every mutant of `lib/`, `src/` and `mcp/` (a long run); `npm run mutate:smoke` runs a seeded sample weekly as an informational job.
- **Coverage floors.** The CI unit job enforces line, branch and function coverage floors on `lib/` and `src/`; the values live in `.github/workflows/ci.yml` and are raised, never lowered.
- **Static checks.** `npm run typecheck` runs `tsc --noEmit` twice and fails on any error: `tsconfig.json` checks every `.ts` file except `test/types-fixtures` (only `test/types.test.ts` checks those) with `strict`, `noImplicitAny` and `exactOptionalPropertyTypes`, keeps `allowJs` and `checkJs` on so the plain-JavaScript `src/floor.js` Node-version guard is type-checked through JSDoc, and `tsconfig.prod.json` adds `noUncheckedIndexedAccess` for `lib/`, `src/` and `mcp/`. `noPropertyAccessFromIndexSignature` is not adopted: it only changes how index-signature reads are spelled (`env['NAME']` instead of `env.NAME`) and adds no safety beyond `noUncheckedIndexedAccess`. `npm run lint:check` runs Biome (`biome check`, formatter and import assist off). `claude plugin validate .` passes on Claude Code 2.1.329.
- **CI layout.** Parallel jobs: `unit` (with coverage, 6 slices), `slow` (one leg each for solver and evals, timing, and large inputs), `static` (typecheck, lint, plugin layout), `floor` (Node below the floor, smoke on the floor Node), `compat` (the portable group again on the floor Node: release pull requests, `main`, weekly), `macos-smoke` (one job; the full macOS suite, 3 shards, runs weekly and on demand), `windows-smoke` (one job: the files that reach platform-specific code; the full Windows suite, 10 shards of every portable test file except the few that need POSIX modes, FIFOs or shell shims, is `windows.yml`: it runs for every release, weekly and on demand), `mutation` and `gitleaks`.
- **Token budget.** `npm run bench` regenerates [docs/TOKENS.md](docs/TOKENS.md) and fails if any answer is wrong; a test fails when the committed table drifts.

What is verified live, and what only against fixtures:

| Area | Status |
|---|---|
| CLI, hook command, solver | tested on synthetic data, on Linux, macOS (a smoke job per push, the full suite weekly) and Windows (the platform-specific tests per push, the full suite per release and weekly) in CI |
| Plugin install from GitHub and from a local path, configure, update, uninstall (`claude plugin` CLI) | run on Claude Code 2.1.329 in an isolated configuration |
| Interactive `/plugin` menu | not exercised for this README |
| Plugin loaded in live sessions (skills, card, `plangraph` on PATH) | not run in a live session |
| `setup takeover`, `flow`, `docs build`, `status`, `ticket`, `maintain refresh`, `setup uninstall`, the git hooks | tested on synthetic repositories and run in the documented examples ([docs/GETTING-STARTED.md](docs/GETTING-STARTED.md)); not run on a real project |
| Claude Code hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`) | their commands are tested through the CLI and a hook test world; not run in a live session |
| MCP server | tested by its test suite only; not run in a live session |
| superpowers, OpenWolf | fixtures from release sources; no live run |
| Atlassian, Slack, Docs, Artifact, Meetings connectors | skill text and routing tests only |
| Jira token client (`ingest jira pull`, `ingest jira text`) | tests against a local mock server only |
| Claude Code 2.1.358 | `plugin validate --strict`, install from a local checkout and a first run of the installed CLI (CI, no login); live sessions not run |

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| The session card never appears | the card is turned off, the project has no graph data, or the hook failed (it never reports a failure) | check the `card` option and `PLANGRAPH_CARD`; run `plangraph maintain card` by hand to see any error |
| The session starts with `plangraph: graph data found in <dir> but no index` | the plan data exists but nothing has built the index yet | run `plangraph maintain build` |
| `plangraph: command not found` in a terminal | `bin/` is on the PATH only inside Claude Code sessions with the plugin enabled | run `node /path/to/plangraph/bin/plangraph ...`, or add that `bin/` directory to your PATH |
| `error: the index is stale: the text files changed since it was built, so no answer was read from it` (exit 4) | text edited after the last build, and any command that reads the index | `plangraph maintain build` |
| `error: the index is stale ... export would overwrite them` | `plangraph maintain export` over a stale index | `plangraph maintain build`, then redo the index change |
| `error: refusing to write ...: it is a symlink` or `error: the index is a symlink` | a symlink where the plugin expects a regular file (refused by design) | replace the symlink with the real file; for the index, delete it and run `plangraph maintain build` |
| `plangraph-solve-run` exits 3 | no uv and no usable Python 3.10 to 3.14 | install uv (recommended), or a Python 3.10 to 3.14 |
| `MODEL_INVALID: every ticket needs an sp` | a ticket without story points (for example the epic ticket `ingest plan` creates for a plan) | give every ticket an `sp` value (`0` is allowed) |
| `error: graph directory is outside the repository` | `--dir`, `PLANGRAPH_DIR` or `.plangraphrc` names an absolute or escaping path | use a relative path inside the repository |
| Errors on Windows | supported; Git for Windows must be installed and on the `PATH` | run `git --version` and `plangraph setup doctor` in a terminal; the optional git hooks need the `sh` of Git for Windows |

## FAQ

**Does it call a model?** No. The `plangraph` command is local and deterministic. The skills are instructions for the Claude session you are already running.

**Does it write to Jira?** Never. It reads Jira with a read-only token or imports what the Atlassian connector fetched. Writes go through the connector, after the owner approves.

**Where is my data?** In your repository, as small text files in the graph directory, versioned by git. Nothing is uploaded. The SQLite index is a local cache you can delete at any time.

**How do I uninstall?** `plangraph setup uninstall` in the repository (removes what the plugin added there, never your plan), then `claude plugin uninstall plangraph@plangraph-marketplace` and optionally `claude plugin marketplace remove plangraph-marketplace`. See [Uninstalling](#uninstalling). To remove one person's data, see [docs/ERASURE.md](docs/ERASURE.md).

**Why SQLite, if the text is the truth?** Queries over thousands of tickets and links (chains, loads, readiness) are fast on an index and slow to re-parse every time. A full rebuild from text takes seconds at 1,500 tickets (3.5 s measured) and an update after one edited file about 2.6 s, carries a fingerprint so a stale index is reported, and is never committed. `node:sqlite` is built into Node, so there is no dependency.

**Why a command and not an MCP server?** A CLI costs no tokens until it is used, and its output is the same text either way. The MCP server exists for clients without a shell, and for sessions where you would rather grant ten read-only tools than `Bash(plangraph *)`; its default is pending the benchmark ruling.

## Known limits and roadmap

What was verified, and how, is in [docs/LAUNCH.md](docs/LAUNCH.md). The honest short list:

- Spec coverage is lexical: `spec propose` ranks by shared words and cannot join a Spanish document to English tickets unless `spec.link.synonyms` says how; the statement reader finds requirements by modal words, so a requirement written without one is listed under `spec ingest --skipped`, not read. It has been tested on two generated documents, not on a real tender. Stage deadlines are never read from prose, and `status --spec` shows the planned finish of the linked tickets (sprint end dates), not a probabilistic forecast.
- `setup takeover` has no per-step rollback: a failed step is recorded and the rest continue, and a re-run resumes from the checkpoint, but the files an earlier step wrote stay.
- The MCP server implements the handshake-era `initialize` flow, not `server/discover`; it is off by default (benchmark ruling, [docs/BENCHMARK.md](docs/BENCHMARK.md)).
- The Claude Code plugin hooks are `SessionStart`, `UserPromptSubmit` and `PreToolUse` (the consent hook, registered with `onFailure: block`); a `PostToolUse` hook is not registered. Git hooks are optional and never enabled by plangraph.
- The `report` skill's mirror flows and the connector flows were not run against live Confluence, Google Docs, Notion or Claude Docs; they are skill text and routing tests.
- The tracker fetchers (GitHub, Jira, Confluence) were tested against local doubles, not against real services at scale.
- The benchmark ruling is recorded in [docs/BENCHMARK.md](docs/BENCHMARK.md): the prompt hook, the MCP server and the card are opt-in; the skills stay available.
- A person's data can be removed from the current tree with a plan, but not from git history without rewriting it ([docs/ERASURE.md](docs/ERASURE.md)).
- Format policy: [docs/STABILITY.md](docs/STABILITY.md).
- `ingest trace` reads plan-level coverage tables (a table outside the task bodies, under a heading about coverage, traceability, criteria or tasks, whose header row names a task column such as `Tasks` and a criteria column such as `Criterion`, `CA` or `Spec item`: each criteria cell is read with its task column, and a number under any other column, such as `Priority`, is never a task; a row whose first cell is a spec word qualifies its refs) and reports a row it cannot read as `TABLE_ROW`, never guessing; a row that tags refs with a spec letter (`R CA82; S CA59`) is reported, not linked. A plan that names several specs labels a bare ref only by a word that leads its `;` segment (rule R-b1), a spec word in parentheses after the refs, or a spec file stem right before the ref, each naming exactly one spec; other prose stays `AMBIGUOUS`. A qualified ref (`stem:CA12`) always resolves. Without `-v`, `ingest trace` prints at most 10 problem lines per type with a `... N more TYPE` line; `-v` prints all. Details in [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).

- Not validated on a real project end to end.
- Live sessions on Claude Code releases after 2.1.329 and the interactive `/plugin` menu flow are not tested.
- Solver: an inactive person who owns a started open ticket makes the model infeasible; reactivate the person or reassign the ticket before the re-solve (deferred).
- `check --impact` does not run a git `filter.*.clean` filter on the files it fingerprints, so a repository that uses one can show a difference that is not real (deferred).
- Re-adding a task dropped by hand (`record drop`) through `ingest plan` is not supported; it stays dropped until `record drop --undo` (deferred). A task its plan document marks `**Removed:**`, `**Cancelled:**` or `**Backlog:**` comes back when the mark is taken out and the plan is read again.
- Every schedule version holds a full copy of the schedule, not a difference. The versions past `schedules.keep_versions` (default 20) leave the disk after a write, once git holds them; a graph directory that is in no git repository, or whose versions are never committed, keeps every version (`setup doctor` counts them).
- Story-point capacity is the only resource model. Holidays, partial progress and hiring are not modelled; the forecast is a low-confidence range with fewer than five finished sprints and refuses with none.
- Stale-verdict fingerprints (`record fingerprints`, `check --stale`) expect markdown plans with one heading per task (`ref_heading`).
- Jira Data Center: changelog is not implemented. Project keys containing `_` are rejected.
- Not built (documented in [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)): several superpowers ingest options (`--dry-run`, renumber acceptance), a card line for plan progress, OpenWolf `record fingerprints` integration.
- Next steps depend on evidence: wider evaluation (more plans, more runs per case), testing newer Claude Code releases before raising `engines`, and the slim connector call in [docs/JIRA.md](docs/JIRA.md), which is not yet verified.

## Development

Node 26.0 or newer runs the TypeScript and JavaScript sources directly (type stripping, no build step). Type stripping is stable since Node 24.12.0 and 25.2.0 and `node:sqlite` is a release candidate since 25.7.0; the floor is 26.0 because CI tests that major and no other. The plugin has no runtime dependencies; `npm ci` installs only the dev tools.

| Script | What it does |
| --- | --- |
| `npm test` | Runs every test file with Node's test runner, the longest first |
| `npm run gates` | Every local gate with one result line each: lint, typecheck, knip, tests, exhaustive checks and mutation; fixtures on a RAM disk when Linux has one |
| `npm run test:related` | Runs only the tests related to the files you changed |
| `npm run test:coverage` | Runs every test file under Node's V8 coverage over `lib`, `src` and `mcp`, with the floors (99 lines, 95 branches, 98 functions) held in `scripts/test-coverage.ts`; writes `coverage/lcov.info` |
| `npm run test:watch` | Reruns the tests when a file changes |
| `npm run lint:check` / `npm run lint:fix` | Biome checks (the formatter stays off, so lint rules), without or with autofix (`npm run lint` is an alias of `lint:fix`) |
| `npm run typecheck` | `tsc --noEmit` over `tsconfig.json` and `tsconfig.prod.json`; fails on any error |
| `npm run knip` | Finds unused files, exports and dependencies |
| `npm run bulletproof` | Lint with autofix, typecheck, full test suite |
| `npm run bulletproof:check` | The same without autofix; what CI runs |
| `npm run smoke` | Shell smoke test of the installed commands |
| `npm run validate:plugin` | Checks the plugin layout |
| `npm run validate` | The full pipeline: lint, typecheck, coverage run, assurance tests, plugin layout, knip and `npm audit --audit-level=high` (the audit needs the registry, so it fails offline) |
| `npm run mutate` | Mutation run; every listed mutant must be killed |

## Contributing

How to add a source, a history kind, an answer, a secret rule or a check code: [docs/EXTENDING.md](docs/EXTENDING.md).

Issues and pull requests on GitHub. Start with [CONTRIBUTING.md](CONTRIBUTING.md) (setup, the checks a change must pass, and the rule that every behavior change starts with a failing test) and [docs/REUSE.md](docs/REUSE.md) (what is deliberately not built). Participation follows [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

Design notes: [docs/CONTRACT.md](docs/CONTRACT.md), [docs/FORMAT.md](docs/FORMAT.md), [docs/STALE.md](docs/STALE.md), [docs/SOLVER.md](docs/SOLVER.md), [docs/FORECAST.md](docs/FORECAST.md), [docs/OPENITEMS.md](docs/OPENITEMS.md), [docs/TOKENS.md](docs/TOKENS.md), [docs/VISUALS.md](docs/VISUALS.md).

## Security

Report vulnerabilities privately through GitHub private vulnerability reporting, as described in [SECURITY.md](SECURITY.md). See also [Security model](#security-model) above.

## Changelog

[CHANGELOG.md](CHANGELOG.md) lists user-visible changes per release.

## License

MIT ([LICENSE](LICENSE)).
