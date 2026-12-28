// lib/integrations/superpowers.ts: ingest superpowers implementation plans and SDD ledgers into plangraph records.
// See docs/INTEGRATIONS.md ("Ingesting superpowers plans") and docs/research/integrations/superpowers.md sections 2, 5 and 7.
// parsePlan, parseLedger and ingestPlan are pure. findLedgers and readSpFile read through the fs object they are handed (read-only:
// superpowers' files are never written, and nothing found in a plan or ledger is ever executed). No printing, no process.exit.
export type { SpTask, PlanHeader, PlanLinks, TableCoverage, ParsedPlan, LedgerEntry, LedgerNote, ParsedLedger, SpFinding, SpRecords, GraphRow, IngestOpts, SpProblem, SpIngestReport, IngestResult, FoundLedger } from './superpowers/common.ts';
export { PLAN_KINDS, LEDGER_KINDS, EDGE_KIND, LIMITS, ledgerNamesPlan, IMPL_STATUSES } from './superpowers/common.ts';
export { idPatternUsable, expandCoverage } from './superpowers/coverage.ts';
export { COVERAGE_LABELS_MAX, DEFAULT_COVERAGE_LABELS, coverageLabels } from './superpowers/labels.ts';
export { PERSON_ID, SPRINT_NO, parsePlan, planSlugOf } from './superpowers/plan.ts';
export { parseCoverageTables } from './superpowers/tables.ts';
export { ledgerIdentity, firstLineNamesPlan, parseLedger, mergeLedgers } from './superpowers/ledger.ts';
export { suggestExtends, ingestPlan, findRenamedPlan } from './superpowers/ingest.ts';
export { SP_LAYOUTS, ledgerLayoutOf, readSpFile, findLedgers } from './superpowers/files.ts';
