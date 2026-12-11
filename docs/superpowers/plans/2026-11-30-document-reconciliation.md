# Document reconciliation: every project document in one graph

> For agentic workers: execute task by task with superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax. Commit step: only after the review of the task is clean; hooks must pass, never `--no-verify`.

**Goal:** `plangraph setup takeover` loads every kind of project document (requirements, decisions, open decisions, errata, rules, tests), links them to each other and to the plan tasks, reports where documents disagree, and stores a verdict per criterion (met, partial, missing, unverified) with evidence. Today it reads only spec folders and plans, so decisions, open items and rules are invisible and no conflict can be found.

**Why:** On a real project (44 specs, 55 plans, 139 other documents) the graph held 3140 criteria and 1463 tasks, and 0 decision nodes, 0 open items, 0 evidence nodes. The other documents hold decision registers with ids and statuses, errata that correct spec lines, and legal corrections. A criterion can be "covered" by a task while a decision or erratum says the criterion is wrong.

**Owner constraints:** the owner is the only user, so no compatibility shims; additive node fields stay optional; no model calls inside plangraph (the review in Task 9 is run by agents outside the tool and writes its verdicts through a command); text from documents is untrusted data and stays fenced; no personal data, company names or home paths in tests or fixtures.

**Measured on the real project (research, 2026-11-30):**

| Fact | Value |
|---|---|
| Documents outside specs and plans | 139 under `docs/`, 31 elsewhere |
| Types | 34 planning meta, 13 architecture, 12 research, 11 legal/privacy, 11 implementation notes, 10 open-decision registers, 7 commercial, 7 handoff, 3 runbook, 2 data model, 1 decisions-made, 1 requirements, 27 other (21 are templates) |
| Own-id documents | decisions-made (K1-K22, D1-D30, generated from specs: re-quotes spec lines), six open-decision registers (rows `AREA-n` such as `TES-02`, statuses RESOLVED, PARTIAL, OPEN-OWNER, OPEN-LEGAL, APPLIED), errata table E1-E10 |
| Conflicts already visible | errata E1-E10 correct spec and plan lines (article numbers, effective dates, one built rule); four registers state contradictions with a K/D decision or spec |
| Not requirements | the 2020 tender conversions (`docs/pdfs/md`, source material), five ticket-review samples that cite criterion ids, generated files (`esquema.md`, sprint tables), 8-12 line stubs |

---

## Principle: the graph sees everything

No file is invisible. Every tracked file in the repository (documents, code, tests, configuration, generated files, vendored tooling) is accounted for in a **census**, and the graph states what it knows about each one. A file the graph reads deeply (spec, register, errata, rules, plan) becomes nodes and links. A file it does not read for requirements (a stub, a generated table, a template, a source PDF conversion, vendored tooling) is still **indexed** with its type, its size, which criteria and decisions mention it, and why it is not mined. Nothing is dropped by a silent rule: "skip" does not exist, only "indexed, not mined, because X". The invariant, checked by `plangraph check`, is `unaccounted files = 0`.

The census is derived data under `.plangraph/cache/` (git-ignored, rebuilt by `maintain build`), not one text node per file in git, so a repository of tens of thousands of files does not bloat the committed graph. Anything that carries meaning (a criterion cited by a test, a decision that affects a criterion, a conflict) is a committed link or finding as before.

## Task 0: Census of every file

**Files:** new `lib/ingest/census.ts`, `src/commands/ingest.ts` (`ingest census`), `src/commands/queries.ts` (`census` report), `test/ingest-census.test.ts`.

**Interfaces:** Produces rows `{path, bytes, lang, role: 'spec'|'plan'|'register'|'decision'|'errata'|'rule'|'doc'|'code'|'test'|'config'|'generated'|'vendored'|'source'|'other', mined: bool, why}`, stored in the derived index; `plangraph census` prints counts per role and the files with no role.

- [ ] Enumerate with `git ls-files` plus untracked non-ignored files (so nothing outside git history is missed; ignored and vendored paths are listed with role `vendored` and the reason `ignored by git`, never silently omitted).
- [ ] Roles come from Task 1's classifier for documents and from path and extension for code, tests (`*.test.*`, `__tests__`, `e2e`), configuration and generated files (header says generated, lockfiles, build output).
- [ ] Link census rows to the graph: for each file, the criteria, decisions, open items, tasks and findings that name it or its path (qualified references only, same resolver as trace). `plangraph census FILE` answers "what does the graph know about this file".
- [ ] `check` fails when a file has no role (`unaccounted`), and reports files nothing in the graph mentions, per role, as information, not as an error (most code is not named by a criterion, and that is itself the evidence gap).
- [ ] Tests: a fixture tree with each role, an ignored directory, a symlink (refused, listed), a generated file; the count is stable across two runs; 20,000 synthetic paths stay inside a timing guard.

## Task 0b: Requirement history over time

**Why:** A criterion is not fixed. It is added, reworded, split, renumbered, dropped, or corrected by an erratum or a decision. A graph that holds only today's text cannot say which task was written against which version, which criterion changed after its task was done, or which code predates a change.

**Files:** new `lib/ingest/history.ts`, `src/commands/ingest.ts` (`ingest history-reqs`), `src/commands/queries.ts` (`history CRITERION`), `lib/flow/rtm.ts`, `test/ingest-req-history.test.ts`.

**Interfaces:** Produces per criterion a list of revisions `{commit, date, change: 'added'|'reworded'|'moved'|'renumbered'|'removed', text_hash, prev_hash?, by?}`, kept in the derived index; the committed graph keeps only the current `text_hash` and the first-seen commit on the node (`since`).

- [ ] Walk `git log --follow` for each spec file, parse each revision with the same criteria parser, and match criteria across revisions by `ref` within the spec stem (the id seed already survives edits); a criterion whose ref changed but whose text is near-identical is `renumbered`, reported as a candidate, never merged silently.
- [ ] Link revisions to the tickets and decisions of the same commit (ticket key in the message, decision or erratum id in the diff), so "why did this change" has an answer where one exists.
- [ ] Staleness check: a task marked done (flow events) whose covered criterion changed after the task's done commit is `STALE_COVERAGE` in `check`, listed per criterion with both dates. A criterion changed after its cited code was last touched is `CODE_BEHIND_SPEC`.
- [ ] `plangraph history CA12 --spec STEM` prints the revisions as a table; `rtm.md` gains a "changed since" column; `status` counts criteria changed in the last N days (default 30).
- [ ] Errata and decision dates are read from their own rows and shown in the same timeline, so an erratum dated after the criterion's last edit reads "still uncorrected in the spec".
- [ ] Bounds: at most 2000 revisions per file and 200 files by default (a cut is reported, as with plans); `git log` run with an argument list, never a shell string; repository text stays untrusted data.
- [ ] Tests: a synthetic repository built in a temp directory with a criterion added, reworded, renumbered, split and removed; idempotent on a second run; shallow clone gives a plain `SHALLOW` problem and no history, not a crash.

## Task 1: Document sets in config, and a classifier

**Files:** `src/commands/takeover.ts`, new `lib/ingest/classify.ts`, `src/commands/setup.ts` (config), `test/ingest-classify.test.ts`, `docs/INTEGRATIONS.md`, `skills/setup/references/takeover.md`.

**Interfaces:** Produces `classify(path, text) -> {kind: 'requirements'|'decisions'|'openitems'|'errata'|'rules'|'source'|'generated', mined: bool, why}`; config `documents: [{ path: glob, kind }]` overrides the guess. Every kind is indexed by the census (Task 0); `mined` says whether a requirement, decision, open-item or rule reader also runs on it.

- [ ] Heuristics from path and headings, Spanish and English: `decisiones-pendientes`, `decisions`, `adr`, `errata`, `reglas`, `requirements`, `specs`; files marked generated (header says "no se edita a mano", "generated") are `generated`, `mined: false`, but still linked to what they quote (a generated decisions list re-quotes spec lines, so it is linked, not stored twice).
- [ ] `setup takeover` classifies every Markdown file outside `node_modules` and prints a table of counts per kind with the five least certain files; it writes the guess to `config.json` `documents` on the first run and reads it afterwards, so a mistake is corrected once.
- [ ] A document in more than one kind is not allowed: the first matching rule wins, and the table prints the rule.
- [ ] Tests: each kind from synthetic Spanish and English fixtures; generated file skipped; config override wins; a 500-file tree stays under the existing time guard.

## Task 2: Decision register reader

**Files:** new `lib/ingest/register.ts`, `src/commands/ingest.ts` (`ingest registers`), `test/ingest-register.test.ts`.

**Interfaces:** Produces `openitem` nodes `{ref, text, status, owner?, area}` from register rows; status words map RESOLVED/APPLIED to closed, PARTIAL/OPEN-* to open, with the original word kept in `status_text`.

- [ ] Parse tables whose first cell matches the id pattern `[A-Z]{2,5}-\d+`; ids stay as written; the id seed is document stem plus ref so a moved file keeps the node.
- [ ] Row text that names criterion ids or spec stems produces `affects` links with `why: 'register'` to the criteria it names (qualified by spec stem, same resolver as `ingest trace`).
- [ ] Duplicate ids across the merged file and its parts (a register and the file that merges all registers) are one node; the part wins; the merged copy is reported once as `DUPLICATE_SOURCE`.
- [ ] Problems are lines like trace: `UNREADABLE_ROW`, `UNKNOWN_STATUS`, `AMBIGUOUS_ID`. Tests with synthetic rows in both languages.

## Task 3: Decisions-made reader (K and D ids)

**Files:** `lib/ingest/adr.ts` (extend), `test/ingest-adr.test.ts`.

- [ ] Read a decisions-made list: id `K\d+|D\d+`, title, status, source spec line. Output `decision` nodes with `affects` links to the criteria of the spec the line cites.
- [ ] A line that only re-quotes a spec criterion creates no second requirement: it creates the decision node plus the link, and the quoted text is not stored twice.
- [ ] Nygard/MADR keep working. Tests for both shapes.

## Task 4: Errata and conflict findings

**Files:** new `lib/ingest/errata.ts`, `src/commands/ingest.ts` (`ingest errata`), `test/ingest-errata.test.ts`.

**Interfaces:** Produces `finding` nodes `{kind: 'conflict', left: file:line, right: file:line, refs, state: 'candidate'}`; findings flow into `open-items` already.

- [ ] An errata table (`E1 | spec line | correction`) gives one finding per row, linked by `affects` (`why: 'erratum'`) to every criterion id on the row.
- [ ] Heuristic candidate detection: a document line that names a criterion or decision id and a conflict word (`contradice`, `contradicts`, `corregido`, `no coincide`, `errata`) is a candidate, never a fact; it is listed with both sides and left for the owner to settle. No auto resolution.
- [ ] A candidate whose criterion no longer exists in the store is reported `STALE_REF`.
- [ ] Tests: each conflict word; a line without an id is ignored; the count is stable on a second run (idempotent).

## Task 5: Rules and constraints

**Files:** `lib/ingest/requirements.ts`, `test/ingest-requirements.test.ts`.

- [ ] Read rule lists (a repository rules file such as `AGENTS.md`, privacy and legal documents) as requirement nodes with an optional `scope: 'cross-cutting'` and ref `RULE-n`. A cross-cutting rule is not counted as an orphan in `covered C of T`; it is reported in its own line.
- [ ] A cross-cutting rule links to the tasks that touch the files it names, and to open items that mention it, with `affects`.

## Task 6: Tool fixes for strict plan cases

**Files:** `lib/integrations/superpowers.ts`, `src/commands/ingest.ts`, tests.

- [ ] Classify the 66 ambiguous and 74 unresolved lines of the real project first (read-only, done by the controller): tool too strict, or plan really wrong. Only the strict cases become code.
- [ ] Prose "CA109 de <spec stem or title>" resolves like `stem:CA109`. An id alias line in a spec (`PRE-CA13` for `CA13`) resolves. Unreadable table rows get a reason code per row, not one bucket.
- [ ] A real plan error stays an `UNRESOLVED` line with the plan line number so the owner can fix the document.

## Task 7: Evidence beyond the task file list

**Files:** `lib/ingest/evidence.ts`, `src/commands/ingest.ts`, tests.

- [ ] Search the whole repository (code, tests, docs) for a criterion's qualified id, not only the files a task lists. Output per criterion: the files that cite it, split into `code`, `test`, `doc`.
- [ ] A task with no files listed gets its files from the commits that mention its ticket key, shown as `inferred`, never as `listed`.
- [ ] Prints the three evidence classes in the `evidence:` line; `UNBUILT` stays defined as "files listed do not exist".

## Task 8: Verdict store

**Files:** new `src/commands/verdict.ts`, `lib/flow/rtm.ts`, tests.

**Interfaces:** `plangraph verdict CRITERION met|partial|missing|unverified --file F[:L] [--test T] --by REVIEWER` appends an `evidence` node linked to the criterion; two verdicts by two different reviewers are required for `met` in `rtm.md`; one reviewer gives `unverified`.

- [ ] Append-only, atomic, refuses symlinks, text fenced as untrusted.
- [ ] `rtm.md` and `status` show verdict counts per spec; a `met` without a test is shown as `met, no test`.
- [ ] No model call inside plangraph: the command only records what a reviewer reports.

## Task 9: Wire into takeover, document, release

- [ ] `setup takeover` steps: `census`, `classify`, `docs`, `registers`, `errata`, `rules`, `trace`, `evidence`. Resumable as before. The takeover summary prints the census table (files per role, mined or only indexed) and `unaccounted: 0`.
- [ ] README, `docs/INTEGRATIONS.md`, `skills/setup/references/takeover.md`, CHANGELOG, goldens regenerated (diff checked to be only the new fields), version 2.3.0, tag, GitHub release, plugin update.

## Task 10 (project side, run by the controller after release): reconcile the real project

- [ ] Run `setup takeover`; print the classification table and the counts of decisions, open items, errata findings and rules.
- [ ] Fix the real plan errors from Task 6's list in the plan documents (documents only, no product code).
- [ ] Settle the CA90 orphan: covered under another name, or a plan gap shown to the owner.
- [ ] Conflict findings go to the owner as a table; none is resolved without the owner.
- [ ] Code review (read-only agents, two per criterion, risk first: payments and webhooks, checkout totals, admin permissions, private documents, then the not-built set, then the rest); verdicts recorded with `plangraph verdict`.
- [ ] Gap list to the owner. Building anything is a separate decision of the owner; Jira is not touched.

## Review gates

Each task: spec review (did it do what this plan says), then code review, then the full related-test hook. Goldens regenerated only after the diff is read. Stop and report on any task whose result on the real project is worse than before (fewer links, more problems).
