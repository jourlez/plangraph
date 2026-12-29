// lib/integrations/superpowers/common.ts: the record and parse shapes and the small helpers the modules share.
import type { Edge, ImplStatus, ScheduleRow, Ticket } from '../../model.ts';
import type { ConsumesRef } from './consumes.ts';
import type { RefsRow } from '../../stale.ts';
import { IngestError } from '../../jsonl.ts';

/** A task the plan text takes out of the plan: `**Removed:**`, `**Cancelled:**` (or `Canceled`), `**Backlog:**` (or `Parked`). `into` is the task or ticket a removed task was merged into
 *  (`Same work as Task 1`, `Merged into sp:SLUG/ID`, `Duplicate of`, `Replaced by`, `Moved to`): a plan task key as stored, or a tracker key. */
export interface PlanState { kind: 'removed' | 'cancelled' | 'parked'; reason: string; into?: string }
/** One task of a parsed plan. */
export interface SpTask {
  id: string; alias: string | null; title: string; level: number; line: number; files: string[]; consumes: string[]; produces: string[]; steps: number; ticked: number;
  refs: string[]; points: number | null;
  state?: PlanState;
  /** every reference of the task's Consumes text (consumes.ts): tasks of this plan (the ids of `refs`), tasks of other plans, key-shaped tokens; each with the reason in brackets after it */ deps?: ConsumesRef[];
  /** `**Files:** none (reason)`: the task declares it touches no file; the reason (or `none`) */ noFiles?: string;
  coverage: string[]; enabling: boolean; // criteria refs from `**Spec coverage:**` (sorted, unique; a spec-qualified ref is kept as `<spec-stem>:<ref>`); true for a `none directly (enabling: ...)` line
  noRefs?: true; // set only when a `**Spec coverage:**` line named no criteria (not even in a note) and was not an enabling line
  noteRefs?: string[]; // set only when refs appear on coverage lines only inside balanced `( ... )`: not coverage (sorted, unique, none of them in coverage)
  coverageSpecs?: Record<string, string[]>; // set only in a plan whose header names 2+ specs: a bare coverage ref -> the lowercase file stems of the specs that label every occurrence of it (rule R-b1, labelRefs)
  coverageWords?: Record<string, string[]>; // set only when a coverage ref follows a hyphenated word (`widget-ledger CA36`): ref -> the lowercase words before its mentions, '' for a mention without one (sorted); ingest trace uses a word that is a spec file stem
  /** the lines (index, from 0) the Assignee and Sprint of the task were read from, empty ones included, a value that was not recorded left out; `nested`: one of them is under a nested task heading (`#### Task 7a`) */ slotLines: { assignee: number[]; sprint: number[]; nested?: true };
  assignee?: string; sprint?: number; lag?: number; due?: string; ticket?: string; repo?: string; requirements?: string[]; // set only when the plan names them
  extends?: string[]; // set only by an `**Extends:** sp:SLUG/N, ABC-12` line: the other plans' tasks and tracker keys this task builds on (valid tokens only)
}
/** A plan's header fields (a type alias, so the header-field loop can write it by name). */
export type PlanHeader = { title: string; goal: string; architecture: string; techStack: string; spec: string | null; banner: boolean };
/** The optional plan-level link fields (`**Sprint:**`, `**Ticket:**`, `**Repo:**`, `**Requirements:**`; plan-level ones attach to the epic ticket). */
export interface PlanLinks { sprint?: number; ticket?: string; repo?: string; requirements?: string[] }
/** parsePlan's answer. */
/** Coverage read from tables outside the tasks: a task id and the refs a row of a coverage table maps to it; unreadable are the 1-based lines of rows that name refs but no clear task. */
/** why: for each line of `unreadable` (key: the line number) a reason code, set only when a row is unreadable: SCOPE_LETTER (a single capital letter tags another spec), NO_TASK (no cell reads as task ids), TASK_PROSE (a cell speaks of tasks in prose, not as plain ids), NOT_ADJACENT (task cells exist but not in the task column the refs cell pairs with), NO_HEADER (the table's header row does not name both a task column and a criteria column), NO_CRIT_COLUMN (a cell outside the criteria columns names refs the row does not link) */
export interface TableCoverage { rows: Array<{ task: string; refs: string[]; stem?: string }>; unreadable: number[]; why?: Record<number, string> }
export interface ParsedPlan { slug: string; path: string; format: string; header: PlanHeader; links?: PlanLinks; globalConstraints: string[]; reviewFocus: string[]; tasks: SpTask[]; warnings: string[]; specPaths: string[]; tableCoverage: TableCoverage; /** with opts.plainProbe only: probe word -> task-body lines in its plain form */ plainLabels?: Record<string, number>; /** with opts.plainProbe only: probe word -> task-body lines in its bold form */ boldLabels?: Record<string, number> }
/** One task status derived from a ledger. */
export interface LedgerEntry { task: string; status: ImplStatus; commits?: string; notes: string[] }
/** A ruling, parked or deferred line; task is null for a plan-level line. */
export interface LedgerNote { task: string | null; text: string; line: number }
/** parseLedger's answer (also mergeLedgers'). */
export interface ParsedLedger {
  plan: string | null; entries: LedgerEntry[]; rulings: LedgerNote[]; parked: LedgerNote[]; deferred: LedgerNote[]; mentioned: string[]; unclassified: number;
  firstUnclassified: number; warnings: string[];
}
/** A task's state while a ledger is scanned. */
export interface LedgerTaskState { task: string; status: ImplStatus | null; done: boolean; commits: string | null; notes: string[] }
/** A finding record as sp-ingest writes it. */
export interface SpFinding { key: string; kind: string; text: string; [extra: string]: unknown }
/** The plan records sp-ingest reads and rewrites. */
export interface SpRecords { tickets: readonly Ticket[]; edges: readonly Edge[]; findings: readonly SpFinding[]; refs: readonly RefsRow[]; schedule: readonly ScheduleRow[]; links: readonly GraphRow[]; xrefs: readonly GraphRow[]; repos?: readonly GraphRow[] }
/** A links.jsonl, xrefs.jsonl or repos.jsonl row (plain object). */
export type GraphRow = Record<string, unknown>;
/** ingestPlan options. plan is required: plan.slug throws without it, as it always did. */
export interface IngestOpts { plan: ParsedPlan; ledger?: ParsedLedger | null; existing?: Partial<SpRecords>; owner?: string; sprint?: number | null; reassign?: boolean; satisfies?: boolean }
/** A reported (never stored) problem of the plan's link fields. */
export interface SpProblem { code: 'UNPLACED_ASSIGNEE' | 'XREF_DUPLICATE'; key: string; detail: string }
/** ingestPlan's summary. */
export interface SpIngestReport {
  key: string; format: string; tasks: number; edges: number; findings: number; statuses: number; ledger: boolean; kept: number; unclassified: number; firstUnclassified: number;
  removed: number; moved: number; seeded: number; seededPoints: number; seededWithPoints: number; orphanSchedule: number; released: Array<{ key: string; sys: string; xid: string }>; links: number; xrefs: number; problems: SpProblem[]; warnings: string[]; planWarnings: string[]; ledgerWarnings: string[];
  /** the tasks the text marks as out of the plan (by key), and the keys that have a stored mark (lib/plan-marks.ts) and none in the text: src/commands/plan-state.ts applies both */ states: Array<{ key: string } & PlanState>; restored: string[];
}
/** What the store says about the tasks the plan text took out (lib/plan-marks.ts), by ticket key: the command passes it to ingestPlan as `existing.marks`. */
export type PlanMarks = ReadonlyMap<string, { kind: string; into?: string }>;
/** ingestPlan's answer: the full desired content of each file, and a summary. */
export interface IngestResult { tickets: Ticket[]; edges: Edge[]; findings: SpFinding[]; refs: RefsRow[]; schedule: ScheduleRow[]; links: GraphRow[]; xrefs: GraphRow[]; report: SpIngestReport }
/** One ledger found on disk. */
export interface FoundLedger { path: string; layout: 'per-plan' | 'flat'; root: string }

export { IMPL_STATUSES } from '../../schema.ts';
export const PLAN_KINDS = ['sp_constraint', 'sp_review_focus'];
export const LEDGER_KINDS = ['sp_ruling', 'sp_parked', 'sp_deferred'];
export const EDGE_KIND = 'sp_needs';
// idChars and slugChars cap the parts of a key `sp:<slug>/<id>` (so a key is at most 3 + 48 + 1 + 24 = 76 characters). A plan file name longer
// than slugChars is shortened (planSlug), never refused: the 2.0.2 key grammar and length hold for every key written.
export const LIMITS = { planBytes: 8 << 20, ledgerBytes: 2 << 20, tasks: 500, ledgerLines: 2000, summary: 200, finding: 500, note: 120, idChars: 24, slugChars: 48 };

export const fail = (msgs: string | string[]) => new IngestError(Array.isArray(msgs) ? msgs : [msgs], 'SpIngestError');
export const ID = '[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*';
export const hasDigit = (id: string): boolean => /[0-9]/.test(id);
export const jiraXref = (x: Record<string, unknown>): boolean => x.type === 'ticket' && String(x.sys).split(':')[0] === 'jira';

export const lt = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const normPlan = (p: unknown): string => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
// Does a ledger identity name this plan? Exact repo-relative match, or one path is a /-suffix of the other (absolute or subdir-relative).
export function ledgerNamesPlan(identity: unknown, planPath: unknown): boolean {
  const a = normPlan(identity), b = normPlan(planPath);
  return a === b || a.endsWith('/' + b) || b.endsWith('/' + a);
}
