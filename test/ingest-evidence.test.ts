// lib/ingest/evidence.ts: a coverage link is evidenced when a file its task lists cites the criterion's ref as a whole word.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findEvidence, readRepoText, repoFileExists, EVIDENCE_MAX_BYTES } from '../lib/ingest/evidence.ts';

const files = (m: Record<string, string>) => (rel: string): string | null => (rel in m ? (m[rel] as string) : null);
const L = (from: string, to: string, ref: string) => ({ from, to, ref });

test('a ref cited in a listed file is evidenced', () => {
  const r = findEvidence({ root: '/r', links: [L('t1', 'r1', 'CA7')], filesOf: () => ['a.test.ts'], read: files({ 'a.test.ts': 'it("saves (CA7)", () => {})' }) });
  assert.deepEqual([...r.linkHits], ['t1\u0000r1']);
  assert.equal(r.perCriterion.get('r1'), 'cited');
});

test('a ref only in a file the task does not list is not evidence', () => {
  const r = findEvidence({ root: '/r', links: [L('t1', 'r1', 'CA7')], filesOf: () => ['a.ts'], read: files({ 'a.ts': 'nothing', 'other.ts': 'CA7' }) });
  assert.equal(r.linkHits.size, 0);
  assert.equal(r.perCriterion.get('r1'), 'uncited');
  assert.deepEqual(r.uncitedTasks.get('r1'), ['t1']);
});

test('CA1 does not match inside CA12, xCA1 or CA1_x, but a range like CA1-CA3 cites it', () => {
  const r = findEvidence({ root: '/r', links: [L('t1', 'r1', 'CA1')], filesOf: () => ['a.ts'], read: files({ 'a.ts': 'CA12 xCA1 CA1_x' }) });
  assert.equal(r.perCriterion.get('r1'), 'uncited');
  const q = findEvidence({ root: '/r', links: [L('t1', 'r1', 'CA1')], filesOf: () => ['a.ts'], read: files({ 'a.ts': '(CA1-CA3)' }) });
  assert.equal(q.perCriterion.get('r1'), 'cited');
});

test('a longer ref wins over a shorter one it contains', () => {
  const r = findEvidence({ root: '/r', links: [L('t1', 'r1', 'CA1'), L('t1', 'r2', 'PIX-CA1')], filesOf: () => ['a.ts'], read: files({ 'a.ts': 'PIX-CA1' }) });
  assert.equal(r.perCriterion.get('r2'), 'cited');
  assert.equal(r.perCriterion.get('r1'), 'uncited', 'PIX-CA1 is not CA1');
});

test('a task that lists no file is nofiles, never uncited', () => {
  const r = findEvidence({ root: '/r', links: [L('t1', 'r1', 'CA7')], filesOf: () => [], read: files({}) });
  assert.equal(r.perCriterion.get('r1'), 'nofiles');
  assert.equal(r.uncitedTasks.size, 0);
});

test('a missing file is not evidence and not an error: the criterion is unbuilt', () => {
  const r = findEvidence({ root: '/r', links: [L('t1', 'r1', 'CA7')], filesOf: () => ['gone.ts'], read: files({}), exists: () => false });
  assert.equal(r.perCriterion.get('r1'), 'unbuilt');
  assert.deepEqual(r.uncitedTasks.get('r1'), ['t1']);
});

test('an existing file that does not cite the ref is uncited, and uncited beats unbuilt across tasks', () => {
  const r = findEvidence({ root: '/r', links: [L('t1', 'r1', 'CA7'), L('t2', 'r1', 'CA7')], filesOf: (k) => [k === 't1' ? 'gone.ts' : 'here.ts'], read: files({ 'here.ts': 'x' }), exists: (f) => f === 'here.ts' });
  assert.equal(r.perCriterion.get('r1'), 'uncited');
});

test('repoFileExists is true only for a regular file inside the root', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-exists-')));
  try {
    fs.mkdirSync(path.join(root, 'd')); fs.writeFileSync(path.join(root, 'ok.ts'), 'x'); fs.symlinkSync(path.join(root, 'ok.ts'), path.join(root, 'l.ts'));
    assert.equal(repoFileExists(root, 'ok.ts'), true);
    for (const bad of ['', '/etc/passwd', '../x', 'd', 'l.ts', 'nope.ts']) assert.equal(repoFileExists(root, bad), false, bad);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('one citing task is enough: the criterion is cited and lists no uncited tasks', () => {
  const r = findEvidence({ root: '/r', links: [L('t1', 'r1', 'CA7'), L('t2', 'r1', 'CA7')], filesOf: (k) => [k === 't1' ? 'a.ts' : 'b.ts'], read: files({ 'a.ts': 'x', 'b.ts': 'CA7' }) });
  assert.equal(r.perCriterion.get('r1'), 'cited');
  assert.equal(r.uncitedTasks.has('r1'), false);
  assert.deepEqual([...r.linkHits], ['t2\u0000r1']);
});

test('each distinct file is read once however many links use it', () => {
  let reads = 0;
  const read = (f: string) => { reads++; return f === 'a.ts' ? 'CA1 CA2 CA3' : null; };
  findEvidence({ root: '/r', links: [L('t1', 'r1', 'CA1'), L('t1', 'r2', 'CA2'), L('t2', 'r3', 'CA3')], filesOf: () => ['a.ts'], read });
  assert.equal(reads, 1);
});

test('readRepoText refuses absolute paths, .., symlinks, binaries, directories and files over 1 MiB', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-evid-')));
  try {
    fs.mkdirSync(path.join(root, 'd'));
    fs.writeFileSync(path.join(root, 'ok.ts'), 'CA1');
    fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([67, 0, 65]));
    fs.writeFileSync(path.join(root, 'big.ts'), 'x'.repeat(EVIDENCE_MAX_BYTES + 1));
    fs.symlinkSync(path.join(root, 'ok.ts'), path.join(root, 'link.ts'));
    const outside = path.join(path.dirname(root), `${path.basename(root)}-out.txt`); fs.writeFileSync(outside, 'CA1');
    assert.equal(readRepoText(root, 'ok.ts'), 'CA1');
    for (const bad of ['', '/etc/passwd', '../x', 'd/../../x', 'd', 'bin.dat', 'big.ts', 'link.ts', 'missing.ts']) assert.equal(readRepoText(root, bad), null, bad);
    assert.equal(readRepoText(root, path.relative(root, outside)), null, 'a path that climbs out of the root');
    fs.rmSync(outside);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a hostile file of 1 MiB of one ref-like run scans in linear time', () => {
  const t = 'CA1 '.repeat((1 << 20) / 4);
  const a = process.hrtime.bigint();
  findEvidence({ root: '/r', links: [L('t1', 'r1', 'CA1')], filesOf: () => ['a.ts'], read: () => t });
  const ms = Number(process.hrtime.bigint() - a) / 1e6;
  assert.ok(ms < 2000, `${ms.toFixed(0)} ms`);
});
