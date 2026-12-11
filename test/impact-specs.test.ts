// Change impact sees the specs (2.7.0): `check --stale --impact` and `record fingerprints` re-read the spec files of the stored requirements in
// memory, so a criterion edited without a re-ingest is reported; `ingest requirements` names every id-shaped line it does not track
// (`not tracked: ...`), and `requirements.extra` reads more sections as criteria. One spec holds the four tracked kinds (criteria table, EARS,
// Gherkin, bullets under a Requirements heading) plus a needs table and a rules list that none of them reads.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run, tmp, git } from './helpers/cli-fixture.ts';
import { writeStyleConfig } from './helpers/styles.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const lines = (r: { out: string[] }): string[] => r.out.flatMap((l) => l.split('\n'));

const SPEC_PATH = 'docs/specs/export-reports.md';
const SPEC = [
  '# Export reports', '', 'Teams export their reports.', '',
  '## 2. Needs', '', '| Id | Need |', '|----|------|', '| N1 | Teams need CSV files. |', '| N2 | Teams need date ranges. |', '| N3 | Teams need header rows. |', '',
  '## 3. Requirements', '', '- Exported files are written as UTF-8.', '',
  '## 4. Behaviour', '', 'The exporter shall log every export.', '',
  'Feature: Export', '', '  Scenario: Empty report', '    Given an empty report', '    Then the file holds a header row', '',
  '## 7. Rules', '', '- **R1.** An export never holds more than one million rows.', '- **R2.** An export file name carries the report id.', '',
  '## Acceptance criteria', '', '| Id | Criterion |', '|----|-----------|', '| AC-1 | A report exports to CSV. |', '| AC-2 | An export names its date range. |', '| AC-3 | An empty report exports a header row only. |', '| N9 | A stray row inside the criteria section. |', '',
].join('\n');
const PLAN_PATH = 'docs/superpowers/plans/2026-10-05-export.md';
const PLAN = (covers2: string): string => `# Export Implementation Plan\n\n**Goal:** Export.\n\n**Spec:** ${SPEC_PATH}\n\n---\n\n### Task 1: CSV writer\n\n**Covers:** AC-1, AC-3\n\n- [ ] **Step 1: Write rows**\n\n### Task 2: Date range\n\n**Covers:** ${covers2}\n\n- [ ] **Step 1: Name the range**\n`;
const EXTRA = { id_pattern: '(?:AC-\\d+|R\\d+)', extra: [{ heading: '(?:\\d+\\.\\s+)?Rules', id_pattern: 'R\\d+', scope: null }] };

async function workspace(opts: { config?: object; covers2?: string } = {}) {
  const root = tmp();
  for (const [p, t] of [[SPEC_PATH, SPEC], [PLAN_PATH, PLAN(opts.covers2 ?? 'AC-2')]] as const) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); }
  git(root, 'init', '-q'); git(root, 'checkout', '-q', '-b', 'main'); git(root, 'add', '--', 'docs'); git(root, 'commit', '-qm', 'spec and plan');
  const ok = async (argv: string[]): Promise<string[]> => { const r = await run(root, argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${[...r.out, ...r.err].join('\n')}`); return lines(r); };
  await ok(['setup', 'init']);
  if (opts.config) writeStyleConfig(root, { requirements: opts.config });
  const ingested = await ok(['ingest', 'requirements', SPEC_PATH]);
  for (const argv of [['ingest', 'plan', PLAN_PATH, '--ledger', 'none'], ['maintain', 'build'], ['ingest', 'trace'], ['maintain', 'build'], ['record', 'fingerprints'], ['maintain', 'build']]) await ok(argv);
  const edit = (from: string, to: string): void => { const f = path.join(root, SPEC_PATH), t = fs.readFileSync(f, 'utf8'); assert.ok(t.includes(from), from); fs.writeFileSync(f, t.replace(from, to)); };
  return { root, ok, ingested, edit };
}
/** Every file under the directory with its bytes, for a byte-identical comparison. */
function snapshot(dir: string): Map<string, string> {
  const m = new Map<string, string>();
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else m.set(path.relative(dir, p), fs.readFileSync(p).toString('base64')); } };
  walk(dir);
  return m;
}

test('a criterion edited in the spec with no re-ingest is named by check --stale --impact, and the graph directory stays byte-identical', async () => {
  const w = await workspace();
  w.edit('| AC-2 | An export names its date range. |', '| AC-2 | An export names its date range and time zone. |');
  const before = snapshot(path.join(w.root, '.plangraph'));
  const r = await run(w.root, ['check', '--stale', '--impact']);
  const out = lines(r);
  assert.equal(r.code, 1, out.join('\n')); // a ticket needs review (2.7.1)
  assert.ok(out.some((l) => /^impact: 1 changed requirement\(s\), 1 ticket\(s\) to review/.test(l)), out.join('\n'));
  assert.ok(out.some((l) => l.startsWith('changed requirement AC-2 (R-') && l.endsWith('An export names its date range and time zone.')), out.join('\n'));
  assert.deepEqual(snapshot(path.join(w.root, '.plangraph')), before, 'a read command writes nothing');
  await w.ok(['record', 'fingerprints']);
  assert.ok(lines(await run(w.root, ['check', '--stale', '--impact'])).includes('impact: no requirement changed since the tickets were last stamped (record fingerprints): nothing to review'), 'record fingerprints stamps the text on disk');
});

test('ingest requirements names the id-shaped lines it does not track, one line per heading, never a row of the criteria section; also in --json', async () => {
  const w = await workspace();
  const want = [`not tracked: ${SPEC_PATH}: 3 rows under "2. Needs" (N1..N3)`, `not tracked: ${SPEC_PATH}: 2 rows under "7. Rules" (R1..R2)`];
  for (const l of want) assert.ok(w.ingested.includes(l), `${l}\n${w.ingested.join('\n')}`);
  assert.equal(w.ingested.filter((l) => l.startsWith('not tracked:')).length, 2, w.ingested.join('\n'));
  assert.ok(!w.ingested.some((l) => /not tracked:.*Acceptance criteria|N9/.test(l)), 'a row inside the criteria section is never reported as not tracked');
  const env = JSON.parse((await run(w.root, ['ingest', 'requirements', SPEC_PATH, '--json'])).out.join('\n')) as { data: { lines: string[] } };
  for (const l of want) assert.ok(env.data.lines.includes(l), JSON.stringify(env.data.lines));
});

test('requirements.extra reads the rules as criteria: no longer not tracked, and an edited rule is a changed criterion', async () => {
  const w = await workspace({ config: EXTRA, covers2: 'AC-2, R1' });
  assert.ok(w.ingested.includes(`not tracked: ${SPEC_PATH}: 3 rows under "2. Needs" (N1..N3)`), w.ingested.join('\n'));
  assert.ok(!w.ingested.some((l) => l.includes('"7. Rules"')), w.ingested.join('\n'));
  w.edit('An export never holds more than one million rows.', 'An export never holds more than two million rows.');
  const out = lines(await run(w.root, ['check', '--stale', '--impact']));
  assert.ok(out.some((l) => /^impact: 1 changed requirement\(s\), 1 ticket\(s\) to review/.test(l)), out.join('\n'));
  assert.ok(out.some((l) => l.startsWith('changed requirement R1 (R-') && l.endsWith('two million rows.')), out.join('\n'));
});

test('a changed H1 gives the criteria new ids: check --stale --impact and record fingerprints say to re-ingest and exit 1, writing nothing', async () => {
  const w = await workspace();
  w.edit('# Export reports', '# Report exports');
  const before = snapshot(path.join(w.root, '.plangraph'));
  for (const argv of [['check', '--stale', '--impact'], ['record', 'fingerprints']]) {
    const r = await run(w.root, argv), out = lines(r);
    assert.equal(r.code, 1, `${argv.join(' ')}\n${out.join('\n')}`);
    assert.ok(out.includes('spec changed ids: run ingest requirements'), out.join('\n'));
  }
  assert.deepEqual(snapshot(path.join(w.root, '.plangraph')), before, 'nothing written');
  await w.ok(['ingest', 'requirements', SPEC_PATH, '--prune']);
  const again = await run(w.root, ['check', '--stale', '--impact']); assert.equal(again.code, 1, 'once re-ingested, the old ids are removed and the new ones added: tickets to review'); assert.ok(!lines(again).includes('spec changed ids: run ingest requirements'), 'the ids match again');
});
