# Takeover Traceability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `plangraph setup takeover` produces the whole spec-to-plan graph in one run (criteria, plans, coverage links), `ingest trace` explains each criterion that stays uncovered, and reports which covered criteria are cited in code or tests.

**Architecture:** Four small changes to existing code. `ingest trace` reads `Covers`, `Serves` and `Spec` coverage lines by default; takeover finds spec folders, lifts its file caps and gets a `trace` step; trace prints one `ORPHAN` line per uncovered criterion with the plan lines that mention its id.

**Tech Stack:** Node 26, TypeScript run directly by node, `node:test`, biome, no new dependencies.

**Spec:** Observed gaps on a real run of 2.1.1 (written down in this plan's tasks; no separate spec): takeover read no `docs/specs`, stopped at 50 plans (the project has 55), never ran `ingest trace`, and left coverage labels unset; 3 criteria showed as orphans while plans did cover them in prose or tables.

## Global Constraints

- The owner is the only user: backward compatibility is not a goal. Change defaults, formats and docs wherever the result is better; do not keep old behaviour for its own sake. Commands stay thirteen words (`trace` is a takeover step name, not a command).
- An explicit `requirements.coverage_labels` in `config.json` always wins, including `[]`.
- A wrong link is worse than an orphan: table rows and code evidence only add a link or a mark when the match is unambiguous.
- No link is ever written from a prose mention: `ORPHAN` and `MENTIONED` lines are report only.
- Text from plans and specs is untrusted: printed inside the existing fence, capped with `oneLine`.
- Re-running takeover or trace on unchanged input writes nothing.
- No personal data, company names or home paths in files, fixtures or commits; fixtures use invented names.
- Commits `<type>(<scope>): <subject>`, no AI co-author trailer. Do not push, tag or publish.
- Gate before each commit: `npm run typecheck`, `npm run lint:check` and the task's tests; `npm test` at the last task.

## Review Focus

- A spec folder holding a file with no criteria (an index) must not stop takeover or add junk criteria counted as requirements.
- More than 50 plans must all be ingested; a project with 300 plans must not exceed the new cap silently (it prints how many were left out).
- A project with no spec folder and no plans must still finish takeover with `trace` skipped, not failed.
- An old `cache/takeover.json` written before the `trace` step existed must resume without error and run the new step.
- An orphan criterion whose id is also a substring of another id (`CA1` inside `CA12`) must only match as a whole word.
- A config that sets `coverage_labels: []` must keep the old behaviour (only `**Spec coverage:**`).

---

### Task 1: Default coverage labels in `ingest trace`

**Files:**
- Modify: `src/commands/ingest.ts` (`trace`, the `cl` line near 284), `lib/integrations/superpowers.ts` (export `DEFAULT_COVERAGE_LABELS`)
- Test: `test/ingest-trace.test.ts`

**Interfaces:**
- Consumes: `coverageLabels(raw)` in `lib/integrations/superpowers.ts`.
- Produces: `export const DEFAULT_COVERAGE_LABELS: readonly string[] = ['Covers', 'Serves', 'Spec']`; in `trace`, a config where `requirements.coverage_labels` is absent uses it, a present list (even empty) is used as given.

- [ ] **Step 1: Write the failing tests** in `test/ingest-trace.test.ts`: `with no coverage_labels in config a Covers line links its criteria`; `coverage_labels: [] keeps only Spec coverage lines`; `an explicit list replaces the defaults` (config `['Serves']`, a `Covers` line does not link).
- [ ] **Step 2: Run** `node --test test/ingest-trace.test.ts`. Expected: the first test FAILS.
- [ ] **Step 3: Implement** the default in `trace`: `cl = SP.coverageLabels(rc.coverage_labels === undefined ? SP.DEFAULT_COVERAGE_LABELS : rc.coverage_labels)`.
- [ ] **Step 4: Run** `node --test test/ingest-trace.test.ts test/ingest-findings-211.test.ts test/superpowers-ingest.test.ts`. Expected: PASS. Fix any older test that assumed no default labels by giving it `coverage_labels: []`.
- [ ] **Step 5: Commit** `feat(ingest): trace reads Covers, Serves and Spec lines unless config says otherwise`.

### Task 2: Takeover finds spec folders and lifts its caps

**Files:**
- Modify: `src/commands/takeover.ts` (`docs` and `plans` bodies, constants)
- Test: `test/takeover.test.ts`

**Interfaces:**
- Consumes: `mdIn(dir, re)` and `relOf(ctx, abs)` already in the file.
- Produces: constants `MAX_REQ_DOCS = 200`, `MAX_PLANS = 300`; the `docs` step ingests every `*.md` in `docs/specs`, `docs/spec` and `docs/specifications` in addition to the old locations; when a cap cuts files, the step's skipped list gets `N more not read (cap)`.

- [ ] **Step 1: Write the failing tests** (reuse `project()`): `takeover ingests every markdown file of docs/specs` (two spec files with a `## Criterios de aceptación` table; assert requirement nodes with `ref` exist); `a spec file without criteria adds no requirement node with a ref`; `takeover ingests more than 50 plans` (generate 55 one-task plans; assert 55 plan epics); `a cap is reported` (set the cap through a test seam or generate `MAX_PLANS + 1` tiny plans and assert the skipped note).
- [ ] **Step 2: Run** `node --test test/takeover.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** the folder list and the caps; keep `.slice(0, MAX_*)` and record the left-out count in `state.skipped` (use the existing `skipped` shape `{ step, reason }`).
- [ ] **Step 4: Run** `node --test test/takeover.test.ts`. Expected: PASS, including the byte-equal re-run test.
- [ ] **Step 5: Commit** `feat(takeover): read spec folders and up to 300 plans`.

### Task 3: A `trace` step in takeover

**Files:**
- Modify: `src/commands/takeover.ts` (`STEPS`, `NEEDS`, `BODIES`, the report text if it lists steps), `skills/setup/references/takeover.md`
- Test: `test/takeover.test.ts`

**Interfaces:**
- Consumes: the `ingest` command map already imported (`ingestCmds`); `run(ctx, ingestCmds, 'ingest', ['trace'])`.
- Produces: `STEPS` has `'trace'` between `'links'` and `'identities'`; its body runs `ingest trace`, skips when no `requirement` node and no plan ticket exists, and records the summary line in the report; `--from`/`--skip` accept `trace`.

- [ ] **Step 1: Write the failing tests:** `a full run links plan tasks to criteria` (spec table plus plan with `**Spec coverage:** CA1`; assert one `satisfies` link and the report mentions `covered 1 of 2`); `trace is skipped when there are no requirements`; `a checkpoint written without trace resumes and runs trace`; `--skip trace leaves no coverage links`.
- [ ] **Step 2: Run** `node --test test/takeover.test.ts`. Expected: FAIL (`--from`/`--skip` reject `trace`, no link).
- [ ] **Step 3: Implement** the step; add it to `STEPS`; a trace problem line never fails the step (only a non-zero exit does).
- [ ] **Step 4: Run** `node --test test/takeover.test.ts test/alignment.test.ts test/claude-validate.test.ts`. Expected: PASS; update the takeover reference so it names the step.
- [ ] **Step 5: Commit** `feat(takeover): run ingest trace so one takeover gives the spec-to-plan graph`.

### Task 4: `ORPHAN` lines with where the id is mentioned

**Files:**
- Modify: `src/commands/ingest.ts` (`trace`, `PROBLEM_ORDER`), `docs/INTEGRATIONS.md`
- Test: `test/ingest-trace.test.ts`

**Interfaces:**
- Consumes: the plan texts `trace` already reads (`SP.readSpFile`), `counted` and `covered` in `trace`.
- Produces: problem type `ORPHAN` printed as `ORPHAN <ref> <spec stem> (mentioned plan.md:LINE, other.md:LINE)` or `ORPHAN <ref> <spec stem> (no plan mentions it)`; whole-word match, at most 3 mentions per criterion; never writes a link; placed last in `PROBLEM_ORDER`.

- [ ] **Step 1: Write the failing tests:** `an uncovered criterion cited only in a prose line prints ORPHAN with the plan line`; `an uncovered criterion no plan mentions says so`; `CA1 does not match inside CA12`; `ORPHAN lines write no link` (link count equal with and without them); `-v prints every ORPHAN line, the default respects the per-type budget`.
- [ ] **Step 2: Run** `node --test test/ingest-trace.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement:** keep each parsed plan's text in a map while reading; after `resolveTrace`, for each uncovered counted requirement build the `ORPHAN` line by scanning plan lines with a precompiled alternation of the uncovered refs (one pass per plan, not one per ref).
- [ ] **Step 4: Run** `node --test test/ingest-trace.test.ts test/ingest-findings-211.test.ts` and `node --test test/superpowers-ingest-timing.test.ts`. Expected: PASS; the scan stays linear.
- [ ] **Step 5: Commit** `feat(ingest): trace names where an uncovered criterion is mentioned`.

### Task 5: Plan-level coverage tables

**Files:**
- Modify: `lib/integrations/superpowers.ts` (`parsePlan`: a table pass), `src/commands/ingest.ts` (`trace` merges table coverage)
- Test: `test/superpowers-ingest.test.ts`, `test/ingest-trace.test.ts`

**Interfaces:**
- Consumes: `expandCoverage(line, idPattern)` and the task list of `parsePlan`.
- Produces: `ParsedPlan.tableCoverage: Array<{ task: string; refs: string[] }>`; under a heading matching `/spec coverage|cobertura|traceability|trazabilidad/i`, a table row with exactly one cell holding task numbers (`3`, `3, 5`, `Task 3`) and other cells holding criteria refs adds those refs to those tasks (known task ids only); `trace` unions them with line coverage and prints `TABLE_ROW` for a row it could not read.

- [ ] **Step 1: Write the failing tests:** `a coverage table row maps refs to the tasks it names` (`| CA5 | 1, 3 | CA36 | 6 |` style and `| 20 Revert | H11; CA33–CA36 |` style); `unknown task numbers are ignored and counted`; `a table outside a coverage heading is not read`; `a row that mixes two task columns is unreadable and reported, never guessed`; `trace links a criterion cited only in a table`.
- [ ] **Step 2: Run** the two test files. Expected: FAIL.
- [ ] **Step 3: Implement** the table pass: find the heading, split rows on `|`, classify each cell (task numbers, refs, other); a row with more than one task-number cell or no task cell is `TABLE_ROW`.
- [ ] **Step 4: Run** the two test files plus `test/superpowers-ingest-timing.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(plan): read coverage tables outside tasks`.

### Task 6: Code evidence for covered criteria

**Files:**
- Modify: `src/commands/ingest.ts` (`trace`)
- Create: `lib/ingest/evidence.ts`, `test/ingest-evidence.test.ts`

**Interfaces:**
- Consumes: each task's `Files:` list (`refs.files` of its ticket), the repo working tree, `resolveTrace` links.
- Produces: `export function findEvidence(input: { root: string; links: {from: string; to: string; ref: string}[]; filesOf: (key: string) => string[]; read?: (abs: string) => string | null }): { evidenced: Set<string>; unevidenced: {key: string; ref: string}[] }`; a link is evidenced when a file the task lists exists and its text holds the ref as a whole word; `trace` prints `evidence: E of C covered criteria are cited in files their tasks list` and one `NO_EVIDENCE key ref` line per unevidenced link (budgeted like other problems); the link attrs get `evidence: true` when found.

- [ ] **Step 1: Write the failing tests:** `a ref cited in a listed test file is evidenced`; `a ref only in a file the task does not list is not`; `CA1 does not match inside CA12`; `a missing file is not evidence and is not an error`; `files over 1 MiB and binary files are skipped`; `the scan reads each file once`.
- [ ] **Step 2: Run** `node --test test/ingest-evidence.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `findEvidence` (one read per distinct file, one precompiled word-boundary regex per ref, root-confined with `assertInside`), wire it into `trace` after the links are resolved, and store `evidence` on the link attrs.
- [ ] **Step 4: Run** `node --test test/ingest-evidence.test.ts test/ingest-trace.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ingest): trace reports which covered criteria are cited in the files their tasks list`.

### Task 7: Docs, release notes and a real-project check

**Files:**
- Modify: `CHANGELOG.md` (`[Unreleased]`), `docs/INTEGRATIONS.md`, `docs/HANDOFF.md` (playbook C and D: takeover now builds the spec graph), `skills/setup/references/takeover.md`
- Test: `test/alignment.test.ts`, `test/claude-validate.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 4.
- Produces: a changelog entry stating the changed default (coverage labels) and the new step; documents that name only commands and flags that exist.

- [ ] **Step 1: Edit the documents** and the changelog (Added: takeover `trace` step, spec folders, caps 200 and 300, `ORPHAN` lines; Changed: default coverage labels).
- [ ] **Step 2: Run** `npm run typecheck && npm run lint:check && npm test`. Expected: all PASS; record the pass and fail counts of both test groups.
- [ ] **Step 3: Real-project check, read only.** Clone the project that motivated this plan into a temp folder (the owner's branch holding the committed graph), delete its `.plangraph`, run `plangraph setup takeover --no-fetch` once with the new code, then `plangraph status` and `plangraph ingest trace --dry-run`. Expected: about 3140 criteria, about 1463 tasks, `covered 3137 of 3140`, 55 plans ingested, three `ORPHAN` lines each naming where the id is mentioned. Record counts only in the changelog.
- [ ] **Step 4: Commit** `docs: takeover builds the spec-to-plan graph`. Do not bump the version, push or publish.

---

## Self-review

- **Coverage of the observed gaps:** specs not read (Task 2), 50-plan cap (Task 2), no trace in takeover (Task 3), labels unset (Task 1), orphans without explanation (Task 4), docs and proof on the real project (Task 7).
- **Added after the owner dropped compatibility limits:** coverage tables (Task 5) and code evidence (Task 6). Cross-spec aliases stay out: a guessed alias is a wrong link.
- **Type consistency:** `DEFAULT_COVERAGE_LABELS` (Task 1) is only used in `trace`; `MAX_REQ_DOCS` and `MAX_PLANS` (Task 2) only in takeover; the `trace` step (Task 3) calls the command as it is after Tasks 1 and 4.
- **Review Focus coverage:** index file (Task 2), more than 50 plans (Task 2), no specs (Task 3), old checkpoint (Task 3), word match (Task 4), empty labels (Task 1).
