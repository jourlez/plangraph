// `maintain units --stale` and `check --stale` after a spec edit that changes a criterion's text but not its id, on tickets that carry no criteria
// stamp (`record fingerprints --reqs` never ran, as on a project taken over before 2.4.0): nothing can be compared with an earlier text, so the
// answer is never a bare "0 tickets -> 0 units"; the command says why nothing was selected and what to do. With stamps the ticket is selected.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run, tmp, git } from './helpers/cli-fixture.ts';
import { openStore } from '../lib/planstore.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const lines = (r: { out: string[] }): string[] => r.out.flatMap((l) => l.split('\n'));

const SPEC_PATH = 'docs/specs/export-reports.md';
const SPEC = ['# Export reports', '', 'Teams export their reports.', '', '## Acceptance criteria', '', '| Id | Criterion |', '|----|-----------|', '| AC-1 | A report exports to CSV. |', '| AC-2 | An export names its date range. |', ''].join('\n');
const PLAN_PATH = 'docs/superpowers/plans/2026-10-05-export.md';
const PLAN = `# Export Implementation Plan\n\n**Goal:** Export.\n\n**Spec:** ${SPEC_PATH}\n\n---\n\n### Task 1: CSV writer\n\n**Covers:** AC-1\n\n- [ ] **Step 1: Write rows**\n\n### Task 2: Date range\n\n**Covers:** AC-2\n\n- [ ] **Step 1: Add the range**\n`;

async function workspace(stamped: boolean) {
  const root = tmp();
  for (const [p, t] of [[SPEC_PATH, SPEC], [PLAN_PATH, PLAN]] as const) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); }
  git(root, 'init', '-q'); git(root, 'checkout', '-q', '-b', 'main'); git(root, 'add', '--', 'docs'); git(root, 'commit', '-qm', 'spec and plan');
  const ok = async (argv: string[]): Promise<string[]> => { const r = await run(root, argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${[...r.out, ...r.err].join('\n')}`); return lines(r); };
  for (const argv of [['setup', 'init'], ['ingest', 'requirements', SPEC_PATH], ['ingest', 'plan', PLAN_PATH, '--ledger', 'none'], ['maintain', 'build'], ['ingest', 'trace'], ['maintain', 'build'], ['record', 'fingerprints'], ['maintain', 'build']]) await ok(argv);
  if (!stamped) { // a store from before the criteria stamp existed: refs rows without fp_reqs
    const st = openStore({ dir: path.join(root, '.plangraph'), root });
    const rows = st.readKind('ref', { defaults: false }) as Record<string, unknown>[];
    assert.ok(rows.length > 0 && rows.every((r) => r.fp_reqs !== undefined), 'the fixture starts stamped');
    st.writeKind('ref', rows.map(({ fp_reqs: _gone, ...r }) => r));
    await ok(['maintain', 'build']);
  }
  const edit = (from: string, to: string): void => { const f = path.join(root, SPEC_PATH), t = fs.readFileSync(f, 'utf8'); assert.ok(t.includes(from), from); fs.writeFileSync(f, t.replace(from, to)); };
  return { root, ok, edit };
}

test('unstamped tickets and a spec edit that keeps the ids: units --stale and check --stale say why nothing was selected', async () => {
  const w = await workspace(false);
  w.edit('| AC-2 | An export names its date range. |', '| AC-2 | An export names its date range and time zone. |');
  const out = path.join(w.root, 'units');
  const r = await run(w.root, ['maintain', 'units', '--stale', '--out', out]), text = lines(r).join('\n');
  assert.doesNotMatch(text, /^0 tickets -> 0 units/m, text);
  assert.match(text, /^no tickets selected: 1 criterion\(s\) changed text in 1 spec file\(s\) since ingest requirements, but 1 ticket\(s\) that satisfy them have no criteria stamp, so there is no earlier text to compare with: run `plangraph record fingerprints --reqs` to stamp them with the text as it is now \(the edit will then not show as stale\), or audit them by name with --keys$/m, text);
  assert.equal(r.code, 1, 'a question that could not be answered is not an all-clear');
  assert.equal(fs.existsSync(out), false, 'nothing was written');
  const c = lines(await run(w.root, ['check', '--stale'])).join('\n');
  assert.match(c, /^no tickets selected: 1 criterion\(s\) changed text/m, c);
});

test('stamped tickets and the same edit: the ticket that satisfies the criterion is selected (the stamp is the earlier text)', async () => {
  const w = await workspace(true);
  w.edit('| AC-2 | An export names its date range. |', '| AC-2 | An export names its date range and time zone. |');
  const out = path.join(w.root, 'units');
  const r = await run(w.root, ['maintain', 'units', '--stale', '--out', out]), text = lines(r).join('\n');
  assert.equal(r.code, 0, text); assert.match(text, /^1 tickets -> 1 units in /m, text);
  assert.doesNotMatch(text, /no criteria stamp/);
});

test('unstamped tickets but no spec edit: the honest 0 is printed as before (nothing changed, so nothing is hidden)', async () => {
  const w = await workspace(false);
  const r = await run(w.root, ['maintain', 'units', '--stale', '--out', path.join(w.root, 'units')]), text = lines(r).join('\n');
  assert.equal(r.code, 0, text); assert.match(text, /^0 tickets -> 0 units in /m, text);
});
