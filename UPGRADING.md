# Upgrading plangraph

3.0 reads and writes data format 4 only and migrates nothing (docs/FORMAT.md section 6). A graph written by an older format is refused with `TOO_OLD`, and `plangraph setup doctor` names the same remedy: rebuild it from its sources with `plangraph setup takeover`. The takeover wipes the plan content of the old graph (config.json is kept), writes format 4 and runs the whole pipeline again.

A graph written by a newer format than the tool supports is refused with `TOO_NEW`: upgrade the plangraph tool.

## Before a release

Run `node scripts/acceptance.ts PROJECT_DIR` on a real project that is kept outside this repository. It copies the project's `.plangraph/`, runs `maintain fmt`, `maintain build`, `check`, `status`, `forecast` and the session card on the copy, and fails when a command that must succeed fails or one is slower than its budget (20 s by default). The project itself is not written.
