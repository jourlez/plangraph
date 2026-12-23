# CI Speed and Audit Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut the pull request CI from about 10 minutes to about 6 and the release pull request from about 20.5 minutes to about 13, then close the confirmed findings of the 2026-12-23 audit. Both targets are estimates until Task 4 Step 10 measures them.

**Architecture:** Phase A removes the job that repeats the whole suite from ordinary pull requests, balances the shards with timings that CI records itself, splits the files and jobs that are then the longest, and keeps the job count within 20. Phase B fixes the audit findings one per task, each guarded by a repository-rule test so it cannot come back. The two phases are independent; Phase A ships first.

**Tech Stack:** Node 26 (`node:test`, custom test reporter), TypeScript 7 (erasable syntax only), GitHub Actions, Biome 2.6, knip, `gh` CLI.

**Spec:** There is no separate spec. The evidence below is the spec; every number was read from GitHub on 2026-12-23.

## Evidence

Pull request run 51342817055 (not a release), 608 s from creation to the last job:

| Job | Seconds | Note |
|---|---|---|
| portable tests on node 26.0.0, shard 2/4 | 588 | critical path; one test takes 326 s of it |
| portable tests, shards 3, 4, 1 | 435, 411, 275 | recorded weights say all four are equal (2,221 to 2,227) |
| solver, evals and icon tests, smoke (python 3.14) | 434 | three serial steps: 205 + 78 + 128 |
| unit tests, slices 4, 2, 1, 3 | 419, 411, 380, 345 | |
| mutation, slices 3, 2, 1 | 398, 340, 273 | |
| windows smoke | 212 | |
| everything else | under 80 each | |

Release pull request run 51347730052, 1,237 s:

- Windows shard 1/10 took 1,195 s; the other nine took 334 to 617 s.
- In shard 1 one test took 743 s: `there is no row cap on history: more than the 50,000 observation limit loads`. Three more took 303 s (`world A: the tester session on a 1500 ticket project`), 229 s (`3,000 ticket nodes build in well under the bound (prepared statement reused per table)`) and 201 s (`b) the alias is renamed`).
- Four Windows shards started 234 to 309 s late. The run had 34 jobs, so jobs waited for a free runner.

Causes:

1. **`compat` is the critical path and repeats the suite.** It runs the 690 files of the portable group again on Node 26.0.0: 1,709 job seconds on four runners, on every pull request. Its slowest shard (588 s) was the last job to finish.
2. **The shards are badly balanced.** The recorded weights of the four portable shards are equal (2,221 to 2,227 s) but the measured test runs were 263 to 576 s. The recorded seconds do not predict CI: `e2e-real-project` records 408 s and ran in 121 s on a developer Mac, `golden` records 317 s and ran in 60 s. The file is edited by hand, 21 test files have no entry and one entry names a file that is gone.
3. **One test is large but did not set the time alone.** `captures twice and compares equal` ran 326 s and had finished at 5 min 43 s into a shard that ran 9 min 35 s. On Windows one test ran 743 s of a shard of 1,195 s.
4. **With `compat` gone, the next longest are** the `slow` job (434 s: three serial steps of 205, 78 and 128 s), then the unit slices (345 to 419 s) plus the merge, the dry run and `green` behind them.
5. **Jobs wait for runners.** A pull request starts 21 jobs. GitHub's limits page gives 20 concurrent jobs on the Free plan (40 on Pro) and states no exemption for public repositories; the account's plan could not be read. Late starts of 234 to 309 s were observed only on the release pull request (34 jobs).
6. **Failures arrive late.** Of the last 13 `ci` runs, 3 failed: 2 at the merged coverage floor (about 8 minutes in) and 1 in `windows smoke` on `main` (run 51269424265): `test/consent-token.test.ts:233` asserts the consent hook answers in under 1500 ms and a Windows runner took longer.
7. **No check is required to merge.** The ruleset `protect main` holds only `deletion` and `non_fast_forward`; classic branch protection is off. A red pull request can be merged.

## Global Constraints

- Start from `origin/main` at `3852b8f7` (4.5.1). The local `dev` branch is one commit behind.
- No runtime dependency is added. Dev tools keep exact versions in `package-lock.json`.
- Every action in a workflow is pinned to a full commit SHA with the version in a comment (`test/workflows.test.ts` fails otherwise).
- TypeScript is erasable syntax only: no `enum`, no parameter properties, no namespaces.
- The check names `unit tests with coverage (ubuntu, node 26)` and `mutation` do not change (`test/workflows.test.ts` pins them; Task 11 makes them required).
- `test/ci-tests.test.ts` and `test/workflows.test.ts` pin the CI wiring. A workflow change updates them in the same commit.
- Commit messages carry no AI attribution of any kind.
- Coverage floors never go down: lines 99, branches 94, functions 98 merged; per file as in `scripts/coverage-floor.ts`.
- Do not run the whole CI more than once per task. Prove a task locally, push once.

## Review Focus

1. A test file crashes before any test reports: the timing reporter has no event for it. The refresh keeps its old weight. (Test in Task 1.)
2. A split or renamed test file is still named in `scripts/mutate.ts`, `NO_COVERAGE`, `POSIX_ONLY`, `WINDOWS_SMOKE` or the timings: the run names the missing file instead of silently testing less. (Test in Task 3.)
3. A contributor adds a test file with no timing entry: the failure message gives the exact command that fixes it. (Test in Task 1.)
4. A job that is now skipped on ordinary pull requests is a required check or is needed by `green`: the pull request would wait forever or record no tested tree. (Test in Task 4.)
5. A pull request from a fork: `release-scope` does not run there, so nothing that every pull request needs may depend on it. (Test in Task 4.)

---

## Phase A: CI wall time

### Task 1: Timings recorded by CI, one file per operating system

**Files:**
- Create: `scripts/timing-reporter.ts`, `scripts/refresh-timings.ts`, `scripts/test-timings-windows.json`
- Modify: `scripts/ci-tests.ts`, `scripts/coverage-shard.ts`, `.github/workflows/ci.yml`, `.github/workflows/windows.yml`, `CONTRIBUTING.md` (the paragraph on `scripts/test-timings.json`)
- Test: `test/timing-reporter.test.ts`, `test/ci-tests.test.ts`

**Interfaces:**
- Produces: `collect(events, root): Record<string, number>`; `mergeTimings(old, runs): Record<string, number>`; CLI flag `node scripts/ci-tests.ts GROUP --shard I/N --timings FILE`; artifacts named `timings-<linux|windows>-<job>-<shard>`.

- [ ] **Step 1: Write the failing tests** in `test/timing-reporter.test.ts`

```ts
test('collect takes the duration of each per-file summary, in whole seconds, keys sorted and relative', () => {
  const ev = [
    { type: 'test:summary', data: { file: '/r/test/b.test.ts', duration_ms: 2100 } },
    { type: 'test:summary', data: { file: '/r/test/a.test.ts', duration_ms: 10 } },
    { type: 'test:pass', data: { file: '/r/test/b.test.ts' } },
    { type: 'test:summary', data: { duration_ms: 9000 } },
  ];
  assert.deepEqual(collect(ev, '/r'), { 'test/a.test.ts': 1, 'test/b.test.ts': 3 });
  assert.deepEqual(Object.keys(collect(ev, '/r')), ['test/a.test.ts', 'test/b.test.ts']);
});
test('mergeTimings takes the largest value of the runs, keeps a file no run reported, drops a file that is gone', () => {
  const exists = (f: string) => f !== 'test/gone.test.ts';
  assert.deepEqual(
    mergeTimings({ 'test/a.test.ts': 5, 'test/crashed.test.ts': 40, 'test/gone.test.ts': 9 }, [{ 'test/a.test.ts': 7 }, { 'test/a.test.ts': 6, 'test/new.test.ts': 2 }], exists),
    { 'test/a.test.ts': 7, 'test/crashed.test.ts': 40, 'test/new.test.ts': 2 });
});
```

Add to `test/ci-tests.test.ts`:

```ts
test('at most 5 percent of the test files have no recorded time, and no entry names a missing file', () => {
  // for both scripts/test-timings.json and scripts/test-timings-windows.json (the Windows file is checked against the `windows` group)
  assert.ok(untimed.length <= files.length * 0.05, `run: node scripts/refresh-timings.ts <run id of a green ci run>\n${untimed.join('\n')}`); // a new file must not block its own first run
  assert.deepEqual(stale, [], 'run: node scripts/refresh-timings.ts <run id of a green ci run>');
});
```

- [ ] **Step 2: Run them, expect failure**

Run: `node --test test/timing-reporter.test.ts test/ci-tests.test.ts`
Expected: FAIL (module not found; 21 untimed, 1 stale).

- [ ] **Step 3: Implement `scripts/timing-reporter.ts`**

`export function collect(events: Iterable<{ type: string; data: { file?: string; duration_ms?: number } }>, root: string): Record<string, number>` takes the per-file `test:summary` events (with process isolation Node emits one per file, with `data.file` and `data.duration_ms`; the final cumulative one has no `file`), so hooks and helper-defined tests are counted. It uses `Math.ceil` on the seconds and POSIX separators. The default export is the `node:test` reporter: an async generator that buffers the events and yields one JSON document at the end, so `--test-reporter-destination=FILE` receives it. Before relying on it, run it on two test files and check that each gets one summary whose duration matches its wall time.

- [ ] **Step 4: Implement `scripts/refresh-timings.ts`**

`export function mergeTimings(old: Readonly<Record<string, number>>, runs: readonly Record<string, number>[], exists: (f: string) => boolean): Record<string, number>`. The CLI `node scripts/refresh-timings.ts RUN_ID` runs `gh run download RUN_ID --pattern 'timings-*' --dir TMP` with an argument list, merges the `timings-linux-*` documents into `scripts/test-timings.json` and the `timings-windows-*` ones into `scripts/test-timings-windows.json`, and prints how many entries changed. It exits 2 when the run has no timings artifact.

- [ ] **Step 5: Add `--timings FILE` to `scripts/ci-tests.ts`** (default `scripts/test-timings.json`; the file must be inside `scripts/`).

- [ ] **Step 6: Wire the workflows.** Every `node --test` step of `compat`, `macos`, `windows` and `windows-smoke` gains `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=./scripts/timing-reporter.ts --test-reporter-destination="$RUNNER_TEMP/timings.json"` and an `actions/upload-artifact` step (`if: always()`, `retention-days: 14`, `if-no-files-found: ignore`). `scripts/coverage-shard.ts run` passes the same two reporter pairs when `TIMINGS_OUT` is set. `windows.yml` passes `--timings scripts/test-timings-windows.json`.

- [ ] **Step 7: Seed both files.** Push the branch, wait for one green `ci` run and one `windows` run (`gh workflow run windows.yml --ref BRANCH`), then `node scripts/refresh-timings.ts RUN_ID` for each.

- [ ] **Step 8: Run the tests, expect pass**

Run: `node --test test/timing-reporter.test.ts test/ci-tests.test.ts test/workflows.test.ts`
Expected: PASS.

- [ ] **Step 9: Commit** `ci: test timings are recorded by CI, one file per operating system`

### Task 2: Minutes-long tests leave the ordinary pull request path

**Files:**
- Modify: `test/baseline.test.ts:16`, `test/helpers/posix-mode.ts`, the four test files that hold the Windows tests named in Evidence (find each by its exact title with `grep -rlF`)
- Test: `test/workflows.test.ts`

**Interfaces:**
- Consumes: the timings files of Task 1.
- Produces: `LARGE_INPUT: string | false` exported by `test/helpers/posix-mode.ts`; the environment variable `BASELINE_FULL`.

- [ ] **Step 1: Write the failing test** in `test/workflows.test.ts`

```ts
test('the double capture of test/baseline.test.ts runs only where BASELINE_FULL is set, which is the compat job', () => {
  assert.match(read('test/baseline.test.ts'), /process\.env\.BASELINE_FULL/);
  assert.match(jobText('ci.yml', 'compat'), /BASELINE_FULL: '1'/);
  assert.doesNotMatch(jobText('ci.yml', 'slow'), /BASELINE_FULL/);
});
```

- [ ] **Step 2: Run it, expect failure.**

- [ ] **Step 3: Gate the double capture.** The skip of `captures twice and compares equal` becomes `MAINTAINER_TOOL || (process.env.BASELINE_FULL ? false : 'two full captures take minutes: runs with BASELINE_FULL=1')`, and the `compat` test step sets `BASELINE_FULL: '1'`. Do not use `CI_SLOW`: that would move 326 s into the `slow` job and make it the new critical path.

- [ ] **Step 4: Check the coverage floor still holds without it.** Run `CI=true node scripts/test-coverage.ts --group coverage`. Expected: exit 0. If a floor fails, the uncovered lines are command paths only this capture reaches: add a direct test for each named file to the test file that owns it, and do not put the capture back.

- [ ] **Step 5: Skip the four large-input tests on Windows.** `LARGE_INPUT = IS_WINDOWS ? 'a large-input test of platform-independent logic: Linux and macOS prove it' : false`; each of the four tests gets `skip: LARGE_INPUT`. A test that does file identity, links, rename or locking does not qualify: if one of the four does, split the platform part out into a small-input test and skip only the large-input part.

- [ ] **Step 6: Run** `node --test test/workflows.test.ts test/ci-tests.test.ts`. Expected: PASS.

- [ ] **Step 7: Commit** `test: the double capture runs in compat, and the large-input tests skip Windows`

### Task 3: Split the files that are still too long

**Files:**
- Modify and split: the files the budget test names. Expected from today's evidence: the long files among `e2e-real-project`, `hostile-fuzz`, `hardening-fuzz-1.0`, `commands`, `golden`, `graph-views`, `packaging`. The CI timings of Task 1 decide, not this list.
- Modify: `scripts/mutate.ts` (test file names per mutant), `scripts/ci-tests.ts` (the name lists), `scripts/related-tests.ts` (`SMOKE`)
- Test: `test/ci-tests.test.ts`

**Interfaces:**
- Consumes: the timings files of Task 1.
- Produces: parts named `test/<name>-2.test.ts`, `test/<name>-3.test.ts`; the first part keeps the original name. Shared setup moves to `test/helpers/<name>-shared.ts`.

- [ ] **Step 1: Write the tests** in `test/ci-tests.test.ts`

```ts
test('no test file of the coverage group has more than 120 recorded seconds on Linux, none of the windows group more than 240 on Windows', () => {
  assert.deepEqual(overLinux, []);   // [file, seconds] pairs from scripts/test-timings.json
  assert.deepEqual(overWindows, []); // from scripts/test-timings-windows.json
});
test('every test file named in NO_COVERAGE, POSIX_ONLY, WINDOWS_SMOKE and the mutant list of scripts/mutate.ts exists', () => {
  assert.deepEqual(missing, []);
});
```

- [ ] **Step 2: Run them.** Expected: the budget test fails and names the files to split; the second passes (it is the guard for the split). If the budget test passes, the CI timings show no file needs splitting: commit the two tests and stop.

- [ ] **Step 3: Split one file at a time** into parts of at most 100 recorded seconds. Move whole `test()` blocks; change no assertion. Tests that share state built by an earlier test are split only where the state is rebuilt. After each file, the old and new parts report the same number of passing tests (`ℹ pass`) as before.

- [ ] **Step 4: Update the names.** Every mutant in `scripts/mutate.ts` that lists a split file lists the part that kills it (`npm run mutate -- --files <lib file>`; expected: all killed). `SMOKE` in `scripts/related-tests.ts` matches `golden` and its parts.

- [ ] **Step 5: Refresh the timings and run** `node --test test/ci-tests.test.ts`. Expected: PASS.

- [ ] **Step 6: Commit** `test: the longest test files are split so no file sets the wall time of a shard`

### Task 4: Twenty jobs per pull request, none repeated

**Files:**
- Modify: `.github/workflows/ci.yml`, `scripts/coverage-shard.ts`
- Test: `test/workflows.test.ts`

**Interfaces:**
- Consumes: balanced shards from Tasks 1 to 3.

The job list of an ordinary pull request after this task (20 jobs start at once; `unit`, `mutation`, `release-dry-run` and `green` start later):

| Job | Now | After |
|---|---|---|
| `unit-shard` | 4 | 6 |
| `compat` | 4 | 0 on ordinary pull requests; 4 on release pull requests, pushes to `main`, weekly |
| `slow` | 2 (by Python) | 3 legs: `nocoverage`, `timing`, `slow` |
| `mutation-shard` | 3 | 4 |
| `floor` | 3 | 1 |
| `static`, `macos-smoke`, `windows-smoke`, `secrets`, `release-scope` | 5 | 5 |
| `floor-smoke` | 0 | 1 |

- [ ] **Step 1: Write the failing tests** in `test/workflows.test.ts`

```ts
test('an ordinary pull request starts at most 20 jobs at once', () => { assert.ok(initialJobs('pull_request', { release: false }) <= 20); });
test('every job that green needs either runs on every same-repository pull request or green accepts it skipped', () => { /* compat: skipped is accepted, failure and cancelled are not */ });
test('no job that runs on a fork pull request needs release-scope', () => { /* release-scope has a same-repository if: */ });
test('the unit slices fail on a Node runtime warning', () => { /* the unit-shard step sets NODE_OPTIONS with --redirect-warnings and tests the file is empty */ });
```

`initialJobs` counts matrix entries of the jobs with no `needs` whose `if:` holds for the event.

- [ ] **Step 2: Run them, expect failure.**

- [ ] **Step 3: `unit-shard`:** matrix `shard: [1, 2, 3, 4, 5, 6]`, `run I/6`, and the runtime-warning check of `compat` (the `NODE_OPTIONS: --redirect-warnings=...` environment and the `-s` test on the file). Update the two comments that say 4.

- [ ] **Step 4: `compat`:** `needs: release-scope` and `if: ${{ !cancelled() && (github.event_name != 'pull_request' || needs.release-scope.outputs.release == 'true') }}`. `green` gets `if:` that accepts `needs.compat.result` of `success` or `skipped` and requires `success` of every other need.

- [ ] **Step 5: `floor-smoke`:** one job on `ubuntu-26.04`, Node `26.0.0`, `astral-sh/setup-uv` as in `macos-smoke`, `npm run smoke`. This keeps a floor-Node proof on every pull request.

- [ ] **Step 6: `floor`:** one job; the two existing checks become a script step run three times, after `actions/setup-node` for `18`, `20.9.0` and `24.22.3` in turn.

- [ ] **Step 7: `slow`:** matrix `leg: [nocoverage, timing, slow]`, each leg one of the three existing steps. `npm run smoke` and the hostile working directory step run in the `nocoverage` leg; that leg runs `npm run smoke` a second time with `UV_PYTHON: '3.10'`.

- [ ] **Step 8: `mutation-shard`:** matrix `shard: [1, 2, 3, 4]`, `--shard I/4`.

- [ ] **Step 9: Run** `node --test test/workflows.test.ts test/ci-tests.test.ts` and `actionlint`. Expected: PASS, no finding.

- [ ] **Step 10: Push once and measure.** `gh run view RUN --json createdAt,jobs`. Target: the last job completes about 360 s after `createdAt` and no job starts more than 30 s late. If it is over 420 s, name the last job to finish and split or rebalance that one before closing the task. If jobs still start late, read the plan of the account in Settings, Billing: the job count here assumes a limit of 20. Record the numbers in the commit message.

- [ ] **Step 11: Commit** `ci: 20 jobs per pull request; the floor-Node repeat of the suite runs on release pull requests, main and weekly`

### Task 5: The two late failure classes

**Files:**
- Create: `scripts/push-coverage.ts`
- Modify: `lefthook.yml`, `CONTRIBUTING.md`
- Test: `test/push-coverage.test.ts`, `test/lefthook-env.test.ts`

**Interfaces:**
- Consumes: `belowFloor`, `formatBelowFloor`, `FLOOR` from `scripts/coverage-floor.ts`.
- Produces: `pushedBelowFloor(lcov: string, pushed: readonly string[]): string[]`.

- [ ] **Step 1: Write the failing test**

```ts
test('pushedBelowFloor names only pushed lib, src and mcp files whose own coverage is under the per-file floor', () => {
  assert.deepEqual(pushedBelowFloor(LCOV, ['lib/low.ts', 'lib/high.ts', 'docs/x.md']), ['lib/low.ts']); // LCOV: low.ts 50% lines, high.ts 100%, other.ts 10% (not pushed)
});
```

- [ ] **Step 2: Run it, expect failure.**

- [ ] **Step 3: Implement.** The pre-push command runs the related tests with `--experimental-test-coverage --test-reporter=lcov` into a temporary file and calls `scripts/push-coverage.ts`. It prints one line per file under the floor and exits 0 when `scripts/related-tests.ts` capped the list (its stderr line says so), since a capped run cannot prove a miss; otherwise it exits 1.

- [ ] **Step 4: Fix the Windows flake** (run 51269424265). `test/consent-token.test.ts:233` asserts `Date.now() - t0 < 1500` around a spawned Node process. Read the hook's real timeout from `hooks/hooks.json` and assert under that value instead of 1500 ms; the comment names the run. A speed bound belongs in a `*-timing.test.ts` file, not in an end-to-end test on a shared runner.

- [ ] **Step 5: Run** `node --test test/push-coverage.test.ts test/lefthook-env.test.ts`. Expected: PASS.

- [ ] **Step 6: Commit** `hooks: pre-push names a pushed file under its coverage floor before CI does`

---

## Phase B: audit findings

### Task 6: Local gates survive a worktree inside the repository

**Files:**
- Modify: `.gitignore`, `biome.json`, `knip.json`
- Test: `test/governance.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
test('.claude/ is ignored by git, biome and knip', () => {
  assert.match(fs.readFileSync('.gitignore', 'utf8'), /^\.claude\/$/m);
  assert.ok(biome.files.includes.includes('!.claude'));
  assert.ok(knip.ignore.includes('.claude/**'));
});
```

- [ ] **Step 2: Run it, expect failure.**

- [ ] **Step 3: Add the three entries.** In `biome.json` the entry is `"!.claude"` in `files.includes` (reproduced on Biome 2.6.10: the nested-root error without it, exit 0 with it).

- [ ] **Step 4: Verify with the worktree present:** `npm run lint:check && npm run knip`. Expected: both exit 0 (today: `Found a nested root configuration`, and 78 knip findings inside `.claude/worktrees/`).

- [ ] **Step 5: Commit** `chore: lint and knip ignore .claude/, so a worktree there cannot break the local gates`

### Task 7: No library file over 900 lines

**Files:**
- Modify: `lib/integrations/superpowers.ts` (1,448 lines) into files of at most 500 lines under `lib/integrations/superpowers/`, split by responsibility; the original file re-exports the same public names, so no importer changes
- Test: `test/governance.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
test('no file under lib/, src/ or mcp/ has more than 900 lines', () => { assert.deepEqual(over900, []); });
```

- [ ] **Step 2: Run it, expect failure** naming `lib/integrations/superpowers.ts`.

- [ ] **Step 3: Split.** Move code without changing it. Update the mutants of `scripts/mutate.ts` that name the file.

- [ ] **Step 4: Run** the tests `node scripts/related-tests.ts --all lib/integrations/superpowers.ts` prints, and `npm run knip`. Expected: PASS, clean.

- [ ] **Step 5: Commit** `refactor: the superpowers integration is split by responsibility`

### Task 8: Static security analysis

**Files:**
- Create: `.github/workflows/codeql.yml`, `.github/workflows/scorecard.yml`
- Modify: `SECURITY.md` (the supply chain section)
- Test: `test/workflows.test.ts`

- [ ] **Step 1: Add the two workflows.** CodeQL: language `javascript-typescript`, on push to `main` and weekly, `security-events: write` on the job only. Scorecard: on push to `main` and weekly, results published as SARIF. Neither runs on pull requests, so the 20-job limit of Task 4 holds. Resolve each action's latest release to its commit SHA with `gh api repos/OWNER/REPO/git/ref/tags/TAG` and pin it.

- [ ] **Step 2: Run** `node --test test/workflows.test.ts` and `actionlint`. Expected: PASS.

- [ ] **Step 3: After the first run on `main`,** read the alerts with `gh api repos/jourlez/plangraph/code-scanning/alerts`. Fix each real one in this task; dismiss a false one with its reason.

- [ ] **Step 4: Commit** `ci: CodeQL and OpenSSF Scorecard on main and weekly`

### Task 9: Formatter on

This task changes most lines of the repository and goes last, alone in its pull request, with no other change in flight.

**Files:**
- Modify: `biome.json`, every source file (by the tool), `scripts/mutate.ts`, `.git-blame-ignore-revs` (create), `CONTRIBUTING.md`
- Test: `test/governance.test.ts`

- [ ] **Step 1: Enable** `"formatter": { "enabled": true, "lineWidth": 160, "indentStyle": "space", "indentWidth": 2 }` and run `npm run lint:fix`. The commit holds the tool's output and nothing else.

- [ ] **Step 2: Repair what reads source as text.** `npm run mutate -- --dry-run` exits 2 on a mutation whose search text no longer matches: update each one to the reformatted text. Then run `npm test`; a test that quotes a source line gets the new text.

- [ ] **Step 3: Pin it:** `assert.equal(biome.formatter.enabled, true)` in `test/governance.test.ts`; add the formatting commit's SHA to `.git-blame-ignore-revs`.

- [ ] **Step 4: Run** `npm run validate`. Expected: exit 0.

- [ ] **Step 5: Commit** in two commits: the tool's output, then the repairs and the pin.

### Task 10: Known issues are written down

**Files:**
- Modify: `KNOWN_ISSUES.md`, `CHANGELOG.md`

- [ ] **Step 1: Add one entry, with the six fields the file's header asks for, for each of:** a single maintainer reviews every change (`.github/CODEOWNERS`); no third-party security review; the Azure client is tested against recorded fixtures only (`lib/fetch/az.ts`); `engines.node` is `>=26.0` (an owner decision, not changed here).

- [ ] **Step 2: Run** `node --test test/readme.test.ts test/governance.test.ts test/public-clean.test.ts`. Expected: PASS.

- [ ] **Step 3: Commit** `docs: the open limits of the project are listed in KNOWN_ISSUES.md`

### Task 11: CI is required to merge

This changes a repository setting. Show the owner the exact rule and get a yes before applying it.

**Files:**
- Modify: the GitHub ruleset `protect main`; `CONTRIBUTING.md`

- [ ] **Step 1: After Task 4 is on `main`,** list the check names of a green pull request: `gh pr checks <number>`.

- [ ] **Step 2: Ask the owner,** naming the checks: `unit tests with coverage (ubuntu, node 26)`, `mutation`, `typecheck, lint, knip, shellcheck, actionlint, package contents, plugin layout`, the three `slow` legs, `windows smoke (the platform-specific tests, one job)`, `macos smoke (BSD userland, one job)`, `gitleaks`. No job that can be skipped is in the list.

- [ ] **Step 3: On yes,** add the `required_status_checks` rule to the ruleset and verify with `gh api repos/jourlez/plangraph/rules/branches/main -q '.[].type'`. Expected: the list holds `required_status_checks`.

- [ ] **Step 4: Commit** `docs: the checks a pull request needs before it can merge`

## Not in this plan

- `noUncheckedIndexedAccess`: already on for `lib`, `src` and `mcp` through `tsconfig.prod.json`; only tests are without it.
- `process.exit` in `lib/`: there is none; the audit matched comments.

- Turning on `noCommaOperator` and `noAssignInExpressions`: after Task 9 the dense lines are wrapped, and the rewrite would touch thousands of expressions for no change in behaviour.
- Lowering the Node floor: an owner decision.
- Paying for larger runners or a higher job limit: Task 4 fits the present limit.
