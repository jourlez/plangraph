// Proof records: what was found or not found when a Done claim was checked. Kept as extension nodes (type x-plangraph.proof), so an older reader
// carries them as opaque nodes. Real runs of bin/plangraph in mkdtemp repos.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { writePlanFile } from './helpers/plan-dir.ts';
import { proofId, proofFields, parseProof, latestProof, PROOF_TYPE } from '../lib/proof.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const ENV = { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, encoding: 'utf8', env: { ...ENV, CLAUDE_PLUGIN_DATA: path.join(cwd, '.data') } });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

function repo() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-proof-'))); tmps.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  assert.equal(run(d, ['setup', 'init']).status, 0);
  writePlanFile(path.join(d, '.plangraph'), 'tickets.jsonl', jl([{ key: 'sp:a/1', summary: 'One', sp: 3, jira_status: 'Done' }, { key: 'sp:a/2', summary: 'Two', sp: 2 }]));
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  return d;
}

test('a proof round-trips through its fields and its id names the task, the kind and the time', () => {
  const p = { task: 'sp:a/1', kind: 'reopened' as const, at: '2026-12-19T10:00:00.000Z', reason: 'files searched, none found' };
  assert.equal(parseProof(proofId(p), proofFields(p)).reason, p.reason);
  assert.match(proofId(p), /sp:a\/1/);
  assert.equal(PROOF_TYPE, 'x-plangraph.proof');
});

test('the newest proof of a task wins, and a later reopen_undone cancels a reopened', () => {
  const a = { task: 'sp:a/1', kind: 'reopened' as const, at: '2026-12-19T10:00:00.000Z', reason: 'x' };
  const b = { task: 'sp:a/1', kind: 'reopen_undone' as const, at: '2026-12-19T11:00:00.000Z', reason: 'found it' };
  assert.equal(latestProof([a, b], 'sp:a/1')?.kind, 'reopen_undone');
  assert.equal(latestProof([a], 'sp:a/2'), null);
});

test('record reopen writes a proof node and the ticket answer lists it; --undo writes the cancelling proof', () => {
  const d = repo();
  const r = run(d, ['record', 'reopen', 'sp:a/1', '--reason', 'searched the repository, no file']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  const t = run(d, ['ticket', 'sp:a/1']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /proof: reopened .*searched the repository, no file/);
  const u = run(d, ['record', 'reopen', 'sp:a/1', '--undo']);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(run(d, ['maintain', 'build']).status, 0);
  assert.match(run(d, ['ticket', 'sp:a/1']).stdout, /proof: reopen_undone/);
});
