// The audit: sample, record, report and the publish rule (lib/spec/audit.ts, src/commands/spec-audit.ts). Synthetic Acme data; the labels stand for any second reader.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AuditError, auditReport, frozenToken, parseSheet, publishGate, renderSheet, sampleOrder, wilson } from '../lib/spec/audit.ts';
import type { AuditLabel, AuditNow } from '../lib/spec/audit.ts';
import { specConfig } from '../lib/spec/config.ts';
import { specWorld, fixTickets, fixProject, addProjectRequirements, CLAUSES_PROFILE, FLAT_PROFILE } from './helpers/spec-world.ts';
import type { World } from './helpers/world.ts';
import { openStore } from '../lib/planstore.ts';

const CFG = { threshold: 0.85, minLabels: 30 };
const near = (a: number | null, b: number, eps = 0.002): void => assert.ok(a !== null && Math.abs(a - b) < eps, `${a} vs ${b}`);

test('wilson: 26 of 35 gives the 95% interval the first audit reported; edge cases', () => {
  const w = wilson(26, 35);
  near(w?.lo ?? null, 0.5792, 0.001); near(w?.hi ?? null, 0.8584, 0.001);
  assert.equal(wilson(0, 0), null);
  near(wilson(30, 30)?.hi ?? null, 1, 1e-9); near(wilson(30, 30)?.lo ?? null, 0.886, 0.003);
  near(wilson(0, 10)?.lo ?? null, 0, 1e-9);
});

test('the sample is deterministic, seed-dependent, order-free and has no repeats', () => {
  const ids = Array.from({ length: 50 }, (_, i) => `R-${i}`);
  const a = sampleOrder(ids, 1), b = sampleOrder([...ids].reverse(), 1), c = sampleOrder(ids, 2);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.equal(new Set(a).size, 50);
  assert.deepEqual(sampleOrder(['x', 'x', 'y'], 3).length, 2);
});

test('the sheet carries no verdict and empty label columns; it reads back strictly', () => {
  const sheet = renderSheet([{ id: 'R-1', module: 'M', statement: 'tab\there\nnew line', nodes: ['N-1: one', 'N-2: two'], quotes: ['q'], frozen: 'abc' }], 'tsv');
  const lines = sheet.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'id\tmodule\tstatement\tnodes\tquotes\tlabel\tmissing\tfrozen');
  assert.equal(lines[1]?.split('\t').length, 8, 'a tab or line break inside a text cannot shift a column');
  assert.match(lines[1] as string, /\t\t\tabc$/, 'label and missing are empty');
  assert.doesNotMatch(sheet, /accepted|full|partial|covers/i);
  const filled = sheet.replace('\t\t\tabc', '\tcovered\tnote\tabc');
  assert.deepEqual(parseSheet(filled).map((l) => [l.id, l.label, l.note, l.frozen]), [['R-1', 'covered', 'note', 'abc']]);
  const js = renderSheet([{ id: 'R-1', module: 'M', statement: 's', nodes: [], quotes: [], frozen: 'abc' }], 'json');
  assert.equal(JSON.parse(js)[0].label, '');
  assert.deepEqual(parseSheet(js.replace('"label": ""', '"label": "Not_Covered"')).map((l) => l.label), ['not_covered']);
});

test('a bad sheet is refused with a fixed message that never echoes its text', () => {
  const bad = (t: string, re: RegExp): void => assert.throws(() => parseSheet(t), (e: unknown) => e instanceof AuditError && re.test(e.message) && !/SECRET/.test(e.message));
  bad('id\tstatement\nR-1\tx\n', /needs the columns id and label/);
  bad('id\tlabel\nR-1\tSECRET\n', /row 1 has a label that is not covered, partial, not_covered or not_testable/);
  bad('id\tlabel\nR-1\tcovered\nR-1\tpartial\n', /row 2 repeats an id/);
  bad('id\tlabel\n\tcovered\n', /row 1 has no valid id/);
  bad('id\tlabel\nR-1\t\nR-2\t\n', /no row carries a label/);
  bad('id\tlabel\nR-1\tcovered\textra\n', /row 1 has more cells than the header/);
  bad('id\tlabel\tid\nR-1\tcovered\tR-1\n', /repeats a column/);
  bad('[{"id":"R-1","label":3}]', /row 1 has a field that is not a string/);
  bad('[1]', /row 1 is not an object/);
  bad('[{"id":', /not valid JSON/);
  bad('x'.repeat(2 * 1024 * 1024 + 1), /over 2 MiB/);
  bad(`id\tlabel\n${'R\tcovered\n'.repeat(10001)}`, /over 10000 rows/);
});

const now = (n: number, over: Partial<AuditNow> = {}): [string, AuditNow] => [`R-${n}`, { fp: `fp${n}`, nodes: `N-${n}`, nfp: `nf${n}`, stored: 'covered', ...over }];
const lab = (n: number, label: AuditLabel['label'], over: Partial<AuditLabel> = {}): AuditLabel => ({ req: `R-${n}`, label, by: 'ana', at: '2026-12-01', fp: `fp${n}`, nodes: `N-${n}`, nfp: `nf${n}`, stored: 'covered', ...over });

test('the report: precision of covered over testable, the matrix, stale labels, one label per statement, a filter by reader', () => {
  const cur = new Map([...Array.from({ length: 12 }, (_, i) => now(i + 1)), now(13, { stored: 'partial' })]);
  const labels = [...Array.from({ length: 8 }, (_, i) => lab(i + 1, 'covered')), lab(9, 'partial'), lab(10, 'not_covered'), lab(11, 'not_testable'), lab(12, 'covered', { fp: 'old' }), lab(13, 'partial', { stored: 'partial' }), lab(99, 'covered')];
  const r = auditReport(labels, cur);
  assert.deepEqual({ labels: r.labels, stale: r.stale, orphaned: r.orphaned, testable: r.testable, covered: r.covered }, { labels: 14, stale: 1, orphaned: 1, testable: 10, covered: 8 });
  assert.equal(r.precision, 0.8);
  assert.deepEqual(r.matrix.covered, { covered: 8, partial: 1, not_covered: 1, not_testable: 1 });
  assert.deepEqual(r.matrix.partial, { covered: 0, partial: 1, not_covered: 0, not_testable: 0 });
  assert.deepEqual({ t: r.all.testable, c: r.all.covered }, { t: 11, c: 8 });
  // a later label of the same statement replaces the earlier; a node text change makes it stale; a reader filter
  const two = auditReport([lab(1, 'not_covered', { at: '2026-11-01' }), lab(1, 'covered', { at: '2026-12-01', by: 'model-b' })], cur);
  assert.deepEqual({ labels: two.labels, covered: two.covered, by: two.by }, { labels: 1, covered: 1, by: { 'model-b': 1 } });
  assert.equal(auditReport([lab(1, 'covered', { by: 'ana' }), lab(2, 'covered', { by: 'bo' })], cur, 'bo').labels, 1);
  assert.equal(auditReport([lab(1, 'covered', { nfp: 'changed' })], cur).stale, 1);
  assert.equal(auditReport([lab(1, 'covered', { nodes: 'N-1,N-2' })], cur).stale, 1);
  // a decision downgraded after the sample was drawn does not hide a miss: the label keeps what it read then
  const downgraded = new Map([now(1, { stored: 'partial' })]);
  const after = auditReport([lab(1, 'partial', { stored: 'covered' })], downgraded);
  assert.deepEqual({ stale: after.stale, testable: after.testable, covered: after.covered }, { stale: 0, testable: 1, covered: 0 });
  // a sheet not drawn by sample is reported but never counts toward the rule
  const un = auditReport([lab(1, 'covered', { stored: 'unfrozen' })], cur);
  assert.deepEqual({ testable: un.testable, all: un.all.testable }, { testable: 0, all: 1 });
});

test('the publish rule: no audit, too few labels, a low lower bound, and the pass, each with its reason', () => {
  const cur = new Map(Array.from({ length: 80 }, (_, i) => now(i + 1)));
  const run = (hits: number, n: number) => publishGate(auditReport(Array.from({ length: n }, (_, i) => lab(i + 1, i < hits ? 'covered' : 'partial')), cur), CFG);
  assert.deepEqual(run(0, 0), { publish: false, reason: 'no audit labels are recorded (plangraph spec audit sample, a second reader labels the sheet, then spec audit record)' });
  assert.match(run(29, 29).reason, /^only 29 testable audit label\(s\) of the 30 needed \(spec\.audit\.min_labels\)$/);
  const low = run(26, 35);
  assert.equal(low.publish, false);
  assert.match(low.reason, /^the lower bound of the interval is below the 85% threshold \(spec\.audit\.threshold\): covered precision 74\.3% \(26\/35\), 95% interval 57\.9% to 85\.8%, labelled by ana$/);
  assert.equal(run(33, 35).publish, false, '94% observed, lower bound 81%: not enough');
  const ok = run(60, 60);
  assert.equal(ok.publish, true);
  assert.match(ok.reason, /^audited: covered precision 100% \(60\/60\), 95% interval 94% to 100%, labelled by ana$/);
  assert.equal(publishGate(auditReport(Array.from({ length: 30 }, (_, i) => lab(i + 1, 'covered')), cur), { threshold: 0.85, minLabels: 40 }).publish, false, 'the label count is configurable');
  assert.equal(publishGate(auditReport(Array.from({ length: 30 }, (_, i) => lab(i + 1, 'covered')), cur), { threshold: 0.95, minLabels: 30 }).publish, false, 'the threshold is configurable');
  assert.equal(publishGate(auditReport(Array.from({ length: 30 }, (_, i) => lab(i + 1, 'covered')), cur), { threshold: 0.85, minLabels: 30 }).publish, true);
  assert.equal(frozenToken('R-1', 'covered', { fp: 'a', nodes: 'n', nfp: 'f' }).length, 12);
  assert.notEqual(frozenToken('R-1', 'covered', { fp: 'a', nodes: 'n', nfp: 'f' }), frozenToken('R-1', 'partial', { fp: 'a', nodes: 'n', nfp: 'f' }));
});

test('config: spec.audit.threshold and min_labels, spec.delivered lists; a bad value is reported by its position and the default stays', () => {
  const ok = specConfig({ spec: { audit: { threshold: 0.9, min_labels: 50 }, delivered: { not_delivered_resolutions: ['Out of scope'], docs_extensions: ['.md'] } } });
  assert.deepEqual(ok.audit, { threshold: 0.9, minLabels: 50 });
  assert.deepEqual(ok.delivered, { notDelivered: ['Out of scope'], docsExt: ['.md'] });
  assert.deepEqual(ok.problems, []);
  const bad = specConfig({ spec: { audit: { threshold: 2, min_labels: 0 }, delivered: { merged_states: 'x', skip_subject_prefixes: [1] } } });
  assert.deepEqual(bad.audit, CFG);
  assert.deepEqual(bad.delivered, {});
  assert.deepEqual(bad.problems.sort(), ['BAD_CONFIG spec.audit.min_labels', 'BAD_CONFIG spec.audit.threshold', 'BAD_CONFIG spec.delivered.merged_states', 'BAD_CONFIG spec.delivered.skip_subject_prefixes']);
  assert.deepEqual(specConfig({ spec: { audit: 3, delivered: 3 } }).problems.sort(), ['BAD_CONFIG spec.audit', 'BAD_CONFIG spec.delivered']);
});

// ---------------------------------------------------------------- end to end
const text = async (w: World, argv: string[], code = 0): Promise<string> => { const r = await w.run(argv); assert.equal(r.code, code, `${argv.join(' ')}: ${r.out.join(' ')} ${r.err.join(' ')}`); return [...r.out, ...r.err].join('\n'); };
const json = async (w: World, argv: string[]): Promise<Record<string, any>> => (JSON.parse((await w.run([...argv, '--json'])).out.join('\n')) as { data: Record<string, any> }).data;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-sheets-'));
const reqs = (w: World): Array<Record<string, any>> => openStore({ dir: w.dir, root: w.root }).readKind('requirement', { defaults: false }) as never;

async function auditWorld(accept: number): Promise<World> {
  const w = await specWorld({ profiles: [FLAT_PROFILE], tickets: fixTickets('flat-es.work-items.jsonl'), docs: ['flat-es.md'] });
  const p = await addProjectRequirements(w, fixProject('flat-es.project.jsonl'));
  await text(w, ['spec', 'ingest']);
  const ids = reqs(w).filter((n) => n.gone !== true && n.strength === 'mandatory').map((n) => String(n.id)).sort();
  const targets = ['P1', 'P3', 'P4', 'P5'].map((k) => String(p.get(k)));
  for (const [i, id] of ids.slice(0, accept).entries()) await text(w, ['spec', 'accept', id, targets[i % 4] as string, '--by', 'judge']);
  return w;
}
const fill = (sheet: string, labels: string[]): string => { const [head, ...rows] = sheet.trimEnd().split('\n'); return `${[head, ...rows.map((r, i) => { const c = r.split('\t'); c[5] = labels[i] ?? ''; return c.join('\t'); })].join('\n')}\n`; };

test('spec audit sample writes a deterministic sheet with no verdict; record stores labels with fingerprints; report computes the numbers; a changed text makes a label stale', async () => {
  const w = await auditWorld(12);
  const out = path.join(tmp, 'a.tsv'), out2 = path.join(tmp, 'b.tsv');
  assert.match(await text(w, ['spec', 'audit', 'sample', '--n', '8', '--seed', '5', '--out', out]), /audit sheet: 8 of 12 accepted statement\(s\) \(state covered, seed 5\) written to .*the first judge's verdict is not in it/);
  await text(w, ['spec', 'audit', 'sample', '--n', '8', '--seed', '5', '--out', out2]);
  assert.equal(fs.readFileSync(out, 'utf8'), fs.readFileSync(out2, 'utf8'), 'same seed, same sheet');
  if (process.platform !== 'win32') assert.equal((fs.statSync(out).mode & 0o077), 0, 'the sheet is private'); // Windows has no POSIX modes
  const sheet = fs.readFileSync(out, 'utf8');
  assert.equal(sheet.trimEnd().split('\n').length, 9);
  assert.match(sheet.split('\n')[1] as string, /^R-[0-9a-f]+\t/);
  await text(w, ['spec', 'audit', 'sample', '--n', '8', '--seed', '6', '--out', out2]);
  assert.notEqual(fs.readFileSync(out2, 'utf8'), sheet, 'another seed, another sample');
  const before = fs.existsSync(path.join(w.dir, 'spec', 'audit.jsonl'));
  assert.equal(before, false);
  const labelled = path.join(tmp, 'a-labelled.tsv');
  fs.writeFileSync(labelled, fill(sheet, ['covered', 'covered', 'covered', 'partial', 'not_testable', 'covered', 'covered', '']));
  assert.match(await text(w, ['spec', 'audit', 'record', labelled, '--by', 'model-b']), /recorded 7 label\(s\) by model-b/);
  const stored = fs.readFileSync(path.join(w.dir, 'spec', 'audit.jsonl'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, string>);
  assert.equal(stored.length, 7);
  assert.deepEqual(Object.keys(stored[0] as object), ['req', 'label', 'by', 'at', 'stored', 'fp', 'nodes', 'nfp']);
  assert.equal(stored[0]?.stored, 'covered');
  assert.match(stored[0]?.fp as string, /^[0-9a-f]{16}$/);
  const r = await json(w, ['spec', 'audit', 'report']);
  assert.deepEqual({ labels: r.report.labels, testable: r.report.testable, covered: r.report.covered, stale: r.report.stale, publish: r.publish }, { labels: 7, testable: 6, covered: 5, stale: 0, publish: false });
  assert.deepEqual(r.report.matrix.covered, { covered: 5, partial: 1, not_covered: 0, not_testable: 1 });
  const txt = await text(w, ['spec', 'audit', 'report']);
  assert.match(txt, /precision of covered .*: 5\/6 testable = 83\.3%; Wilson 95% interval 43\.6% to 97%/);
  assert.match(txt, /^publish rule: not met: only 6 testable audit label\(s\) of the 30 needed/m);
  // a label is stale when a node text changes (here: a project requirement's text)
  const store = openStore({ dir: w.dir, root: w.root }), stmt = stored[0]?.req as string;
  const node = (store.readKind('requirement', { defaults: false }) as Array<Record<string, unknown>>);
  const dec = fs.readFileSync(path.join(w.dir, 'spec', 'decisions.jsonl'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, string>).find((d) => d.req === stmt) as Record<string, string>;
  store.writeKind('requirement', node.map((n) => (n.id === dec.ticket ? { ...n, text: `${String(n.text)} Cambiada.` } : n)) as never);
  const stale = (await json(w, ['spec', 'audit', 'report'])).report;
  assert.ok(stale.stale >= 1 && stale.stale < 7 && stale.labels === 7, 'only the labels whose node text changed go stale (several statements may share a node)');
  assert.equal(stale.testable + stale.matrix.covered.not_testable + stale.stale, 7);
});

test('spec audit record: a bad sheet writes nothing; an unknown statement, a swapped frozen token and a symlink are refused with fixed messages', async () => {
  const w = await auditWorld(6);
  const out = path.join(tmp, 'c.tsv');
  await text(w, ['spec', 'audit', 'sample', '--n', '3', '--out', out]);
  const sheet = fs.readFileSync(out, 'utf8'), file = path.join(w.dir, 'spec', 'audit.jsonl');
  const tryRecord = async (body: string, re: RegExp, name = 'bad.tsv'): Promise<void> => { const f = path.join(tmp, name); fs.writeFileSync(f, body); const t = await text(w, ['spec', 'audit', 'record', f, '--by', 'ana'], 2); assert.match(t, re); assert.equal(fs.existsSync(file), false, 'nothing was written'); };
  await tryRecord(fill(sheet, ['covered', 'maybe', 'covered']), /row 2 has a label that is not covered, partial, not_covered or not_testable; nothing was written/);
  await tryRecord(fill(sheet, ['', '', '']), /no row carries a label; nothing was written/);
  await tryRecord(`id\tlabel\nR-nope\tcovered\n`, /row 1 names a statement with no accepted decision.*nothing was written/);
  await tryRecord(fill(sheet, ['covered', 'covered', 'covered']).replace(/\t[0-9a-f]{12}\n/, '\tdeadbeefdead\n'), /row 1 was drawn from different statement or node texts or has a bad frozen token; draw the sample again; nothing was written/);
  const link = path.join(tmp, 'link.tsv'); fs.writeFileSync(path.join(tmp, 'real.tsv'), fill(sheet, ['covered', 'covered', 'covered'])); try { fs.rmSync(link); } catch { /* none */ } fs.symlinkSync(path.join(tmp, 'real.tsv'), link);
  assert.match(await text(w, ['spec', 'audit', 'record', link, '--by', 'ana'], 2), /cannot read the file \(a regular file, at most 2 MiB; a symlink is refused\); nothing was written/);
  assert.match(await text(w, ['spec', 'audit', 'record', path.join(tmp, 'missing.tsv'), '--by', 'ana'], 2), /cannot read the file/);
  assert.equal(fs.existsSync(file), false);
  // a valid sheet is recorded; recording the same statements again by the same reader replaces, by another adds
  const good = path.join(tmp, 'good.tsv'); fs.writeFileSync(good, fill(sheet, ['covered', 'covered', 'covered']));
  await text(w, ['spec', 'audit', 'record', good, '--by', 'ana']);
  await text(w, ['spec', 'audit', 'record', good, '--by', 'ana']);
  assert.equal(fs.readFileSync(file, 'utf8').trimEnd().split('\n').length, 3);
  await text(w, ['spec', 'audit', 'record', good, '--by', 'bo']);
  assert.equal(fs.readFileSync(file, 'utf8').trimEnd().split('\n').length, 6);
  assert.equal((await json(w, ['spec', 'audit', 'report'])).report.labels, 3, 'one label per statement stands');
  assert.equal((await json(w, ['spec', 'audit', 'report', '--by', 'ana'])).report.by.ana, 3);
  // a sheet that was not drawn here (no frozen column) is recorded as unfrozen: reported, never counted toward the rule
  const plain = path.join(tmp, 'plain.tsv'), ids = sheet.trimEnd().split('\n').slice(1).map((l) => l.split('\t')[0]);
  fs.writeFileSync(plain, `id\tlabel\n${ids.map((i) => `${i}\tcovered`).join('\n')}\n`);
  await text(w, ['spec', 'audit', 'record', plain, '--by', 'model-c']);
  const rc = await json(w, ['spec', 'audit', 'report', '--by', 'model-c']);
  assert.deepEqual({ gate: rc.report.testable, all: rc.report.all.testable, unfrozen: rc.report.matrix.unfrozen.covered }, { gate: 0, all: 3, unfrozen: 3 });
});

test('spec audit sample: arguments are checked; a decision corrected after the draw does not change what the label vouches for; --state and --module filter', async () => {
  const w = await auditWorld(6), out = path.join(tmp, 'd.tsv');
  for (const [argv, re] of [[['--out', out], /needs --n N/], [['--n', '0', '--out', out], /needs --n N/], [['--n', '2'], /needs --out FILE/], [['--n', '2', '--out', out, '--seed', '-1'], /--seed: expected a whole number/], [['--n', '2', '--out', out, '--state', 'x'], /--state: one of/], [['--n', '2', '--out', out, '--format', 'xml'], /--format: tsv or json/], [['--n', '2', '--out', out, '--module', 'nada'], /--module: no single spec module/]] as const) assert.match(await text(w, ['spec', 'audit', 'sample', ...argv], 2), re);
  assert.equal(fs.existsSync(out), false);
  await text(w, ['spec', 'audit', 'sample', '--n', '3', '--format', 'json', '--out', out]);
  const rows = JSON.parse(fs.readFileSync(out, 'utf8')) as Array<Record<string, string>>;
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.label === '' && r.missing === '' && /^[0-9a-f]{12}$/.test(r.frozen)));
  fs.writeFileSync(out, JSON.stringify(rows.map((r, i) => ({ ...r, label: i === 0 ? 'partial' : 'covered' }))));
  // after the sample was drawn the owner downgrades the first statement; then the labels are recorded
  const first = rows[0]?.id as string;
  const dec = fs.readFileSync(path.join(w.dir, 'spec', 'decisions.jsonl'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, string>).find((d) => d.req === first) as Record<string, string>;
  await text(w, ['spec', 'accept', first, dec.ticket as string, '--partial']);
  await text(w, ['spec', 'audit', 'record', out, '--by', 'ana']);
  const r = (await json(w, ['spec', 'audit', 'report'])).report;
  assert.deepEqual({ testable: r.testable, covered: r.covered, stale: r.stale }, { testable: 3, covered: 2, stale: 0 });
  assert.equal((await w.run(['spec', 'audit', 'sample', '--n', '5', '--state', 'partial', '--out', path.join(tmp, 'e.tsv')])).code, 0);
  assert.match((await w.run(['spec', 'audit', 'sample', '--n', '5', '--state', 'partial', '--out', path.join(tmp, 'e.tsv')])).out.join('\n'), /1 of 1 accepted statement\(s\) \(state partial/);
  // --module narrows to one spec module; a decision for a ticket (not a project requirement) shows the ticket's summary as the node text; a project requirement that is gone leaves an empty node text
  const mods = fs.readFileSync(path.join(w.dir, 'spec', 'modules.jsonl'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, string>);
  const m = (await w.run(['spec', 'audit', 'sample', '--n', '50', '--state', 'any', '--module', mods[0]?.title as string, '--out', path.join(tmp, 'f.tsv')])).out.join('\n');
  assert.match(m, /, module [^,]+, seed 1\)/);
  const other = reqs(w).find((n) => n.gone !== true && n.strength === 'mandatory' && !dec2(w).includes(String(n.id))) as Record<string, any>;
  await text(w, ['spec', 'accept', String(other.id), 'FL-1', '--partial']);
  await text(w, ['spec', 'audit', 'sample', '--n', '50', '--state', 'partial', '--out', path.join(tmp, 'g.tsv')]);
  assert.match(fs.readFileSync(path.join(tmp, 'g.tsv'), 'utf8'), /\tFL-1: /);
  const store = openStore({ dir: w.dir, root: w.root }), gone = String(dec.ticket);
  store.writeKind('requirement', (store.readKind('requirement', { defaults: false }) as Array<Record<string, unknown>>).filter((n) => n.id !== gone) as never);
  await text(w, ['spec', 'audit', 'sample', '--n', '50', '--state', 'any', '--out', path.join(tmp, 'h.tsv')]);
  assert.match(fs.readFileSync(path.join(tmp, 'h.tsv'), 'utf8'), new RegExp(`${gone}:(\\t| \\|\\|)`));
});
const dec2 = (w: World): string[] => fs.readFileSync(path.join(w.dir, 'spec', 'decisions.jsonl'), 'utf8').trimEnd().split('\n').map((l) => (JSON.parse(l) as { req: string }).req);

test('status --spec prints the headline only when the audit passes the publish rule; the old count columns stay', async () => {
  const w = await auditWorld(31), cfgPath = path.join(w.dir, 'config.json'), cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, any>;
  const setAudit = (a: Record<string, number>): void => { cfg.spec.audit = a; fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`); };
  setAudit({ min_labels: 25 }); // the project has 29 mandatory statements: the default of 30 labels could not be met here
  const sheetFile = path.join(tmp, 'f.tsv');
  await text(w, ['spec', 'audit', 'sample', '--n', '29', '--state', 'any', '--out', sheetFile]);
  const sheet = fs.readFileSync(sheetFile, 'utf8');
  assert.equal(sheet.trimEnd().split('\n').length, 30);
  assert.match(await text(w, ['status', '--spec']), /^headline: % with evidence \(unaudited\) \d+%; delivered with evidence \(unaudited\)/m);
  const good = path.join(tmp, 'f-good.tsv'); fs.writeFileSync(good, fill(sheet, Array(29).fill('covered')).replace('\tcovered\t\t', '\tcovered\ta note\t'));
  await text(w, ['spec', 'audit', 'record', good, '--by', 'ana']);
  assert.match(fs.readFileSync(path.join(w.dir, 'spec', 'audit.jsonl'), 'utf8'), /"note":"a note"/);
  assert.match(await text(w, ['spec', 'audit', 'report']), /^publish rule: met: audited: covered precision 100% \(29\/29\)/m);
  assert.match(await text(w, ['spec', 'audit', 'report', '--by', 'nobody']), /by -$/m);
  const ok = await text(w, ['status', '--spec']);
  assert.match(ok, /^headline: % covered \d+%; % delivered \d+% to \d+% \(lower bound/m);
  assert.match(ok, /^audit: audited: covered precision 100% \(29\/29\), 95% interval 88\.3% to 100%, labelled by ana$/m);
  assert.doesNotMatch(ok, /with evidence \(unaudited\)|covered-ev/);
  assert.match(ok, /^spec: \d+ requirement\(s\) in \d+ module\(s\): covered \d+, partial \d+, specified \d+, pending \d+, no task \d+, waived \d+/m);
  const j = await json(w, ['status', '--spec']);
  assert.deepEqual({ published: j.headline.published, label: j.headline.label }, { published: true, label: '% covered' });
  // a miss pulls the lower bound under the threshold: the headline goes back to unaudited, with the numbers
  const mixed = path.join(tmp, 'f-mixed.tsv'); fs.writeFileSync(mixed, fill(sheet, [...Array(22).fill('covered'), ...Array(7).fill('partial')]));
  await text(w, ['spec', 'audit', 'record', mixed, '--by', 'ana']);
  const low = await text(w, ['status', '--spec']);
  assert.match(low, /^headline: % with evidence \(unaudited\)/m);
  assert.match(low, /^not published as % covered or % delivered: the lower bound of the interval is below the 85% threshold \(spec\.audit\.threshold\): covered precision 75\.9% \(22\/29\)/m);
  // the threshold and the label count are config
  setAudit({ threshold: 0.5, min_labels: 29 });
  assert.match(await text(w, ['status', '--spec']), /^headline: % covered/m);
  setAudit({ threshold: 0.5, min_labels: 30 });
  assert.match(await text(w, ['status', '--spec']), /^not published as % covered or % delivered: only 29 testable audit label\(s\) of the 30 needed/m);
});

// ---------------------------------------------------------------- Task 15: rejudge queue, label workflow, the NOT PUBLISHABLE line, a second document
const decisionRows = (w: World): Array<Record<string, string>> => fs.readFileSync(path.join(w.dir, 'spec', 'decisions.jsonl'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, string>);

test('spec rejudge --changed queues the decisions whose statement changed since they were made; nothing else', async () => {
  const w = await auditWorld(6), file = path.join(w.root, 'docs', 'spec', 'flat-es.md');
  assert.equal((await w.run(['spec', 'rejudge'])).code, 2, '--changed is required');
  assert.match(await text(w, ['spec', 'rejudge', '--changed']), /^rejudge queue: 0 decision\(s\)/m);
  const doc = fs.readFileSync(file, 'utf8'), nodes = reqs(w), dec = decisionRows(w);
  const old = dec.map((d) => nodes.find((n) => n.id === d.req) as Record<string, any>).find((n) => doc.includes(String(n.text)));
  assert.ok(old, 'an accepted statement that sits on one line of the document');
  fs.writeFileSync(file, doc.replace(String(old.text), `${String(old.text).replace(/\.$/, '')} y dejar registro del cambio.`));
  await text(w, ['spec', 'ingest']);
  const out = await text(w, ['spec', 'rejudge', '--changed']), j = await json(w, ['spec', 'rejudge', '--changed']);
  assert.match(out, /^rejudge queue: 1 decision\(s\) of 6 whose statement changed since it was judged/m);
  assert.deepEqual(j.queue.map((q: Record<string, any>) => ({ was: q.was, targets: q.targets.length })), [{ was: old.id, targets: 1 }]);
  assert.notEqual(j.queue[0].req, old.id, 'the queue names the statement as it reads now');
  assert.ok(String(j.queue[0].statement).includes('y dejar registro'));
  // judged again: the queue empties
  await text(w, ['spec', 'accept', j.queue[0].req, j.queue[0].targets[0], '--by', 'judge']);
  assert.match(await text(w, ['spec', 'rejudge', '--changed']), /^rejudge queue: 0 decision\(s\)/m);
});

test('spec label serves a stratified sample with no verdict and records one label; the report says NOT PUBLISHABLE below the rule (12 labels of 30)', async () => {
  const w = await auditWorld(12), mods = new Map(reqs(w).map((n) => [String(n.id), String(n.module)] as const));
  const served = await json(w, ['spec', 'label', '--n', '6']);
  assert.equal(served.items.length, 6);
  const accepted = new Set(decisionRows(w).map((d) => mods.get(d.req)));
  assert.deepEqual(served.items.slice(0, Math.min(accepted.size, 6)).map((i: Record<string, string>) => i.module).length, new Set(served.items.slice(0, Math.min(accepted.size, 6)).map((i: Record<string, string>) => i.module)).size, 'the first picks come from different modules');
  assert.ok(accepted.size > 1, 'the fixture spans several modules');
  assert.ok(served.items.every((i: Record<string, any>) => Object.keys(i).sort().join() === 'frozen,id,module,nodes,quotes,statement'), 'the first judge\'s verdict is not served');
  assert.equal(JSON.stringify(await json(w, ['spec', 'label', '--n', '6'])), JSON.stringify(served), 'the same sample twice');
  const rec = (id: string, extra: string[] = []): Promise<string> => text(w, ['spec', 'label', id, '--as', 'covered', '--by', 'ana', ...extra]);
  const first = served.items[0].id as string;
  assert.match(await rec(first, ['--frozen', served.items[0].frozen]), /recorded 1 label by ana/);
  assert.match(fs.readFileSync(path.join(w.dir, 'spec', 'audit.jsonl'), 'utf8'), /"label":"covered","by":"ana"/);
  assert.ok(!(await json(w, ['spec', 'label', '--n', '12', '--by', 'ana'])).items.some((i: Record<string, string>) => i.id === first), 'a labelled statement is not served again to the same reader');
  for (const argv of [[first], [first, '--as', 'maybe'], ['R-nope', '--as', 'covered'], [first, '--as', 'covered', '--frozen', 'deadbeefdead'], ['--n', '0']]) assert.equal((await w.run(['spec', 'label', ...argv])).code, 2, argv.join(' '));
  for (const i of served.items.slice(1)) await rec(i.id);
  for (const i of (await json(w, ['spec', 'label', '--n', '12', '--by', 'ana'])).items) await rec(i.id);
  const r = await text(w, ['spec', 'audit', 'report']);
  assert.match(r, /^NOT PUBLISHABLE: 12 labels of 30, lower bound 7\d\.\d%$/m);
  assert.match(r, /^publish rule: not met/m);
  assert.match(await text(w, ['status', '--spec']), /^headline: % with evidence \(unaudited\)/m);
  assert.equal((await json(w, ['spec', 'audit', 'report'])).publish, false);
});

test('a second document of another style ingests next to the first and passes the same gate: labels below the rule block, the rule met publishes', async () => {
  const w = await specWorld({ profiles: [FLAT_PROFILE, CLAUSES_PROFILE], tickets: fixTickets('flat-es.work-items.jsonl'), docs: ['flat-es.md', 'clauses-en.md'], extraConfig: { audit: { min_labels: 9, threshold: 0.5 } } });
  assert.match(await text(w, ['spec', 'ingest']), /clauses/);
  const ours = reqs(w).filter((n) => n.gone !== true && n.strength === 'mandatory' && /^\d\.\d The system shall/.test(String(n.text))).map((n) => String(n.id)).sort();
  assert.equal(ours.length, 9);
  for (const [i, id] of ours.entries()) await text(w, ['spec', 'accept', id, `FL-${(i % 3) + 1}`, '--by', 'judge']);
  assert.match(await text(w, ['status', '--spec']), /^headline: % with evidence \(unaudited\)/m);
  for (const id of ours.slice(0, 8)) await text(w, ['spec', 'label', id, '--as', 'covered', '--by', 'ana']);
  assert.match(await text(w, ['spec', 'audit', 'report']), /^NOT PUBLISHABLE: 8 labels of 9, lower bound \d+\.\d%$/m);
  assert.match(await text(w, ['status', '--spec']), /^headline: % with evidence \(unaudited\)/m);
  await text(w, ['spec', 'label', ours[8] as string, '--as', 'covered', '--by', 'ana']);
  const done = await text(w, ['spec', 'audit', 'report']);
  assert.doesNotMatch(done, /NOT PUBLISHABLE/);
  assert.match(done, /^publish rule: met/m);
  assert.match(await text(w, ['status', '--spec']), /^headline: % covered/m);
});
