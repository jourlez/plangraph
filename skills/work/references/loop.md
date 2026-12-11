# The loop: many tickets until the plan is done

## Start from a document

1. `plangraph setup doctor --integrations`, `plangraph setup doctor`. No graph directory: use the `setup` skill first.
2. Show the owner what the document will become and ask once for approval of the requirements. With that one-time yes, run `plangraph ingest requirements DOC` (it writes requirement nodes and prompts). The yes covers this document only.
3. Write the plan with `superpowers:writing-plans` (recommend it; the owner starts it unless they said to proceed). When the document already settles scope, skip the brainstorming questions and say so. Name `Requirement`, `Repo` and `Assignee` in each task so plangraph can link them. Then `plangraph ingest plan PLAN` (prompts) and `plangraph check`. Placement of the tickets in sprints is the `plan` skill's job.
4. If a plan already exists, skip to the loop.

## Repeat until `plangraph flow next` lists nothing

1. `plangraph flow next --limit 5` (add `--for PERSON` to respect an assignee). Pick tasks with no shared files; dispatch independent ones in parallel.
2. `plangraph flow brief KEY` for each task, passed to a fresh subagent as its whole task.
3. `plangraph flow claim KEY --by ACTOR`, then `plangraph flow progress KEY --to in_progress --by ACTOR`, with the same ACTOR for every command on a task. You run these, not the subagent.
4. Each subagent implements, tests, opens a pull request and reports the evidence.
5. `plangraph flow progress KEY --to in_review --evidence pr:REF --by ACTOR`. When the pull request is merged by the human, `plangraph flow done KEY --evidence pr:REF --evidence test:RESULT --by ACTOR`.
6. `plangraph flow actions` lists tracker operations still missing; execute them as the shared rules in `SKILL.md` allow, then `plangraph flow link TASK SYS XID` records the new ticket id. `flow link` edits plan text, unlike the other three writers, so the index is stale afterwards and every reading command, `flow next` included, refuses (exit 4) until `plangraph maintain build` runs: run it right after the link.
7. `plangraph flow status` shows requirement traceability; report orphans in full sentences.

Stop conditions are in `SKILL.md`. When the loop ends, run the upkeep routine there.
