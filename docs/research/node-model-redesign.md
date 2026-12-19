# Node model redesign: one owner per fact

Status: proposal for the owner's decision. Nothing in this document is implemented. Evidence comes from one real project graph (about 1,600 plan tasks, 2,260 tracker issues, 700 tender requirements), from reading the code, and from primary sources read in full (marked READ in the research notes). Where a claim rests on inference it says so.

## 1. Decision requested

Replace the stored copies of tracker-owned data in the graph with references and read-time joins, so that every fact has exactly one owner. Do it in four releasable phases. Build the tracker writer on the new relations, not on the old copies. Take no write action against a tracker before phase 2 has a preview mode and a one-ticket canary.

## 2. What we measured

| Finding | Number |
|---|---|
| Plan tasks with a tracker link | 1,254 of 1,597 |
| Plan tasks without one | 343 (264 older, 75 newly drafted) |
| Live tracker issues with no plan task | 423 |
| Of those 423, issues that are a "(part i of n)" split of a plan task | 301 |
| Older unlinked plan tasks that match a group of tracker issues by title | 246 of 264 (143 match more than one issue) |
| Tracker issues absorbed by that matching | 404 of 423 |
| Tracker issues with no plan task after matching | 19 (17 open, 68 points) |
| Plan points equal to the sum of the matched issues' points | 84 of 246 |
| Stored plan status that differs from the tracker's current status | 67 |
| Done in the tracker with no code found (code-checked sample) | 105 reopened of about 180 checked; about 5 percent of the unchecked rest, 95 percent interval roughly 1 to 17 percent |
| Tracker issues with any linked branch, commit or pull request in the tracker's development panel | 0 of 35 sampled |
| Commits that name a ticket key | 623 of 1,017 (61 percent) |
| Pull requests in the repository | 6 (1 merged) |

Reading: the "two inventories" problem is mostly a missing-link problem, not a missing-issue problem. The tracker split each plan task into parts and nobody recorded the relation. The tracker's Done status is not a reliable delivery signal on its own.

## 3. Principles (with their support)

1. One system of record per fact. A replica diverges from its source with information loss (Helland, READ). Derived views are rebuildable and secondary (Kleppmann, Fowler, READ).
2. Mature tools make one side authoritative per field and link by key, without merging (Backstage derives relations and status read-only; Azure DevOps stores code links as relations on the work item; Jira stores development data pushed by providers with a sequence id). READ.
3. Explicit keys are the only reliable ticket to code link. Inferred links are suggestions with evidence: published precision on truly unkeyed commits is low (0.173 in the one manual check, READ), so an inferred link never counts as delivery evidence.
4. A derived value may be cached if it is rebuilt on change and never authoritative. No source measured the cost of deriving on read, so this design requires a benchmark gate (section 7).
5. The tracker's own audit data is an event stream with limited retention. Reports that must be reproducible cite an immutable dated snapshot of the local cache.

The phrase "a copy that outranks its source is an antipattern" is not claimed as sourced. It is this project's reading of principle 1.

## 4. Target model

Ownership:

| Fact | Owner | Plangraph's role |
|---|---|---|
| Issue identity, status, assignee, sprint, dates, estimate | Tracker | Read through the history tier, never copy |
| Commits, branches, pull requests | Code host | Read; link by explicit key |
| Scope and design text | Plan and spec documents | Parse; a plan task is not a ticket |
| Dependencies, requirement links, proposed schedule | Plangraph | Own |
| Verification evidence (code checked, reopened) | Plangraph | Own, as dated evidence records |

Nodes:

- `plantask` (today stored as `ticket`): id stays `sp:<plan>/<task>` and never changes. Holds scope refs, files, dependencies, requirement links and plan reference. No status, owner or sprint.
- Relation `tracked_by`: one plan task to one or more tracker issues (the observed split into parts makes this one to many). Written as `xrefs` lines, which the format already allows.
- `ticket` becomes a read-time view: plan task joined with its tracker issues, their assignee, their commits, the schedule row and the newest evidence record. Existing commands read the view, so their output does not change.
- `person`, `sprint`, `epic`, `repo` shrink to planning attributes only: capacity per person, the sprint number to tracker sprint mapping with planned load, the epic as a group of plan tasks, the repo as a link. The tracker's own rows (history tier) hold the rest.
- `requirement`, `decision`, `openitem`, `finding` stay: they come from documents and from this tool.
- Schedule rows stay versioned and immutable. A schedule is the plan's proposal; the tracker's actual sprint is read separately, and the difference is the drift report.
- Evidence records replace the `reopened` field and the `--from-flow` override: who checked, what was searched, when, verdict (built, partial, not built). The view shows "tracker Done, evidence not built" as a disputed state and the solver treats it as open.
- A `local` provider for projects with no tracker and plan-first projects: plan tasks stay "proposed" and own their facts until a tracker issue is created, then the xref is written once and the tracker owns them.

## 5. What already exists and is reused

- `jira_status` is already off the plan node (in `runs/fingerprints/`), and `modelFromDb` already overlays the tracker status through xref, `newestObs` and the history work item. That path is the template for the join.
- `tracked_by` is already a derived relation. Several xrefs per node are permitted by the format.
- `record link plan --track-map` links plan tasks to tracker keys in bulk from a map file (dry run first).
- The history tier already stores work items, sprints, people, repos, commits and pull requests.

## 6. Cost and blast radius (from reading the code)

- The seven affected columns appear in 155 of 386 source files (upper bound by search); `jira_status` in 26; `FROM ticket` SQL in 15 files. 290 of 736 test files touch them, 109 mention `jira_status`.
- The Python solver reads the raw index (`ticket(key, sp, jira_status, owner, sprint, impl_status)`) and hard-codes table columns and two view definitions. Without a join at build time or in the solver input, closed and frozen tickets disappear from its model.
- Owner and sprint on ticket rows have no live writer; placement lives in the schedule table. Joining schedule data from the tracker would touch 11 SQL files and 31 files using the schedule model, so it is out of scope for this redesign: schedule stays the plan's proposal.
- The migrate engine is one file in, one file out. It has no cross-file move, no post-migration check and no downgrade path. Phase 3 needs a new migration capability or a conversion done at write time.
- An older reader refuses a newer-format graph (exit 2). History validation rejects unknown fields and kinds, so history is not additive for older readers.
- The stability policy says a `min_reader` change needs a major version. Two minors already broke it. Phase 3 follows the policy: it ships as a major.

## 7. Phases

Each phase can ship alone and each has an exit gate. Baseline measurements (taken before any change, same machine): `status` 1.9 s, `forecast` 20.7 s, `check` 3.0 s, `ticket KEY` 1.8 s, `status --spec` 1.5 s, `spec delivered --limit 5` 1.6 s on the real graph.

Phase 1, additive, no format bump (size: medium).
- Many-to-one linking: apply the 246 plan task to issue-group links after review (the 9 lowest-score pairs checked by hand); report the 19 tracker-only issues and the points that disagree.
- Evidence records and the `ticket` view; `reopened` and `--from-flow` become writers of evidence records, with the old fields still read for compatibility.
- Drift report uses the new relations. Exit gate: every existing command's output identical on the real graph (golden comparison), benchmark within 10 percent of baseline.

Phase 2, tracker writer (size: medium, depends on phase 1 relations).
- Works as a query: plan tasks without `tracked_by`. Expected volume on the real project: about 93 issues (18 older plus 75 drafted), not 339.
- Preview mode prints every field it would send and writes nothing. Fields and ids come from the field catalog in the history tier: summary, description (ADF), issue type, parent epic (no Epic Link field exists), story points custom field, sprint custom field, labels. The assignee needs the tracker's account id, which the history rows do not hold (all person rows have empty identifiers), so the writer looks it up through a read-only user search and refuses to guess.
- One-ticket canary the owner inspects, then batches of ten with a dated log; the xref is written only after the tracker confirms; reruns are idempotent; every created issue carries a label so a bulk close can undo it. Never deletes.
- Credentials only from an environment variable, never printed or stored. Exit gate: preview output reviewed by the owner, canary verified, rerun creates nothing.

Phase 3, format 6, a major release (size: large).
- Remove stored copies; derive status at build time into the index (so the solver input and its digest stay valid) from the history tier through the xref join; drop `owner`/`sprint` from ticket rows; rename the plan task role; add a cross-file migration step with a verification pass and a documented restore.
- Exit gate: migrate a copy of the real graph, rebuild, solve, and obtain the same schedule and the same status counts; rollback rehearsed; benchmark parity; full CI on every OS; mutation guard and goldens regenerated and reviewed.

Phase 4 (size: small). Local provider and snapshot citation in reports.

## 8. Risks and unknowns

- The tracker's development panel read API is unsupported and the panel is empty in the sampled project; code links come from explicit keys in commits (61 percent coverage), which the optional commit-message check raises. Inferred links stay suggestions.
- Estimates disagree in 162 of 246 matches. Decision needed on whose estimate wins after linking (recommended: the tracker's, with the disagreement listed).
- False Done is not fully measured: about 5 percent of the unchecked remainder may still be wrong.
- Phase 3 is the only phase that can strand an older reader. It is last on purpose.
- Unknown and left unknown on purpose: the tracker's stored-versus-live retention, and how a comparable two-way sync resolves conflicts. Neither is an input here.

## 9. Decisions for the owner

1. Keep stable plan ids with a tracker reference (recommended) rather than adopting the tracker key as the id.
2. Accept the one-to-many plan task to issue relation.
3. After linking, the tracker's estimate wins and disagreements are reported.
4. Ship phase 3 as a major version.
5. Writer safety: canary first, batches of ten, a label for undo, and a token limited to one project.
6. Timing: release nothing until phases 1 and 2 pass their gates on the real graph.
