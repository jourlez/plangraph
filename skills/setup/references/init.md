# Init: start plangraph in a project that has none

1. Run `plangraph setup init`. It creates `.plangraph/` (or the directory in `.plangraphrc`): `config.json`, `meta.jsonl`, the generic learnings, `format.json` (format 2) and a `.gitignore` for the cache, the SQLite index and the staging directory. It writes no git config and no `.gitattributes`: stock git merges the plan files.
2. Fill `config.json`: first and last sprint, capacity per person (`caps`, with a `default`), `min_per_sprint`, `minimize_load_of`, and for Jira `jira.cloud_id`, `jira.jql` and (rarely) `jira.base_url`. Optional history for forecasts: `history.jsonl` (one record per completed sprint: sprint, planned, done, added; `plangraph record history --write` derives it from the fetched tracker sprints and the `flow done` events).
3. Get the data in, one JSON object per line:
   - `tickets.jsonl`: `{"key","summary","epic","sp","jira_status","v2_owner","v2_sprint","verdict","verdict_source","first_verdict"}` (`v2_owner` is the baseline owner)
   - `edges.jsonl`: `{"consumer","producer","kind","note"}` (consumer needs producer)
   - `schedule.jsonl`: `{"version":"current","key","owner","sprint"}`
   With Jira, and only when verified: `plangraph ingest jira pull --out snapshot.jsonl` (delta by default; a scoped read-only token from the owner's own environment, 1Password or keychain, see docs/JIRA.md; never write a token to a file or pass it as an argument). Without Jira, tickets come from a saved plan: `plangraph ingest plan PLAN`.
4. `plangraph maintain build`, `plangraph setup doctor`, `plangraph check`, `plangraph maintain card --write`.
5. Commit the text files and the `.gitignore`; do not commit the SQLite index.

Then the upkeep routine in `SKILL.md`.
