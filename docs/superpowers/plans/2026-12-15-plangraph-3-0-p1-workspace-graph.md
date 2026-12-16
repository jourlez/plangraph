# plangraph 3.0 P1: Workspace graph Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** a graph can live at a workspace root (found from any directory below it), be its own private git repository with automatic local commits, and absorb child graphs read-only.

**Architecture:** one new library module `lib/workspace.ts` (discovery, the graph's private repository, the automatic commit) wired into `src/context.ts` (root discovery), `src/cli.ts` (the commit hook after a writing command), `src/commands/plan.ts` (`setup init --workspace`) and `lib/consent` (the new gated kind `workspace`); one new library `lib/absorb.ts` and one new command `src/commands/ingest-absorb.ts` (`ingest absorb PATH`). Spec: `docs/superpowers/specs/2026-12-15-plangraph-3-0-workspace-graph-design.md` sections 4.1 to 4.4 and 6.6.

**Tech Stack:** TypeScript on Node 26, `node:test`, zero runtime dependencies, `lib/gitsafe.ts` `gitBytes` as the only way to start git.

## Scope change (owner, during execution)

There are no 2.x projects, so acceptance item E (2.x byte-for-byte behavior) is dropped. Discovery still ends in the nearest `.git`, then the cwd, because that is the simplest rule for a graph that is not yet a workspace. Where behavior changes on purpose, the affected tests are updated in the same task.

## Global Constraints

- Node 26, no runtime dependencies. Every behavior change starts with a failing test (CONTRIBUTING.md).
- Text from the data (ids, paths) is untrusted: `oneLine` before output; fenced where listed (`lib/sanitize.ts`).
- git is started only through `gitBytes` (`test/git-hostile-config.test.ts`). Every call that touches a graph repository is pinned to it by environment (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`), so a `GIT_DIR` of the caller never makes plangraph commit into another repository. Never push.
- No regex literal with a backslash-u escape is written with the file tool.
- Not provable locally: Windows symlink tests and the solver suite (about 225 environmental failures); the Python solver change is tested through the module loader without OR-Tools.
- Do not commit, push, stash, reset or check out anything in this work.

## File Structure

| File | Responsibility |
|---|---|
| `lib/workspace.ts` (new) | `findWorkspaceRoot`, `isWorkspaceGraph`, `initGraphRepo`, `excludeFromParent`, `commitGraph` |
| `lib/absorb.ts` (new) | `absorbGraph`: read a child graph's nodes, merge into the parent by id |
| `src/commands/ingest-absorb.ts` (new) | `ingest absorb PATH` |
| `src/context.ts` | `findRoot` uses `findWorkspaceRoot` first |
| `src/floor.js`, `bin/plangraph-solve` | the same discovery rule (hook fast path, solver) |
| `src/cli.ts` | one commit after a successful writing command in a workspace graph |
| `src/commands/plan.ts` | `setup init --workspace [--consent TOKEN]` |
| `lib/consent/token.ts`, `lib/consent/classify.ts`, `src/commands/consent.ts` | kind `workspace`, action `workspace init` |
| `src/commands/surface.ts` | register `ingest absorb` |
| tests | `test/workspace-discovery.test.ts`, `test/workspace-git.test.ts`, `test/setup-init-workspace.test.ts`, `test/consent-workspace.test.ts`, `test/workspace-autocommit.test.ts`, `test/ingest-absorb.test.ts`, plus the pinned enumerating tests |

Decisions recorded here (deviations or choices the spec leaves open):

1. **Consent.** `git init` is gated like `setup harden --apply`: `consentGate(ctx, 'setup init --workspace', consentAction('workspace', 'init'), token)`, the hook classifies exactly `plangraph setup init --workspace [--agents]` and attaches the token. The gate runs only when the nested repository does not exist yet; re-running on an existing workspace graph changes nothing that needs a dialog (the parent exclude line is local and was the same in the bootstrap).
2. **Where the commit hook lives:** `src/cli.ts`, after a command returns exit 0, because every command goes through `main()` (one place, not 90), the command name is known there, and `setup init` and the others need no knowledge of it. Commands that write nothing (`writes: 'none'`) and `--dry-run` are skipped; a failure becomes one fixed stderr warning (never in hook commands) and never changes the exit code. A failing command is not committed (its partial state is committed by the next successful command).
3. `ingest absorb` merges **nodes only** (`nodes/<kind>/`). Events, runs, schedules and fingerprints of a child are not absorbed in P1 (the history tier is P2). `absorbed_from` is the child graph directory relative to the workspace root.
4. A workspace init does not write the `docs.out` line into the root `.gitignore` (that file is tracked in the parent repository and the parent must stay clean).
5. The parent exclude uses the existing marked block of `lib/bootstrap/exclude.ts` (`/.plangraph/` between `# plangraph-local` markers), only for a real `.git` directory.
6. Conflicts are registered as open items `key = "<nodekind>:<id>"`, `kind = conflict`, `source = manual` (so `reconcileItems` keeps them). The key never equals a ticket key, so a conflict never blocks a ticket in `ready`.

---

### Task 1: findWorkspace

**Files:** Create `lib/workspace.ts` (first function), `test/workspace-discovery.test.ts`. Modify `src/context.ts`, `src/floor.js`, `bin/plangraph-solve`.

**Interfaces:** Produces `findWorkspaceRoot(cwd: string): string | null` (real path of the root or null).

- [ ] **Step 1: write the failing test** `test/workspace-discovery.test.ts` (cases: marker format.json from depth; `.plangraphrc` marker; cwd inside `.plangraph` and `.plangraph/nodes/...`; nested `.git` inside `.plangraph` is not the root; a repository below the workspace uses the workspace graph; nearest marker wins; no marker falls back to nearest `.git` then cwd; `--dir` and `PLANGRAPH_DIR` precedence; confinement refuses `--dir ../outside`; Python `repo_root()` parity).
- [ ] **Step 2:** `node --test test/workspace-discovery.test.ts` -> FAIL (`Cannot find module '../lib/workspace.ts'`).
- [ ] **Step 3: implement**

```ts
export function findWorkspaceRoot(cwd: string): string | null {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    const inside = path.basename(d) === '.plangraph' && isFile(path.join(d, 'format.json'));
    if (inside || isFile(path.join(d, '.plangraph', 'format.json')) || isFile(path.join(d, '.plangraphrc'))) {
      try { return fs.realpathSync.native(inside ? path.dirname(d) : d); } catch { return null; }
    }
    if (path.dirname(d) === d) return null;
  }
}
```

`src/context.ts` `findRoot`: first line `const ws = findWorkspaceRoot(cwd); if (ws !== null) return ws;`, the rest unchanged. `src/floor.js` `noPlanDir`: a marker found by the same walk returns false. `bin/plangraph-solve` `repo_root()`: the same walk first, then git, then cwd.
- [ ] **Step 4:** the test passes; run `node --test test/context*.test.ts test/cli-core.test.ts test/floor.test.ts` and fix any test whose expectation was the old rule (none expected: the old rule is the fallback).

### Task 2: the graph's own repository (init, exclude, commit)

**Files:** Modify `lib/workspace.ts`; create `test/workspace-git.test.ts`.

**Interfaces:** `isWorkspaceGraph(dir)`, `initGraphRepo(dir, env): 'created'|'present'`, `excludeFromParent(root): 'added'|'present'|'no-repo'|'unsafe'`, `commitGraph(dir, command, env): {added,changed,gone,message}|null`.

- [ ] **Step 1: failing tests**: init creates `.git` only inside the graph; an ambient `GIT_DIR` pointing at a decoy repository is ignored (decoy gets no commit); a `.git` file is refused; commit counts added/changed/gone and the message is exactly `plangraph: <cmd> (<a> added, <c> changed, <g> gone)`; ignored files (`cache/`, `plangraph.sqlite*`, `.txn/`) are not committed; nothing changed returns null and makes no commit; author is the configured identity or `plangraph <plangraph@localhost>`; exclude is added once, idempotent, and a parent repo stays clean.
- [ ] **Step 2:** run -> FAIL (missing exports).
- [ ] **Step 3: implement** with `gitBytes(dir, args, { env: pinned })`, `-c commit.gpgsign=false`, identity fallback flags `-c user.name=plangraph -c user.email=plangraph@localhost` when `git config user.name` or `user.email` is empty, `git add -A`, `git diff --cached --name-status --no-renames`, `git commit -q --no-verify -m MESSAGE`.
- [ ] **Step 4:** pass.

### Task 3: consent kind `workspace` and `setup init --workspace`

**Files:** Modify `lib/consent/token.ts` (kind union), `lib/consent/classify.ts` (`ConsentKind`, `gatedIn`, `wrappedGate`), `src/commands/consent.ts` (`what`, `workingForm`), `src/commands/plan.ts` (`init`, spec options `workspace`, `consent`). Create `test/consent-workspace.test.ts`, `test/setup-init-workspace.test.ts`.

- [ ] **Step 1: failing tests.** Classifier: `plangraph setup init --workspace` is `{kind:'workspace', target:'init', cli:true}`; `plangraph setup init` and `--agents` alone are not gated; `--workspace --agents` is gated with target `init`; any other word gives no target; wrapped forms are denied with the plain form; the hook asks with `updatedInput.command` ending `--consent <32 hex>` and the token binds `workspace init`. Command: without a token (non-terminal, outside Claude Code) exit 2 and nothing written; with a valid token a plain folder gets `.plangraph/` with its own `.git`, `.gitignore` lines, no `.git` at the root; under a git root `.git/info/exclude` holds `/.plangraph/`, `git status --porcelain` of the parent is empty and the root `.gitignore` is untouched; a second run is a no-op and needs no token; `--consent` without `--workspace`, `--dir` with `--workspace` and a graph directory that is not `<root>/.plangraph` are usage errors.
- [ ] **Step 2:** run -> FAIL.
- [ ] **Step 3: implement.** `init` begins with the checks and the gate (before any write), creates the repository after the graph files exist, prints `created the graph repository (git init in .plangraph)` / `the graph repository is already there`, and the exclude outcome. `local` and `workspace` skip the root `.gitignore` docs line.
- [ ] **Step 4:** pass; run `test/consent-*.test.ts test/harden.test.ts test/setup-*.test.ts`.

### Task 4: automatic local commits

**Files:** Modify `src/cli.ts`; create `test/workspace-autocommit.test.ts`.

- [ ] **Step 1: failing tests** (through `main()` in a workspace graph): `setup init --workspace` makes one commit `plangraph: setup init (N added, 0 changed, 0 gone)`; `record node` makes exactly one more with `1 added`; a second identical `record node` makes none; a read command makes none; `--dry-run` makes none; `workspace.autocommit: false` in `config.json` makes none; a graph without a nested `.git` (a normal committed graph) is never touched and no commit appears in the parent; a commit never lands in the parent repository.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: implement** `commitWorkspace(ctx, name, env, warn)` in `src/cli.ts`, called after the index sync when `code === EXIT.OK && cmd.writes !== 'none' && !values['dry-run'] && ctx?.dir`; `warn` is null for hook commands.
- [ ] **Step 4:** pass.

### Task 5: `ingest absorb PATH`

**Files:** Create `lib/absorb.ts`, `src/commands/ingest-absorb.ts`, `test/ingest-absorb.test.ts`. Modify `src/commands/surface.ts`.

**Interfaces:** `absorbGraph(parentDir, childDir, from): { added, same, conflicts: {kind,id,parent,child}[], skipped }` (one transaction under the store lock); command `ingest absorb PATH`, `writes: 'text'`, `guard: 'strict'`.

- [ ] **Step 1: failing tests**: new ids are added with `absorbed_from=<relative child graph dir>`; same id and same content changes nothing; same id and different content keeps the parent row and registers an open item `conflict` naming both 12-hex hashes; a second run changes no byte of the parent; the child directory is byte-identical before and after and opens alone (`check`, `maintain build`); parent equals child and a child inside the parent's graph dir are refused; a path outside the workspace root is refused; a path without a graph is a usage error; a hostile id is printed through `oneLine`; the parent still builds (`maintain build`) and `check` passes with absorbed ticket nodes.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: implement** (see the code in the files; comparison is on `formatPg` of the node without `absorbed_from`, hashed with sha256, first 12 hex).
- [ ] **Step 4:** pass.

### Task 6: every pinned place and the docs

- [ ] `src/commands/surface.ts` (done in Task 5); `src/commands/explain.ts` JOBS needs no change (the first word `ingest` is listed); `test/alignment.test.ts` BY_HAND `ingest absorb`; `test/golden.test.ts` CASES `absorb-usage` and `init-workspace-refused`, files via `UPDATE_GOLDEN=1` reviewed by eye; `test/golden/explain.txt`; `test/json-envelope.test.ts` and `test/hostile-fuzz.test.ts` SHAPES for `ingest absorb`; `test/mutation-kills-cli.test.ts` snapshot via `UPDATE_GOLDEN=1`; README command table and writes table; `docs/CONTRACT.md`; `docs/FORMAT.md` (`absorbed_from`, the nested repository layout); `docs/TOKENS.md` measured block via `node test/bench-tokens.ts` and the explain byte size; `docs/LAUNCH.md` explain byte size; `CHANGELOG.md` under `[Unreleased]`; `docs/SECURITY.md` and README statements about the gated actions.
- [ ] Run `node --test test/golden.test.ts test/alignment.test.ts test/readme.test.ts test/surface-commands.test.ts test/json-envelope.test.ts test/hostile-fuzz.test.ts test/mutation-kills-cli.test.ts test/packaging.test.ts test/docs-examples.test.ts`.

### Task 7: verification

- [ ] `npm run lint:check`, `npm run typecheck`, `npm run knip`.
- [ ] The full nontiming group once; compare the failing names with the earlier environmental baseline (225 failures, symlink and solver); any other failure is a regression of this work.

## Self-Review

Spec 4.1 -> Task 1; 4.2 and 6.6 consent -> Tasks 2 and 3; 4.3 -> Task 4; 4.4 -> Task 5; pinned places -> Task 6. Names are consistent across tasks (`findWorkspaceRoot`, `commitGraph`, `absorbGraph`, kind `workspace`, action `workspace init`).

## Execution notes

- Intentional behavior change: a workspace marker now outranks git (and the GIT_DIR rule), so the test `the repository root is found without git` in `test/commands.test.ts` uses a repository without a marker for its GIT_DIR case.
- Results: the nontiming group, 5,020 tests, 224 failures, every one in the earlier environmental baseline (symlink and solver) except the one above, which was fixed.
