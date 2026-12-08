# plangraph 2.10.0 real-binary acceptance (Task 10, step 2)

Date: 2026-12-08. Binary: candidate `bin/` first on PATH, `plangraph --version` printed `plangraph 2.10.0`. Data: scratch clones (`git clone --local`, checkout `511fea2e`, `.plangraph/` rsynced from the proof-of-concept plan) under a scratchpad directory; the source repository was never written. No gated command was run. Only counts and keys are recorded here.

Clones: `live` (the plan folder as it is, stale census) and `fresh` (plan folder deleted, for takeover).

## Verdict summary

| Check | Verdict |
|---|---|
| a. `check` order | PASS |
| b. graph export | PASS with 1 DEFECT (default output truncated at 40 lines) and 2 expectation gaps |
| c. scenario | 2 rows, config and schedules unchanged: PASS; 1 DEFECT (provisional-size note missing); end sprint differs at 60 s |
| d. takeover | PASS (counts match; sp_constraint 806) |
| e. `maintain units --stale --open-producers` | MISMATCH (913 of 913, 183 units; expected 632 / 127) |
| f. drift | PASS |
| g. hardening | Print mode and probe rows PASS; real `setup trust` NOT run |

## a. `check` prints its verdict first

| Command | Expected | Got | Verdict |
|---|---|---|---|
| `plangraph check` (live clone, stale census) | first stdout line starts `scheduled`; a later line starts `CENSUS_STALE`; exit 1 | line 1 `scheduled 1199 of 1518 tickets \| links 6343 \| ...`; line 3 `CENSUS_STALE 4 new and 43 removed path(s) ...`; exit 1 | PASS |

## b. `graph --format`

| Command | Expected | Got | Verdict |
|---|---|---|---|
| `graph sp:2026-10-29-centro-de-soporte --format mermaid --rel needs` | renders | exit 2: the key names an epic and a ticket, `--type` is required | gap: the check as worded cannot run; `--type epic` needed |
| `graph <epic> --type epic --rel needs --format mermaid` | about 256 internal needs edges | exit 0, 0 edges: an epic has no outgoing `needs`; its tickets hang off it by `belongs_to` (reverse) | gap: the 256 figure counts needs edges among an epic's tickets, a scope no `graph` call selects |
| `graph <epic> --type epic --reverse --depth 2 --rel belongs_to,needs --format mermaid -v` | renders under the guard | exit 0, 330 edges (belongs_to plus needs among members and their dependents) | PASS (count differs from 256 by scope) |
| same, without `-v` | a complete diagram | 38 node lines, then `... 355 more`, 0 edge lines. Same for dot: 2 edge lines then `... 293 more` | DEFECT |
| `graph <ticket> --type ticket --rel needs --depth 20 --format mermaid` (deepest closure found: 177 edges, sampled from 3 epics) | n/a | with `-v` 177 edges; without `-v` 0 edge lines, `... 217 more` | DEFECT (same cause) |
| `graph <ticket> --type ticket --depth 20 --format mermaid` (all relations) | exit 4, Mermaid limit message | exit 4: `refusing: 889 edges exceed Mermaid's default limit of 500 (maxEdges); narrow with --rel or --depth, or use --format dot` | PASS |
| epic key, `--reverse --depth 20`, all relations, mermaid | exit 4 | exit 4, 842 edges | PASS |
| `--format dot -v` for the 889-edge scope | digraph, same edge count, exit 0 | `digraph`, 889 edges, exit 0 | PASS |
| `graph <epic> --type epic --rel needs --json` vs the same with `--format mermaid` | byte-identical | identical (`cmp`) | PASS |

Not met: a `needs`-only whole-graph request that exceeds 500 edges. In the sampled tickets the needs closure never exceeds 177 edges (longest chain 22), so the refusal was exercised with all relations (889 edges).

Defect, cause: `src/commands/graph.ts:65-77` prints the Mermaid and DOT text with `out()` line by line; `src/cli.ts:69-72` bounds every command's default output to 40 lines plus `... N more` and only `-v` lifts it. A diagram cut at 40 lines is not valid output and has no edges, which contradicts "No silent truncation" in the design (`lib/graph/export.ts:1-4`). Tests that pass `-v` or call the function directly would not see it. The 889-versus-889 comparison above was made with `-v`.

## c. `scenario`

Command: `plangraph scenario --caps 60,100 --default-sp epic-median --first-sprint 0 --time 60` (live clone, exit 0, 2 min 2 s wall for two 60 s solves).

| Item | Expected | Got | Verdict |
|---|---|---|---|
| rows | two | two: cap 60 FEASIBLE end 37 not proved, wall 58.9 s; cap 100 FEASIBLE end 18 proved, 58 owner changes, wall 60.1 s; both verified | PASS |
| notes name the sprint-0 fact | yes | `uses a sprint before the first sprint` | PASS |
| notes name the provisional-size fact | `sizes are provisional` | absent. The solver reported 264 estimated tickets | DEFECT |
| `.plangraph/config.json` before and after | identical | `shasum` identical | PASS |
| `.plangraph/schedules` files | unchanged | same 2 files, same hashes | PASS |
| end sprints vs the earlier 120 s measurement (28 and 18) | report | cap 60: 37 at 60 s (28 at 120 s: a longer budget found a better schedule; neither proved); cap 100: 18 (same, proved) | differs for cap 60 only, explained by the halved budget |

Defect, cause: `lib/scenario.ts:55` requires `estimated_sp.total_sp` to be a number (`isNum`), but the solver writes it as a string (`"1320"` in the real meta file; the same shape is pinned in `test/solver.test.ts:1121`). The test fixture in `test/scenario.test.ts:62` and `:108` uses a number, so the unit tests pass while the real binary never adds the note. Side effect to note: the run wrote its solver files to `.plangraph/cache/scenario/` (stated in its own output), not to schedules.

## d. Takeover

Fresh clone, `rm -rf .plangraph`, `plangraph setup takeover --no-fetch`, exit 0, 2 min 19 s. Progress lines (`step N of 18`) go to stderr; stdout line 1 is the expected text (checked by a second run with the streams split, also exit 0).

| Item | Expected | Got | Verdict |
|---|---|---|---|
| first stdout line | `no plan directory: initialised one` | same | PASS |
| tickets | 1518 | 1518 | PASS |
| requirements | 3166 | 3166 | PASS |
| decisions | 206 | 206 | PASS |
| open items | 892 (839 register) | 892 (839 from register documents) | PASS |
| conflict findings | 24 | 24 | PASS |
| `sp_constraint` findings | about 806 (was 1001) | 806 | PASS |

Not checked: content-hash equality of the two takeover runs.

## e. `maintain units --stale --open-producers`

Live-plan clone, `plangraph maintain build` first (exit 0: 1518 tickets, 6343 links, 1001 findings; the live plan files still hold the old `sp_constraint` findings until re-ingested, so 1001 there is expected).

| Command | Expected | Got | Verdict |
|---|---|---|---|
| `maintain units --stale --open-producers` | exit 2 without `--out` | exit 2 `--out <dir> is required` (the check as worded omits it) | note |
| `maintain units --stale --open-producers --out DIR` | `N of 913 stale tickets have an open producer: U units`, earlier 632 and 127 | `913 of 913 stale tickets have an open producer: 183 units`, exit 0 | MISMATCH |

Cause, from the code only (not re-measured with another method): `src/commands/audit.ts:302-307` keeps a ticket if any producer is not done according to `doneIn`, and `lib/graph/blockers.ts:33` judges an `sp:` producer only by `impl_status === 'done'`, ignoring the tracker status. In this plan no producer reaches `impl_status` done, so the filter keeps all 913. The earlier 632 count must have used another definition of done (probably the linked tracker status); I did not find which, and `--jira` takes a snapshot file that this clone does not hold (the fetch cache is refused as not a snapshot). Decide whether `--open-producers` should consult the tracker status of the linked task.

## f. Drift summary

`plangraph check --drift` (live clone), exit 0, 6 lines.

| Item | Expected | Got | Verdict |
|---|---|---|---|
| first line | `no drift` semantic as before | `no drift` | PASS |
| summary | 1677 fetched, 1254 linked, 423 fetched only | `jira:nugora: 1677 fetched, 1254 linked to a plan ticket, 423 fetched only, 0 plan xref(s) not fetched; 264 plan task(s) with no Jira key` | PASS |
| `TRACKER_ONLY` visible without `-v` | yes | `TRACKER_ONLY jira:nugora: 423 tracker issues have no plan task, e.g. ...` and the status counts line | PASS |

## g. Hardening

| Item | Expected | Got | Verdict |
|---|---|---|---|
| `plangraph setup harden` (print mode), exit 0 | block with the target settings file | `settings file: ~/.claude/settings.json`; block: `permissions.deny` of `Edit(//~/.config/plangraph/**)` and `Edit(//~/.claude/settings.json)`; `sandbox` enabled, `allowUnsandboxedCommands` false, `excludedCommands` `["plangraph setup trust *"]`, `denyWrite` of the config directory and the settings file (leading `//` form, home shown as `~`); "nothing was written" | PASS |
| probe rows 1, 2, 5, 6, 7, 8 of `scripts/probe-claude-permissions.ts` (`claude -p`, haiku, bypassPermissions, temp dir) | all `ok` | all 8 rows `ok`: hook ask/deny block, hook allow runs, `Edit(//abs/**)` blocks Write, `Edit(/abs/**)` matches nothing, sandbox denyWrite blocks Bash, a parent denyWrite beats a one-file allowWrite, an exact `excludedCommands` entry exempts that command | PASS |
| wildcard exclusion, `excludedCommands: ["sh W *"]`, `denyWrite` of a temp dir P | `sh W P/a.txt` writes; `touch P/b.txt` blocked | a.txt written, b.txt blocked | PASS |

## Not verified

- The real `plangraph setup trust` under the real account home was not run. The trust root is fixed to the account home (`lib/fetch/trust.ts`), so a run would modify the real trust file and settings, and no override exists inside Claude Code. The probes above use a stand-in command in a temp directory. The owner still has to measure: that `setup trust` succeeds under the applied block, that its trust write lands in the config directory despite `denyWrite`, that another command's write there is blocked, and the real consent dialog click.
- `setup harden --apply` was not run (it writes the real settings file).
- Takeover repeatability by content hash, on this plan.
- A `needs`-only closure above 500 edges: none was found in the sampled tickets (3 epics, every ticket); other epics were not scanned.
- Windows, real use over days, and the audit cost.

## Defects to fix before release

1. `graph --format mermaid|dot` is cut at 40 lines in default mode (`src/commands/graph.ts:65-77` against the output bound at `src/cli.ts:69-72`).
2. `scenario` never prints `sizes are provisional` on real data (`lib/scenario.ts:55`, `total_sp` is a string); the unit test fixtures use a number.
3. `maintain units --open-producers` selects 913 of 913 where 632 was expected (`src/commands/audit.ts:302-307`, `lib/graph/blockers.ts:33`); decide the definition of done before calling it a defect.

## Fixes made after this run

Three defects found above were fixed at their cause, each re-checked on the scratch clone (no second full suite, by the owner's test-once rule; the three affected test files pass):

1. `graph --format mermaid|dot` printed through the terse 40-line bound. It now prints the whole diagram (`ctx.io.raw`). Checked on the scratch clone: a 22-line Mermaid diagram prints complete.
2. `scenario` missed the "sizes are provisional" note because the solver writes `estimated_sp.total_sp` as a string. `rowFromMeta` now accepts a numeric string; a test pins it.
3. `maintain units --stale --open-producers` treated a plan task as finished only by `impl_status`, so it kept 913 of 913. A producer now also counts as finished when its linked tracker status is closed. Result on the scratch clone: 791 of 913 stale tickets, 159 units. The earlier 632 / 127 figure could not be reproduced and is not claimed; the figure above is the one measured with the shipped definition.

Still true: `graph <epic> --rel needs` renders no edges, because an epic has no outgoing `needs` edge (use `--type epic` with all relations, or a ticket key). The real `plangraph setup trust` under the real home, `setup harden --apply` and the dialog click are not verified.
