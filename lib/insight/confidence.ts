// Edge confidence for the history tier: classes, independence families, automatic promotion and demotion, human confirmation, and the history of every change.
// Pure: every function returns a new edge and never mutates its input; time is an argument (ISO 8601 text in one zone, compared as text).
// The rules are written out in docs/INSIGHT.md; keep both in step.

/** Ordered weakest to strongest. */
export const CONFIDENCE_CLASSES = ['inferred', 'deterministic', 'declared'] as const;
export type Confidence = (typeof CONFIDENCE_CLASSES)[number];
const rank = (c: Confidence): number => CONFIDENCE_CLASSES.indexOf(c);

export interface Evidence { kind: string; ref: string; weight?: number }
export interface HistoryEntry { at: string; from: Confidence; to: Confidence; reason: string; evidence_refs: string[]; by: 'auto' | 'human' }
export interface Edge {
  type: string; from: string; to: string; evidence: Evidence[]; confidence: Confidence; confidence_history: HistoryEntry[];
  confirmed_by?: string; confirmed_at?: string;
}

const FAMILY_OF: Readonly<Record<string, string>> = {
  commit_key: 'git-activity', pr_link: 'git-activity', branch_name: 'git-activity',
  function_names: 'deployment', pipeline_target: 'deployment', resource_tag: 'deployment',
  name_match: 'naming', declared: 'declared', human: 'human',
};
/** The independence family of an evidence kind. Two evidence of one family count once. A kind not in the table is its own family (`kind:<kind>`). */
export const familyOf = (kind: string): string => FAMILY_OF[kind] ?? `kind:${kind}`;

const refOf = (e: Evidence): string => `${e.kind}:${e.ref}`;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sortEvidence = (list: readonly Evidence[]): Evidence[] => [...list].sort((a, b) => cmp(a.kind, b.kind) || cmp(a.ref, b.ref));

/** A new edge: inferred, no evidence, no history. */
export const newEdge = (type: string, from: string, to: string): Edge => ({ type, from, to, evidence: [], confidence: 'inferred', confidence_history: [] });

/** The families present among the evidence that is not a declaration, sorted. */
const independentFamilies = (e: Edge): string[] => [...new Set(e.evidence.filter((x) => x.kind !== 'declared').map((x) => familyOf(x.kind)))].sort();

/**
 * The class the evidence alone supports (a human confirmation is not looked at here):
 * 'declared' when any evidence has kind `declared` (the source says so); else 'deterministic' when at least two independence families are present; else 'inferred'.
 */
export function targetConfidence(e: Pick<Edge, 'evidence'>): Confidence {
  if (e.evidence.some((x) => x.kind === 'declared')) return 'declared';
  return independentFamilies(e as Edge).length >= 2 ? 'deterministic' : 'inferred';
}

function append(e: Edge, to: Confidence, at: string, by: 'auto' | 'human', reason: string, refs: string[]): Edge {
  const last = e.confidence_history[e.confidence_history.length - 1];
  if (last && at < last.at) throw new RangeError(`history entry at ${at} is before the last entry at ${last.at}`);
  return { ...e, confidence: to, confidence_history: [...e.confidence_history, { at, from: e.confidence, to, reason, evidence_refs: refs, by }] };
}

/**
 * Applies the rules at time `at` and returns the edge (a copy; equal to the input when nothing changes, so evaluating twice adds nothing).
 * - confirmed by a human: the class is 'declared' and stays so until the confirmation is revoked.
 * - otherwise the class becomes `targetConfidence`: higher is a promotion, lower a demotion; each appends one history entry with reason, the evidence refs and by 'auto'.
 *   A demotion lists the refs that justified the old class (from the previous history entry) and are gone now.
 */
export function evaluate(edge: Edge, at: string, reasonOverride?: string): Edge {
  const e: Edge = { ...edge, evidence: sortEvidence(edge.evidence), confidence_history: [...edge.confidence_history] };
  if (e.confirmed_by !== undefined) return e.confidence === 'declared' ? e : append(e, 'declared', at, 'human', `confirmed by ${e.confirmed_by}`, [`human:${e.confirmed_by}`]);
  const to = targetConfidence(e);
  if (to === e.confidence) return e;
  if (rank(to) > rank(e.confidence)) {
    if (to === 'declared') return append(e, to, at, 'auto', 'the source declares it', e.evidence.filter((x) => x.kind === 'declared').map(refOf));
    const fams = independentFamilies(e);
    return append(e, to, at, 'auto', `two independent evidence kinds agree (${fams.join(', ')})`, e.evidence.filter((x) => x.kind !== 'declared').map(refOf));
  }
  const present = new Set(e.evidence.map(refOf));
  const prior = e.confidence_history[e.confidence_history.length - 1]?.evidence_refs ?? [];
  return append(e, to, at, 'auto', reasonOverride ?? 'evidence lost', prior.filter((r) => !present.has(r)));
}

/** Adds evidence (the same kind and ref replaces the earlier one, so its weight updates) and re-evaluates. */
export function addEvidence(edge: Edge, evidence: Evidence, at: string): Edge {
  const rest = edge.evidence.filter((x) => !(x.kind === evidence.kind && x.ref === evidence.ref));
  return evaluate({ ...edge, evidence: [...rest, { ...evidence }] }, at);
}

/** Removes the evidence with this kind and ref (when present) and re-evaluates, which demotes the edge if that evidence justified its class. */
export function removeEvidence(edge: Edge, kind: string, ref: string, at: string): Edge {
  return evaluate({ ...edge, evidence: edge.evidence.filter((x) => !(x.kind === kind && x.ref === ref)) }, at);
}

/** A human confirms the link: class 'declared', `confirmed_by` and `confirmed_at` set. Survives every demotion until `revokeConfirmation`. */
export function confirmEdge(edge: Edge, who: string, at: string): Edge {
  if (typeof who !== 'string' || who.trim() === '') throw new RangeError('a confirmation needs who confirmed it');
  return evaluate({ ...edge, confirmed_by: who, confirmed_at: at }, at);
}

/** Removes the confirmation and re-applies the rules (a demotion with reason 'confirmation revoked' when the evidence does not support 'declared'). */
export function revokeConfirmation(edge: Edge, at: string): Edge {
  if (edge.confirmed_by === undefined) return evaluate(edge, at);
  const { confirmed_by: _by, confirmed_at: _at, ...rest } = edge;
  return evaluate(rest, at, 'confirmation revoked');
}
