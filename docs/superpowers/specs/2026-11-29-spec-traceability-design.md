# Spec traceability: acceptance criteria to plan tasks

## Problem

A project keeps functional specs in Markdown, each ending in a list of numbered acceptance criteria (`CA12`, `PAT-CA1`, `AC-7`), and keeps implementation plans in superpowers shape where each task says which criteria it covers (`**Spec coverage:** H1, CA3, CA10`). plangraph 2.0.2 cannot connect the two:

1. `plangraph ingest requirements` reads only English EARS sentences, Gherkin, and bullets under a heading called `Requirements`. A Spanish "Criterios de aceptación" section, whether bullets or a table, yields 0 requirements.
2. A plan task can link a requirement only through `**Requirements:** R-<6+ hex>`. A criterion id such as `CA12` is ignored, and the same id exists in many specs.
3. `parsePlan` rejects a task id that contains a hyphen (`### Task GEN-1:`), so a whole plan is skipped with "no Task headings".

Observed on a real project (Spanish specs, 40 spec files, 55 plans): 3065 criteria, 1273 tasks, 0 links, every requirement an orphan, one plan skipped.

## Design

Additive only (STABILITY: minor releases add optional fields, never new enum values).

- **Criterion node.** A requirement node with `kind: "free"` and one new optional field `ref` (the id as written, for example `CA12`). Its id seed is `<H1 slug of the document>/<ref>`, so editing the sentence or moving the file keeps the node, and `CA1` in two specs never collides. `source` stays `<path>#<anchor>`.
- **Where criteria come from.** Under a heading matching `requirements.criteria_heading` (default: `acceptance criteria|criterios de aceptaci[oó]n`, case-insensitive), a bullet or table row whose first token matches `requirements.id_pattern` (default `(?:[A-Z][A-Z0-9]{1,5}-)?(?:CA|AC)-?\d+`) is one criterion. Bullet shapes: `- CA1 (H1). text`, `- **CA1 (H1):** text`, `- **CA1.** text`. Table shape: `| CA1 | text | H1 |` (the first column is the id, the second is the text).
- **Task coverage.** `parsePlan` records, per task, `coverage`: the refs on its `**Spec coverage:**` lines (a numeric range `CA7–CA9` expands, at most 200 ids), and `enabling: true` when the line starts with `none directly`. Hyphenated task ids (`GEN-1`, `PAT-0`) are accepted.
- **Resolution.** A new form `plangraph ingest trace [--dry-run]` reads each plan task's coverage and the requirement nodes, and writes `satisfies` links (`why: "coverage"`) from the task's ticket to the requirement node. A ref resolves inside the specs the task's plan names on its `**Spec:**` line (a repo path; a bare ref such as `CA12` matches the criteria of that document). A prefixed ref (`PAT-CA1`) resolves to the one criterion with that `ref` anywhere. No match is `UNRESOLVED`; more than one is `AMBIGUOUS`; neither writes a link. It prints counts and the covered fraction (requirements with at least one link over all requirements) and lists the first 20 problems. `--dry-run` writes nothing.
- **Reporting.** The existing `satisfies` links make `docs build` (rtm) and `status` show orphans correctly, so no new report is needed.

## Non-goals

No change to the human story ids `H1` (they are not requirements here). No fuzzy matching of text. No Jira writes. No new command word (the form lives under `ingest`).
