// The delivered layer of spec coverage: one pure function from the tracker's newest observation of a ticket, the plan's own status, the code evidence the graph holds
// and the flow facts, to a state per ticket; one that takes the WEAKEST state of the tickets a statement reaches; one that rolls the states into two bounds.
// No I/O, no network, deterministic. The plan's ticket status is a cache: the newest tracker observation (history tier, else the tracker cache) beats it.
//   dropped         the tracker resolved it as not delivered (Won't Do, Duplicate, Cannot Reproduce ...: data, lib/spec/delivered.json); never counted as delivered
//   ticketed        a ticket exists, nothing says it started
//   in_progress     the tracker says it is under way, or the flow says so, or code is linked while no done signal exists
//   conflicted      the plan snapshot says done and the newest tracker observation says it is not (reopened, or the plan was closed locally): which is newer is not known
//   claimed_done    done by the tracker (or the plan) with NO code linked to it: unverified, reported apart, never merged into delivered
//   code_evidenced  done, and a merged pull request or a commit that names the ticket's key exists in the graph (a revert, a merge-only or a docs-only commit does not count)
//   verified        done, and the flow holds a test, person or pull request proof for it (the flow's own `proven`)
// A statement takes the weakest state of the tickets it reaches (all of them are required); an accepted project requirement that no ticket satisfies makes it `specified`.
// Lower bound: only code_evidenced and verified statements are delivered. Upper bound: claimed_done counts too. Neither counts a conflicted or dropped one.
import fs from 'node:fs';
import path from 'node:path';
import { norm } from './text.ts';
import type { DeliveredOverrides } from './config.ts';

type TicketState = 'dropped' | 'ticketed' | 'in_progress' | 'conflicted' | 'claimed_done' | 'code_evidenced' | 'verified';
export type DelivState = 'not_specified' | 'specified' | TicketState;
export const DELIV_STATES: readonly DelivState[] = ['not_specified', 'specified', 'dropped', 'ticketed', 'in_progress', 'conflicted', 'claimed_done', 'code_evidenced', 'verified'];
const RANK = new Map<string, number>(DELIV_STATES.map((s, i) => [s, i] as const));

/** What the newest tracker observation of a ticket says. `category` and `resolution` come from the history tier only (a cache observation holds a status alone). */
export interface TrackerObs { tier: 'history' | 'cache'; status: string; category: string; resolution: string; at: string }
export interface DelivTicket {
  key: string; obs: TrackerObs | null;
  /** the plan snapshot: whether it holds a status at all, and whether that status is a closed one */
  planKnown: boolean; planDone: boolean;
  /** the flow's own facts: it says done, it says started (claimed, in progress, in review), the evidence of its last event proves it */
  flowDone: boolean; flowStarted: boolean; proven: boolean;
  /** commits that name the ticket (a revert, merge-only or docs-only one is already left out) plus merged pull requests that name it */
  code: number;
}
export interface DelivLists { notDelivered: ReadonlySet<string>; mergedStates: ReadonlySet<string>; skipPrefixes: readonly string[]; docsExt: readonly string[]; closed: ReadonlySet<string> }

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 200) : []);
let shipped: Record<string, unknown> | null = null;
function shippedData(): Record<string, unknown> {
  if (shipped !== null) return shipped;
  try { const j: unknown = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'delivered.json'), 'utf8')); shipped = j !== null && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : {}; } catch { shipped = {}; }
  return shipped;
}
/** The word lists in force: the shipped data, a list of the config replacing the shipped one; `closed` are the plan's closed statuses (config.closed_statuses and Done). */
export function delivLists(over: DeliveredOverrides, closed: Iterable<string>): DelivLists {
  const d = shippedData(), pick = (o: string[] | undefined, k: string): string[] => o ?? strs(d[k]);
  return {
    notDelivered: new Set(pick(over.notDelivered, 'not_delivered_resolutions').map(norm)), mergedStates: new Set(pick(over.mergedStates, 'merged_states').map(norm)),
    skipPrefixes: pick(over.skipPrefixes, 'skip_subject_prefixes').map(norm).filter((p) => p !== ''), docsExt: pick(over.docsExt, 'docs_extensions').map((e) => e.toLowerCase()).filter((e) => e !== ''), closed: new Set(closed),
  };
}

/** Does this commit subject mark a commit that is not delivery evidence (its first word is a skip prefix: a revert, a merge, work in progress)? */
export const skipSubject = (subject: string, l: DelivLists): boolean => { const first = norm(subject).split(' ')[0] ?? ''; return l.skipPrefixes.includes(first); };
/** A commit that changed only documentation files is not evidence that a feature exists. A commit with no path list counts (nothing says it is docs). */
export const docsOnly = (paths: readonly string[], l: DelivLists): boolean => paths.length > 0 && paths.every((p) => l.docsExt.some((e) => p.toLowerCase().endsWith(e)));
/** Is this pull request merged: its host state is a merged one, or it names a merge commit? */
export const prMerged = (state: string, mergeCommit: string, l: DelivLists): boolean => mergeCommit !== '' || l.mergedStates.has(norm(state));

export interface TicketVerdict { state: TicketState; /** where the status came from */ tier: 'history' | 'cache' | 'plan' | 'none'; /** the plan snapshot and the newest tracker observation disagree: `plan_lags` (the tracker is done, the plan is not), `reopened` (the plan is done, the tracker is not) */ disagree: 'plan_lags' | 'reopened' | null; why: string }

/** The state of one ticket. The newest tracker observation decides done-ness when one exists; the plan status (and the flow) only when none does. */
export function ticketState(t: DelivTicket, l: DelivLists): TicketVerdict {
  const o = t.obs, tier = o === null ? (t.planKnown || t.flowDone ? 'plan' : 'none') : o.tier;
  if (o !== null && o.resolution !== '' && l.notDelivered.has(norm(o.resolution))) return { state: 'dropped', tier, disagree: null, why: 'the tracker resolved it as not delivered' };
  const obsDone = o !== null && (o.category === 'done' || l.closed.has(o.status));
  const disagree = o !== null && t.planKnown && t.planDone !== obsDone ? (obsDone ? 'plan_lags' : 'reopened') : null;
  if (disagree === 'reopened') return { state: 'conflicted', tier, disagree, why: 'the plan says done, the newest tracker observation says it is not' };
  const done = o !== null ? obsDone : t.planDone || t.flowDone;
  if (!done) {
    const started = (o !== null && o.category === 'indeterminate') || t.flowStarted || t.code > 0;
    return { state: started ? 'in_progress' : 'ticketed', tier, disagree, why: started ? 'started, not done' : 'not started' };
  }
  if (t.proven) return { state: 'verified', tier, disagree, why: 'done, with test or person proof in the flow' };
  if (t.code > 0) return { state: 'code_evidenced', tier, disagree, why: 'done, with code linked by key' };
  return { state: 'claimed_done', tier, disagree, why: 'done by the tracker or the plan, no code linked' };
}

export interface StatementIn { coverage: string; /** the tickets it reaches (counted, current links) */ tickets: readonly string[]; /** accepted project requirements that no ticket satisfies */ emptyNodes: number }
export interface StatementVerdict { state: DelivState; /** the tickets in the weakest state */ weakest: string[]; /** every ticket is done by some signal (the upper bound's condition) */ allDone: boolean; /** every ticket has code or proof (the lower bound's condition) */ allEvidenced: boolean }

/** The state of one statement: not_specified (no accepted requirement, no link), specified (a requirement no ticket satisfies), else the weakest ticket state. */
export function statementState(s: StatementIn, tickets: ReadonlyMap<string, TicketVerdict>): StatementVerdict {
  const none = (state: DelivState): StatementVerdict => ({ state, weakest: [], allDone: false, allEvidenced: false });
  if (s.coverage === 'uncovered' || s.coverage === 'pending') return none('not_specified');
  const ts = s.tickets.flatMap((k) => { const v = tickets.get(k); return v === undefined ? [] : [[k, v.state] as const]; });
  if (s.coverage === 'specified' || ts.length === 0 || s.emptyNodes > 0) return none('specified');
  let worst = RANK.get(ts[0]?.[1] ?? 'ticketed') as number;
  for (const [, st] of ts) worst = Math.min(worst, RANK.get(st) as number);
  const state = DELIV_STATES[worst] as DelivState, rank = (x: string): number => RANK.get(x) as number;
  return { state, weakest: ts.filter(([, st]) => rank(st) === worst).map(([k]) => k).sort(), allDone: ts.every(([, st]) => rank(st) >= (RANK.get('claimed_done') as number)), allEvidenced: ts.every(([, st]) => rank(st) >= (RANK.get('code_evidenced') as number)) };
}

export interface Bounds { statements: number; lower: number; upper: number; pctLower: number | null; pctUpper: number | null; claimed_done: number; /** covered statements whose weakest done ticket has no code link */ unverified: number; states: Record<string, number> }
const pct = (a: number, b: number): number | null => (b === 0 ? null : Math.round((a * 100) / b));
/** The counts per state and the two bounds over some statements (`countable`: every statement the percentages count; `covered`: whether its coverage is a full one: only those can be delivered). */
export function bounds(rows: readonly { verdict: StatementVerdict; covered: boolean }[]): Bounds {
  const states: Record<string, number> = Object.fromEntries(DELIV_STATES.map((s) => [s, 0]));
  let lower = 0, upper = 0, claimed = 0;
  for (const r of rows) {
    states[r.verdict.state] = (states[r.verdict.state] ?? 0) + 1;
    if (!r.covered) continue;
    if (r.verdict.allEvidenced) lower++;
    if (r.verdict.allDone) upper++;
    if (r.verdict.state === 'claimed_done') claimed++;
  }
  return { statements: rows.length, lower, upper, pctLower: pct(lower, rows.length), pctUpper: pct(upper, rows.length), claimed_done: claimed, unverified: claimed, states };
}
