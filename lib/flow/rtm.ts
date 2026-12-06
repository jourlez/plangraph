// The requirements traceability matrix (spec 5.2 step 5): requirement -> satisfying tasks -> state. Pure.
// A task that is skipped or removed no longer counts toward a requirement. A requirement with no satisfying link is an orphan.
// One definition of the state, shared by `flow status` (here) and the rtm document (lib/docs/generators/rtm.ts): requirementState and verifies.
import type { Model } from '../model.ts';
import type { FlowLink } from './brief.ts';
import { deriveAll } from './state.ts';
import type { EventIn, TaskState } from './state.ts';
import { depsFromModel } from './deps.ts';

/** The state of a requirement, by the names docs/INTEGRATIONS.md documents. `flow status` prints `open` as `proposed` (its name since 2.0). */
export type RequirementState = 'orphan' | 'open' | 'implemented' | 'verified';
type RtmStatus = 'proposed' | 'implemented' | 'verified' | 'orphan';
export interface RtmRow {
  requirement: string; tasks: { key: string; state: TaskState }[]; status: RtmStatus; /** the reviewers' verdict label (lib/flow/verdict.ts); absent when nobody reviewed the criterion */ verdict?: string;
  /** a cross-cutting rule (`RULE-<n>`, `ingest rules`): a constraint that `affects` tickets, never a criterion a task satisfies. Its status keeps
   *  the name `orphan` when nothing satisfies it (2.3 compatibility); summaries leave it out of their orphan counts (2.4.0). Absent otherwise. */
  crossCutting?: true;
  /** a requirement the plan dropped (a replaced older node, a removed criterion): not a requirement the plan has, so `flow status` leaves it out of its rows and counts */
  dropped?: true;
}
export interface RtmExtras { requirements?: readonly { id: string; crossCutting?: boolean; status?: string }[]; links?: readonly FlowLink[]; merged?: (ref: string) => boolean; /** criterion id -> verdict label */ verdicts?: ReadonlyMap<string, string> }

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** The plain-text state of a row: a cross-cutting rule nothing satisfies is `orphan (cross-cutting rule, not linked to tasks)`, so a reader does
 *  not take it for a criterion without a task; every other state is its name. Shared by `flow status` and rtm.md. */
export const stateText = (state: string, crossCutting: boolean | undefined): string => (crossCutting === true && state === 'orphan' ? 'orphan (cross-cutting rule, not linked to tasks)' : state);
/** Evidence of verification: a test result (`test:`), a person's check (`human:`) or a pull request (`pr:`, accepted as `flow status` always did). */
export const verifies = (ref: string): boolean => ref.startsWith('test:') || ref.startsWith('human:') || ref.startsWith('pr:');
/** orphan: no satisfying task. open: a counted task is not done. implemented: every counted task is done. verified: implemented and every
 * counted task has evidence of verification. An ignored task (skipped or removed) is not counted; when every task is ignored, the requirement is open. */
export function requirementState(tasks: readonly { done: boolean; proven: boolean; ignored?: boolean }[]): RequirementState {
  if (!tasks.length) return 'orphan';
  const live = tasks.filter((t) => !t.ignored);
  if (!live.length || !live.every((t) => t.done)) return 'open';
  return live.every((t) => t.proven) ? 'verified' : 'implemented';
}

/** Per task: its flow state, whether it counts as done (its flow events say so, or its ticket's impl_status is `done`: an ingested ledger) and
 * whether it is proven (the evidence of its last event holds evidence of verification). Both views read the tasks through this. */
export function taskFacts(model: Model, events: readonly EventIn[], keys: readonly string[], merged?: (ref: string) => boolean): Map<string, { state: TaskState; done: boolean; proven: boolean; ignored: boolean }> {
  const derived = deriveAll(keys, events, depsFromModel(model), merged ? { merged } : {}), out = new Map<string, { state: TaskState; done: boolean; proven: boolean; ignored: boolean }>();
  for (const key of keys) {
    const d = derived.get(key) as { state: TaskState; evidence: string[] }; // every key was passed to deriveAll
    out.set(key, { state: d.state, done: d.state === 'done' || model.tickets.get(key)?.impl_status === 'done', proven: d.evidence.some(verifies), ignored: d.state === 'skipped' || d.state === 'removed' });
  }
  return out;
}

export function rtm(model: Model, events: readonly EventIn[], extras: RtmExtras = {}): RtmRow[] {
  const by = new Map<string, Set<string>>();
  for (const l of extras.links ?? []) if (l.rel === 'satisfies' && l.to_type === 'requirement') { const s = by.get(l.to); if (s) s.add(l.from); else by.set(l.to, new Set([l.from])); }
  const reqs = [...new Set([...(extras.requirements ?? []).map((r) => r.id), ...by.keys()])].sort(cmp), rules = new Set((extras.requirements ?? []).filter((r) => r.crossCutting === true).map((r) => r.id)), gone = new Set((extras.requirements ?? []).filter((r) => r.status === 'dropped').map((r) => r.id));
  const facts = taskFacts(model, events, [...new Set([...by.values()].flatMap((s) => [...s]))].sort(cmp), extras.merged);
  return reqs.map((requirement): RtmRow => {
    const all = [...(by.get(requirement) ?? [])].sort(cmp), f = all.map((key) => facts.get(key) as { state: TaskState; done: boolean; proven: boolean; ignored: boolean }); // every linked key has facts
    const st = requirementState(f);
    return { requirement, tasks: all.map((key, i) => ({ key, state: (f[i] as { state: TaskState }).state })), status: st === 'open' ? 'proposed' : st, ...(extras.verdicts?.has(requirement) ? { verdict: extras.verdicts.get(requirement) as string } : {}), ...(rules.has(requirement) ? { crossCutting: true as const } : {}), ...(gone.has(requirement) ? { dropped: true as const } : {}) };
  });
}

/** One definition of the requirement counts, shared by `status`, `flow status` and the takeover gap list. A dropped requirement is in no total
 *  (named apart); `byStatus` is the requirements' own status, `byState` their derived state with a cross-cutting rule nothing satisfies left out of
 *  `orphan` (rules are counted on their own, nothing satisfies a rule). `orphan` is therefore: live, not a rule, no satisfying task. */
export interface ReqCountRow { status?: string; state?: string; crossCutting?: boolean }
export interface RequirementCounts { live: number; byStatus: [string, number][]; byState: [string, number][]; rules: number; dropped: number }
const tally = (xs: string[]): [string, number][] => { const m = new Map<string, number>(); for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1); return [...m].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])); };
export function requirementCounts(rows: readonly ReqCountRow[]): RequirementCounts {
  const live = rows.filter((r) => r.status !== 'dropped');
  return {
    live: live.length, dropped: rows.length - live.length, rules: live.filter((r) => r.crossCutting === true).length,
    byStatus: tally(live.map((r) => r.status ?? 'proposed')),
    byState: tally(live.flatMap((r) => (r.state && !(r.crossCutting === true && r.state === 'orphan') ? [r.state] : [])))
  };
}
/** The one line that says what was counted: `requirements: 4 (accepted 2, proposed 2); orphan 1, implemented 1; cross-cutting rules 1; dropped 2`. */
export function requirementsLine(c: RequirementCounts, fmt: (s: string) => string = (s) => s): string {
  return `requirements: ${c.live}${c.live ? ` (${c.byStatus.map(([s, n]) => `${fmt(s)} ${n}`).join(', ')})` : ''}` + (c.byState.length ? `; ${c.byState.map(([s, n]) => `${fmt(s)} ${n}`).join(', ')}` : '') + (c.rules ? `; cross-cutting rules ${c.rules}` : '') + (c.dropped ? `; dropped ${c.dropped}` : '');
}
