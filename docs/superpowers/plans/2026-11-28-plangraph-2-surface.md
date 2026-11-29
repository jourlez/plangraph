# plangraph 2.0 Surface Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace 61 commands and 11 skills with 13 commands, 7 read-only MCP tools and 5 skills that share one registry, with every old name deleted.

**Architecture:** The command registry (`src/registry.ts`) is the single core. It gains multi-token keys (up to three tokens, longest match wins) and a derived `risk`. Merged commands (`ticket`, `status`, `check`, `forecast`) are thin handlers that delegate to the existing handler functions, which stay as internal modules but are no longer registered under old names. The MCP server and the skills are adapters checked against the registry by an alignment test.

**Tech Stack:** Node 26 type stripping (erasable TypeScript, `.ts` import extensions), `node:test`, `node:sqlite`, biome, lefthook, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-11-28-plangraph-2-surface-design.md` (the old-to-new table there is the authoritative rename map).

## Global Constraints

- Node floor 26.0; `export PATH=$(ls -d ~/.nvm/versions/node/v26*/bin | tail -1):$PATH` in every shell.
- Erasable TypeScript only (no enums, no namespaces), `.ts` extensions in imports.
- Per-file CI floor: 90% lines and 85% branches; global 95% branch, 98% function. New `src` files need tests that cover them.
- Old command and skill names appear nowhere after Task 9 (source, tests, docs, skills, hooks, workflows, evals) except the CHANGELOG migration table and `docs/research/` history. No alias, no tombstone hint.
- Plan data format (`format.json`) does not change. Exit codes and the `--json` v2 envelope keep their meaning.
- Commits: author `jourlez` with the GitHub noreply email, never a `Co-Authored-By` or any AI trailer. Never write a token, email, home path, company or person name into a file.
- No polling or sleep loops; wait for background jobs by notification. Never run a broad `pkill`.
- Work on branch `v2`. Do not push or merge until Task 13.

## Review Focus

- A two- or three-token key shadowing a one-token form: `flow next` (no `flow next` key, falls to `flow`) versus `flow done`; a ticket key named like a subcommand must still work as a positional of `ticket`.
- `ticket KEY` output budget: the combined sections must stay within the terse bound (40 lines) and carry the same facts the five old commands printed; an unknown key must keep the old exit code.
- Hooks: `hooks/hooks.json` SessionStart stays silent by default and still prints the card with the option on; UserPromptSubmit still adds owner and blockers only when on.
- MCP: below-floor launcher and the off state are untouched; `tools/list` stays within 3,500 characters; every tool is `readOnlyHint: true`.
- Docs examples: every `# runs` block in README and GETTING-STARTED executes with the new names (`test/docs-examples.test.ts`).

---

### Task 1: Registry with multi-token keys and risk

**Files:**
- Modify: `src/registry.ts`, `src/cli.ts`
- Test: `test/registry-keys.test.ts` (new)

**Interfaces:**
- Produces: `NAME` accepts one to three tokens (`/^[a-z][a-z0-9-]{0,39}( [a-z][a-z0-9-]{0,39}){0,2}$/`); `resolveCommand(reg: Map<string, Command>, argv: readonly string[]): { name: string; command: Command; rest: string[] } | undefined` trying `argv[0..2]`, then `argv[0..1]`, then `argv[0]`; `Command.risk: 'read' | 'write' | 'destructive'` derived (`writes === 'none'` -> `read`, `uninstall` and any command with a `--force`/destructive option declared via a new optional spec field `destructive?: true` -> `destructive`, else `write`); `cli.ts` uses `resolveCommand` instead of `lookup`.

- [ ] **Step 1: Write the failing tests** in `test/registry-keys.test.ts`: `resolveCommand(reg, ['flow','done','K'])` returns name `flow done` and rest `['K']`; `['flow','next']` returns name `flow` and rest `['next']`; `['ingest','jira','pull']` returns `ingest jira pull`; an unknown first token returns `undefined`; `defineCommand` rejects `'a  b'`, `'A b'`, a four-token name and a 41-character token; `risk` of a `writes: 'none'` command is `read`, of `writes: 'text'` is `write`, and `destructive: true` gives `destructive`.
- [ ] **Step 2:** Run `node --test test/registry-keys.test.ts`. Expected: FAIL (`resolveCommand` not exported).
- [ ] **Step 3:** Implement the signature above in `src/registry.ts`; in `src/cli.ts` replace the lookup call and strip the matched tokens before `parse`. Usage and error text print `command.name` (the full key).
- [ ] **Step 4:** Run the new test plus `test/cli*.test.ts test/registry*.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `registry: multi-token command keys and derived risk`.

### Task 2: Rename and regroup the registrations (no behavior change)

**Files:**
- Modify: every `src/commands/*.ts` group file, `src/commands/index.ts`; Delete: `src/commands/*` code of `graph-materialize` and its lib helpers once callers are gone.
- Test: `test/rename-map.test.ts` (new)

**Interfaces:**
- Consumes: Task 1.
- Produces: registry keys exactly as in the spec's old-to-new table for every command that is a pure rename or regroup: `flow claim|progress|done|link`, `ingest plan`, `ingest jira pull|import|text`, `ingest fetch`, `ingest saved`, `ingest repos`, `record link plan|repo|person`, `record open-item`, `record learning`, `record fingerprints`, `docs build`, `docs report`, `setup init|takeover|doctor|trust|githooks|uninstall`, `maintain build|export|refresh|compact|fmt|resolve|schedule|units|card|hook`, `try`. `setup doctor --integrations` runs the old `integrations` handler. `maintain units --bundle` runs the old `bundle` handler. Old keys are removed from the maps. Usage strings and error messages inside handlers print the new form (for example `flow done needs --evidence ...`).

- [ ] **Step 1: Write `test/rename-map.test.ts`** with the spec's full old-to-new list as data: every old key is absent from `registry`, every new key is present, `registry.has('graph-materialize')` is false, and the set of registered keys equals the expected set exactly.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Rename each registration; keep handler bodies unchanged; update the message strings; delete `graph-materialize` after reading its callers (the pre-1.0 refusal in `lib/store.ts` makes it unreachable; report what was removed).
- [ ] **Step 4:** Run `node scripts/typecheck.ts` and the new test. Expected: PASS (other tests are migrated in Task 9).
- [ ] **Step 5:** Commit `commands: regroup by job, delete old names`.

### Task 3: The merged commands

**Files:**
- Create: `src/commands/ticket.ts`, `src/commands/status.ts`, `src/commands/check.ts`, `src/commands/forecast.ts`
- Modify: the old modules only to export their handler functions as internal helpers; `src/commands/index.ts`
- Test: `test/surface-ticket.test.ts`, `test/surface-status.test.ts`, `test/surface-check.test.ts`, `test/surface-forecast.test.ts`

**Interfaces:**
- Produces: registry keys `ticket` (positional KEY; sections: summary, readiness with reasons, needs and needed-by to depth `--depth` default 1, longest chain, repos, requirements, decisions; `-v` full, default at most 25 lines; `--json` data `{ ticket, ready, needs, needed_by, chain, context }`); `status` (no flag: the old `map` view; mutually exclusive flags `--line`, `--blockers`, `--findings [KIND]`, `--sprint N`, `--person NAME`, `--ready` (with `--person`/`--sprint`), `--open`, `--rules` with `--repo`/`--topic`/`--all`, `--repo ID`; two view flags together exit 2 naming both); `check` (default: old `check`; `--independent` old `verify` (+ `--strict`), `--drift` old `sync --plan`, `--stale` old `stale` options, `--docs` old `docs check`, `--all` runs all in order with a heading line per part; exit code is the maximum); `forecast` (`--risk` runs the old `simulate` with its options).
- Each delegates by calling the old handler's `run(ctx, { positionals, values })`; no logic is copied.

- [ ] **Step 1: Write tests** per command in a synthetic repo built like `test/docs-examples.test.ts`: `ticket K` output contains the owner, the verdict, one `needs` line and the chain length and equals the union of facts the old five printed; `ticket UNKNOWN` exits as the old `ticket` did; `status` equals old `map`; each status flag matches the old command's output byte for byte; two view flags exit 2; `check --independent` exit code equals old `verify`; `check --all` prints one heading per part; `forecast --risk` equals old `simulate`; `--json` envelopes are valid v2.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement the four handlers per the interfaces; options of absorbed commands keep their flag names.
- [ ] **Step 4:** Run the four tests and `node scripts/typecheck.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `commands: ticket, status, check and forecast absorb their overlaps`.

### Task 4: explain lists every command

**Files:** Modify `src/commands/explain.ts`; Test `test/explain-surface.test.ts`.

**Interfaces:** `explain` with no arguments prints every registered command grouped by job (look, status, judge, run work, bring data in, record, documents, setup, maintain) one line each, using the registry `summary`; `explain TOKEN [TOKEN [TOKEN]]` resolves with `resolveCommand`; `--json` envelope unchanged in shape.

- [ ] **Step 1:** Test: the no-argument output names every key of the registry exactly once and no old name; `explain flow done` and `explain ingest jira pull` print their usage; an unknown command exits 2 with a did-you-mean over new names only.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement grouping from a small static job table keyed by the first token.
- [ ] **Step 4:** Run the test and every golden that prints explain (regenerate with `UPDATE_GOLDEN=1`, review each diff). Expected: PASS.
- [ ] **Step 5:** Commit `explain: list the whole surface by job`.

### Task 5: MCP tools aligned to the registry

**Files:** Modify `src/mcp.ts` (the `TOOLS` array and `INSTRUCTIONS`), `mcp/plangraph-mcp.ts` if it names commands; Test `test/mcp-align.test.ts`, update `test/mcp-tools.test.ts`.

**Interfaces:** `TOOLS` has exactly seven entries named `ticket`, `status`, `graph`, `check`, `forecast`, `try`, `flow`; each declares `command: string[]` (the registry key tokens it runs, `flow` runs only `next` and `brief`) and `annotations: { readOnlyHint: true }`; the dispatcher resolves through the registry and refuses any key whose `risk` is not `read`.

- [ ] **Step 1:** Test: every `TOOLS[i].command` resolves in the registry with `risk === 'read'`; no write command is reachable (`flow done`, `ingest plan` via a tool call return the unknown-tool error); `tools/list` is at most 3,500 characters; the below-floor and off launchers still pass `test/mcp-launcher.test.ts`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement; update `docs/MCP.md` generation inputs are Task 10.
- [ ] **Step 4:** Run `test/mcp-*.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `mcp: seven read tools generated from registry commands`.

### Task 6: Hooks, scripts, workflows, CI and templates use the new names

**Files:** Modify `hooks/hooks.json`, `lefthook.yml`, `bin/*`, `scripts/**`, `workflows/**`, `.github/workflows/*.yml`, `templates/**`, `briefs/**`, `evals/fixtures/**` wherever they run or print an old command.

**Interfaces:** SessionStart runs `maintain card --if-present --refresh`; UserPromptSubmit runs `maintain hook`; behavior unchanged.

- [ ] **Step 1:** Run `grep -rnE "plangraph (flow-|docs-build|sp-|jira-|sync-fetch|refs-update|schedule-load|githooks-install|hook-prompt|identity-map|graph-materialize|neighbors|findings|simulate|verify|integrations|card|bundle|chain|sprint|person|whatif|blockers|report|map|context|ready|learn|rules|stale|open-items|doctor|init|takeover|trust|build|export|refresh|compact|fmt|resolve|units|import|repo|identity)\b" hooks lefthook.yml bin scripts workflows .github templates briefs evals/fixtures` and list every hit that is a command invocation.
- [ ] **Step 2:** Replace each with its new form per the spec table; do not touch prose that merely uses the English word.
- [ ] **Step 3:** Run `test/hooks*.test.ts test/launchers.test.ts test/governance.test.ts` and actionlint via `node scripts/lint-sh.ts`. Expected: PASS.
- [ ] **Step 4:** Commit `hooks, scripts, workflows: new command names`.

### Task 7: Five skills and the evals

**Files:** Delete the eleven `skills/*` directories; Create `skills/{setup,plan,ask,work,report}/SKILL.md` (and reference files per skill for long procedures); Modify `evals/schema.ts`, `evals/families.ts`, regenerate `evals/cases/`; Test `test/skills-routing.test.ts`, `test/team-docs.test.ts`, `test/packaging.test.ts`, `docs/AUTOPILOT.md`.

**Interfaces:** each `SKILL.md` has `name`, a `description` that starts with a verb from `VERBS = ['Set','Plan','Answer','Run','Prepare']`, contains `Use when`, at most 1,024 characters, no `: ` or ` #`, names the sibling for what it is not for; no `disable-model-invocation`; `allowed-tools` lists only read commands in the new grammar (`Bash(plangraph ticket:*)`, `Bash(plangraph status:*)`, `Bash(plangraph check:*)`, ...) plus, for `work`, the append-only `flow claim|progress|done|link`; body under 500 lines; every `plangraph X [Y [Z]]` in a body resolves through `resolveCommand`; the upkeep routine, the Jira-optional rule and the old autopilot hard stops, cost preview, mirror rules, flow stop conditions are present as specified in the spec.

- [ ] **Step 1:** Update `VERBS`, the skill-name lists and counts in the three test files, add a test that bodies' commands resolve in the registry, that no two descriptions share a six-word phrase, and that `docs/AUTOPILOT.md` invokes the `plan` skill in hands-off mode and still contains the AUTHORIZATION block and hard stops.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Write the five skills from the old bodies (`git show main:skills/<old>/SKILL.md`), keeping their hard stops; update the evals lists, `node evals/gen.ts`, remove stale cases until `node evals/gen.ts --check` passes.
- [ ] **Step 4:** Run `node test/validate-plugin.ts` (expects 5 skills), the three test files and `node evals/gen.ts --check`. Expected: PASS.
- [ ] **Step 5:** Commit `skills: setup, plan, ask, work, report`.

### Task 8: Alignment test (proof gate 1)

**Files:** Create `test/alignment.test.ts`.

**Interfaces:** consumes the registry, `TOOLS`, `hooks/hooks.json`, `skills/*/SKILL.md`, `plugin.json`, README and docs command tables.

- [ ] **Step 1:** Write assertions: every registry command is used by a skill body or a hook (the `maintain` group is exempt only if a hook or workflow runs it; list any exception explicitly in the test); every command named in README, `docs/*.md` code spans (`plangraph ...`) resolves; MCP tools are exactly the seven read commands; `explain` output contains each registry key once.
- [ ] **Step 2:** Run. Expected: FAIL until Tasks 9 and 10 finish; keep it failing-then-green as the integration check.
- [ ] **Step 3:** Commit `test: alignment of commands, tools, skills and docs`.

### Task 9: Migrate the test suite

**Files:** `test/**`, goldens in `test/golden/`, `test/fixtures/**`.

**Interfaces:** a throwaway codemod (not committed) rewrites argv arrays and command strings by the spec table: `'flow-done'` as an array element becomes `'flow', 'done'`, `plangraph flow-done` in strings becomes `plangraph flow done`, and so on for every renamed command.

- [ ] **Step 1:** Write the codemod from the spec table and run it over `test/`; list files it could not change safely.
- [ ] **Step 2:** Run `node --test $(node scripts/ci-tests.ts nontiming)` and fix remaining failures by area (golden regeneration with `UPDATE_GOLDEN=1` reviewed diff by diff; merged commands' expectations updated; tests of deleted commands deleted).
- [ ] **Step 3:** Run `node scripts/typecheck.ts`, `npx biome check .`, then the whole `npm test` in a CI-like environment (`env -i PATH=... HOME=...`).
- [ ] **Step 4:** Update mutation pins whose anchor text changed (`scripts/mutate.ts`; run the pin staleness check so each pin matches exactly once) and the `test/golden/mutation-kills/` files.
- [ ] **Step 5:** Commit `tests: new command names`.

### Task 10: Documentation

**Files:** `README.md`, `docs/*.md` (GETTING-STARTED, ADOPT, AUTOPILOT, INTEGRATIONS, MCP, JIRA, FORMAT, STABILITY, TOKENS, LAUNCH), `CONTRIBUTING.md`, `CHANGELOG.md`.

- [ ] **Step 1:** Replace every old command with the new form; rewrite the README skills and commands tables from the spec; every `# runs` block must execute (`test/docs-examples.test.ts`).
- [ ] **Step 2:** `CHANGELOG.md` section 2.0.0: Changed (surface, skills model-invocable), Removed (every old name, `graph-materialize`), a migration table old to new, and the measured sizes of `explain` and `tools/list` from Task 12.
- [ ] **Step 3:** `docs/STABILITY.md` states the 2.0 baseline; `docs/LAUNCH.md` records the evidence of Task 12.
- [ ] **Step 4:** Run `node --test test/docs-examples.test.ts test/team-docs.test.ts test/no-old-names.test.ts test/alignment.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `docs: 2.0 surface`.

### Task 11: Version 2.0.0

**Files:** `package.json`, `package-lock.json` (lines 3 and 9), `.claude-plugin/plugin.json`, `SERVER_VERSION` in `src/mcp.ts`, `test/golden/mutation-kills/src-core.json` (two forms).

- [ ] **Step 1:** Replace `1.1.1` with `2.0.0` in those places; run `test/mcp-*.test.ts test/packaging.test.ts` and the mutation-kills golden test. Expected: PASS.
- [ ] **Step 2:** Commit `2.0.0`.

### Task 12: Routing probe (proof gate 2)

**Files:** Create `scripts/routing-probe.ts`, `test/fixtures/routing-probe.json` (about 24 plain sentences with expected skill and first command, covering the five skills and the one-ticket versus many-tickets split).

**Interfaces:** `node scripts/routing-probe.ts --plugin DIR --model haiku` runs each sentence with the real `claude` binary (`claude -p --output-format stream-json --verbose --plugin-dir DIR`, in a scratch repo built by the script, Node 26 first on PATH, the owner's logged-in configuration), records the first `Skill` and first `plangraph` call, and prints a table and the pass rate.

- [ ] **Step 1:** Write the script and fixture; unit-test the stream parsing with a recorded fixture (no network in the test).
- [ ] **Step 2:** Measure the baseline on a `git worktree` of `main` (11 skills); save the result to the scratchpad.
- [ ] **Step 3:** Measure the new design on this branch. Gate: new pass rate is at least the baseline and every write-needing sentence stops at a permission gate. Fix descriptions or grammar and re-measure until it holds; record both numbers.
- [ ] **Step 4:** Record the `explain` output size and MCP `tools/list` size.
- [ ] **Step 5:** Commit `scripts: routing probe`.

### Task 13: Release

- [ ] **Step 1:** Full local gate in a CI-like environment: `npm run validate` pieces that run offline (`lint:check`, `typecheck`, `test:coverage`, `assure`, `validate:plugin`, `knip`, `lint:sh`). Expected: all pass; fix coverage-floor misses with tests.
- [ ] **Step 2:** Push `v2`, open the PR, wait for every check by notification (at least 14, none pending, all pass or skipped).
- [ ] **Step 3:** Fast-forward `main`, tag `v2.0.0` annotated, wait for the release workflow, download the tarball and checksum, run `shasum -a 256 -c` and `gh attestation verify ... --repo jourlez/plangraph`.
- [ ] **Step 4:** Re-test in a real Claude Code (installed plugin, Node 26 first): the `plangraph:setup` skill starts from a plain sentence on the synthetic repo, and `claude mcp list` shows the server connected. Record the evidence in `docs/LAUNCH.md` through a final docs PR.
- [ ] **Step 5:** Drop the stale stash (`git stash drop` after confirming it is the "v2 agents partial work" entry) and delete the merged branch.
