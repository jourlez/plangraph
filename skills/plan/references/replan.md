# Replan: re-verify only the tickets whose inputs changed

Cost matters: an audit is about 130,000 tokens per bundle of five tickets. Show the cost preview and get a yes before spending anything.

1. Refresh the Jira snapshot only when Jira is in use and the tenant is verified: `plangraph ingest jira pull --out snapshot.jsonl` (delta, read-only), or fetch a few tickets with the connector and `plangraph ingest jira import FILE --out snapshot.jsonl`. Then `plangraph check --stale --jira snapshot.jsonl --list` (the ref comes from `default_ref` in config unless you pass `--ref`): how many verdicts are still valid and why the others are not. Without Jira, `plangraph check --stale --list` uses plan and code inputs only and says so. Tickets now Done leave the plan.
2. `plangraph ingest jira text KEY... --out texts/` for the stale tickets (description and comments as text), when Jira is in use.
3. `plangraph maintain units --stale --jira snapshot.jsonl --text texts/ --out units/`: bundles of 5 tickets, with a cost preview (units times about 130,000 tokens). Show the owner the preview and get a yes before spending anything. `plangraph maintain units --bundle` prints one ticket per section instead.
4. Audit with agents using `briefs/auditor.md`, then `briefs/reverify.md` on every non-READY or caveated verdict, and `briefs/loop-reader.md` for any link that would create a loop. Parallel dispatch, review between units and verification before claiming done follow the superpowers skills (dispatching-parallel-agents, subagent-driven-development, verification-before-completion); this plugin only supplies the briefs and units. For more than about 30 agents use `workflows/audit.workflow.js`; to redo failed units start a new run on only those units. context7 may be used only inside these agents.
5. Load the verdicts and links into the plangraph text files, run `plangraph record fingerprints` for the re-audited tickets, `plangraph maintain build`, `plangraph check`, re-solve with `plangraph-solve-run --out schedule.json`, check with `plangraph check --independent schedule.json`, then `plangraph maintain schedule schedule.json NAME` and `plangraph maintain export`.
6. Before applying a plan to a tracker, preview it read-only and show the counts; get a clear go for the apply step.

Then the upkeep routine in `SKILL.md`.
