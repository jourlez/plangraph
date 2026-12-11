// Spec traceability end to end, through the real command line in a scratch git repository: two Spanish specs (a bullet list and a table, the
// same CA1 in both, one prefixed MOD-CA1) and two superpowers plans (hyphenated GEN-n task ids with a CA2–CA3 range; an enabling task and a
// plan that names both specs) go through setup init, ingest requirements, ingest plan, maintain build, ingest trace --dry-run, ingest trace and
// flow status. The expected numbers below are derived by hand from test/fixtures/trace-project, not read back from a run.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, tmp, git, run } from './helpers/cli-fixture.ts';
import { openStore } from '../lib/planstore.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'trace-project');
const SPEC_SYNC = 'docs/specs/sincronizacion-de-inventario.md'; // bullets: CA1, CA2, CA3
const SPEC_AUDIT = 'docs/specs/auditoria-de-movimientos.md'; // table: CA1, CA4, MOD-CA1
const PLAN_SYNC = 'docs/superpowers/plans/2026-11-29-sincronizacion.md'; // GEN-1: CA1; GEN-2: CA2–CA3; GEN-3: CA9 (no such criterion)
const PLAN_AUDIT = 'docs/superpowers/plans/2026-11-29-auditoria.md'; // names both specs. 1: enabling; 2: MOD-CA1; 3: CA1 (in both specs); 4: CA4
const SYNC = 'sp:2026-11-29-sincronizacion', AUDIT = 'sp:2026-11-29-auditoria';

// By construction: 6 criteria (3 + 3). Links: GEN-1 to sync CA1, GEN-2 to sync CA2 and CA3, audit 2 to MOD-CA1, audit 4 to audit CA4 = 5.
// Unresolved: GEN-3 CA9 = 1. Ambiguous: audit 3 CA1 (its plan names both specs, each has a CA1) = 1. Covered: the 5 linked criteria of 6;
// the one orphan is the audit spec's CA1, which only the ambiguous ref names.
const CRITERIA = 6, LINKS = 5, UNRESOLVED = 1, AMBIGUOUS = 1, COVERED = 5, ORPHANS = CRITERIA - COVERED;
const SUMMARY = `traced ${LINKS} link(s), ${UNRESOLVED} unresolved, ${AMBIGUOUS} ambiguous; covered ${COVERED} of ${CRITERIA} requirement(s)`;
assert.equal(SUMMARY, 'traced 5 link(s), 1 unresolved, 1 ambiguous; covered 5 of 6 requirement(s)');
assert.equal(ORPHANS, 1);

type Row = Record<string, unknown>;
/** every file under .plangraph with its bytes and modification time: equal snapshots mean nothing was written */
const snapshot = (root: string): string => {
  const dir = path.join(root, '.plangraph');
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith('plangraph.sqlite')) // the index is derived: a read may refresh it
    .map((e) => { const f = path.join(e.parentPath, e.name); return `${path.relative(dir, f)}\0${fs.statSync(f).mtimeMs}\0${fs.readFileSync(f, 'latin1')}`; }).sort().join('\n');
};
const ok = (r: { code: number | string; out: string[]; err: string[] }, what: string): string[] => { assert.equal(r.code, 0, `${what}\n${[...r.out, ...r.err].join('\n')}`); return r.out.flatMap((s) => s.split('\n')); }; // main prints its lines in one write

test('a spec-to-plan project traces from its criteria to flow status', async () => {
  const root = tmp();
  fs.cpSync(FIXTURE, root, { recursive: true });
  git(root, 'init', '-q'); git(root, 'checkout', '-q', '-b', 'main');
  git(root, 'add', '--', 'docs'); git(root, 'commit', '-qm', 'specs and plans');

  ok(await run(root, ['setup', 'init']), 'setup init');
  for (const spec of [SPEC_SYNC, SPEC_AUDIT]) {
    const out = ok(await run(root, ['ingest', 'requirements', spec]), `ingest requirements ${spec}`);
    assert.equal(out[0], 'ingested 3 requirement(s) (created 3, changed 0, same 0)', spec);
    assert.ok(!out.some((l) => l.startsWith('NO_CRITERIA')), out.join('\n'));
  }
  for (const plan of [PLAN_SYNC, PLAN_AUDIT]) ok(await run(root, ['ingest', 'plan', plan, '--ledger', 'none']), `ingest plan ${plan}`);
  ok(await run(root, ['maintain', 'build']), 'maintain build');

  const store = () => openStore({ dir: path.join(root, '.plangraph'), root });
  const reqs = store().readKind('requirement', { defaults: false }) as Row[];
  assert.equal(reqs.length, CRITERIA);
  assert.ok(reqs.every((r) => r.kind === 'free' && typeof r.ref === 'string'));
  const idOf = (ref: string, spec: string): string => {
    const hit = reqs.filter((r) => r.ref === ref && String(r.source).startsWith(`${spec}#`));
    assert.equal(hit.length, 1, `${ref} in ${spec}`);
    return String(hit[0]?.id);
  };
  // the duplicate CA1: two distinct requirement nodes, one per spec
  assert.notEqual(idOf('CA1', SPEC_SYNC), idOf('CA1', SPEC_AUDIT));
  assert.deepEqual(reqs.map((r) => r.ref).sort(), ['CA1', 'CA1', 'CA2', 'CA3', 'CA4', 'MOD-CA1']);
  // the hyphenated task ids ingested as tickets
  const tickets = new Set((store().readKind('ticket', { defaults: false }) as Row[]).map((t) => t.key));
  for (const k of [`${SYNC}/GEN-1`, `${SYNC}/GEN-2`, `${SYNC}/GEN-3`, `${AUDIT}/1`, `${AUDIT}/2`, `${AUDIT}/3`, `${AUDIT}/4`]) assert.ok(tickets.has(k), k);

  // --dry-run: the summary of the real run, and nothing written
  const before = snapshot(root);
  const dry = ok(await run(root, ['ingest', 'trace', '--dry-run']), 'ingest trace --dry-run');
  assert.equal(snapshot(root), before, '--dry-run wrote nothing');
  assert.equal(dry[0], SUMMARY);
  assert.ok(!(store().readKind('link', { defaults: false }) as Row[]).some((l) => l.rel === 'satisfies'), 'no satisfies link before the real run');

  const real = ok(await run(root, ['ingest', 'trace']), 'ingest trace');
  assert.equal(real[0], SUMMARY);
  assert.equal(real[0], dry[0], 'the dry run printed the summary of the real run');
  assert.equal(real.filter((l) => l.startsWith('UNRESOLVED ')).length, UNRESOLVED, real.join('\n'));
  assert.ok(real.includes(`UNRESOLVED ${SYNC}/GEN-3 CA9`), real.join('\n'));
  assert.equal(real.filter((l) => l.startsWith('AMBIGUOUS ')).length, AMBIGUOUS, real.join('\n'));
  const amb = [idOf('CA1', SPEC_AUDIT), idOf('CA1', SPEC_SYNC)].sort();
  assert.ok(real.includes(`AMBIGUOUS ${AUDIT}/3 CA1 (candidates ${amb.join(', ')})`), real.join('\n'));
  // the enabling task is neither unresolved nor ambiguous, and links nothing
  assert.ok(!real.some((l) => /^(?:UNRESOLVED|AMBIGUOUS) /.test(l) && l.includes(`${AUDIT}/1 `)), real.join('\n'));

  const links = (store().readKind('link', { defaults: false }) as Row[]).filter((l) => l.rel === 'satisfies');
  assert.deepEqual(links.map((l) => [l.from, l.from_type, l.to, l.to_type, (l.attrs as Row | undefined)?.why]).sort(), [
    [`${SYNC}/GEN-1`, 'ticket', idOf('CA1', SPEC_SYNC), 'requirement', 'coverage'],
    [`${SYNC}/GEN-2`, 'ticket', idOf('CA2', SPEC_SYNC), 'requirement', 'coverage'],
    [`${SYNC}/GEN-2`, 'ticket', idOf('CA3', SPEC_SYNC), 'requirement', 'coverage'],
    [`${AUDIT}/2`, 'ticket', idOf('MOD-CA1', SPEC_AUDIT), 'requirement', 'coverage'],
    [`${AUDIT}/4`, 'ticket', idOf('CA4', SPEC_AUDIT), 'requirement', 'coverage'],
  ].sort());
  assert.equal(links.length, LINKS);

  // a second real run on unchanged input writes nothing and reports the same counts
  const settled = snapshot(root);
  const again = ok(await run(root, ['ingest', 'trace']), 'ingest trace (again)');
  assert.equal(snapshot(root), settled, 'a second run wrote nothing');
  assert.equal(again[0], SUMMARY);

  // the traceability rows of `flow status`: one per criterion, the orphans are the criteria without a link.
  ok(await run(root, ['maintain', 'build']), 'maintain build'); // ingest trace wrote links: the index is stale until rebuilt
  const status = ok(await run(root, ['flow', 'status']), 'flow status');
  const rows = status.map((l) => /^<untrusted [^>]*>(R-[0-9a-f]+)<\/untrusted> (\S+)/.exec(l)).filter((m) => m !== null).map((m) => ({ id: m[1], state: m[2] }));
  assert.equal(rows.length, CRITERIA, status.join('\n'));
  assert.equal(rows.filter((r) => r.state !== 'orphan').length, COVERED, status.join('\n'));
  assert.deepEqual(rows.filter((r) => r.state === 'orphan').map((r) => r.id), [idOf('CA1', SPEC_AUDIT)], 'the one orphan is the audit CA1 that only the ambiguous ref names');
  assert.equal(ORPHANS, 1);

  // docs/plangraph/rtm.md from `docs build` lists the same rows: one per criterion, the same one orphan.
  ok(await run(root, ['docs', 'build']), 'docs build');
  const md = fs.readFileSync(path.join(root, 'docs/plangraph/rtm.md'), 'utf8');
  const table = md.split('\n').filter((l) => /^\| R-[0-9a-f]+ \|/.test(l)).map((l) => l.split('|').map((c) => c.trim()));
  assert.equal(table.length, CRITERIA, md);
  assert.deepEqual(table.filter((c) => c[4] === 'orphan').map((c) => c[1]), [idOf('CA1', SPEC_AUDIT)], md);
});
