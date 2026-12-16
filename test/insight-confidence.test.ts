// lib/insight/confidence.ts: edge confidence classes, independence families, promotion, demotion, confirmation, history.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addEvidence, confirmEdge, evaluate, familyOf, newEdge, removeEvidence, revokeConfirmation, targetConfidence } from '../lib/insight/confidence.ts';
import type { Edge } from '../lib/insight/confidence.ts';

const T1 = '2026-06-01T00:00:00Z', T2 = '2026-06-02T00:00:00Z', T3 = '2026-06-03T00:00:00Z', T4 = '2026-06-04T00:00:00Z';
const fresh = (): Edge => newEdge('deployed_as', 'repo:acme-api', 'resource:prod-acme-api');

test('families: the documented grouping, and an unknown kind is its own family', () => {
  assert.deepEqual(['commit_key', 'pr_link', 'branch_name'].map(familyOf), ['git-activity', 'git-activity', 'git-activity']);
  assert.deepEqual(['function_names', 'pipeline_target', 'resource_tag'].map(familyOf), ['deployment', 'deployment', 'deployment']);
  assert.equal(familyOf('name_match'), 'naming');
  assert.equal(familyOf('declared'), 'declared');
  assert.equal(familyOf('human'), 'human');
  assert.equal(familyOf('something_new'), 'kind:something_new');
});

test('a new edge is inferred with no history; no evidence keeps it there', () => {
  const e = fresh();
  assert.deepEqual([e.confidence, e.evidence, e.confidence_history], ['inferred', [], []]);
  assert.deepEqual(evaluate(e, T1), e);
});

test('one evidence stays inferred and adds no history', () => {
  const e = addEvidence(fresh(), { kind: 'commit_key', ref: 'ACME-5 in 3 commits' }, T1);
  assert.equal(e.confidence, 'inferred');
  assert.deepEqual(e.confidence_history, []);
});

test('two independent families promote to deterministic with a history entry naming the evidence', () => {
  let e = addEvidence(fresh(), { kind: 'commit_key', ref: 'ACME-5' }, T1);
  e = addEvidence(e, { kind: 'function_names', ref: '11 of 11 names match' }, T2);
  assert.equal(e.confidence, 'deterministic');
  assert.deepEqual(e.confidence_history, [{ at: T2, from: 'inferred', to: 'deterministic', reason: 'two independent evidence kinds agree (deployment, git-activity)', evidence_refs: ['commit_key:ACME-5', 'function_names:11 of 11 names match'], by: 'auto' }]);
});

test('two evidence of the same family do not promote', () => {
  let e = addEvidence(fresh(), { kind: 'commit_key', ref: 'ACME-5' }, T1);
  e = addEvidence(e, { kind: 'pr_link', ref: 'PR 2' }, T2);
  e = addEvidence(e, { kind: 'branch_name', ref: 'feature/ACME-5' }, T3);
  assert.equal(e.confidence, 'inferred');
  assert.equal(e.evidence.length, 3);
});

test('a declaration promotes to declared at once, whatever else is there', () => {
  const e = addEvidence(fresh(), { kind: 'declared', ref: 'azure-pipelines.yml appName' }, T1);
  assert.equal(e.confidence, 'declared');
  assert.deepEqual([e.confidence_history[0]!.from, e.confidence_history[0]!.to, e.confidence_history[0]!.by, e.confidence_history[0]!.reason], ['inferred', 'declared', 'auto', 'the source declares it']);
});

test('removing the evidence that justified a class demotes with a history entry listing the lost evidence', () => {
  let e = addEvidence(fresh(), { kind: 'commit_key', ref: 'ACME-5' }, T1);
  e = addEvidence(e, { kind: 'function_names', ref: 'names' }, T2);
  e = removeEvidence(e, 'function_names', 'names', T3);
  assert.equal(e.confidence, 'inferred');
  assert.deepEqual(e.confidence_history.map((h) => [h.at, h.from, h.to, h.by]), [[T2, 'inferred', 'deterministic', 'auto'], [T3, 'deterministic', 'inferred', 'auto']]);
  assert.deepEqual(e.confidence_history[1]!.evidence_refs, ['function_names:names']);
  assert.match(e.confidence_history[1]!.reason, /^evidence lost/);
});

test('a declared edge falls one step to deterministic when only the declaration is lost but two families remain', () => {
  let e = addEvidence(fresh(), { kind: 'commit_key', ref: 'k' }, T1);
  e = addEvidence(e, { kind: 'resource_tag', ref: 't' }, T1);
  e = addEvidence(e, { kind: 'declared', ref: 'd' }, T2);
  assert.equal(e.confidence, 'declared');
  e = removeEvidence(e, 'declared', 'd', T3);
  assert.equal(e.confidence, 'deterministic');
});

test('evaluate demotes when the evidence list was changed behind its back', () => {
  let e = addEvidence(fresh(), { kind: 'commit_key', ref: 'k' }, T1);
  e = addEvidence(e, { kind: 'resource_tag', ref: 't' }, T2);
  const stripped: Edge = { ...e, evidence: e.evidence.filter((x) => x.kind === 'commit_key') };
  const out = evaluate(stripped, T3);
  assert.equal(out.confidence, 'inferred');
  assert.equal(out.confidence_history.length, 2);
});

test('the same evidence added twice is one evidence (the later weight wins)', () => {
  let e = addEvidence(fresh(), { kind: 'commit_key', ref: 'k', weight: 1 }, T1);
  e = addEvidence(e, { kind: 'commit_key', ref: 'k', weight: 3 }, T2);
  assert.deepEqual(e.evidence, [{ kind: 'commit_key', ref: 'k', weight: 3 }]);
});

test('evidence is kept sorted by kind then ref', () => {
  let e = addEvidence(fresh(), { kind: 'pr_link', ref: 'b' }, T1);
  e = addEvidence(e, { kind: 'commit_key', ref: 'z' }, T1);
  e = addEvidence(e, { kind: 'commit_key', ref: 'a' }, T1);
  assert.deepEqual(e.evidence.map((x) => `${x.kind}:${x.ref}`), ['commit_key:a', 'commit_key:z', 'pr_link:b']);
});

test('a human confirmation sets declared, records who and when, and survives losing all evidence', () => {
  let e = addEvidence(fresh(), { kind: 'name_match', ref: 'name stem' }, T1);
  e = confirmEdge(e, 'tyler', T2);
  assert.deepEqual([e.confidence, e.confirmed_by, e.confirmed_at], ['declared', 'tyler', T2]);
  assert.deepEqual([e.confidence_history[0]!.by, e.confidence_history[0]!.from, e.confidence_history[0]!.to], ['human', 'inferred', 'declared']);
  e = removeEvidence(e, 'name_match', 'name stem', T3);
  assert.equal(e.confidence, 'declared');
  assert.equal(e.confidence_history.length, 1);
});

test('revoking a confirmation re-applies the rules with a history entry', () => {
  let e = confirmEdge(addEvidence(fresh(), { kind: 'name_match', ref: 'x' }, T1), 'tyler', T2);
  e = revokeConfirmation(e, T3);
  assert.equal(e.confidence, 'inferred');
  assert.equal('confirmed_by' in e, false);
  assert.equal('confirmed_at' in e, false);
  assert.deepEqual([e.confidence_history[1]!.from, e.confidence_history[1]!.to, e.confidence_history[1]!.by, e.confidence_history[1]!.reason], ['declared', 'inferred', 'auto', 'confirmation revoked']);
});

test('confirming an edge already declared by its source records the confirmation without a class change', () => {
  let e = addEvidence(fresh(), { kind: 'declared', ref: 'd' }, T1);
  e = confirmEdge(e, 'tyler', T2);
  assert.equal(e.confidence_history.length, 1);
  assert.equal(e.confirmed_by, 'tyler');
  e = revokeConfirmation(e, T3);
  assert.equal(e.confidence, 'declared');
});

test('confirming needs a name; revoking an unconfirmed edge changes nothing', () => {
  assert.throws(() => confirmEdge(fresh(), '', T1), /who/);
  assert.deepEqual(revokeConfirmation(fresh(), T1), fresh());
});

test('evaluate is idempotent and stable: re-evaluating adds nothing, even at a later time', () => {
  let e = addEvidence(fresh(), { kind: 'commit_key', ref: 'k' }, T1);
  e = addEvidence(e, { kind: 'resource_tag', ref: 't' }, T2);
  assert.deepEqual(evaluate(e, T3), e);
  assert.deepEqual(evaluate(evaluate(e, T3), T4), e);
});

test('inputs are never mutated', () => {
  const e = addEvidence(fresh(), { kind: 'commit_key', ref: 'k' }, T1);
  const copy = structuredClone(e);
  addEvidence(e, { kind: 'resource_tag', ref: 't' }, T2);
  confirmEdge(e, 'x', T2);
  removeEvidence(e, 'commit_key', 'k', T2);
  assert.deepEqual(e, copy);
});

test('history stays in time order: an entry older than the last is refused', () => {
  let e = addEvidence(fresh(), { kind: 'declared', ref: 'd' }, T2);
  e = removeEvidence(e, 'declared', 'd', T3);
  assert.throws(() => addEvidence(e, { kind: 'declared', ref: 'd2' }, T1), /before/);
});

test('promotion then demotion then promotion keeps three ordered entries', () => {
  let e = addEvidence(fresh(), { kind: 'commit_key', ref: 'k' }, T1);
  e = addEvidence(e, { kind: 'resource_tag', ref: 't' }, T1);
  e = removeEvidence(e, 'resource_tag', 't', T2);
  e = addEvidence(e, { kind: 'pipeline_target', ref: 'p' }, T3);
  assert.deepEqual(e.confidence_history.map((h) => `${h.from}>${h.to}`), ['inferred>deterministic', 'deterministic>inferred', 'inferred>deterministic']);
  assert.deepEqual(e.confidence_history.map((h) => h.at), [T1, T2, T3]);
});

test('targetConfidence: the class the evidence alone supports', () => {
  assert.equal(targetConfidence(fresh()), 'inferred');
  assert.equal(targetConfidence({ ...fresh(), evidence: [{ kind: 'declared', ref: 'x' }] }), 'declared');
  assert.equal(targetConfidence({ ...fresh(), evidence: [{ kind: 'human', ref: 'x' }, { kind: 'name_match', ref: 'y' }] }), 'deterministic');
});

test('acme query 4: declared + observed + tag + name stem is declared; the name stem alone (acme-web control) is inferred', () => {
  let e = newEdge('deployed_as', 'repo:acme-api', 'resource:prod-acme-api');
  for (const ev of [{ kind: 'name_match', ref: 'acme-api ~ prod-acme-api' }, { kind: 'pipeline_target', ref: 'succeeded prod run on main' }, { kind: 'resource_tag', ref: 'repo=acme-api' }, { kind: 'declared', ref: 'appName: prod-acme-api' }]) e = addEvidence(e, ev, T1);
  assert.equal(e.confidence, 'declared');
  assert.equal(addEvidence(newEdge('deployed_as', 'repo:acme-web', 'resource:prod-acme-web'), { kind: 'name_match', ref: 'acme-web ~ prod-acme-web' }, T1).confidence, 'inferred');
});
