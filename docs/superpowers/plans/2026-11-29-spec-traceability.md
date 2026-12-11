# Spec Traceability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let plangraph turn a project's acceptance-criteria lists into requirement nodes and link each plan task to the criteria it says it covers, so a spec-to-plan coverage report is one command.

**Architecture:** Three additive changes, then one command that joins them. The plan parser accepts hyphenated task ids and records per-task `coverage` refs; the requirements parser emits criterion nodes (`kind: free` plus a new optional `ref` field); a new `ingest trace` form resolves refs to requirement nodes and writes `satisfies` links. No new command word, no new enum value, no format version bump.

**Tech Stack:** Node 26, TypeScript run directly by node (no build step), `node:test`, biome, no new dependencies.

**Spec:** docs/superpowers/specs/2026-11-29-spec-traceability-design.md

## Global Constraints

- Minor release only: add optional fields and new forms; never add a value to an existing enum and never change what an existing field means (`docs/STABILITY.md`). A 2.0.2 reader must read, and keep, a directory written by this change.
- Requirement `kind` stays one of `ears`, `gherkin`, `free`; criteria use `free`.
- Plan task ids stay at most 24 characters (`LIMITS.idChars`), keys stay `sp:<slug>/<id>`.
- Text from plans and specs is untrusted data: capped, sanitized and never executed; `source` never holds a URL.
- Commands stay at thirteen words; the new behaviour is the form `ingest trace`, defined once in the registry (`src/commands/ingest.ts`) and covered by `test/alignment.test.ts`.
- Writes go through the store lock (`updateNodes` in `lib/ingest/write.ts`, `withNodes` in `lib/store2/nodes.ts`); re-running any ingest on unchanged input writes nothing.
- No personal data, company names, home paths or tokens in any file, fixture, commit or test; fixtures use invented module names.
- Commits: `<type>(<scope>): <subject>`; never add an AI co-author trailer.
- Gate before every commit: `npm run typecheck`, `npm run lint:check`, and the task's own tests; before the last task, `npm test`.

## Review Focus

- A criterion id repeated in two specs (`CA1` in both) must never collide or merge; each keeps its own node.
- A spec with 0 recognizable criteria must say so (a warning line), not report success.
- A task whose coverage line is `none directly (enabling: ...)` must not be reported as uncovered or unresolved.
- A ref that matches two criteria must write no link and be listed as ambiguous, not pick one.
- Re-running `ingest requirements` after a criterion sentence is reworded must keep the node id and update the text.
- A numeric range such as `CA7–CA9` with an absurd bound (`CA1–CA99999999`) must be capped, not expand to millions of ids.
- A table row with a pipe inside backticks, an empty text cell, or Windows line endings must not produce a junk criterion.

---

### Task 1: Hyphenated task ids

**Files:**
- Modify: `lib/integrations/superpowers.ts` (`ID` at line 67, `scanId`, `taskHeading` at line 105, `RX.taskRef` at line 143)
- Create: `test/fixtures/superpowers/hyphen-ids-plan.md`
- Test: `test/superpowers-ingest.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `parsePlan(text, name)` accepts `### Task GEN-1:`; `SpTask.id` may contain `-`; `Consumes: Task GEN-1` resolves to an `sp_needs` edge; keys are `sp:<slug>/GEN-1`.

- [ ] **Step 1: Write the failing tests** in `test/superpowers-ingest.test.ts`: `parsePlan accepts hyphenated task ids` (fixture has `### Task GEN-1:` and `### Task GEN-2:` with `Consumes: Task GEN-1`; assert ids `['GEN-1','GEN-2']` and one `sp_needs` edge GEN-2 to GEN-1); `a hyphenated id still needs a digit` (`### Task A-B:` is not a task); `an id over 24 characters is refused` (existing behaviour, now with hyphens); `a trailing hyphen is not part of the id` (`### Task GEN-1-: x` is not a task).
- [ ] **Step 2: Run** `node --test test/superpowers-ingest.test.ts`. Expected: the new tests FAIL (`no Task headings`).
- [ ] **Step 3: Extend the id grammar** in `lib/integrations/superpowers.ts`: an id is alphanumeric runs joined by single `.` or `-`, starting and ending alphanumeric. Change `scanId` (linear scan, no backtracking regex) and `ID`/`RX.taskRef` together so heading, reference and key validation agree.
- [ ] **Step 4: Run** `node --test test/superpowers-ingest.test.ts test/superpowers-layouts.test.ts test/mutation-kills-plan-golden.test.ts`. Expected: PASS, golden files unchanged.
- [ ] **Step 5: Commit** `fix(plan): accept hyphenated task ids such as GEN-1`.

### Task 2: Criterion parsing

**Files:**
- Modify: `lib/ingest/requirements.ts`
- Create: `test/fixtures/ingest/criteria-es.md`, `test/fixtures/ingest/criteria-en.md`
- Test: `test/ingest-requirements.test.ts`

**Interfaces:**
- Consumes: `newId` from `lib/store2/layout.ts`; `cleanSource` from `lib/ingest/adr.ts`.
- Produces: `parseRequirementsDoc(text: string, path: string, opts?: CriteriaOpts): RequirementsResult` where `interface CriteriaOpts { headingPattern?: string; idPattern?: string }` and defaults are exported as `DEFAULT_CRITERIA: Required<CriteriaOpts>`; nodes from criteria have `kind: 'free'`, `ref`, `text`, `status: 'proposed'`, `source: '<path>#<anchor>'`; `RequirementsResult.problems` gains code `NO_CRITERIA` when the document has a criteria heading and 0 rows.

- [ ] **Step 1: Write the failing tests** in `test/ingest-requirements.test.ts`: `bullet criteria in Spanish become nodes with ref` (fixture lines `- **CA1 (H1).** Dado que ...`, `- CA2 (H1): ...`, `- **CA3 (H2):** ...`; assert refs `['CA1','CA2','CA3']`, each `kind === 'free'`, text without the id prefix); `table criteria use the first column as ref and the second as text` (including `PAT-CA1`); `the id seed is the H1 slug plus the ref` (assert `id === newId('requirement', 'slug-of-h1/CA1')`); `the same ref in two documents gives two ids`; `rewording a criterion keeps its id`; `a criteria heading with no rows reports NO_CRITERIA`; `a CRLF table and an empty text cell yield no junk node`; `English "Acceptance criteria" works with idPattern override 'AC-\\d+'`; `an invalid idPattern (unterminated group) falls back to the default and reports BAD_PATTERN`.
- [ ] **Step 2: Run** `node --test test/ingest-requirements.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** the criteria pass in `lib/ingest/requirements.ts`: track the H1 slug; when the current heading matches `headingPattern` (compiled once, case-insensitive, length-capped at 200), parse bullet and table rows whose first token matches `^(?:idPattern)`; skip separator rows (`| --- |`), header rows and empty text; cap text with the existing `TEXT_MAX`. User patterns are compiled in a `try`, rejected when longer than 200 characters. The existing EARS, Gherkin and `Requirements`-bullet behaviour and ids must not change (the old tests are the guard).
- [ ] **Step 4: Run** `node --test test/ingest-requirements.test.ts test/ingest-adr.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ingest): parse numbered acceptance criteria into requirement nodes`.

### Task 3: The `ref` field in the format

**Files:**
- Modify: `lib/schema.ts` (requirements validator, line 64), `lib/store2/check.ts` (`schemaProblem`, requirement branch), `lib/extras.ts` (`ExtraRequirement`, the requirement mapping), `docs/FORMAT.md` (requirement section)
- Test: `test/ingest-requirements.test.ts`, `test/store2-check.test.ts` (use the existing store2 check test file; find it with `ls test | grep check`)

**Interfaces:**
- Consumes: Task 2's nodes carrying `ref`.
- Produces: `ref` is an optional string of 1 to 64 characters matching `^[A-Za-z0-9][A-Za-z0-9._-]*$`; `ExtraRequirement.ref?: string`; an unknown newer field is still preserved.

- [ ] **Step 1: Write the failing tests:** `check accepts a requirement with ref`; `check reports BAD_SCHEMA for ref 42 (number) and for ref over 64 characters`; `an older-style requirement without ref still passes`; `loadExtras exposes ref`.
- [ ] **Step 2: Run** those tests. Expected: FAIL (`ref` unknown to `ExtraRequirement`; the bad values pass).
- [ ] **Step 3: Add `ref` validation** in both `lib/schema.ts` (`optStr` plus the pattern) and `lib/store2/check.ts` so the two checks agree, expose it in `lib/extras.ts`, and add one paragraph to `docs/FORMAT.md` stating `ref` is optional and `schema_version` is not bumped.
- [ ] **Step 4: Run** `node --test test/ingest-requirements.test.ts test/store2-check.test.ts test/flow-rtm.test.ts` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(format): optional ref on requirement nodes`.

### Task 4: Config keys and the `ingest requirements` wiring

**Files:**
- Modify: `src/commands/ingest.ts` (`requirements`), `lib/schema.ts` or the config reader named in `test/config-read.test.ts` (find the reader with `grep -n "ref_heading" lib/*.ts src/**/*.ts`), `templates/` config template if one lists keys (`ls templates`)
- Test: `test/ingest-requirements-command.test.ts` (create; model it on `test/ingest-docs-command.test.ts`)

**Interfaces:**
- Consumes: `parseRequirementsDoc(text, path, opts)` and `DEFAULT_CRITERIA` from Task 2; the config reader.
- Produces: `config.json` section `"requirements": { "criteria_heading": string, "id_pattern": string }` (both optional); `ingest requirements DOC` prints one extra line `NO_CRITERIA <path>` or `BAD_PATTERN` for the problems of Task 2.

- [ ] **Step 1: Write the failing command tests** (temp plan dir, as the docs command test does): `ingest requirements reads criteria with the defaults`; `config requirements.id_pattern overrides the id`; `a bad pattern in config prints BAD_PATTERN and still ingests the other kinds`; `re-running writes nothing (same N)`; `a Spanish spec with a criteria table reports created N`.
- [ ] **Step 2: Run** `node --test test/ingest-requirements-command.test.ts`. Expected: FAIL.
- [ ] **Step 3: Read the optional config section** through the existing config reader (follow the pattern `ref_heading` uses; unknown keys stay preserved) and pass it into `parseRequirementsDoc` in `requirements()` of `src/commands/ingest.ts`.
- [ ] **Step 4: Run** `node --test test/ingest-requirements-command.test.ts test/config-read.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ingest): requirements reads criteria and the config section that tunes them`.

### Task 5: Per-task spec coverage in the plan parser

**Files:**
- Modify: `lib/integrations/superpowers.ts` (`RX`, `SpTask`, the task body scan)
- Create: `test/fixtures/superpowers/coverage-plan.md`
- Test: `test/superpowers-ingest.test.ts`

**Interfaces:**
- Consumes: Task 1's hyphenated ids; `DEFAULT_CRITERIA.idPattern` from Task 2.
- Produces: `SpTask.coverage: string[]` (sorted, unique refs) and `SpTask.enabling: boolean`; `ParsedPlan.specPaths: string[]` (repo paths found on the plan's `**Spec:**` line, `docs/...md` tokens only); `export function expandCoverage(line: string, idPattern?: string): { refs: string[]; enabling: boolean; capped: boolean }` (pure, linear-time).

- [ ] **Step 1: Write the failing tests:** `expandCoverage('H1, H5; CA3, CA10, CA52')` returns refs `['CA10','CA3','CA52']` (human story ids `H*` are ignored); `'LIC-CA3, LIC-CA4'` keeps the prefix; `'CA7–CA9'` and `'CA7-CA9'` expand to 7,8,9; `'LIC-CA3–LIC-CA5'` expands with the prefix; `'CA1–CA99999999'` returns `capped: true` with at most 200 refs; `'none directly (enabling: H8)'` returns `enabling: true`, no refs; `parsePlan` fills `coverage` for a task and `specPaths` from `**Spec:** docs/specs/a.md, docs/specs/b.md`; a plan without coverage lines yields empty arrays and is otherwise byte-identical in its other output (golden test).
- [ ] **Step 2: Run** `node --test test/superpowers-ingest.test.ts`. Expected: FAIL (`expandCoverage` not exported).
- [ ] **Step 3: Implement `expandCoverage`** as a token scan (no nested quantifiers) and read `**Spec coverage:**` lines inside the task body and `**Spec:**` on the plan header in `parsePlan`.
- [ ] **Step 4: Run** `node --test test/superpowers-ingest.test.ts test/superpowers-layouts.test.ts test/mutation-kills-plan-golden.test.ts test/superpowers-ingest-timing.test.ts`. Expected: PASS; the timing test proves the scan stays linear.
- [ ] **Step 5: Commit** `feat(plan): record per-task spec coverage and the spec paths of a plan`.

### Task 6: `ingest trace`

**Files:**
- Create: `lib/ingest/trace.ts`, `test/ingest-trace.test.ts`
- Modify: `src/commands/ingest.ts` (form, summary text, options `dry-run`), `lib/ingest/write.ts` only if a link writer is needed

**Interfaces:**
- Consumes: `parsePlan`/`expandCoverage` (Task 5), requirement nodes with `ref` and `source` (Tasks 2 and 3), the plan files named by each ticket's `refs.plans`, the link writer used by `record link` for `satisfies` (find it with `grep -n "satisfies" lib/store2/*.ts lib/planstore.ts`; if none exists, write rows through the same transaction `ingestPlan` uses for `touches`).
- Produces: `export function resolveTrace(input: { tasks: {key: string; plan: string; coverage: string[]; enabling: boolean; specPaths: string[]}[]; requirements: {id: string; ref?: string; source?: string}[] }): { links: {from: string; to: string}[]; unresolved: {key: string; ref: string}[]; ambiguous: {key: string; ref: string; candidates: string[]}[]; coveredRequirements: number; totalRequirements: number; enablingTasks: number }` (pure); `plangraph ingest trace [--dry-run]` prints `traced L link(s), U unresolved, A ambiguous; covered C of T requirement(s)` then up to 20 `UNRESOLVED key ref` / `AMBIGUOUS key ref` lines, each fenced as untrusted text where it prints plan text; exit 0.

- [ ] **Step 1: Write the failing tests** for `resolveTrace`: `a bare ref resolves inside the specs the plan names`; `the same bare ref in another spec is not linked`; `a prefixed ref resolves to the unique criterion with that ref`; `two criteria with one ref are ambiguous and write no link`; `an unknown ref is unresolved`; `an enabling task is counted, not unresolved`; `a task with a ref in two named specs is ambiguous`; and command tests: `--dry-run writes nothing and prints the same summary`; `a real run writes satisfies links with why coverage and a second run writes none`; `docs build rtm shows covered and orphan counts that match the summary`; `a missing plan file prints PLAN_MISSING and continues`.
- [ ] **Step 2: Run** `node --test test/ingest-trace.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `resolveTrace`** as a pure join over two maps (`ref` to requirements grouped by spec path, and prefixed `ref` to all), then the command in `src/commands/ingest.ts`: load requirements and tickets, parse each referenced plan once, call `resolveTrace`, and unless `--dry-run` write the links in one store transaction, replacing earlier `why: "coverage"` links of the same tickets so a changed plan drops stale links. Register the form in the `ingest` summary string.
- [ ] **Step 4: Run** `node --test test/ingest-trace.test.ts test/flow-rtm.test.ts test/alignment.test.ts` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ingest): trace plan task coverage to requirement nodes as satisfies links`.

### Task 7: Docs, skills and changelog

**Files:**
- Modify: `docs/INTEGRATIONS.md` (superpowers plan fields: `Spec coverage`, hyphenated ids; requirement ingest: criteria), `docs/GETTING-STARTED.md` (one short paragraph), `docs/HANDOFF.md` (section 6 playbook B and the red-flag table: criteria not parsed, run `ingest trace`), `skills/setup/references/takeover.md` and `skills/setup/references/import.md` (after requirements and plans, run `ingest trace --dry-run`, then ask), `skills/plan/` reference that mentions requirement coverage, `CHANGELOG.md` under `[Unreleased]`
- Test: `test/alignment.test.ts`, `test/claude-validate.test.ts`

**Interfaces:**
- Consumes: the behaviour of Tasks 1 to 6.
- Produces: documents that name only commands and flags that exist; the changelog entry lists Fixed (hyphenated ids) and Added (criteria, `ref`, `ingest trace`, config section).

- [ ] **Step 1: Write the failing check:** run `node --test test/alignment.test.ts test/claude-validate.test.ts` after adding `ingest trace` to one skill reference first; Expected: PASS or a named mismatch. Fix any mismatch it names (this task's tests are the existing alignment tests plus `npm run lint:sh`).
- [ ] **Step 2: Edit the documents** listed above; each states the criterion shapes (bullet and table), the default patterns, the `config.json` keys, the `Spec coverage` line, and the dry-run-first order.
- [ ] **Step 3: Run** `node --test test/alignment.test.ts test/claude-validate.test.ts test/contract.test.ts` and `npm run lint:check`. Expected: PASS.
- [ ] **Step 4: Commit** `docs: spec traceability in the setup and plan flows`.

### Task 8: Prove it end to end, then release

**Files:**
- Create: `test/fixtures/trace-project/` (two invented Spanish specs with 6 criteria, one duplicate `CA1`, two plans: one with hyphenated ids and a range, one with an enabling task), `test/trace-e2e.test.ts`
- Modify: `package.json` and `CHANGELOG.md` (version to 2.1.0, dated), `docs/LAUNCH.md` only if it lists the release gate

**Interfaces:**
- Consumes: everything above.
- Produces: one test that runs the whole path in a temp repository: `setup init`, `ingest requirements` per spec, `ingest plan` per plan, `maintain build`, `ingest trace --dry-run`, `ingest trace`, `docs build`, then asserts the summary line, the rtm orphan count and that a second `ingest trace` writes nothing.

- [ ] **Step 1: Write the failing e2e test** with exact expected numbers from the fixture (state them in the test: links, unresolved 1, ambiguous 1, covered 5 of 6).
- [ ] **Step 2: Run** `node --test test/trace-e2e.test.ts`. Expected: PASS once Tasks 1 to 6 are merged; if not, the failure names the task to fix.
- [ ] **Step 3: Run the whole gate:** `npm run typecheck && npm run lint:check && npm test`. Expected: all PASS; report the counts.
- [ ] **Step 4: Real-project check (read-only, no commits there).** Copy a project that has Spanish specs and plans into a temp directory (the owner names it), run the Task 4 and Task 6 commands with `--dry-run`, and record in the changelog entry only counts (criteria found, tasks traced, unresolved, ambiguous), never names or paths. Expected: complementos-style plans with `GEN-1` ids ingest; the covered fraction is reported.
- [ ] **Step 5: Bump** `package.json` to `2.1.0`, finalize the `CHANGELOG.md` entry, and commit `release: 2.1.0 spec traceability`. Do not push, tag or publish; the owner does that.

---

## Self-review

- **Spec coverage:** problem 1 is Tasks 2 to 4; problem 2 is Tasks 5 and 6; problem 3 is Task 1; reporting is checked in Task 6 (rtm) and Task 8; docs and skills are Task 7; non-goals respected (no new command word, no fuzzy matching, no Jira writes).
- **Type consistency:** `CriteriaOpts` and `DEFAULT_CRITERIA` are defined in Task 2 and used in Tasks 4 and 5; `expandCoverage` and `SpTask.coverage/enabling`, `ParsedPlan.specPaths` are defined in Task 5 and consumed in Task 6; `ref` is defined in Task 3 and read in Task 6.
- **Review Focus coverage:** collision (Task 2), zero-criteria (Tasks 2 and 4), enabling task (Tasks 5 and 6), ambiguity (Task 6), reword keeps id (Task 2), range cap (Task 5), junk table rows (Task 2).
- **Proportion:** each task names signatures, test names and values; bodies are left to the implementer except the two places the signatures do not decide (linear scan, replace-stale-links).
