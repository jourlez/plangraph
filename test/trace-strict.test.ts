// `ingest trace --strict` (2.4.0): the normal output unchanged, then exit 1 when the trace reports a reference problem (UNRESOLVED, AMBIGUOUS,
// DROPPED_REF, MIXED_REF, SPEC_UNKNOWN); NOTE_REF, NO_REFS, TABLE_ROW and the informational lines never fail. Accepted only by `trace`.
// Run on the four project styles of test/helpers/styles.ts.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run } from './helpers/cli-fixture.ts';
import { styleProject, writeStyleConfig } from './helpers/styles.ts';
import type { Style } from './helpers/styles.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

async function ready(style: Style, config: object = {}): Promise<ReturnType<typeof styleProject>> {
  const p = styleProject(style);
  assert.equal((await run(p.root, ['setup', 'init'])).code, 0);
  writeStyleConfig(p.root, { ...p.config, ...config });
  if (p.specs.length) assert.equal((await run(p.root, ['ingest', 'requirements', ...p.specs])).code, 0);
  for (const pl of p.plans) assert.equal((await run(p.root, ['ingest', 'plan', pl, '--ledger', 'none'])).code, 0, pl);
  assert.equal((await run(p.root, ['maintain', 'build'])).code, 0);
  return p;
}
const lines = (r: { out: string[] }): string[] => r.out.flatMap((l) => l.split('\n'));
const edit = (root: string, file: string, from: string, to: string): void => { const f = path.join(root, file), t = fs.readFileSync(f, 'utf8'); assert.ok(t.includes(from), from); fs.writeFileSync(f, t.replace(from, to)); };

for (const [style, config] of [['a', { requirements: { coverage_labels: ['Covers', 'Serves', 'Spec'] } }], ['b', {}], ['c', {}], ['d', {}]] as const) {
  test(`style ${style}: a clean trace exits 0 with --strict and prints what the plain run prints`, async () => {
    const p = await ready(style, config);
    const plain = await run(p.root, ['ingest', 'trace', '--dry-run']), strict = await run(p.root, ['ingest', 'trace', '--dry-run', '--strict']);
    assert.equal(plain.code, 0, plain.out.join('\n'));
    assert.equal(strict.code, 0, [...strict.out, ...strict.err].join('\n'));
    assert.deepEqual(strict.out, plain.out);
  });
}

test('an unresolved ref fails --strict with exit 1 after the unchanged output, on a dry run and on a real run', async () => {
  const p = await ready('b');
  edit(p.root, p.plans[0] as string, '**Covers:** AC-2', '**Covers:** AC-2, AC-9');
  assert.equal((await run(p.root, ['ingest', 'plan', p.plans[0] as string, '--ledger', 'none'])).code, 0);
  const plain = await run(p.root, ['ingest', 'trace', '--dry-run']), strict = await run(p.root, ['ingest', 'trace', '--dry-run', '--strict']);
  assert.equal(plain.code, 0);
  assert.equal(strict.code, 1, strict.out.join('\n'));
  assert.deepEqual(strict.out, plain.out, 'stdout is the normal output');
  assert.ok(lines(strict).some((l) => l.includes('UNRESOLVED sp:2026-10-05-export/2 AC-9')), strict.out.join('\n'));
  assert.deepEqual(strict.err.filter((l) => l.startsWith('strict:')), ['strict: reference problems (UNRESOLVED 1): exit 1']);
  const realRun = await run(p.root, ['ingest', 'trace', '--strict']);
  assert.equal(realRun.code, 1, 'the real run writes its links and still fails');
  assert.match(realRun.out.flatMap((l) => l.split('\n'))[0] ?? '', /^traced 3 link\(s\), 1 unresolved, 0 ambiguous; covered 3 of 3 requirement\(s\)$/);
});

test('an ambiguous ref and an unknown spec fail; a note in parentheses and a line without ids do not', async () => {
  const p = await ready('a', { requirements: { coverage_labels: ['Covers', 'Serves', 'Spec'] } });
  const plan = p.plans[1] as string;
  edit(p.root, plan, '- Spec CA3, CA1.', '- Spec CA3 (CA2 later).');
  edit(p.root, plan, '- [ ] **Step 1: Enviar el aviso**', '- [ ] **Step 1: Enviar el aviso**\n\n### Task 2: Plantilla\n\n**Spec coverage:** to be decided\n');
  assert.equal((await run(p.root, ['ingest', 'plan', plan, '--ledger', 'none'])).code, 0);
  const notes = await run(p.root, ['ingest', 'trace', '--dry-run', '--strict']);
  assert.ok(lines(notes).some((l) => l.startsWith('NOTE_REF ')), notes.out.join('\n'));
  assert.ok(lines(notes).some((l) => l.startsWith('NO_REFS ')), notes.out.join('\n'));
  assert.equal(notes.code, 0, 'NOTE_REF and NO_REFS do not fail');
  edit(p.root, plan, '**Spec:** docs/specs/pagos-recurrentes.md', '**Spec:** docs/specs/pagos-recurrentes.md, docs/specs/missing.md');
  assert.equal((await run(p.root, ['ingest', 'plan', plan, '--ledger', 'none'])).code, 0);
  const unknown = await run(p.root, ['ingest', 'trace', '--dry-run', '--strict']);
  assert.ok(lines(unknown).some((l) => l.startsWith('SPEC_UNKNOWN ')), unknown.out.join('\n'));
  assert.equal(unknown.code, 1);
  assert.ok(unknown.err.includes('strict: reference problems (SPEC_UNKNOWN 1): exit 1'), unknown.err.join('\n'));
  // a second spec with a CA1: the plan that names both makes CA1 ambiguous
  fs.writeFileSync(path.join(p.root, 'docs/specs/missing.md'), '# Avisos de cobro\n\n## Criterios de aceptación\n\n- CA1: El aviso llega por correo.\n');
  assert.equal((await run(p.root, ['ingest', 'requirements', 'docs/specs/missing.md'])).code, 0);
  edit(p.root, plan, '- Spec CA3 (CA2 later).', '- Spec CA3, CA1.');
  assert.equal((await run(p.root, ['ingest', 'plan', plan, '--ledger', 'none'])).code, 0);
  const amb = await run(p.root, ['ingest', 'trace', '--dry-run', '--strict']);
  assert.ok(lines(amb).some((l) => l.startsWith('AMBIGUOUS ')), amb.out.join('\n'));
  assert.equal(amb.code, 1);
  assert.match(amb.err.find((l) => l.startsWith('strict:')) ?? '', /^strict: reference problems \(AMBIGUOUS 1\): exit 1$/);
});

test('--strict goes with `ingest trace` only: every other ingest subcommand refuses it with the usage exit', async () => {
  const p = await ready('d');
  for (const argv of [['ingest', 'census', '--strict'], ['ingest', 'requirements', 'docs/x.md', '--strict'], ['ingest', 'rules', 'AGENTS.md', '--strict']]) {
    const r = await run(p.root, argv);
    assert.equal(r.code, 2, `${argv.join(' ')}: ${[...r.out, ...r.err].join('\n')}`);
    assert.ok([...r.out, ...r.err].some((l) => l.includes('--strict goes with `ingest trace` only')), [...r.out, ...r.err].join('\n'));
  }
});

test('a dropped criterion still cited (DROPPED_REF) and a ref written two ways (MIXED_REF) each fail --strict', async () => {
  const p = await ready('b');
  edit(p.root, p.specs[0] as string, '| AC-3 | An empty report exports a header row only. |\n', '');
  assert.equal((await run(p.root, ['ingest', 'requirements', p.specs[0] as string, '--prune'])).code, 0);
  assert.equal((await run(p.root, ['maintain', 'build'])).code, 0);
  const dropped = await run(p.root, ['ingest', 'trace', '--dry-run', '--strict']);
  assert.ok(lines(dropped).some((l) => l.startsWith('DROPPED_REF ')), lines(dropped).join('\n'));
  assert.equal(dropped.code, 1);
  assert.ok(dropped.err.includes('strict: reference problems (DROPPED_REF 1): exit 1'), dropped.err.join('\n'));
  const q = await ready('b');
  fs.writeFileSync(path.join(q.root, 'docs/specs/import-reports.md'), '# Import reports\n\n## Acceptance criteria\n\n- AC-2: An import names its source.\n');
  edit(q.root, q.plans[0] as string, '**Covers:** AC-2', '**Covers:** AC-2, import-reports:AC-2');
  for (const argv of [['ingest', 'requirements', 'docs/specs/import-reports.md'], ['ingest', 'plan', q.plans[0] as string, '--ledger', 'none'], ['maintain', 'build']]) assert.equal((await run(q.root, argv)).code, 0, argv.join(' '));
  const mixed = await run(q.root, ['ingest', 'trace', '--dry-run', '--strict']);
  assert.ok(lines(mixed).some((l) => l.startsWith('MIXED_REF ')), lines(mixed).join('\n'));
  assert.equal(mixed.code, 1);
  assert.ok(mixed.err.includes('strict: reference problems (MIXED_REF 1): exit 1'), mixed.err.join('\n'));
});

test('links removed because their criteria changed id are told apart from links whose label is no longer read', async () => {
  const p = await ready('b');
  assert.equal((await run(p.root, ['ingest', 'trace'])).code, 0);
  edit(p.root, p.specs[0] as string, '# Export reports', '# Report exports');
  for (const argv of [['ingest', 'requirements', p.specs[0] as string, '--prune'], ['maintain', 'build']]) assert.equal((await run(p.root, argv)).code, 0, argv.join(' '));
  const r = lines(await run(p.root, ['ingest', 'trace']));
  assert.ok(r.includes('removed 3 stale coverage link(s) (their criteria are no longer stored or are dropped: an H1 or id change, or a removed criterion)'), r.join('\n'));
});
