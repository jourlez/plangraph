// Shapes shared by the document generators. Extras are fed by the caller from node kinds that lib/model.ts does not carry yet.
import type { Model, PlanConfig } from '../model.ts';
import type { DataPolicy } from './policy.ts';
import type { ImpactInput } from '../impact.ts';

type Requirement = { id: string; text?: string; status?: string; kind?: string; priority?: string; acceptance?: string[]; satisfiedBy?: string[]; source?: string; /** the reviewers' verdict label (lib/flow/verdict.ts); absent when not reviewed */ verdict?: string; /** a cross-cutting rule (`RULE-<n>`): not a criterion */ crossCutting?: boolean };
type Decision = { id: string; title?: string; status?: string; date?: string; affects?: string[]; supersedes?: string[]; derivation?: string };
export type Repo = { id: string; stack?: string[]; commands?: Record<string, string> };
type Team = { id: string; name?: string; members?: string[]; owns?: string[] };
type TaskEvent = { task: string; to?: string; at?: string; by?: string; evidence?: string[] };
type Module = { repo: string; path: string; hotspot?: number; churn?: number; authors?: string[]; bus1?: boolean };
export type Extras = { requirements?: readonly Requirement[]; decisions?: readonly Decision[]; repos?: readonly Repo[]; teams?: readonly Team[]; events?: readonly TaskEvent[]; modules?: readonly Module[]; /** the rows the change-impact report reads (lib/impact.ts): present when the project has criteria; the generator adds the model's epics and consumers */ impactRows?: Pick<ImpactInput, 'refs' | 'requirements' | 'links' | 'xrefs'> };

export type Ctx = { extras: Extras; cfg: PlanConfig; policy: DataPolicy; key?: string };
export type Generator = {
  id: string;
  title: (key?: string) => string;
  v: number;
  /** relative output path under the docs out directory */
  out(cfg: PlanConfig, key?: string): string;
  /** one file per key (repo-page); absent for a single-file generator */
  keys?(model: Model, extras: Extras): string[];
  inputs(model: Model, c: Ctx): string[];
  render(model: Model, policy: DataPolicy, c: Ctx): string;
  /** what the data-class scan reads instead of the whole document: the values the document prints from the data, one per line. A generator
   *  whose fixed headings and sentences could equal a ticket summary (impact.md: `Downstream`, `Removed requirements`) gives it, so only
   *  data can stop the build. Absent: the whole document is scanned. */
  scanText?(model: Model, policy: DataPolicy, c: Ctx): string;
};
