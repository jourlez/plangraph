// lib/proof.ts without a repository: parsing of malformed nodes, the newest-proof tie rule, reading and writing through a store, and the ticket lines.
import test from 'node:test';
import assert from 'node:assert/strict';
import { latestProof, parseProof, proofFields, proofId, proofLines, PROOF_TYPE, readProofs, writeProofs } from '../lib/proof.ts';
import type { Proof } from '../lib/proof.ts';

const P = (task: string, kind: Proof['kind'], at: string, reason = 'r'): Proof => ({ task, kind, at, reason });

test('parseProof fills every missing or non-string field with an empty string and stringifies the rest', () => {
  assert.deepEqual(parseProof('x', {}), { task: '', kind: '', at: '', reason: '' });
  assert.deepEqual(parseProof('x', { task: 5, kind: null, at: undefined, reason: false }), { task: '5', kind: '', at: '', reason: 'false' });
});

test('readProofs keeps only well-formed proof nodes: other types, a missing task, time or an unknown kind are dropped', () => {
  const nodes = [
    { type: PROOF_TYPE, id: 'a', fields: { task: 'sp:a/1', kind: 'reopened', at: '2026-12-19T10:00:00.000Z', reason: 'ok' } },
    { type: 'x-other', id: 'b', fields: { task: 'sp:a/1', kind: 'reopened', at: '2026-12-19T10:00:00.000Z' } },
    { type: PROOF_TYPE, id: 'c', fields: { kind: 'reopened', at: '2026-12-19T10:00:00.000Z' } },
    { type: PROOF_TYPE, id: 'd', fields: { task: 'sp:a/1', kind: 'reopened' } },
    { type: PROOF_TYPE, id: 'e', fields: { task: 'sp:a/1', kind: 'invented', at: '2026-12-19T10:00:00.000Z' } },
    { type: PROOF_TYPE, id: 'f', fields: { task: 'sp:a/2', kind: 'claim_unverified', at: '2026-12-19T09:00:00.000Z' } },
  ];
  const got = readProofs({ readExtNodes: () => nodes });
  assert.deepEqual(got.map((p) => p.task + ' ' + p.kind), ['sp:a/1 reopened', 'sp:a/2 claim_unverified']);
  assert.deepEqual(readProofs({ readExtNodes: () => [] }), []);
});

test('latestProof: the later time wins, a tie goes to the later kind name, other tasks never count', () => {
  const at = '2026-12-19T10:00:00.000Z';
  const old = P('t', 'reopen_undone', '2026-12-18T10:00:00.000Z'), a = P('t', 'code_verified', at), b = P('t', 'reopened', at), other = P('u', 'reopened', '2027-01-01T00:00:00.000Z');
  assert.equal(latestProof([old, a, other], 't'), a);
  assert.equal(latestProof([a, b], 't'), b, 'reopened sorts after code_verified');
  assert.equal(latestProof([b, a], 't'), b, 'the order of the list does not matter');
  assert.equal(latestProof([a, old], 't'), a, 'an older proof after a newer one does not replace it');
  assert.equal(latestProof([], 't'), null);
  assert.equal(latestProof([other], 't'), null);
});

test('writeProofs sends one precheck node per proof and returns how many files changed', () => {
  const calls: Array<{ type: string; id: string; fields: Record<string, string>; opts: { precheck?: boolean } | undefined }> = [];
  const store = { setExtNode: (type: string, id: string, fields: Record<string, string>, opts?: { precheck?: boolean }) => { calls.push({ type, id, fields, opts }); return calls.length === 2 ? 0 : 1; } };
  const ps = [P('t', 'flow_done', '2026-12-19T10:00:00.000Z', 'evidence'), P('t', 'reopened', '2026-12-19T11:00:00.000Z'), P('u', 'code_verified', '2026-12-19T12:00:00.000Z')];
  assert.equal(writeProofs(store, ps), 2, 'the unchanged node does not count');
  assert.deepEqual(calls.map((c) => c.id), ps.map(proofId));
  assert.ok(calls.every((c) => c.type === PROOF_TYPE && c.opts?.precheck === true));
  assert.deepEqual(calls[0]?.fields, proofFields(ps[0] as Proof));
  assert.equal(writeProofs(store, []), 0);
});

test('proofLines lists the proofs of one task newest first, cutting the date and a long or multi-line reason', () => {
  const ps = [P('t', 'reopened', '2026-12-18T10:00:00.000Z', 'first'), P('t', 'reopen_undone', '2026-12-19T10:00:00.000Z', 'line one\nline two'), P('u', 'reopened', '2027-01-01T00:00:00.000Z'), P('t', 'flow_done', '2026-12-19T10:00:00.000Z', 'x'.repeat(500))];
  const lines = proofLines(ps, 't');
  assert.equal(lines.length, 3);
  assert.match(lines[2] as string, /^proof: reopened 2026-12-18 first$/);
  assert.ok(lines.slice(0, 2).every((l) => l.includes(' 2026-12-19 ')), 'the two newest share a day');
  assert.ok(lines.every((l) => !l.includes('\n')));
  assert.ok(lines.every((l) => l.length < 260), 'a reason is cut');
  assert.deepEqual(proofLines(ps, 'none'), []);
});
