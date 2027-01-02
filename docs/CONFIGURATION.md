# `config.json` reference

`config.json` sits in the graph directory and is committed. It is treated as untrusted: it can never make plangraph run a command, and it cannot aim a credential at a host you did not trust ([README](../README.md#configuration)). A value that cannot be read is named (`CONFIG` or `BAD_CONFIG <key>`) or replaced by the default; the `sources` and `identity` keys are strict and stop `ingest source` (exit 2).

This page lists every top-level key. The planning keys (`first_sprint`, `end_sprint`, `caps`, `min_per_sprint`, `minimize_load_of`, `default_ref`, `rules_version`, `closed_statuses`, `frozen_statuses`, `frozen_before_sprint`, `ignore_link_kinds`, `time_limit_seconds`, `workers`, `stage_order`, `ref_heading`, `jira`, `requirements`, `spec`, `owner_of_decisions`, `open_items`, `regime_changes`, `docs.areas`, `docs.include`, `schedules.keep_versions`) are described in the [README table](../README.md#configuration). The rest:

## Sources and people

| Key | Where it is described |
|---|---|
| `sources` | what `ingest source` reads: [sources/CONFIG.md](sources/CONFIG.md) |
| `identity` | how people are named and merged: [sources/CONFIG.md](sources/CONFIG.md#identity) and [INSIGHT.md](INSIGHT.md) |

## Scheduling and status

| Key | Type | Default | Meaning | Example |
|---|---|---|---|---|
| `handoff_delay` | whole number 0 to 3 | `1` | sprints a task must start after a task of another owner that it needs ([SOLVER.md](SOLVER.md)) | `0` |
| `sprint_length_days` | whole number 1 to 60 | `14` | length used for sprints that have no dates (due dates, forecast dates) | `7` |
| `current_sprint` | whole number from 1 | none | the sprint now, used only when no sprint row is active, dated around today or closed | `4` |
| `started_statuses` | list of status names | `["In Progress"]` | statuses that count as started | `["In Progress", "In Review"]` |
| `done_consumer_links` | `"ignore"` | not set | a link from a Done task to an open producer no longer binds the schedule | `"ignore"` |
| `conformance` | object | not set | the team's own rules for `check --conformance`: `load`, `handoff`, `epics` (`require_tracker`), `parent`, `one_to_one`, `max_points` (number, or `true` for 8), `titles` (`verbs`, `forbid_words`, `forbid`, `except`, `max_length` 100), `files` (`exempt`), `requirements`, `done_over_open` (`accepted`), and `block_apply`. `max_points` and `titles` also run in every `check`. An unknown rule name is an error | `{"max_points": 8, "titles": {"verbs": ["add", "fix"]}}` |

## Tracker and fetched data

| Key | Type | Default | Meaning | Example |
|---|---|---|---|---|
| `tracker` | object | Jira | `kind` (`jira`), and for writes `project`, `push` (`sprint`, `assignee`, `points`, `parent`, `title`; default all but `title`), `issue_type` (`Task`), `epic_type` (`Epic`), `epic_prefix`, `close_to` (`Done`), `reopen_to` (`To Do`), `fields` (`sprint`, `points` custom field ids), `create_fields`, `authorize` ([INTEGRATIONS.md](INTEGRATIONS.md)) | `{"project": "ACME"}` |
| `fetch` | object | not set | what `ingest fetch` reads: `github` (list of `owner/name`), `confluence` (`space`, `labels`), `jira` (`changelog`, `sprint_field`, `story_points_field`) ([JIRA.md](JIRA.md), [TEAM-SETUP.md](TEAM-SETUP.md)) | `{"github": ["acme/api"]}` |
| `links` | object | `{}` | matching tracker issues to plan tasks: `strip` (regular expression removed from titles), `min_score` (above 0, at most 1; default 0.8), `ignore` (tracker keys that need no task) | `{"ignore": ["ACME-1"]}` |
| `graph.stale_days` | whole number from 0 | `14` | age after which `check --drift` calls a tracker observation stale | `7` |
| `commit_key` | object | warn | `check commit-msg`: `pattern` (default `[A-Z][A-Z0-9]+-[0-9]+`, or built from `project_keys`), `mode` (`warn` or `block`), `exempt` (more subject patterns), `min_share` (0 to 1, for `check --commits`) | `{"mode": "block"}` |
| `project_keys` | list of keys such as `ACME` (at most 50) | taken from the tickets | the ticket prefixes that count in commit messages | `["ACME"]` |
| `history.window_days` | whole number above 0 | `365` | how far back `ingest history` reads commits | `180` |

## Documents and modules

| Key | Type | Default | Meaning | Example |
|---|---|---|---|---|
| `documents` | list of `{path, kind}` (globs) | not set | the role of documents for `ingest`: `requirements`, `decisions`, `openitems`, `errata`, `rules`, `source`, `generated` | `[{"path": "docs/adr/**", "kind": "decisions"}]` |
| `decisions` | object | built in | `id_pattern`, `entry_pattern`, `answer_marker` of a decisions document | `{"id_pattern": "D\\d+"}` |
| `errata` | object | built in | `id_pattern` (default `E\d+`) and `columns` (`where`, `wrong`, `correct`: words found in the header cells) | `{"id_pattern": "ERR-\\d+"}` |
| `registers` | object | built in | `id_pattern` of an open-item register | `{"id_pattern": "OI-\\d+"}` |
| `modules.components` | object | `{}` | maps a tracker component name to a module id for `ingest modules` | `{"Billing": "mod:billing"}` |
| `docs.out` | relative folder in the repository | `docs/plangraph` | where `docs build` writes | `"docs/plan"` |
| `docs.commit`, `docs.commit_out` | boolean, folder | `false`, `docs/generated` | keep committed copies of the documents | `true` |
| `docs.release_from`, `docs.release_to` | sprint numbers | every scheduled sprint | the range of `release-notes` | `3` |
| `workspace.exclude` | list of folders | none | folders of a workspace that are not repositories to read (`setup takeover --exclude` writes it) | `["vendor"]` |
| `workspace.autocommit` | boolean | `true` | the single local commit a writing command makes in a workspace graph; `false` switches it off | `false` |
