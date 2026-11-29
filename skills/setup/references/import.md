# Import: a Jira backlog, saved plans or one named source

Planning only: no Jira writes. In this order, skipping a step that has no input and saying so:

1. `plangraph setup doctor`. If there is no plan directory, follow `init.md` first.
2. Jira, owned by the Atlassian connector, and only when it is present and the tenant is verified (see the Jira rule in `SKILL.md`). For a few tickets, fetch them with the connector (a tool matching `mcp__*Atlassian*__getJiraIssue`), save the result to a file and run `plangraph ingest jira import FILE --out snapshot.jsonl` (no tokens, no network). For bulk, run `plangraph ingest jira pull --out snapshot.jsonl` (read-only, credentials from the owner's own environment, see docs/JIRA.md, never written to a file or passed as an argument), then `plangraph ingest jira import`. With neither a connector nor a token, the owner exports Jira to a file and you import that file.
3. `plangraph ingest plan PLAN` for each superpowers plan saved in `docs/superpowers/plans/`. Ingest only plans that are saved, never one being written. No plans: skip and say so.
4. One named source: a saved tool output goes in with `plangraph ingest saved --sys jira|sp|generic|github FILE` (observations only, never plan files); a tracker target is read with `plangraph ingest fetch` only after `plangraph setup trust SYS:TARGET` was approved by the owner; repositories with `plangraph ingest repos`; git history with `plangraph ingest git`, requirements with `plangraph ingest requirements DOC`.
5. OpenWolf rules, when `.wolf` exists: `plangraph status --rules --wolf` reads them through. No `.wolf`: skip and say so.
6. Report the gaps in full sentences: tickets with no owner or sprint, links that are not verified, failed checks, and every step skipped with its reason.

Then the upkeep routine in `SKILL.md`.
