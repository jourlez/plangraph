// The colon-less form of a configured coverage label (2.4.0): `Spec <refs>` counts as coverage only when its leading ref list ends by structure
// (`.`, `:`, `;`, an en or em dash, `(` or the end of the line). A plain word after the refs makes the line prose, so neither `ingest trace`
// nor the takeover's count reads it. The colon form `Spec: ...` and the bold forms are unchanged. Linear on hostile lines.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parsePlan } from '../lib/integrations/superpowers.ts';
import { made, run } from './helpers/cli-fixture.ts';
import { styleProject, writeStyleConfig } from './helpers/styles.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const LABELS = ['Covers', 'Serves', 'Spec'];
const coverage = (line: string, idPattern?: string): string[] => {
  const p = parsePlan(`# P\n\n### Task 1: One\n\n${line}\n`, 'p.md', { coverageLabels: LABELS, ...(idPattern ? { idPattern } : {}) });
  return p.tasks[0]?.coverage ?? [];
};

test('a ref list ended by `.`, `:`, `;`, a dash, ` - `, `(`, a trailing comma or the end of the line is coverage', () => {
  for (const [line, refs] of [
    ['Spec CA1.', ['CA1']], ['Spec CA1', ['CA1']], ['Spec CA1: the export', ['CA1']], ['Spec CA1; see the note', ['CA1']],
    ['Spec CA1 – the export', ['CA1']], ['Spec CA1 — the export', ['CA1']], ['Spec CA1 (first part)', ['CA1']],
    ['Spec H26, CA44, CA45. Tasks 0, 8 and 9 follow.', ['CA44', 'CA45']], ['Spec 6.12, H20, CA49, CA50, C4: the demo flow', ['CA49', 'CA50']],
    ['- Covers CA3, CA1.', ['CA1', 'CA3']], ['Serves AC-2, AC-5-7.', ['AC-2', 'AC-5', 'AC-6', 'AC-7']], ['Spec CA2–CA4.', ['CA2', 'CA3', 'CA4']],
    ['Spec CA1 - the export', ['CA1']], ['Spec CA1 -', ['CA1']], ['Spec CA1 - ', ['CA1']], ['Spec CA1, CA2,', ['CA1', 'CA2']],
  ] as const) assert.deepEqual(coverage(line), refs, line);
  assert.deepEqual(coverage('Spec FR-1.1, FR-1.2.', 'FR-\\d+(?:\\.\\d+)*'), ['FR-1.1', 'FR-1.2']);
});

test('a plain word after the ref list makes the line prose; the colon and bold forms are unchanged', () => {
  for (const line of ['Spec CA1 wording is ambiguous; ask the owner.', 'Spec CA1, CA2 are covered by task 3.', 'Covers CA1 and CA2.', 'Spec CA1, CA2 and CA3.', 'Spec CA1, see below.', 'Spec 3 edge cases.', 'Spec CA1-only wording', 'Spec CA1, CA2, and more']) assert.deepEqual(coverage(line), [], line);
  assert.deepEqual(coverage('Spec: CA1 wording is ambiguous'), ['CA1'], 'the colon form reads as before');
  assert.deepEqual(coverage('**Spec:** CA1 wording is ambiguous'), ['CA1'], 'the bold form reads as before');
});

test('hostile lines stay linear: long ref lists, comma and space runs', () => {
  for (const n of [1000, 4000]) {
    const lines = [`Spec ${'CA1, '.repeat(n)}word`, `Spec CA1${' ,'.repeat(n)}`, `Spec ${'CA1-'.repeat(n)}x`, `Spec CA1${' '.repeat(4 * n)}word`, `Spec ${'6.'.repeat(n)}1 x`];
    const t0 = performance.now();
    for (const l of lines) coverage(l);
    assert.ok(performance.now() - t0 < 2000, `${n}: ${performance.now() - t0} ms`);
  }
});

const PROSE = '\n\nSpec CA1 wording is ambiguous; ask the owner.\n\nCovers AC-1, AC-2 are covered by task 3.\n\nServes FR-1.1 after the migration.\n';
for (const style of ['a', 'b', 'c', 'd'] as const) {
  test(`style ${style}: prose lines that start with a configured label word add no link`, async () => {
    const p = styleProject(style);
    const ok = async (argv: string[]): Promise<string[]> => { const r = await run(p.root, argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${r.out.join('\n')}`); return r.out.flatMap((l) => l.split('\n')); };
    await ok(['setup', 'init']);
    const cfg = p.config as { requirements?: object };
    writeStyleConfig(p.root, { ...cfg, requirements: { ...(cfg.requirements ?? {}), coverage_labels: LABELS } });
    if (p.specs.length) await ok(['ingest', 'requirements', ...p.specs]);
    for (const pl of p.plans) await ok(['ingest', 'plan', pl, '--ledger', 'none']);
    await ok(['maintain', 'build']);
    const before = (await ok(['ingest', 'trace', '--dry-run']))[0];
    for (const pl of p.plans) { const f = path.join(p.root, pl), t = fs.readFileSync(f, 'utf8'); fs.writeFileSync(f, t.replace(/(### Task 1: [^\n]*)/, `$1${PROSE}`)); }
    for (const pl of p.plans) await ok(['ingest', 'plan', pl, '--ledger', 'none']);
    await ok(['maintain', 'build']);
    const after2 = await ok(['ingest', 'trace', '--dry-run']);
    assert.equal(after2[0], before, after2.join('\n'));
    assert.ok(!after2.some((l) => /^(UNRESOLVED|NO_REFS) /.test(l)), after2.join('\n'));
  });
}
