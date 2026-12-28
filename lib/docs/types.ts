// Shapes shared by the document generators. Extras are fed by the caller from node kinds that lib/model.ts does not carry yet.
import type { Model, PlanConfig } from '../model.ts';
import type { DataPolicy } from './policy.ts';
import type { ActualRow, HistoryRecord } from '../forecast.ts';
import type { ImpactInput } from '../impact.ts';
import type { ModuleForecastInput } from '../module-forecast.ts';
import type { ProgressTicket } from '../progress.ts';

type Requirement = { id: string; text?: string; status?: string; kind?: string; priority?: string; acceptance?: string[]; satisfiedBy?: string[]; source?: string; /** the reviewers' verdict label (lib/flow/verdict.ts); absent when not reviewed */ verdict?: string; /** a cross-cutting rule (`RULE-<n>`): not a criterion */ crossCutting?: boolean };
type Decision = { id: string; title?: string; status?: string; date?: string; affects?: string[]; supersedes?: string[]; derivation?: string };
export type Repo = { id: string; stack?: string[]; commands?: Record<string, string> };
type Team = { id: string; name?: string; members?: string[]; owns?: string[] };
type TaskEvent = { task: string; to?: string; at?: string; by?: string; evidence?: string[] };
type Module = { repo: string; path: string; hotspot?: number; churn?: number; authors?: string[]; bus1?: boolean };
export type Extras = { people?: readonly { id: string; name?: string }[]; requirements?: readonly Requirement[]; decisions?: readonly Decision[]; repos?: readonly Repo[]; teams?: readonly Team[]; events?: readonly TaskEvent[]; modules?: readonly Module[]; /** the rows the change-impact report reads (lib/impact.ts): present when the project has criteria; the generator adds the model's epics and consumers */ impactRows?: Pick<ImpactInput, 'refs' | 'requirements' | 'links' | 'xrefs'>;
  /** product modules (modules.jsonl), the module of each ticket (cache/module-links.jsonl) and the daily scope snapshots (cache/scope.jsonl); absent when the file is */
  productModules?: readonly { id: string; name: string; paths: readonly string[]; owners: readonly string[] }[];
  moduleLinks?: readonly { key: string; module: string; conf: string }[];
  scope?: readonly { at: string; open_pts: number; done_pts: number; total_pts: number; open_n: number; done_n: number }[];
  /** what the live documents' fingerprints cover besides the text they print (sha16 each): the tracker observations, the module map, the files the modules cover */
  inputs?: { tracker: string; moduleMap: string; covered: string };
  /** the numbers of progress.md that need the tracker cache and the index: one row per ticket and what the per-module forecast resamples (src/commands/docs-live.ts) */
  progress?: { rows: readonly ProgressTicket[]; problem: 'no-modules' | 'old-links' | null; forecast: ModuleForecastInput };
  /** the tracker tickets of the plan's tickets (the `ticket` rows of the xref kind: `id` is the plan ticket, `xid` the tracker key); absent when there is none */
  trackers?: readonly { id: string; sys: string; xid: string }[];
  /** what `plangraph forecast` reads besides the plan: the finished sprints (history.jsonl) and the measured tickets (actuals.jsonl); absent when neither file has a row */
  forecast?: { history: readonly HistoryRecord[]; actuals: readonly ActualRow[] } };

export type Ctx = { extras: Extras; cfg: PlanConfig; policy: DataPolicy; key?: string };
export type Generator = {
  id: string;
  title: (key?: string) => string;
  v: number;
  /** relative output path under the docs out directory */
  out(cfg: PlanConfig, key?: string): string;
  /** one file per key (repo-page); absent for a single-file generator */
  keys?(model: Model, extras: Extras, cfg?: PlanConfig): string[];
  /** false: the generator writes no document for this configuration (the company roadmap without `docs.areas`); absent: always on */
  enabled?(cfg: PlanConfig): boolean;
  inputs(model: Model, c: Ctx): string[];
  render(model: Model, policy: DataPolicy, c: Ctx): string;
  /** what the data-class scan reads instead of the whole document: the values the document prints from the data, one per line. A generator
   *  whose fixed headings and sentences could equal a ticket summary (impact.md: `Downstream`, `Removed requirements`) gives it, so only
   *  data can stop the build. Absent: the whole document is scanned. */
  scanText?(model: Model, policy: DataPolicy, c: Ctx): string;
};
