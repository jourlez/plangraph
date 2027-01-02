# Check codes

Every code plangraph prints about a plan, a graph directory or a tracker, where it comes from, and what to do. A test (`test/docs-coverage.test.ts`) fails when a code exists in the source and is missing here.

`plangraph check` exits 1 when a line below is marked **fails**. Lines marked **warns** or **says** do not change the exit code. `-v` lists more lines of one code (200 instead of 20).

## Files of the graph (`plangraph check`)

Printed as `error: CODE path:line: fix` or `warning: CODE path:line: fix`. The node and batch files are described in [FORMAT.md](FORMAT.md) section 4, the history files in [HISTORY.md](HISTORY.md) section 15.

| Code | | Meaning | Do this |
|---|---|---|---|
| `ID_MISMATCH` | fails | the file name's hash differs from the id inside, or the file is in the wrong directory | move or rename the file, or run `plangraph maintain resolve` after a merge |
| `DUPLICATE_ID` | fails | two files, or two rows of a history kind, hold one id | keep one |
| `CASE_COLLISION` | fails | two file names differ only in case | rename or delete one |
| `NOT_CANONICAL` | warns | the bytes differ from the canonical form | `plangraph maintain fmt` |
| `UNSORTED_BATCH` | warns | lines out of order in an event or run file | `plangraph maintain fmt` |
| `UNSORTED_SHARD` | fails | rows of a history shard are not in id order | re-run the source that wrote it |
| `DANGLING_LINK` | fails | a link names a node that does not exist | add the node or remove the link |
| `BAD_SCHEMA` | fails | a reserved field or a history row has the wrong shape | edit the file, or re-run the source that wrote it |
| `CONFLICT_MARKERS` | fails | merge conflict markers in a file | `plangraph maintain resolve` |
| `BAD_LINE` | fails | a line that cannot be read | fix or remove the line |
| `SYMLINK` | fails | a file is a symlink; it is never read | replace it with a file |
| `OVERSIZE` | fails | a node file over 256 KiB or a history shard over 8 MiB | split or remove the data |
| `MISSING_CURRENT` | fails | `schedules/CURRENT` is absent or names a version that is not there | restore it from git |
| `WRONG_KIND` | fails | a file or row under the wrong history kind | remove the stray file |
| `WRONG_SHARD` | fails | a history row in the wrong shard file | re-run the source that wrote it |
| `BAD_HASH` | fails | the content hash of a history row does not match it (edited by hand) | re-run the source that wrote it |
| `SECRET_IN_HISTORY` | fails | a history row holds a password or key | `plangraph maintain scrub`, then `--write`, and rotate the value ([HISTORY.md](HISTORY.md), Secrets) |

## Records of the plan (any command that loads the graph)

The message starts with the code and the command stops.

| Code | Meaning | Do this |
|---|---|---|
| `LINK_UNKNOWN_REL` | `rel` is not a relation of `links.jsonl` | use a relation of [FORMAT.md](FORMAT.md) or `x-<system>/<rel>` |
| `LINK_DERIVED_REL` | a relation that plangraph derives was written by hand | remove the row |
| `DUPLICATE_NODE` | two rows with one key, as an old merge can leave | keep one row, then `plangraph maintain build` |
| `XREF_BAD_ID` | an external reference has a malformed `sys` or `xid` | use `<name>`, `<name>:<alias>` or `<name>:<owner>/<repo>` |

## Graph rules (`check` and `maintain build`)

| Code | | Meaning | Do this |
|---|---|---|---|
| `LINK_MISSING_NODE` | fails | a link names a node the plan does not have | add the node or remove the link |
| `XREF_MISSING_NODE` | fails | an external reference belongs to no node | remove it or add the node |
| `XREF_DUPLICATE` | fails | one tracker id is claimed by several nodes | keep one claim |
| `UNDATED_SPRINT` | warns | some sprints have dates and some do not | `plangraph record sprint N --start DATE --end DATE` |
| `DOUBLE_PLACED_WORK` | says | a plan task and the ticket that tracks it are both scheduled | schedule one of them |
| `OPEN_IN_CLOSED_SPRINT` | warns | open tickets are placed in a closed sprint | `plangraph record repair KEY --sprint N` |
| `OWNER_UNKNOWN` | says | a scheduled owner has no person node | `plangraph record link person REF OWNER --name NAME` |
| `NEEDS_DROPPED` | fails or warns | a dependency an earlier state had is gone | restore it, or remove it on purpose with `record link needs --remove` |
| `EXTENDS_SUGGESTED` | says | two tasks list the same file and neither says it builds on the other | add `**Extends:**` to the plan task if one does |

## Plan rules (`check`)

| Code | | Meaning | Do this |
|---|---|---|---|
| `STRICT_RULE` | fails, listed with `-v` | a task is not far enough after the task it needs (another owner: `handoff_delay` sprints later) | move a ticket (`plangraph try`, `record repair`) |
| `OVER_CAP` | fails, listed with `-v` | a person has more points in a sprint than the cap | move work or change `caps` |
| `CAP_BELOW_DELIVERED` | says, listed with `-v` | started or finished work alone is over the cap, so the cap is too low | raise the cap |
| `DUE_MISSED` | fails | a task is planned after the sprint that holds its due date | move it or change the date |
| `DUE_UNDATED` | warns | a task has a due date and no sprint has dates | `record sprint N --start DATE --end DATE` |
| `DONE_OVER_OPEN` | says | a Done task needs a task that is still open | `record reopen KEY --reason TEXT` if the code is not there, else finish the other |
| `PLAN_SLOT_MISMATCH` | fails | a plan document states another owner or sprint than the schedule holds | correct the document or the schedule |
| `TICKET_RULE` | fails | a ticket breaks `conformance.max_points` or `conformance.titles` | fix the ticket or the rule |
| `CONFIG` | fails or warns | a setting of `config.json` cannot be read (`handoff_delay` only warns) | correct the setting ([CONFIGURATION.md](CONFIGURATION.md)) |
| `PERSON_SHARE` | warns | one person holds more than `identity.max_share` of the commits or names | check the merges of that person ([INSIGHT.md](INSIGHT.md)) |
| `CENSUS_STALE` | says | files were added or removed since the last census | `plangraph ingest census` |
| `CENSUS_UNACCOUNTED` | says | files have no role or cannot be read | `plangraph census` lists them |
| `CENSUS_UNREADABLE` | fails | the census cache is damaged | `plangraph ingest census` |

## Plan hygiene (`check --hygiene`)

Read-only lists of gaps; not part of `--all`.

| Code | Meaning | Do this |
|---|---|---|
| `UNSIZED` | a task has no size and no tracker points | `plangraph record size` |
| `CLOSED_SPRINT_OPEN` | an open task is placed in a closed sprint | `plangraph record repair KEY --sprint N` |
| `CAPACITY_MISSING` | an owner has planned work and no cap, not even a default one | set `caps.<name>` or `caps.default` |

## Independent verifier (`check --independent`)

The verifier takes the plan (or a schedule file) and tests it again on its own.

| Code | Meaning |
|---|---|
| `CONFIG` | `first_sprint` or the span of the plan cannot be used |
| `UNKNOWN_TICKET` | a ticket is placed that the plan does not have |
| `UNPLACED` | a ticket has no valid owner and sprint |
| `BEFORE_FIRST` | open work before `first_sprint` |
| `SPRINT_CLOSED` | work placed in a closed sprint |
| `BLOCKED` | a ticket is planned and not ready (a warning, a failure with `--strict`) |
| `HANDOFF` | the handoff rule is broken |
| `CAPACITY` | a person is over the cap in a sprint |
| `FROZEN_MOVED` | a frozen ticket moved or lost its place |
| `MINLOAD` | less than `min_per_sprint` |
| `CYCLE` | the dependencies form a loop |

## Tracker drift (`check --drift`)

Compares the plan with the tracker issues read into the cache. Read-only.

| Code | Meaning |
|---|---|
| `DRIFT_ASSIGNEE` | the tracker has another assignee |
| `UNMAPPED_ASSIGNEE` | the tracker assignee is not a known person (`record link person`) |
| `DRIFT_SPRINT` | the tracker has another sprint |
| `DRIFT_DONE` | Done in the tracker, open in the plan |
| `DRIFT_OPEN` | Done in the plan, open in the tracker |
| `DRIFT_LINK` | the tracker has a blocking link the plan lacks |
| `DRIFT_PARENT` | another parent |
| `DRIFT_TITLE` | another title (only when `tracker.push` names `title`) |
| `XREF_STALE` | the tracker item was last read more than `graph.stale_days` ago |
| `XREF_ORPHAN` | the plan points at a tracker item that was not found |

## Code drift (`check --drift --code`)

| Code | Meaning |
|---|---|
| `DONE_NO_CODE` | Done in the tracker and no merged pull request or commit carries its key |
| `MERGED_OPEN` | merged code carries its key and the ticket is still open |
| `PR_NO_KEY` | a merged pull request names no ticket |

## Specification links (`check --spec`)

| Code | Meaning |
|---|---|
| `DANGLING_LINK` | a requirement link names a node that is gone |
| `SUSPECT_LINK` | the requirement text changed after the link was accepted: read it, then `spec accept ID --suspect-ok` |
| `DECISION_ORPHAN` | a decision points at nothing that exists |
| `DECLARED_EMPTY` | a declared module has no requirement |

## Reasons a ticket is not ready

`ticket`, `flow` and `status --ready` give reasons with their own codes.

| Code | Meaning |
|---|---|
| `OPEN_ITEM` | an open item or finding holds the ticket |
| `TRACKER_DONE` | the tracker says Done and the plan says open: do not start it |

## Graph data of the other commands

`plangraph maintain scrub`, `ingest source` and the history tier report secrets and rejected rows in their own words, not with a code; see [HISTORY.md](HISTORY.md) and [sources/INGEST.md](sources/INGEST.md).
