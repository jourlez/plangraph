# Upgrading plangraph

Run `plangraph check` after installing a new version. If it says `run plangraph maintain fmt`, run that, then `plangraph maintain build`, then `plangraph check`. Commit the changed files under `.plangraph/`. Nothing else changes.

## Support policy

Data written by any released 2.x version must open with the next release. Either it opens as it is, or `check` prints one line naming the command that migrates it. `npm run upgrade:check` enforces this in CI: it builds a project with the releases v2.9.2, v2.10.4, v2.12.0 and the newest tag, and opens each with the code under test. A change that fails it does not merge.

When old data cannot be read at all, the release raises `format_version` and `min_reader` in `.plangraph/format.json` (docs/FORMAT.md section 6), and an older tool then refuses the directory with a message that says to upgrade the tool.

## Per version

| From | What changes | What to run |
|---|---|---|
| 2.10.x or earlier, to 2.12.1 or later | Audit stamps (`audited_at`, `fp_*`, `jira_updated`, `jira_status`, `rules`, `plans[].fp`) move out of the ticket and epic nodes into `runs/fingerprints/`. 2.12.0 rejected the old layout without a migration; 2.12.1 adds one. | `plangraph maintain fmt`, which also raises the data format to 3: a tool that knows format 2 only then refuses the directory, so a teammate on an older release has to update before reading it |
| 2.15.x, to 2.16.1 (Windows support; 2.16.0 was never published) | No data format change. On Windows the first `maintain build` is a full build (earlier Windows builds could not read the previous index, see CHANGELOG). Install Git for Windows. | `plangraph setup doctor` |

## Before a release

Run `node scripts/acceptance.ts PROJECT_DIR` on a real project that is kept outside this repository. It copies the project's `.plangraph/`, runs `maintain fmt`, `maintain build`, `check`, `status`, `forecast` and the session card on the copy, and fails when a command that must succeed fails or one is slower than its budget (20 s by default). The project itself is not written.
