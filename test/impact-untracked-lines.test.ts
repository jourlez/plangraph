// P0-5 (2.7.0): a changed spec line that no tracked requirement owns is never silent. `check --stale --impact` lists it as
// `not tracked: FILE: TEXT` (numbered rules without an id, bullets under other headings, need rows). A line a tracked criterion owns is reported
// as before and not listed twice.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run, tmp, git } from './helpers/cli-fixture.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const lines = (r: { out: string[] }): string[] => r.out.flatMap((l) => l.split('\n'));
const SPEC_PATH = 'docs/specs/export-reports.md';
const SPEC = [
  '# Export reports', '', '## 2. Needs', '', '| Id | Need |', '|----|------|', '| N1 | Teams need CSV files. |', '',
  '## 7.1 Rules', '', '1. **Size**: an export never holds more than one million rows.', '2. **Name**: an export file name carries the report id.', '',
  '## Acceptance criteria', '', '| Id | Criterion |', '|----|-----------|', '| AC-1 | A report exports to CSV. |', '| AC-2 | An export names its date range. |', '| AC-3 | An export is gzipped on request. |', '',
].join('\n');
const PLAN_PATH = 'docs/superpowers/plans/2026-10-05-export.md';
const PLAN = `# Export Implementation Plan\n\n**Goal:** Export.\n\n**Spec:** ${SPEC_PATH}\n\n---\n\n### Task 1: CSV writer\n\n**Covers:** AC-1, AC-2\n\n- [ ] **Step 1: Write rows**\n`;

async function workspace() {
  const root = tmp();
  for (const [p, t] of [[SPEC_PATH, SPEC], [PLAN_PATH, PLAN]] as const) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); }
  git(root, 'init', '-q'); git(root, 'checkout', '-q', '-b', 'main'); git(root, 'add', '--', 'docs'); git(root, 'commit', '-qm', 'spec and plan');
  const ok = async (argv: string[]): Promise<string[]> => { const r = await run(root, argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${[...r.out, ...r.err].join('\n')}`); return lines(r); };
  await ok(['setup', 'init']);
  for (const argv of [['ingest', 'requirements', SPEC_PATH], ['ingest', 'plan', PLAN_PATH, '--ledger', 'none'], ['maintain', 'build'], ['ingest', 'trace'], ['maintain', 'build'], ['record', 'fingerprints'], ['maintain', 'build']]) await ok(argv);
  const edit = (from: string, to: string): void => { const f = path.join(root, SPEC_PATH), t = fs.readFileSync(f, 'utf8'); assert.ok(t.includes(from), from); fs.writeFileSync(f, t.replace(from, to)); };
  /** check --stale --impact: exit 1 when a ticket needs review (2.7.1), else 0 */
  const impact = async (): Promise<string[]> => { const r = await run(root, ['check', '--stale', '--impact']), out = lines(r); assert.equal(r.code, out.some((l) => /^impact: \d+ changed.*ticket\(s\) to review/.test(l)) ? 1 : 0, out.join('\n')); return out; };
  return { root, ok, edit, impact };
}

test('an edited numbered rule with no id is listed as not tracked, with its file', async () => {
  const w = await workspace();
  w.edit('never holds more than one million rows', 'never holds more than two million rows');
  const out = await w.impact();
  assert.ok(out.some((l) => l.startsWith(`not tracked: ${SPEC_PATH}: `) && l.includes('two million rows')), out.join('\n'));
});

test('an edited need row is listed as not tracked', async () => {
  const w = await workspace();
  w.edit('| N1 | Teams need CSV files. |', '| N1 | Teams need CSV and XLSX files. |');
  const out = await w.impact();
  assert.ok(out.some((l) => l.startsWith('not tracked: ') && l.includes('XLSX')), out.join('\n'));
});

test('an edited tracked criterion is reported as a change and not listed as not tracked', async () => {
  const w = await workspace();
  w.edit('| AC-2 | An export names its date range. |', '| AC-2 | An export names its date range and time zone. |');
  const out = await w.impact();
  assert.ok(out.some((l) => l.startsWith('changed requirement AC-2')), out.join('\n'));
  assert.ok(!out.some((l) => l.startsWith('not tracked: ')), out.join('\n'));
});

test('no spec edit: no not tracked line', async () => {
  const w = await workspace();
  assert.ok(!(await w.impact()).some((l) => l.startsWith('not tracked: ')));
});

test('an edited criterion that no ticket covers is listed as not tracked: the report has no ticket to name for it', async () => {
  const w = await workspace();
  w.edit('| AC-3 | An export is gzipped on request. |', '| AC-3 | An export is gzipped or zipped on request. |');
  const out = await w.impact();
  assert.ok(out.some((l) => l.startsWith(`not tracked: ${SPEC_PATH}: `) && l.includes('zipped')), out.join('\n'));
});

test('ownership is per spec file: a ref that one spec owns does not own the same ref in another spec (unit)', async () => {
  const { untrackedSpecLines } = await import('../lib/spec-untracked.ts');
  const diff = (line: string): string => `--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+${line}\n`;
  const git = (...a: string[]): string => diff(a.at(-1) === 'a.md' ? '| AC-3 | changed in a |' : '| AC-3 | changed in b |');
  const owned = new Map([['a.md', new Set(['AC-3'])]]);
  assert.deepEqual(untrackedSpecLines(git, 'HEAD', ['a.md', 'b.md'], owned), [{ file: 'b.md', text: '| AC-3 | changed in b |' }]);
});
