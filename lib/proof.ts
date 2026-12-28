// lib/proof.ts: proof records, what was found or not found when a Done claim was checked (a reopening with its reason, a flow `done` with its evidence,
// a code search). Kept as extension nodes of type x-plangraph.proof, which every reader carries as opaque nodes, so no format version changes and an
// older release opens the graph. The newest proof of a task is the one that counts. Pure: the callers read and write the nodes through the plan store.
import { oneLine } from './sanitize.ts';
export const PROOF_TYPE = 'x-plangraph.proof';
type ProofKind = 'reopened' | 'reopen_undone' | 'flow_done' | 'code_verified' | 'claim_unverified';
/** `commit` is the repository commit the code was read at (a `code_verified` proof): later commits to the task's files make the verification stale. */
export interface Proof { task: string; kind: ProofKind; at: string; reason: string; commit?: string }
const KINDS: readonly string[] = ['reopened', 'reopen_undone', 'flow_done', 'code_verified', 'claim_unverified'];

/** The node id: the task, the kind and the time, so two proofs never share a node. */
export const proofId = (p: Proof): string => `${p.task}~${p.kind}~${p.at}`;
/** The task of a reopening proof, read from the id its node file holds (`pg:x-plangraph.proof/<task>~reopened~<at>`); null for any other node. It answers for a proof whose file is gone. */
export const reopenedTaskOf = (nodeId: string): string | null => /^pg:x-plangraph\.proof\/(.+)~reopened~[^~]*$/.exec(nodeId)?.[1] ?? null;
export const proofFields = (p: Proof): Record<string, string> => ({ task: p.task, kind: p.kind, at: p.at, reason: p.reason, ...(p.commit ? { commit: p.commit } : {}) });
/** A proof from a node's fields, or null when the node is not a well-formed proof. */
export function parseProof(_id: string, f: Record<string, unknown>): Proof {
  const commit = typeof f.commit === 'string' && /^[0-9a-f]{7,64}$/.test(f.commit) ? f.commit : undefined;
  return { task: String(f.task ?? ''), kind: String(f.kind ?? '') as ProofKind, at: String(f.at ?? ''), reason: String(f.reason ?? ''), ...(commit ? { commit } : {}) };
}
const isProof = (p: Proof): boolean => p.task !== '' && p.at !== '' && KINDS.includes(p.kind);
/** The newest proof of a task (the later `at`; the later kind name on a tie), or null. */
export function latestProof(proofs: readonly Proof[], task: string): Proof | null {
  let best: Proof | null = null;
  for (const p of proofs) if (p.task === task && (best === null || p.at > best.at || (p.at === best.at && p.kind > best.kind))) best = p;
  return best;
}
/** Every proof stored in a plan store's extension nodes, well-formed ones only. */
export function readProofs(store: { readExtNodes(): Array<{ type: string; id: string; fields: Record<string, unknown> }> }): Proof[] {
  return store.readExtNodes().filter((n) => n.type === PROOF_TYPE).map((n) => parseProof(n.id, n.fields)).filter(isProof);
}
/** Writes proofs for the tasks given, one node each; returns how many files changed. */
export function writeProofs(store: { setExtNode(type: string, id: string, fields: Record<string, string>, opts?: { precheck?: boolean }): number }, proofs: readonly Proof[]): number {
  let n = 0;
  for (const p of proofs) n += store.setExtNode(PROOF_TYPE, proofId(p), proofFields(p), { precheck: true });
  return n;
}
/** The lines `ticket` prints for one task: newest first, `proof: KIND DATE reason`. */
export function proofLines(proofs: readonly Proof[], task: string): string[] {
  return proofs.filter((p) => p.task === task).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).map((p) => `proof: ${p.kind} ${oneLine(p.at.slice(0, 10), 12)} ${oneLine(p.reason, 200)}`);
}
