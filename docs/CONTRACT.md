# Engineering contract for plangraph modules

Goal: the best planning memory for AI coding agents. Hard rules, in priority order:

1. **Correctness is provable.** Every feature ships with tests that could fail: property tests against an independent oracle, golden outputs, mutation-sensitive assertions. Say what a test does NOT cover in a comment at the top of the test file.
2. **Tokens are a budget.** Every answer a command prints is read by a model. Default output is the smallest useful answer (target: one line for a yes/no, under 250 tokens for anything, under 60 for the common case). No prose, no decoration, stable ordering, stable field names. Bounded output: an explicit limit plus a `... N more` marker. Every answer that depends on data states its freshness when it could be stale. Estimate tokens as `ceil(chars / 4)`.
3. **No network or model calls** anywhere except `lib/jira.ts` (and the Jira fetchers built on it) and `lib/fetch/az.ts` (GET only, three fixed hosts, `docs/AZURE.md`); GitHub is read only through the user's own `gh`. Never write, log or echo secrets (Jira token, Azure access token). The Jira token comes only from the process environment or an OS keychain helper; the Azure access token only from the user's own `az account get-access-token`, in memory.
4. **Pure core.** Library modules are ES modules in `lib/*.ts` that take plain data (the model from `lib/model.ts`, see `buildModel`) and return plain data or strings. No SQLite, no `process.exit`, no `console.log` inside library functions (return strings or objects; the CLI prints). This keeps them testable and lets the CLI drop SQLite later.
5. **No runtime dependencies** (Node built-ins only; Python solver only uses OR-Tools). Dev-only, exact-pinned, never shipped: `typescript`, `@types/node`, `@biomejs/biome` (`npm run typecheck`, `npm run lint`). Node >= 26.0. Tests use `node:test` + `node:assert/strict`, files named `test/<module>.test.ts`, runnable with `npm test`. Fixtures come from `test/fixtures/gen.ts` (`genPlan`, `rng`). Never use real people, tickets or company data; names are invented.
6. **Determinism.** Same input gives byte-identical output. Sort with plain `<` comparison (not localeCompare). Seeded RNG only (`rng` from the fixtures file; copy the tiny function into lib if the module needs randomness).
7. **Merge-friendly data.** Text files are JSONL, one record per line, sorted by primary key, canonical key order, `\n` endings, trailing newline.

Exhaustive small-scope suite: `npm run assure` (minutes; `test/assure/`) checks `lib/verify`, `check` against `check --independent` agreement, `try` (`proposeMove`), `try --relieve`, merge, stale, ready (single and bulk), forecast gates and the canonical round trip against clean-room oracles on EVERY instance up to small bounds (each file's header states them; a reduced variant runs in every `npm test` run as `test/assure.test.ts`). It is exhaustive within those bounds, not a proof beyond them. The long families run as slices in several processes (`test/assure/slices.ts`,
`ASSURE_SLICES=N` overrides); each run checks that the slices took every instance once and that the full counts equal the pinned ones.

CI (`.github/workflows/ci.yml`) runs parallel jobs so that no job is long: `unit` (ubuntu; every test file but the slow no-coverage group,
with the coverage floors), `slow` (ubuntu with uv; smoke, then the solver, evals and icon tests, which reach no `lib/` or `src/` code the
coverage group does not), `static` (typecheck, lint, plugin layout), `macos` (every test but the solver one, in shards, plus smoke),
`mutation` and `gitleaks`. `node scripts/ci-tests.ts coverage|nocoverage|portable` prints each group; `test/ci-tests.test.ts` pins the
split, and a file joins the no-coverage group only after measuring that the coverage group alone keeps the same coverage.

Mutation testing: `npm run mutate` runs the hand-written mutants of known past defects (`--list` prints them; all must be killed; they run
in parallel on half the cores, between min(cores, 4) and 16 workers, `--jobs N` or `MUTATE_JOBS` overrides; the required CI `mutation` job runs it on every push). The run of a mutant stops at the
first test that fails by itself, and the output names that test for every mutant; a run that only passed a time limit (`TIMEOUT`) or ended with no named
failure (`ERROR`) is not a kill and fails the gate. `--control` runs the same tests with no mutation applied, to show that load alone fails none of them. `npm run mutate:all`
(`scripts/mutate-all.ts`, long run) generates every mutant of `lib/`, `lib/integrations/`, `src/` and `mcp/` (relational, arithmetic,
logical, boolean, condition negation, return value, string literal, off-by-one, guard and throw removal; never comments, JSDoc, regex
literals or import specifiers), applies each to a temporary copy of the repository, syntax-checks it and runs the test files mapped to
that file (tier 1: direct importers that run in under 10 s; tier 2, only for tier-1 survivors: slower importers and tests reaching it
transitively or through `bin/plangraph`). A failing
test kills a mutant; a timeout is neither killed nor survived (listed as `TIMEOUT file:line [operator]` and under `timeouts` in `--json`,
left out of the score); a mutant that does not parse is left out. The score is
killed / (mutants - invalid - timeouts - reviewed equivalents). Each copy is a git repository (the tests that run `git ls-files` pass in it);
a test file that is red on the unmutated copy is left out of the mapping and printed with its file name and the tail of its output
(`RED BASELINE`). `src/entry.js`, `src/merge-entry.js` and `src/floor.js` are mutated with the `.ts` files. Equivalent mutants are listed, each with a one-line reason, in
`scripts/mutate/equivalent.json`; keep that list tiny and re-justify an entry when its line changes (a stale entry fails a full run).
Results are resumable from `$TMPDIR/plangraph-mutate-all/`; `--files`, `--limit N --seed S`, `--shard N/M`, `--jobs J`, `--max-tier 1`.
`npm run mutate:smoke` (40 seeded mutants of core modules with fast tests: verify, whatif, merge, gitsafe, fsafe, forecast, report; tier 1) runs weekly and on demand as the informational `mutation`
workflow (not on every push): it reports survivors in the job summary and never fails the run. A surviving mutant is answered with a behavior test that
kills it (`test/mutation-kills-*.test.ts`; their JSON goldens are in `test/golden/mutation-kills/`, rewritten with `UPDATE_GOLDEN=1`
after an intended output change and reviewed as a diff), or with an equivalence entry, never with a test of the mutant's text.

Trust roots: the files whose failure would let untrusted input act with the user's authority (the Jira client, credentials, hosts, redaction,
registry and tenant decision, the safe file writer and reader, the git helpers, the sanitizer, the
tracker seam, the launchers, and the one-way name migration) are listed in `scripts/mutate/trust-roots.json` (`test/trust-roots.test.ts` checks
that every listed file exists and that this paragraph names it). Zero mutants of these files may survive: each survivor is killed by a behavior
test or, where no test can observe it on the CI platforms (a win32 branch, a type annotation, a value that cannot be told from its mutant), recorded
with a one-line reason in `scripts/mutate/equivalent.json`. Run them with
`node scripts/mutate-all.ts --files "$(node -p "require('./scripts/mutate/trust-roots.json').join(',')")" --jobs 4` (resumable; add `--max-tier 1` for the
quick pass of direct tests only). There is no overall score floor and no timeout ceiling: a timeout outside `lib/store.ts` is answered with a counted-loop test
(`test/00-trust-loops.test.ts`, `test/helpers/runaway.ts`), never with a clock. The files are: `lib/jira.ts`, `lib/jira/client.ts`, `lib/jira/credentials.ts`, `lib/jira/error.ts`, `lib/jira/host.ts`, `lib/jira/index.ts`, `lib/jira/provider.ts`, `lib/jira/redact.ts`, `lib/jira/registry.ts`, `lib/jira/render.ts`, `lib/jira/snapshot.ts`, `lib/jira/types.ts`, `lib/fsafe.ts`, `lib/jsonl.ts`, `lib/gitsafe.ts`, `lib/sanitize.ts`, `lib/driver.ts`, `lib/tracker.ts`, `src/jira-tenant.ts`, `src/entry.js`, `src/merge-entry.js`.


Ownership: each worker edits ONLY the files assigned to it (new files under `lib/`, `test/`, and where stated `bin/plangraph-solve`, docs). Do NOT edit `bin/plangraph`, `hooks/`, `skills/`, `README.md`, `lib/model.ts`, `lib/jsonl.ts`, `test/smoke.sh`, `test/fixtures/gen.ts`; the integrator wires modules into the CLI. If you need a change in one of those, describe it in your final report.

Model shape (`lib/model.ts`): `{ tickets: Map<key,row>, edges: [{consumer,producer,kind,note}], prods: Map<consumer,[producer]>, cons: Map<producer,[consumer]>, sched: Map<key,{owner,sprint}> (current schedule), config, findings, evidence, learnings, refs }`. `config.caps[person] ?? config.caps.default` is capacity in story points per person per sprint (`capOf`). `ticket.sp` is story points. A link "consumer needs producer". **Strict handoff rule:** `sprint[consumer] >= sprint[producer] + (owner[consumer] !== owner[producer] ? 1 : 0)`: another person's output must land in an earlier sprint; the same person may share the sprint.

**Verify gate and slot:** `check --independent` also reports `SPRINT_CLOSED` (an error) and `BLOCKED` (a warning: listed, exit 0, an error only with `--strict`, as in `try`). A schedule row is checked only when its ticket is not done, not frozen, and its sprint is `first_sprint` or later. `SPRINT_CLOSED`: the row sits in a sprint whose state is `closed`. `BLOCKED`: the ticket has an open `held_by` item (or an open finding) or a verdict other than READY. A done ticket in a past sprint is never flagged. `try` reads the same two predicates (`blockedRow`, `closedSprintRow` in `lib/graph/blockers.ts`) and the Python verifier in `bin/plangraph-solve` mirrors `SPRINT_CLOSED` (sprint states from the index or `sprints.jsonl`) and the solver never places a free ticket in a closed sprint; it ignores `BLOCKED`, since a ticket waiting on an open item is normally planned.

**Whatif gate and slot:** `BLOCKED` when the moved ticket has an open `held_by` item or a verdict other than READY (a warning; a stop under `--strict`), `SPRINT_CLOSED` when the target sprint's state is `closed` or its `end` is before today (a stop). Neither is repairable by moving tickets, so a stop gives no suggestion. The result may carry one `touches:` line (at most 40 estimated tokens) from a depth-2 walk over trace and identity relations (group, info and extension relations are never read); it never changes a verdict.

**Code and tickets:** `impact --file PATH` and the `files:` line of `ticket` are query-time reads of the `paths` of history commit rows (absent until `ingest source git` records file lists); they store nothing and change no table.

**Frozen history** (stated once, in `lib/frozen.ts`; `bin/plangraph-solve` mirrors it and `test/frozen.test.ts` compares the two on a grid; `check --independent`, `try` (STARTED and the tickets a
repair may move), `proposeMove` and `--relieve` all read this one predicate. In `plangraph try`, a closed ticket, a ticket below
`frozen_before_sprint` or one frozen by the caller is a hard `STARTED` stop; `In Progress` always warns (`STARTED`, warn: someone
started it, whatever `frozen_statuses` says; `plangraph setup init` writes `["Done"]`), and so does any status listed in `frozen_statuses` (a
stop under `--strict`); only a listed status is frozen for verify, the solver, repairs and relief). CLOSED: an
`sp:` task with `impl_status` done, or a ticket whose `jira_status` is `Done` or in `closed_statuses`. FROZEN (keeps its slot): closed, or
`jira_status` in `frozen_statuses` (only what config lists), or `--freeze` / `opts.frozen`, or a current sprint below `frozen_before_sprint`.
Since data format 6 `jira_status` is not a stored field: it is the status the index derives from the tracker, the owner's reopening and the done marker (docs/FORMAT.md section 11), and every rule above reads that value.
A constraint exists only where at least one side is FREE: a link whose producer is closed is satisfied wherever the producer sits (a
finished producer cannot be late); a link between two frozen tickets is a fixed fact, never a violation and never a constraint; every other
link obeys the strict handoff rule (`lib/handoff.ts`: the producer of another owner must be `config.handoff_delay` sprints ahead, 1 by default, 0 to 3; the same owner may always share a sprint). A person-sprint cell's capacity binds only its free load, which must fit in `max(0, cap - frozen load)`:
a cell of frozen tickets only is never over capacity, and no free story point joins a cell whose frozen load already reaches cap (a 0-SP
ticket may). `plangraph check --independent`/`check`, `plangraph try` (and `--relieve`), `plangraph ticket` and the solver all apply this rule, and the solver never
moves a frozen ticket or delays a consumer because of a closed producer's slot. `plangraph check --independent FILE` checks the file against the frozen
tickets of the current schedule (`FROZEN_MOVED KEY was O Sn, now ...` for each one it moves or drops), and `plangraph maintain schedule FILE NAME`
refuses such a file (exit 4, `refusing to load: the schedule moves N frozen ticket(s) (KEYS); a frozen ticket keeps its slot`, nothing
written; there is no override flag: unfreeze the ticket in the data first).

Final report format from each worker: what you built (files), exact test command and its result, what the tests do not cover, public API (function signatures), and CLI wiring the integrator must add (command name, flags, one example output with its estimated token count).

## CLI contract (bin/plangraph)

`bin/plangraph` is a thin entry point: it checks the Node floor, then hands the arguments to `src/cli.ts`, which looks the command up in the
registry (`src/registry.ts`, a `Map` of frozen specs from `src/commands/*.ts`), parses the options strictly (`src/args.ts`), runs the
command with a context (`src/context.ts`) and prints the bounded output. Commands take `(ctx, args)`, write through `ctx.io`, and return
an exit code; nothing under `src/` calls `process.exit` or `console.log`.

Exit codes:

| code | meaning |
|---|---|
| 0 | ok |
| 1 | a negative verdict: `check`, `check --independent`, `status --ready`, `try` or `setup doctor` found a problem |
| 2 | usage or data error: unknown command or option, missing or bad argument, unreadable or invalid input file, no index, corrupt index, data format too new for a writing command |
| 3 | environment missing: Node older than 26.0 (with `--if-present`, any command: exit 0 and one line `plangraph: needs Node >= 26.0, found <v>; install Node 26` instead), Jira credentials or configuration missing or rejected |
| 4 | refused: a stale index (the text changed since the index was built: every command that reads the index, and `export`, refuse it, print nothing from it and name `plangraph maintain build`), a graph directory outside the repository (absolute, or escaping it through `..` or a symlink), a write target that is a symlink, not a regular file or outside the repository (nothing is written), a `record repair` write that would add violations |
| 5 | unexpected internal error (`error: internal error: ...`) |

A key or id the plan does not hold: a command that answers a question about it (`ticket`, `graph`, `status --person`, `try`) exits 1, a negative answer; a command that would change something for it (`flow claim`, `flow progress`, `record verdict`, `record link repo`) exits 2, a usage error, and nothing is written.

A repeat that would change nothing is a no-op with exit 0 and a line saying so (`flow done` on a done task, `flow link` of the same xref, `record open-item --close` of a closed item, `--reopen` of an open one); nothing is written. Leaving `done` (`flow progress KEY --to in_progress|in_review|removed` on a done task) reopens finished work and needs `--force` (exit 2 `REOPEN` without it). A reader that closes the pipe early (`plangraph flow status | head -1`) is not an error: plangraph prints no stack trace and keeps the exit code of the command. `plangraph COMMAND SUBCOMMAND --help` prints the part of the command's summary that names the subcommand when it has one (`flow next`, `docs check`).

Clock: every date the commands print or store (`closed_at` of `record open-item --close`, `imported_at` of `ingest jira import`, `fetched_at` of
`ingest jira pull`) comes from `ctx.now()`. `SOURCE_DATE_EPOCH` (whole seconds since the epoch, digits only; anything else is ignored) makes
that clock fixed, so a run is reproducible: the same value gives the same bytes and card fingerprint. Lock, temp-file and timeout code
keeps the real clock. The golden tests force their own value whatever the parent environment says.

`plangraph check` and the CI gate: `check` exits 1 on any strict-rule violation, person-sprint over cap, loop, or **unplaced ticket** (a ticket with no valid
schedule row; an `sp:` task is exempt until someone places it). Its one line adds ` | unplaced N (plangraph check --independent lists them)` only when N > 0, and
`--json` data is `{ tickets, links, violations, overCap, loopFree, lastSprint, unplaced }` (`tickets` counts the placed ones, as the line does). N is
`plangraph check --independent`'s own UNPLACED count (check calls `verifyPlan`, the function behind the card's violation count), so `check --independent` exiting 1 on UNPLACED
and `check` saying all is well can no longer both happen. When there are any, the data also holds the count and the lines (200 at most) of the strict-rule violations
(`violationList`), the person-sprints over cap (`overCapList`), `PLAN_SLOT_MISMATCH` (`slotMismatches`, `slotMismatchList`), `TICKET_RULE` (`ticketRules`,
`ticketRuleList`) and `CONFIG` (`configErrors`, `configErrorList`).

Session hook: `plangraph maintain card --if-present` (with or without `--refresh`) prints nothing and exits 0 whenever anything fails: a too-old Node, a bad
`.plangraphrc`, a refused graph directory (`PLANGRAPH_DIR` or `--dir` absolute or escaping), a missing or corrupt index, a bad option, or any
thrown error. On success it prints the card (a last `STALE:` line when the index is stale: the card is the one reader that answers from a stale index). With no index but graph data present (the plangraph
directory resolves inside the repository and holds `tickets.jsonl` or `config.json`) it prints ONE fixed first-use line instead, still exit 0:
`plangraph: graph data found in <dir> but no index: run plangraph maintain build` (`<dir>` is the graph directory relative
to the repository, one sanitized line; nothing from the data files is in it). The line is decided from `lstat` and sizes only, with no git process;
the hook never writes or builds. It stays silent (exit 0) for no plangraph, a graph directory with no data file, a newer format, and every
refusal above plus a symlink, FIFO, directory, unreadable or over-cap data file, `config.json` or `format.json`, a bad `format.json`, and anything
at the index path. A manual `plangraph maintain card` is unchanged (`error: no index`, exit 2). Only `card` has
this guarantee: other commands given `--if-present` still report errors (it only makes them read a stale index silently).

Errors print `error: <what>` on stderr, optionally `hint: <what to do>` (prose), and always a last line `try: <exact command>`
(the error table in `src/errors.ts`: a hint that names a `plangraph ...` command becomes the try line; otherwise `plangraph setup init` when there is no
graph directory, `plangraph maintain build` for a missing index, `plangraph setup doctor` for environment and internal errors, else `plangraph explain <the command that failed>`). A mistyped command gets
`did you mean <name>?` (edit distance at most 2); the command list itself is `plangraph explain`. A line never carries a newline or a forged
`<untrusted>` tag from the data, and untrusted text never reaches the try line. Commands print through `ctx.io.out(line)`, which takes
exactly one line: a line break of any kind (LF, CR, VT, FF, NEL, U+2028, U+2029) is a programmer error that fails the tests
(`PLANGRAPH_STRICT_OUT=1`, set under `node --test`) and becomes a space in production; intended multi-line output (a fence block) goes
through `ctx.io.outBlock(lines)`. `test/hostile-fuzz.test.ts` runs every registered command over a plan whose every free-text field
carries a line injection.

`plangraph explain [COMMAND] [--json]` describes the CLI from the registry (summary, options, argument count, `writes` class, exit codes),
bounded (the full list under 400 estimated tokens). `--json` on any command prints exactly one v2 envelope on stdout
`{"v":2,"cmd","ok","exit","data","fresh","next"}`, also when the command printed nothing (`data` is `{ "lines": [] }`) and when it failed
(the error lines stay on stderr; `cmd` is null for an unknown command; `test/json-envelope.test.ts` runs every registered command): `data` is structured for `status --sprint`, `status --ready` (one ticket or the bulk form), `try` (dry run, also `--relieve`), `check --independent` and
`explain`, and `{ "lines": [...] }` for the others (card and bundle included: their prepared text, line by line); `fresh` is `{ "fp", "built" }` (first 8 hex of the source fingerprint of the text
now and of the text the index was built from; they differ when the index is stale) or null when the command read no index; `next` holds
0 to 3 exact follow-up commands, built only from shell-safe values.

Bulk ready (`plangraph status --ready --person NAME --sprint N`, either filter alone or both, never with a KEY): the scope is every ticket placed with
that owner (resolved like `try --to`: exact, else a unique case-insensitive match, else a unique first name; anything else is a usage
error that never echoes the name) and/or in that sprint. Each ticket of the scope is exactly one of ready, done or not ready, by
`lib/ready.ts` `readyScope` over the shared `readySet` (no second implementation; `test/assure/ready.assure.ts` checks it against a
clean-room oracle on every small instance). Text: one count line first (`<owner> S<n>: ready R of T, done D, not ready N (waiting on
producers a, open items b, verdict not READY c)`; the groups overlap: a not-ready ticket counts under each of its reasons, and each one is
under at least one), then the ready keys (25, `-v` 500, then `+N more`), one line per reason with 5 example keys (`-v` 50), with `-v` the
done keys, and the freshness note. Exit 0 when at least one ticket may start, 1 when none may (also `no placed tickets`). `--json` data:
`person`, `sprint`, `total`, `counts`, and the lists `ready`, `done`, `notReady`, `waiting`, `openItems` (`{key, kinds}`), `verdict`
(`{key, verdict}`), each capped at 2000 (the counts are never capped). A KEY together with a filter, or neither, is a usage error.

Relieve (`plangraph try --relieve NAME --sprint N [--earlier] [--owner-change]`, read-only, never with a KEY; `--to`, `--apply-plan` and
`--write` are usage errors; `--slip` is implied and `--strict` has no effect: frozen tickets never move): `lib/whatif.ts` `relieve` (behind `try --relieve`).
The name resolves like `try --to`. Move space: only the tickets of that cell move, each once, to one slot: the same owner in a later
sprint; with `--earlier` an earlier one; with `--owner-change` another person (an owner or a caps person) in sprint N or later (earlier too
with both flags); every sprint from first_sprint to the later of end_sprint and the last placed sprint. Frozen tickets stay (the one predicate of `lib/frozen.ts`: closed statuses,
an `sp:` task with impl_status done, frozen_statuses as config lists them, N below frozen_before_sprint). Frozen history: only the free load of the cell must fit in max(0, cap -
frozen load), so a cell over cap by frozen tickets alone needs no relief (`OK: ... over capacity (L/C) only by frozen tickets, which are
history: nothing to relieve`). A set is valid when, applied together, the free load left fits, every link with a moved ticket at either end
(other end a placed ticket) satisfies the strict handoff rule unless its producer is closed, and every cell that gained
load ends at or under its owner's cap; the chosen set is checked again with verifyPlan (every violation after must have been there
before; an internal error otherwise). Choice: fewest moves, then least total |to sprint - N|, then fewest owner changes, then key order
(moves sorted by key, compared by key, owner, sprint). Search: subsets by size, depth-first assignment with a bound; budget 1,000,000
steps, each subset step and slot try (`RELIEVE_BUDGET`; `nodes` in --json is what was spent); when it is hit the header says `search budget ... hit: not proven minimal` or `no relief found within the
search budget ...; not proven impossible`. Text: `RELIEF: <owner> S<n> L/C -> A/C with k moves (slip s, o owner changes)`, one line per
move with its exact `plangraph try` dry-run command (or `no shell-safe command` when a key or name is not shell-safe), in an order where
each passes `plangraph try` alone on the plan so far (else a note that the moves only work together and that plangraph cannot apply moves
together, since `record repair --apply-plan` applies one move with its own repair; the safe path is a hand-edited schedule checked with `plangraph
check --independent FILE` and loaded with `plangraph maintain schedule`), then the dry-run note; `NO RELIEF`
lists the reasons (FROZEN, NO_SLOT, LINKS, FULL, then NOT_ENOUGH, NO_ROOM (`the targets have room for X of Y SP`: the target cells
together have less room than the excess) or CONFLICT) with 5 example keys (`-v` 50) and the flags to try (never `--earlier` when N is
first_sprint); `OK:
... nothing to relieve` when the load is within cap. Exit 0 for relief or nothing to relieve, 1 for no relief. `--json` data: `relieve`
`{person, sprint}`, `status` (`relief`, `no_relief`, `none_needed`), loads, `slip`, `ownerChanges`, `order`, `searchComplete`, `budget`, `nodes`,
`allowed`, `moves` (with `command`), `reasons`; `next` holds the move commands, or the relieve command with a wider flag.
`test/assure/relieve.assure.ts` checks it against a clean-room brute force on every small instance (minimality, validity, order).

Find (`plangraph try KEY --find [--earlier] [--owner-change] [--strict]`, read-only; `--to`, `--sprint`, `--relieve`, `--apply-plan` and
`--write` are usage errors; `--slip` is implied): `lib/whatif.ts` `findSlots`. Slot space (relieve's for one ticket): the same owner in
every later sprint; with `--earlier` an earlier one; with `--owner-change` every other person (an owner or a caps person) in the current
sprint or later (earlier too with both); sprints from first_sprint to the later of end_sprint and the last placed sprint; at most `FIND_MAX` (5000) slots are tried. A slot is valid when
`try` says OK (a STARTED warning keeps it, marked; `--strict` makes it a stop) and, applied to a copy, verifyPlan finds nothing it did not
already find (an internal error otherwise). Ranked by |to sprint - current sprint|, the same owner first, the least load on the target cell,
owner name, sprint. Text: `FIND KEY (O Sn): V valid slots of T tried (space); best: S5 Ana (no change), ...`, the best 5 (`-v` 20) with
slip, load and the exact `plangraph try` dry-run command, then the dry-run note; none valid: the reason counts and the flags to try; a key
`try` stops with STARTED: `no slot: KEY keeps its slot (STARTED: ...)`. Exit 0 when a slot is valid, 1 otherwise. `--json` data: `key`,
`status` (`found`, `none`, `frozen`, `unknown`), `from`, `tried`, `valid`, `allowed`, `searchComplete`, `slots` (up to 200, with `command`),
`reasons` ({code: count}); `next` holds the best three commands. `test/assure/find.assure.ts` checks it against a clean-room brute force.

Session card (`plangraph maintain card`, the SessionStart hook): a pure function of the data, byte-identical across runs (no clock, no age, no
modification time): `plangraph <fp> | N tickets, M links, S<first>-S<last>, P people`, verdicts, over-cap, findings, the steer
line `graph questions: use plangraph (ticket, status, try, check); do not read <plan dir>/*.jsonl` (lib/steer.ts; the
directory as the repo configures it, default `.plangraph`), and a last `STALE: index older than text, run \`plangraph maintain build\`` line only when the fingerprint check fails.

Graph directory: `--dir`, else a non-empty `PLANGRAPH_DIR`, else `{"dir": "..."}` in `.plangraphrc` at the repository root, else `.plangraph`. It must be
a relative path inside the repository: an absolute or escaping directory is refused with exit 4 (`graph directory is outside the repository`), and so is a name with whitespace, a control character or any of `* ? [ ] \ ! # "` (`graph directory name has a character that is not allowed`; the merge driver is only wired for names made of `A-Z a-z 0-9 . _ / -`), except under
`plangraph maintain card --if-present`, which stays silent with exit 0.

Staleness: the index stores a source fingerprint (sha256 of the index source files: the eight text files of format 1, always, and each of the seven graph files of `docs/FORMAT.md` section 7 that is present; a missing graph file adds no bytes). When the text no longer matches,
the index is REFUSED, in one place (`ctx.db()` of `src/context.ts`, the gateway of every index reader): exit 4, nothing on stdout, and on stderr
`error: the index is stale: the text files changed since it was built, so no answer was read from it` and `try: plangraph maintain build`. Exceptions, all explicit:
the session card and `check` (the rules check, whose job is to name damaged text) answer with one `STALE: ...` line on stderr; the global
`--if-present` answers silently (the session-start hook); `maintain build` and `maintain refresh` do not read the index. The prompt hook prints
nothing for a stale index. A rebuild is not automatic: it is a write, and on a large plan it takes seconds. `plangraph maintain export` rewrites the text from the index and records the new fingerprint, so the next query
is not stale; it refuses a stale index (exit 4, hint `plangraph maintain build`), because writing it would overwrite the edited text. `maintain schedule`
and `record repair --write` change only the index, so export after them goes ahead. `plangraph forecast` also warns when `open-items.jsonl` is newer than the index; the card uses the fingerprint only (no modification times).

Index integrity: the fingerprint covers the text only, so `plangraph maintain build` also stores a content digest (sha256 over every row of every
table of `plangraph.sqlite`, `index_meta` included except the digest row, in a canonical order: primary key, then every column) in `index_meta`
under `content_digest`. Every index open (every index-reading command, `record repair --write`, `maintain schedule`, `export`, and the session hook's
card) recomputes it. A mismatch, meaning a row was inserted, deleted or changed inside the sqlite file outside plangraph, is refused: exit 2,
`error: the index content does not match its integrity digest (it was edited outside plangraph)`, `try: plangraph maintain build`; the hook prints nothing
(exit 0), so a tampered index is never served. An index without a digest (built by a different plangraph) is treated as stale (every reader refuses it,
query-only, `export` refused), and `record repair --write` / `maintain schedule` refuse it (exit 2, `plangraph maintain build`). Those two commands and export's
fingerprint stamp re-stamp the digest inside their transaction. Cost: a full digest on every open, never sampled, streamed in 64 KiB batches;
measured on the dev machine (Apple silicon, other load present) at 1,400 tickets (7.5k rows) open 6 ms, digest 5 ms; at 100,000 tickets
(533k rows, 39 MB index) open 0.43 to 0.50 s, digest 0.40 to 0.50 s (build 1.8 to 3.3 s). Stated budget: under 1 s at 100,000 tickets; a
test bounds the 1,400-ticket digest. Limit: the digest is unkeyed, so it detects direct edits and accidental tools, not a forger who edits
rows and then recomputes the digest the same way; the text files in git remain the source of truth, and `plangraph maintain build` rebuilds from them.

Graph views: the index holds the seven graph tables (`person`, `sprint`, `epic`, `repo`, `capacity`, `link`, `xref`) next to the eight tables of
format 1, and exactly two views, `g_nodes(id, type)` and `g_links(src, src_type, rel, dst, dst_type, version, kind)` (`lib/graph/views.ts`). A
view holds no rows, so the content digest still covers tables only; instead the schema check compares the `sql` of each view byte for byte with
the DDL this build writes, so a planted or changed view, an extra view and any trigger are refused like any other unexpected schema (exit 2,
`plangraph maintain build`; the solver does the same). Every column name in SQL is double-quoted (`from` and `to` are keywords). Any index whose schema differs from what this build writes is refused with `the index was built by a different plangraph` (exit 2, `try: plangraph maintain build`); the solver does the same.

SQLite sidecars: SQLite replays a hot rollback journal (`plangraph.sqlite-journal`) into the database on the first read-write open, whatever
database it came from, and a read-only open of a database with a hot journal fails. A planted or committed journal holding every page of a
forged index (digest recomputed as above) would otherwise become the index on the next `maintain schedule` or `record repair --write`, and block every
read until removed by hand. plangraph never uses WAL, builds with `journal_mode=OFF` (no journal at all for the temp file), and its own writes
(journal mode DELETE) remove their journal on commit, so no sidecar is ever legitimately beside the index when a command starts (tested:
build, reads, `record repair --write`, `maintain schedule` and `export` leave none). The one legitimate journal is the one a build keeps for the length of its in-place transaction: a reader that
meets a journal while the build lock (`.txn/index-build.lock`) is held waits about three seconds for it to go, then refuses like any other (`test/index-in-place.test.ts`). A build killed inside that
transaction leaves its journal; it is refused, never replayed, and `plangraph maintain build` then builds in full. So: every index open (reads, writes, the hook's card) refuses a
`plangraph.sqlite-journal`, `-wal` or `-shm` beside the index before SQLite sees the file: exit 2, `error: the index has a SQLite journal file
beside it (plangraph.sqlite-journal); it is never replayed`, `try: plangraph maintain build` (the hook prints nothing, exit 0). `plangraph maintain build` removes a
regular sidecar of the index and of its own temp name right before the rename (it belongs to a prior or foreign index and is never
replayed), and refuses a symlinked or non-file sidecar (exit 4, `refusing to build the index: plangraph.sqlite-wal is a symlink; remove it by
hand, then run ...`), following and removing nothing. `plangraph setup init` writes `*.sqlite`, `*.sqlite-journal`, `*.sqlite-wal` and
`*.sqlite-shm` to the graph directory's `.gitignore` (appending only the missing lines to an existing one), and `plangraph setup doctor` warns about a
sidecar beside the index, a git-tracked sidecar, and a `.gitignore` without the sidecar lines (warnings, exit code unchanged). Consequences:
a crash in the middle of `maintain schedule` or `record repair --write` leaves a real hot journal; it is refused like a planted one, and `plangraph maintain build`
rebuilds from the text, so index-only changes not yet exported are lost (export after every index write, as above). A reader that starts
while another process is inside an index write sees that writer's journal and is refused (exit 2) for that moment.

Reads during an in-place update: opening an index checks its schema, digest and fingerprint in one read transaction, so a commit never looks like
tampering. That transaction ends before the command's own queries, and each query then reads the index as it is at that moment: a command that
runs several queries may see the state before a concurrent in-place commit in one and the state after it in the next. Run the command again for an
answer from one state. An in-place update runs no `PRAGMA integrity_check` (it checks the content digest before it changes anything and stores a
new one); only a full build runs it.

`plangraph docs report [--out DIR] [--jira SNAPSHOT --as-of YYYY-MM-DD]` writes `report.md` and `report.html` (default: the graph directory; `--out` must be an existing directory inside the repository) atomically, after checking both targets (a symlink or non-file target: exit 4, nothing written). Same inputs give the same bytes: no clock, sorted order, no randomness. Sections: sprint load against cap, can start today (the same set `plangraph ticket` accepts: one shared function, `lib/ready.ts`, checked against the CLI and an independent brute-force oracle; a ticket whose own status is closed (`Done` or a `closed_statuses` entry; an `sp:` task with `impl_status` done) is `DONE` for `plangraph ticket`, exit 1, and never listed), blocked by an open item, per person, critical chain, stale count, forecast state tag. Each section carries a source label: `computed`, `from jira snapshot dated X` (X is the `--as-of` you gave; the file's own age is not read), `from history n=N`, or `not computed`. All free text is sanitized and escaped; the HTML has no script, handler or external resource. The stale count and forecast state are computed when possible and shown as `not computed` when git or history is unavailable. Publishing and sharing are not done by the command (see the plangraph:report skill). Race left: a target swapped for a symlink between the pre-check and the rename is replaced by the rename, not followed.

## Further commands and flags

Every name below is registered (`plangraph explain --json`) and covered by a test.

| Command or flag | Meaning | Exit |
|---|---|---|
| `record rename OLD NEW [--dry-run]` | rename a ticket or a plan epic prefix; the old key resolves as an alias | 0, 2 when NEW exists |
| `record node TYPE ID [--set k=v] [--link REL=TARGET]` | create or update an extension node | 0, 2 for a kind outside `x-<sys>.<kind>` |
| `record archive TYPE ID --reason TEXT [--undo] [--dry-run]` | archive an extension node (`valid_to`, `archived_reason`) or restore it | 0, 2 for an unknown node or a missing reason |
| `record delete TYPE ID [--dry-run]` | delete an extension node and its own links | 0, 2 while another row links to it or the node is unknown |
| `setup reset [--yes] [--config]` | wipe the graph (nodes, events, runs, schedules, meta, cache, index); keeps `format.json` and `config.json` unless `--config` | 0 |
| `record drop KEY\|EPIC --reason TEXT [--dry-run] [--undo]` | remove scope from the plan, keep the nodes; also takes a key that has only xrefs or links | 0 |
| `record capacity PERSON --sprint N[-M] --cap POINTS [--note TEXT]` | per-sprint capacity row | 0 |
| `record sprint N [--start DATE --end DATE] [--state S]` | sprint row without a tracker | 0 |
| `status --versions`, `status --changes [--since NAME\|DATE] [--tracker\|--plain]` | schedule versions and what changed between two of them | 0 |
| `status --today`, `status --sprint N\|current --review` | daily view per person; sprint review | 0 |
| `forecast --velocity LO,HI`, `forecast --risk` | forecast from a range the owner gives; Monte Carlo risk | 0, 4 with no history and no range |
| `maintain schedule FILE PREV [--meta FILE] [--reason TEXT]` | verified load of a schedule | 0, 4 on a refused schedule |
| `ingest plan FILE [--was OLDPATH] [--renumber MAP.json]` | re-key a renamed or renumbered plan document | 0, 2 on a probable rename |
| `docs report --audience client` | one-page report without ticket keys | 0 |
| `scenario --scale\|--without\|--drop-epic`, named sets in `--caps` | scenarios over capacities, people and scope | 0 |
| `setup init --agents [FILE]` | plan-question steer between plangraph markers | 0, 2 unpaired markers, 4 refused target |
| `setup init --workspace [--consent TOKEN]` | the graph directory becomes its own private git repository (`git init`), `/.plangraph/` goes into the parent's local `.git/info/exclude`; every later writing command ends with one local commit `plangraph: <command> (<a> added, <c> changed, <g> gone)` (off with `workspace.autocommit: false` in `config.json`; never pushed, never in another repository). That commit never starts git's own automatic packing. After it, a command that is not a hook packs the repository when it holds 6,700 loose objects (one batch of at most 20,000 objects or 128 MiB a command, into one new pack) or 50 packs (`git gc`; one that does not help is tried again after a day), and prints one line on stderr first: `plangraph: packing the graph repository (<n> loose objects, <p> packs): ...`. A failure is one warning and never changes the exit code. Two plangraph processes never commit or pack at the same time (`.txn/git.lock`); a hook does not wait for the other one, its change goes into the next commit | 0, 2 without the approval token or with `--dir`, 4 refused target |
| `ingest source SRC [--unit ID]... [--full] [--dry-run] [--no-wait] [--root PATH]... [--saved FILE]...` | read a configured source (jira, git, docs, settings, openapi, sql, catalog, symbols, confluence, sharepoint, ado, azure, entra, all) read-only into the history tier: rows, a `source_run` row per source, merged open items, people, `coverage.md`, a fresh index; settings are the `sources` and `identity` keys of `config.json` (docs/sources/CONFIG.md), the run is docs/sources/INGEST.md; `--unit` is repeatable; one run writes a graph at a time (a second run waits, or stops under `--no-wait`); `jira --saved FILE` loads a saved result through the same loader with no request and lists what the file cannot say as `gap CODE` lines and `data.gaps` | 0; 1 a unit failed, a count does not reconcile or one of several units named was not found; 2 bad usage, bad config or no unit named was found; 3 a source that cannot be used here (no credential or site address); 4 a target that is not trusted, or `--no-wait` while another run holds the lock |
| `maintain migrate [--dry-run] [--to N] [--backup DIR] \| --restore DIR` | convert the source-of-truth files to a newer data format by the registered steps (`lib/migrate/steps.ts`, empty while the current format is the latest); `--dry-run` writes nothing; a backup comes first (a git restore-point commit, or `--backup DIR`); one staged transaction with the `format.json` bump, then an index rebuild; idempotent; `--restore DIR` puts a `--backup` copy back (`--json` data: `files`, `format`, `indexNote`); `--json` data: `status` (`current`, `dry-run`, `migrated`), `from`, `to`, `steps[{id,from,to,summary,files}]`, `backup`, `skipped`, `indexNote` | 0; 2 for TOO_NEW, NO_PATH and BAD_TARGET; 4 for a missing or failed backup and for more than 512 MiB of rewritten text |
| `setup harden --managed [--plugin-id ID] [--otel-endpoint URL]` | print a managed-settings.json for administrators (nothing is written) | 0 |
| `ingest absorb PATH` | merge a child graph's nodes by id with `absorbed_from`; a conflicting id stays and becomes an open item `conflict` | 0, 2 for the graph itself or a path with no graph, 4 for a path outside the workspace root or a link |
| `maintain card --fast` | the hook form: no fetch, no documents | 0 |
| `OPEN_IN_CLOSED_SPRINT` | an open ticket placed in a closed sprint (`check`, exit 1) | |
| `OWNER_UNKNOWN` | a schedule owner with no person node while person nodes exist | |
| `NEEDS_DROPPED` | a task that needs a task that is out of the plan (dropped by `record drop`, or marked `**Removed:**`, `**Cancelled:**` or `**Backlog:**` in its plan document): an error, exit 1, while the task that needs it is scheduled and open; a note otherwise | |
| `PLAN_SLOT_MISMATCH` | a plan task whose document states an owner or a sprint that the current schedule does not hold (an error, exit 1); only what a line of the document states is judged (the `**Sprint:**` of the plan header counts for a task that names its owner), so an owner or a sprint given by `ingest plan --owner --sprint` is not. A task the schedule does not hold is reported also when its own lines state only an owner or only a sprint, unless the header `**Sprint:**` supplies the missing sprint; a task with no slot line of its own is never reported, nor is a finished task the schedule does not hold | |
| `PERSON_SHARE` | one person holds more than `identity.max_share` of the names or commits of the history (a warning, exit unchanged) | |
| `TICKET_RULE` | a scheduled open ticket that breaks `max_points` or `titles` of config `conformance` (an error, exit 1); printed only when the config names one of the two | |
| `CONFIG` | an option of `conformance.max_points` or `conformance.titles` that cannot be read, such as a pattern that is not valid or a text where a list belongs (an error, exit 1; the rest of the check runs; `check --conformance` exits 2 on it, and so do `check --all` and `record tracker sync --apply`, which run the conformance rules, until the option is corrected). For `handoff_delay` it is a warning | |
| `EXTENDS_SUGGESTED` | two plans list one file and no needs edge orders them (a note, never written; add an `**Extends:**` line) | |

### Modules, progress, scope and live documents

| Command or flag | Meaning | Exit |
|---|---|---|
| `ingest modules [--cochange] [--dry-run] [--repo ID]` | derive product modules into `modules.jsonl` | 0 |
| `status --modules` | percent done per module (points and count, unsized share) | 0, 1 when there is no `modules.jsonl` |
| `status --module ID` | the brief of one module | 0, 1 when the module is unknown |
| `status --portfolio [ALIAS...]` | one line per project (CLI only) | 0 |
| `forecast --by module` | ETA per module, project ETA is the slowest module | 0, 4 when every module is refused |
| `check --drift --code` | the tracker's done count against merged code; in a shallow clone it prints one warning line that commit evidence is incomplete (and that pull request evidence is absent when `cache/github.jsonl` is missing) | 0, 1 on drift |
| `check --hygiene` | read-only plan hygiene from the index: `UNSIZED` (a task, never an epic, with no size and no tracker points), `CLOSED_SPRINT_OPEN` (an open task in a closed sprint, with a `record repair` line; nothing is moved), `CAPACITY_MISSING` (an owner with planned work and no cap and no `caps.default` in `config.json`); not part of `--all`; `status` prints the counts when any is nonzero | 0, 1 when any code is reported |
| `check --pace` | read-only: the delivered median of the finished sprints against the heaviest planned sprint still to come (ratio, sprints it rests on); warns above 20 percent more; with fewer than 3 finished sprints it says `unreliable: prior only`; only finished sprints of the plan's own sprint numbering count (`docs/FORECAST.md`, Deriving history), a line names the tracker sprints left out when none counts, and a line names the `history.jsonl` rows numbered apart, which are counted; not part of `--all` | 0, 1 when the plan asks more than 20 percent above the delivered pace |
| `docs check --ci` | one line per region; an edited region does not fail | 0, 1 when a region is stale or missing |
| `docs build --auto [--quiet]` | rebuild existing documents, never overwrite a hand edit; exclusive with `--force` | 0 |

## Symlink and swap races

What is closed (tests: `test/toctou-race.test.ts`, each race forced at an exact point by an injected `fsImpl` that swaps the file right
after the check, asserting the outside file is never read or written):

- Reading a graph data file (the index sources (eight v1 files and up to seven graph files), `config.json`, `format.json`, `.gitattributes`, `open-items.jsonl`,
  the `card --line` hash inputs, and the OpenWolf files read by `rules --repo` and `doctor`: `.wolf/cerebrum.md`, `.wolf/STATUS.md`,
  `.wolf/anatomy-index.json`) goes through `readDataCapped`: `lstat` (a symlink is refused), then `open` with `O_NOFOLLOW` (a symlink
  swapped in after the `lstat` fails the open, refused as a symlink), then the `fstat` of the opened descriptor must have the `lstat`'s device,
  inode and change time (ctime), else it is refused before one byte is read. What each part catches:
  - device and inode, a guarantee: any replacement that existed while the original did. That covers a hard link to an outside file (its
    inode is the outside file's, which is live) and a copy written beside the original and renamed over it.
  - change time, a heuristic: a file created only after the original was DELETED. Its inode number can be the original's: ext4 and overlayfs
    (the Linux CI runner, Docker) hand a freed number to the very next file created, so device and inode match (measured: 2000 of 2000
    delete-then-create swaps on ext4/overlayfs; 0 on APFS and tmpfs, which do not reuse a number at once). Its ctime is new, and no
    unprivileged process can set a ctime, so the swap is still refused, unless the new file is created within the filesystem's timestamp
    granularity of the original's last change (a kernel tick, at most 10 ms, on Linux kernels with coarse timestamps; nanoseconds on APFS).
    Measured on ext4/overlayfs and APFS: the ctime differed in every one of those swaps. plangraph never changes a data file in place (every
    write is a rename), so a ctime change in that window always means a swap. What such a file can contain is only what its creator could
    write, so the case left open is equivalent to that person editing the file, which needs the same directory access.
  Files a person names on the command line (`--jira`, `--keys-file`, input JSON) still follow symlinks, as before.
- Writing (`writeAtomicSafe`: every state file, `.gitattributes`, `format.json`, `CARD.md`, reports, the driver files): after the
  realpath confinement check the target directory is `stat`ed once and its device and inode are compared again after the temp file is created
  and right before the rename (a directory swapped for a symlink to elsewhere is refused); the temp file is created with
  `O_CREAT|O_EXCL|O_NOFOLLOW` (a planted file or symlink at its name is never written through); right before the rename the destination is
  `lstat`ed again (a symlink is refused) and the temp path must still be the descriptor written (`lstat` against `fstat`); after the rename
  the destination must be that same file. `rename(2)` replaces a symlink at the destination itself, so a swap in the last instant before the
  rename is replaced, not followed (tested).
- The index: a `plangraph.sqlite` that is a symlink is refused on open (exit 2, `plangraph maintain build`); so is one that is not a regular file (a FIFO,
  a directory, a device: exit 2, `error: the index is not a regular file`, `try: plangraph maintain build`; the session hook prints nothing, exit 0),
  because SQLite opens without `O_NONBLOCK` and a FIFO with no writer would block every index command and the hook until its 10 s kill.
  Before SQLite sees the path, plangraph `lstat`s it, opens it itself with `O_RDONLY|O_NONBLOCK|O_NOFOLLOW` (never blocks, never follows), requires
  the `fstat` of that descriptor to be a regular file with the `lstat`'s device and inode, and closes it (tested with `mkfifo`; skipped where
  there is none). Residual: SQLite then opens the index again BY PATH, so a FIFO or another file swapped in between that check and SQLite's
  own open is not detected (Node's SQLite binding cannot take a descriptor); a local attacker able to do that can replace the index directly.
  The sidecar files beside it are only `lstat`ed, never opened (see "SQLite sidecars" above); `plangraph maintain build` creates its temp file itself with
  `O_CREAT|O_EXCL|O_NOFOLLOW` before SQLite opens it. A regular file already at that predictable name with this process's pid (or a dead
  pid, or older than 10 minutes) is a leftover of a crashed build and is removed first (only that name is unlinked: a hard link to an
  outside file loses the link, the file is untouched); a symlink or any other non-file there, and a file that appears at the name after
  that clean-up, are refused (exit 4, nothing removed). It checks its identity again before the rename. It keeps that descriptor open
  until the rename is done, so the temp file's inode cannot be freed and its number cannot be handed to a file created at that path meanwhile: the identity check is a guarantee even against a
  delete-then-create (tested; before this, on ext4 a file planted that way after SQLite closed the temp file became the index). The write
  path above holds its temp file's descriptor the same way. The SQLite library bundled with Node also refuses to open a symlinked database or journal
  (observed, not relied on).

What remains (needs `openat`/`O_BENEATH`-style APIs Node does not expose): every open is by path, so an INTERMEDIATE directory component (for
example `.plangraph` itself, or a directory above it inside the repository) swapped for a symlink between the realpath walk and the open is not
detected for reads, and for writes it is detected only when it is the target's own parent directory (the device and inode check; no
descriptor of that directory is held, so a directory deleted and recreated on the same filesystem can get its inode number back). To use
it, a local attacker needs write access to a directory on that path inside your repository and to win a race of a few system calls while a
plangraph command runs; with that access they can usually edit the data files directly anyway. On Windows there is no `O_NOFOLLOW`: a link is refused with an `lstat` check before the open and the opened handle
must be the file that check saw (`openNoFollow` and `sameFile` in `lib/platform-fs.ts`; the NTFS file index is the identity, because Node reports a device and a change time that can differ between a path stat and a handle stat), and creating symlinks needs a privilege. The data directory of the
