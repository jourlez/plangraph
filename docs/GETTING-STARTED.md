# Getting started

This walks one small project from nothing to a plan graph: take over an existing repository, look at what the plugin found, see what to work on next, and generate the documents. Every command marked `# runs` below is executed by `test/docs-examples.test.ts` in a temp copy of a synthetic project (a git repository with three commits by two authors, three source files and one plan document), and its output is compared with the block that follows. If a command prints something else, that test fails, so what you read here is what the tool prints.

## Before you start

- macOS, Linux or Windows (Windows needs Git for Windows on the `PATH`). The Claude Code hooks of the plugin run `node` directly (no shell script). The optional git hook scripts in `.githooks/` are three-line POSIX `sh` wrappers, which every macOS and Linux has and Git for Windows brings with its own `sh`.
- Node 26.0 or newer (`node --version`) and git.
- Python 3 and OR-Tools, only for the scheduling solver (`plangraph-solve-run`). The easiest way is uv: `uv` reads the pinned requirements and installs OR-Tools into its own cache. Everything in this guide works without the solver.
- Optional: `gh`, signed in, if you want `plangraph ingest fetch` to read GitHub issues and pull requests. This guide does not use it.
- plangraph itself: `claude plugin marketplace add jourlez/plangraph` then `claude plugin install plangraph@plangraph-marketplace` (see the [README](../README.md#installation)). Inside a Claude Code session with the plugin, `plangraph` is on the Bash PATH. In a terminal outside Claude Code, run `node /path/to/plangraph/bin/plangraph ...` instead.

plangraph sends no telemetry. The only network calls are the documented read-only fetchers (`ingest fetch`, `ingest jira pull`), and they run only for targets you named in `config.json` (Jira, GitHub, Confluence) or connected with `plangraph setup connect` (`ado:`, `azure:`, `entra:`) and trusted with `plangraph setup trust`.

## 1. Set up the graph directory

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

`setup init` creates `.plangraph/` with `config.json`, `format.json`, the generic learnings and a `.gitignore` for the derived files, and adds the generated documents directory to the repository `.gitignore` (the `added ...` line). It writes no git config and no CLAUDE.md. Everything it does not print, it did not do.

## 2. Take over the project

```bash
plangraph setup takeover --no-fetch   # runs
```

```text
detect: ok
scan: ok
census: ok
history: ok
plans: ok
fetch: skipped (no-fetch)
links: ok
history-reqs: skipped (no criteria)
build: ok
check: ok
map: ok
docs-build: ok
census: 10 file(s), 1 mined, 9 indexed only
  plan            1 files  1 mined, 0 indexed only, 0 not named by the graph
  doc             1 files  0 mined, 1 indexed only, 1 not named by the graph
  code            3 files  0 mined, 3 indexed only, 0 not named by the graph
  config          1 files  0 mined, 1 indexed only, 1 not named by the graph
  vendored        4 files  0 mined, 4 indexed only, 4 not named by the graph
  graph          12 files  plangraph's own store, not counted above
unaccounted: 0
graph layers: 3 of 15 hold rows: plan tasks 4, blocker links 2, people 0, repositories 1, modules 0, ticket to repository links 0, requirements and criteria 0, decisions 0, commit references 0, documents 0, tracker issues 0, pull requests 0, API operations 0, code symbols 0, infrastructure resources 0
to fill the empty layers: people: plangraph record link person --from-owners; modules: plangraph ingest modules; ticket to repository links: plangraph record link repo --auto; requirements and criteria: plangraph ingest requirements DOC...; decisions: plangraph ingest docs; commit references: plangraph ingest source git; documents: plangraph ingest source docs; tracker issues: plangraph ingest source jira (after plangraph setup connect jira); pull requests: plangraph ingest source github or ado (after plangraph setup connect); API operations: plangraph ingest source openapi; code symbols: plangraph ingest source symbols; infrastructure resources: plangraph ingest infra (from the repository files) or plangraph ingest source azure
gaps: 4
- documents indexed but not mined: doc 1
- history-reqs: no criteria
- no CODEOWNERS
- no tracker access (fetch skipped by --no-fetch)
questions: 1
<untrusted src="takeover-questions" n="48d67d3e" len="163">
tracker-access: give the plugin tracker access: name the targets in config.json, trust them with `plangraph setup trust`, and sign in to gh or the Atlassian tenant
</untrusted>
--- stderr
step 1 of 18: detect
step 2 of 18: scan
step 3 of 18: census
step 4 of 18: history
step 5 of 18: docs
step 6 of 18: plans
step 7 of 18: fetch
step 8 of 18: links
step 9 of 18: rules
step 10 of 18: trace
step 11 of 18: history-reqs
step 12 of 18: identities
step 13 of 18: baseline
step 14 of 18: build
step 15 of 18: check
step 16 of 18: map
step 17 of 18: docs-build
```

`setup takeover` is one resumable pipeline: detect, scan, census, history, docs, plans, fetch, links, identities, history-reqs, baseline, build, check, map, docs-build, report. Each step prints `ok`, `skipped (reason)` or `failed (reason)`; a step with no input (here, no requirements or ADR documents) prints nothing. The `step N of 18` lines are progress on stderr, so the report on stdout keeps all its lines. `--no-fetch` skips the tracker, so the run needs no network and no sign-in. Progress is checkpointed in `.plangraph/cache/takeover.json`, so an interrupted run continues where it stopped, and `--from STEP` or `--skip STEP` change the order.

To link plan tasks to the criteria they build, write `**Spec coverage:** AC-1, AC-2` on each task and `**Spec:** docs/specs/NAME.md` in the plan header, put numbered criteria (`- AC-1: ...` or a table) under an `Acceptance criteria` heading in the spec, run `plangraph ingest requirements DOC`, then `plangraph ingest trace --dry-run`, and the real `plangraph ingest trace` when the figures look right. The rules are in [INTEGRATIONS.md](INTEGRATIONS.md).

The end of the output is the gap report. It lists every unknown instead of guessing: no `CODEOWNERS` file, no tracker access, and (when it applies) authors in the history that map to no person. The fenced block is the questions only you can answer, printed as data. Nothing in it is an instruction.

The plan document in `docs/superpowers/plans/` became three tickets and one epic. The git history was read into a repository node with its modules and authors. None of it is committed yet: review it, then `git add .plangraph`.

## 3. Check the result

```bash
plangraph maintain build   # runs
```

```text
built .plangraph/plangraph.sqlite: 4 tickets, 2 links, 0 evidence rows, 0 findings, 16 learnings
```

`maintain build` rebuilds the SQLite index (`.plangraph/plangraph.sqlite`, git-ignored) from the plan files. It is cheap and safe to repeat.

```bash
plangraph check   # runs
```

```text
scheduled 0 of 4 tickets: run record schedule tracker or ingest plan --owner O --sprint N | links 2 | strict-rule violations 0 | person-sprints over cap 0 | loop-free true | last sprint 0
```

`check` is the guard for what git cannot see after a merge: broken links, a file with conflict markers, a person over capacity, a handoff that breaks the rule. It exits 1 on a violation and prints one line per problem with the file and a fix. The `tickets 0` here counts tickets that are placed in a sprint: the three tasks are not placed yet (nobody owns them), which is not a violation.

## 4. The overview, and one task

```bash
plangraph status   # runs
```

```text
plangraph status | 4 tickets (3 tasks, 1 epic), 1 repos, 0 people
epics: sp:2026-01-05-widget-export 0/3
fresh: index 359cd635, cache age unknown
done 0/3 tasks in the plan (0 from plan snapshot, 0 from the tracker's fetch cache or history tier)
```

`status` is the short overview Claude reads at the start of a task: counts, epics with progress, how fresh the index is. It is bounded at 500 estimated tokens.

`plangraph ticket KEY` answers everything about one task in one call: its row, whether it can start and why, what it needs and what needs it, the longest chain behind it and its digest. A ticket with no key is a usage error; name the task:

```bash
plangraph ticket sp:2026-01-05-widget-export/3   # runs
```

```text
== ticket
sp:2026-01-05-widget-export/3 | 2 SP | needs 2 | needed by 0 | <untrusted n="a471bcf9">HTTP handler</untrusted>
== ready
NOT READY sp:2026-01-05-widget-export/3
- waits for sp:2026-01-05-widget-export/1 (impl_status todo)
- waits for sp:2026-01-05-widget-export/2 (impl_status todo)
(statuses as of the last build: pass --jira snapshot.json for live ones)
== links
sp:2026-01-05-widget-export/3 needs (2): sp:2026-01-05-widget-export/1, sp:2026-01-05-widget-export/2
sp:2026-01-05-widget-export/3 is needed by (0):
== chain
longest chain behind sp:2026-01-05-widget-export/3: 1 hops, 0 handoffs, 2 critical paths
  sp:2026-01-05-widget-export/1
  sp:2026-01-05-widget-export/3
== context
context sp:2026-01-05-widget-export/3 <untrusted n="a471bcf9">HTTP handler</untrusted> | unowned | unplaced | 2sp
blockers: sp:2026-01-05-widget-export/1, sp:2026-01-05-widget-export/2
```

Text that came from your documents (here the task title) is printed inside `<untrusted>` fences, so a model treats it as data.

## 5. What to work on next

```bash
plangraph flow next   # runs
```

```text
sp:2026-01-05-widget-export/1 unowned <untrusted n="7a2a5f1e">CSV formatter</untrusted>
sp:2026-01-05-widget-export/2 unowned <untrusted n="9facf63a">Export query</untrusted>
```

`flow next` lists the tasks that can start now. A task whose producers are not done does not appear, and the plan itself (the parent row) is not a task, so it is not listed. `plangraph flow brief KEY` prints a bounded brief for one task, and `plangraph flow claim`, `flow progress`, `flow done` and `flow link` record who took it, how far it is and the evidence that it is done, as append-only events under `.plangraph/events/`.

```bash
plangraph flow brief sp:2026-01-05-widget-export/3   # runs
```

```text
brief sp:2026-01-05-widget-export/3
<untrusted src="task" n="a471bcf9" len="12">
HTTP handler
</untrusted>
```

The brief is bounded at 1,200 estimated tokens. It can hold the task's steps, what it consumes and produces, linked requirements and decisions, and the names of the repository's build and test scripts (labeled as data from the repository). Here it holds only the title and the owner line, because that is all this project's graph data says about the task.

## 6. Generate the documents

```bash
plangraph docs build   # runs
```

```text
wrote 0 documents to docs/plangraph
```

`setup takeover` already generated the documents, so this run rewrites only the ones whose inputs changed since. `docs build` writes the roadmap, status, requirements trace, architecture and onboarding pages, the decision index, release notes, the change-impact report (`impact.md`: which tickets to review when a requirement changed), the product-module, progress and scope pages (`modules.md`, `progress.md`, `scope-changes.md`) and one page per repository into `docs/plangraph/`, from the plan files. The directory is derived, so it is git-ignored unless `docs.commit` is true in `config.json`.

```bash
plangraph docs check   # runs
```

```text
architecture fresh
adr-index fresh
impact fresh
modules fresh
onboarding fresh
progress fresh
release-notes fresh
repo-page fresh
roadmap fresh
rtm fresh
scope-changes fresh
status fresh
```

`docs check` says which generated documents are fresh and which have drifted from the plan.

## 7. Keep the index fresh with git hooks

```bash
plangraph setup githooks --dry-run   # runs
```

```text
would write .githooks/post-commit
would write .githooks/post-merge
would write .githooks/post-checkout
would write .githooks/post-rewrite
to enable them, pick one (this command never changes git config):
  git:      git config core.hooksPath .githooks
  lefthook: add to lefthook.yml, one block per hook, e.g.
              post-commit: { commands: { plangraph: { run: plangraph maintain refresh --fast --quiet || true } } }
              (also post-merge, post-checkout, post-rewrite; for the check: pre-commit: plangraph check --quiet;
               for the key check: commit-msg: { commands: { plangraph: { run: plangraph check commit-msg {1} } } })
  husky:    copy a script to .husky/<hook> (for example cp .githooks/post-commit .husky/post-commit)
```

Without `--dry-run`, the four `post-*` scripts are written to `.githooks/`. Each runs `plangraph maintain refresh --fast --quiet || true`, so a hook rebuilds a stale index and never blocks git. plangraph never changes git config: enabling the hooks is the line you copy from the output. `--pre-commit` adds a `plangraph check --quiet` script that can stop a commit. The scripts are three-line `sh` wrappers that call the tool; nothing else runs in them. The Claude Code hooks (the session card and the prompt hook) come with the plugin and are separate from these.

## 8. Remove it

`plangraph setup uninstall` undoes what `setup init`, `setup githooks` and `docs build` added: the unmodified `.githooks/` scripts and the `.gitignore` lines the plugin wrote. After a confirmation (`--yes`, or typing `y`), it also removes the local cache and the index. It never deletes `nodes/`, `events/`, `runs/`, `schedules/`, `config.json` or `format.json`: that is your plan. Then `claude plugin uninstall plangraph@plangraph-marketplace` removes the plugin.

## What this guide did not check

It ran on a synthetic project with no tracker. The tracker fetchers (GitHub, Jira, Confluence) were not part of it, and neither was the scheduling solver. `results pending`: whether an agent that uses the plugin spends fewer tokens or answers more accurately is not established here (see [docs/BENCHMARK.md](BENCHMARK.md)).
