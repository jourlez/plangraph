# Fetched Jira items and the graph, 2026-12-01

## Decision

**Option (b), with one mis-key fixed (option a).** No command turns fetched observations into ticket nodes, and none is meant to add them. The design keeps tracker data as observations in the git-ignored cache. Tickets come only from plans and explicit plan writes. So `ingest fetch` must not add tickets. The design does plan one write by the fetch: `jira_status` (and the other volatile fields) on tickets the plan already holds (`docs/FORMAT.md` line 59, see "Planned, not built" below). This release deliberately does not build it. The defect was that its output said "1677 item(s)" and nothing else. It did not say how many of those issues the plan holds, that the plan did not change, or what to run next. Separately, the one step that connects fetched issues to plan tickets (`check --drift`) was mis-keyed for tickets that track a Jira issue through a plan's `**Ticket:**` line. Both are fixed. The plan's "unknown keys are added" behaviour was not built: it contradicts the documented design (see below). Its "matching tickets are updated" behaviour is planned by the design but not built in this release.

## What the observed counts mean

Observed on a real project: `ingest fetch` reported 1677 items, `plangraph status` still showed 1518 tickets and 0 people, and the `identities` step of `setup takeover` listed four unmapped assignees. That project was not inspected for this note. The causes below for 1518 and 0 are INFERRED from the code, not checked against it.

- **1677** is the number of Jira issues `ingest fetch` normalised into observations and merged into `cache/jira.jsonl` (`src/commands/sync-fetch.ts`, line `report(target, res.status, obs.length, res.notes)`). It is not a ticket count.
- **1518 tickets** are (INFERRED) the plan's ticket nodes under `nodes/ticket/`. They are written by `plangraph ingest plan` (one epic ticket per superpowers plan plus one ticket per task, `lib/integrations/superpowers.ts`), by `maintain export`, and by hand or tool writes to the plan store. `setup takeover` creates them in its `plans` step. No Jira import writes tickets: `ingest jira pull` and `ingest jira import` write a snapshot file, and `ingest saved` and `ingest fetch` write observations.
- **0 people** is the number of distinct schedule owners (`lib/digest.ts`, the `plangraph status |` line). An owner comes from a plan task's `**Assignee:**` line together with a sprint, or from `maintain schedule`. A tracker assignee never becomes an owner: the plan is authoritative for the planned owner (`lib/graph/drift.ts`, header). INFERRED: 1518 tickets with 0 owners suggests that the plans carry no `**Assignee:**` plus `**Sprint:**` lines, or that the tickets came another way (an older import, `maintain export`, hand writes).
- **Four unmapped assignees** were correct output: the `identities` step reads the assignees in `cache/*.jsonl` and asks the owner to map each one with `plangraph record link person REF PERSON`.

## Where the design says this

- `lib/graph/provider.ts`, header: "An observation never writes edges, schedule or tickets."
- `src/commands/takeover.ts`, header: "The whole tracker history stays in cache/; only planned tickets become committed nodes."
- `docs/FORMAT.md` section 2, node table (line 43): `nodes/ticket/` holds "only tickets that are in the plan ... Jira history for every other issue stays in `cache/` observations and is never committed". Section 5: the observation cache is "Advisory: never read as plan data".
- `README.md`, data flow: `ingest fetch` goes to "cache/ and snapshot.jsonl (git-ignored)", not to the plan directory.

Adding unknown keys as tickets would commit the whole tracker history, which the sources above rule out. So the brief's Step 3 behaviours are read this way: issues whose keys are in the plan are *matched* to their tickets (reported by `ingest fetch`, compared by `check --drift`); unknown keys are *counted* as "not in the plan" and stay observations; assignees surface as people candidates.

## Planned, not built: the fetch writing `jira_status`

`docs/FORMAT.md` section 2, "Volatile fields" (line 59): `jira_status`, `jira_updated` and `audited_at` "are written only by explicit commands (`record fingerprints` writes `audited_at` and `jira_updated`; a later release adds the tracker fetch)". So the design expects a later fetch to write `jira_status` on the tickets the plan already holds. That is the first behaviour of the brief's Step 3 ("issues with keys present in the plan update the matching tickets").

This is PLANNED, NOT BUILT, and this release deliberately does not build it. It needs an owner decision, for two reasons:

- `jira_status` feeds the frozen and closed logic (`lib/frozen.ts`): a ticket whose status is `Done` or in `closed_statuses` is closed, and one in `frozen_statuses` is frozen. A fetch that writes it would change what `check`, the solver and `maintain schedule` allow, with no review step.
- A fetch would then write committed plan data. Today `ingest fetch` writes only the git-ignored cache, and it also runs from `maintain refresh` and the session hooks, which must never write a tracked file.

Until then, `ingest fetch` stays read-only toward the plan. Its message says the plan did not change, and it points to `check --drift`, which shows where the tracker status and the plan disagree (`DRIFT_DONE`).

## The step that connects fetched issues to tickets

`plangraph check --drift` (`src/commands/sync.ts`, `lib/graph/drift.ts`) joins the `obs` index table (built from `cache/*.jsonl` by `maintain build`) to the plan's tickets. It matches an observation to a ticket in two ways: the ticket key equals the issue key, or a `ticket` xref names the issue. The xref match compared the system exactly. A plan's `**Ticket:** ABC-1` line (`lib/integrations/superpowers.ts`) and `record link plan --track` write the xref with the bare system `jira`. A fetched observation's system is `jira:<alias>`. So the two never matched. Every plan task that tracks a Jira issue was invisible to `check --drift`: no `DRIFT_ASSIGNEE`, `DRIFT_DONE`, `DRIFT_SPRINT` and no `XREF_ORPHAN`. The superpowers ingest already treats `jira` and `jira:*` as one system (`jiraX`). The fix applies the same rule in `drift()`: a bare `jira` xref matches observations from any `jira:<alias>`, and it is an orphan when a Jira cache exists but holds no observation with its key.

Known limit: a bare `jira` xref matches every `jira:<alias>` cache. In a repository with two Jira sites that share an issue key, drift compares the ticket with whichever site's observation disagrees, and `XREF_ORPHAN` can be wrong when only the other site was fetched. This follows the existing rule (`jiraX` in `lib/integrations/superpowers.ts` treats `jira` and `jira:*` as one system), since a plan's `**Ticket:**` line names no site.

## Reproduction (test/sync-fetch-graph.test.ts)

Fixture: a git repository with one superpowers plan of 2 tasks. Task 1 has `**Ticket:** ABC-1`, `**Assignee:** ana` and `**Sprint:** 1`. Task 2 has no links. A Jira tracker of 3 issues is served by an injected runner (`ctx.fetchDeps`, the seam `src/commands/sync-fetch.ts` reads instead of `defaultFetchDeps`). No network is used. The issues are ABC-1 (assignee "Person One", In Progress), ABC-2 and ABC-3 (no assignee).

| point | ticket nodes | person files | `plangraph status` line |
|---|---|---|---|
| after `ingest plan` and `maintain build` | 3 | 0 | `3 tickets, 0 repos, 1 person` |
| after `ingest fetch` | 3 | 0 | `3 tickets, 0 repos, 1 person` |
| after a second `maintain build` | 3 | 0 | `3 tickets, 0 repos, 1 person` |

`cache/jira.jsonl` holds 3 observations (ABC-1, ABC-2, ABC-3). The 3 tickets are the epic and the 2 tasks. The 1 person is ana, the owner from the Assignee line. Before the fix, `ingest fetch` printed only `jira:cloud-1234: 3 item(s) (ok)`, `check --drift` found nothing, and `status --identities --propose` printed `0 proposed, 0 ambiguous` and hid "Person One".

## Behaviour after the fix

- `ingest fetch` keeps its line `jira:cloud-1234: 3 item(s) (ok)` and adds one line: `jira:acme: 3 fetched, 1 match a plan ticket, 2 not in the plan; the plan did not change (fetched issues are observations); next: plangraph maintain build, then plangraph check --drift`. A match is a plan ticket or ref node keyed by the issue key (the known keys that `ingest links` reads), or a ticket xref of system `jira` or `jira:<alias>` naming it. The `--json` data gains `jira: {fetched, matched, unmatched}`. This is an added key: the existing keys are unchanged.
- `setup takeover` prints its fetch step as `fetch: ok (jira 3 fetched, 1 match a plan ticket, 2 not in the plan; the plan did not change; drift: plangraph check --drift)`. Takeover runs `maintain build` itself, so it names only `check --drift`.
- `check --drift` after the build reports `UNMAPPED_ASSIGNEE` for `sp:2026-12-01-two/1` (ABC-1, "Person One" against ana).
- `status --identities --propose` prints `0 proposed, 0 ambiguous, 1 unmatched`, lists `jira:acme:Person One no match` inside the fence, and ends with `add the person, or map it: plangraph record link person REF PERSON`. The `, N unmatched` part appears only when N is above 0, so the golden `identity-propose.txt` is unchanged. One existing test pinned the old rule ("ignores unmatched ones") and was updated on purpose (`test/coverage-margin-commands.test.ts`).

## Not done

- No ticket is created from a fetched issue, and no person file is created from an assignee. Both would change the design above and need the owner's decision.
- No ticket's `jira_status` is written by the fetch: planned (FORMAT.md line 59), not built, see above.
- A delta fetch counts only the issues of that run, not the whole cache.
- The real project was not run. The counts above come from the fixture only.
