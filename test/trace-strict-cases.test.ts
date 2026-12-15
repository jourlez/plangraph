// Plan notations a person reads without doubt and the tool used to refuse: `CA109 de <stem>`, an id alias, a prefixed range whose second end drops
// the prefix, spec abbreviations and `T8` in coverage tables, and a reason code per unreadable table row. All fixtures are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTrace } from '../lib/ingest/trace.ts';
import { aliasesOf } from '../lib/ingest/alias.ts';
import { expandCoverage, parsePlan } from '../lib/integrations/superpowers.ts';
import { findRepoEvidence, evidenceClassOf } from '../lib/ingest/evidence-repo.ts';

const req = (id: string, ref: string, spec: string, aliases?: string[]) => ({ id, ref, source: `${spec}#acceptance-criteria`, ...(aliases ? { aliases } : {}) });
const task = (key: string, coverage: string[], specPaths: string[], stems?: Record<string, string[]>) => ({ key, plan: 'docs/superpowers/plans/p.md', coverage, enabling: false, specPaths, ...(stems ? { stems } : {}) });
const A = 'docs/specs/alpha-rules.md', B = 'docs/specs/beta-engine.md';

// ---- `CA109 de <stem>` ----
test('`CA7 de alpha-rules` reads the word after the ref, and trace resolves it like `alpha-rules:CA7`', () => {
  const e = expandCoverage('CA7 de alpha-rules, CA8 of beta-engine; CA9');
  assert.deepEqual(e.refs, ['CA7', 'CA8', 'CA9']);
  assert.deepEqual(e.words, { CA7: ['alpha-rules'], CA8: ['beta-engine'] });
  const r = resolveTrace({ tasks: [task('sp:p/1', ['CA7'], [B], { CA7: ['alpha-rules'] })], requirements: [req('ra7', 'CA7', A), req('rb7', 'CA7', B)] });
  assert.deepEqual(r.links, [{ from: 'sp:p/1', to: 'ra7' }], 'the named spec wins even though the plan names the other one');
});
test('a range keeps the spec word after it; an ordinary word names nothing', () => {
  assert.deepEqual(expandCoverage('CA1–CA3 del alpha-rules').words, { CA1: ['alpha-rules'], CA2: ['alpha-rules'], CA3: ['alpha-rules'] });
  assert.equal(expandCoverage('CA7 of this plan').words, undefined);
  assert.equal(expandCoverage('CA2 de la tarea').words, undefined);
});
test('a word that starts exactly one stem of the plan\'s own specs names it; a word of a stem, or of a stem the plan does not name, never does', () => {
  const rs = [req('ra7', 'CA7', A), req('rb7', 'CA7', B)];
  const via = (word: string, specs: string[]) => resolveTrace({ tasks: [task('sp:p/1', ['CA7'], specs, { CA7: [word] })], requirements: rs });
  assert.deepEqual(via('beta', [A, B]).links, [{ from: 'sp:p/1', to: 'rb7' }], 'a prefix of one plan stem');
  const word = via('engine', [A, B]);
  assert.deepEqual([word.links, word.ambiguous.length], [[], 1], 'a word inside a stem is not a prefix: the bare ref stays ambiguous');
  const outside = via('alpha', [B]);
  assert.deepEqual(outside.links, [{ from: 'sp:p/1', to: 'rb7' }], 'alpha-rules is not a spec of this plan: the bare ref keeps resolving in the plan\'s own spec');
});
test('end to end: `CA5 de rules` in a plan that names only beta-engine keeps its own CA5, though alpha-rules has a word `rules`', () => {
  const e = expandCoverage('CA5 de rules');
  assert.deepEqual(e.words, { CA5: ['rules'] });
  const r = resolveTrace({ tasks: [task('sp:p/1', e.refs, [B], e.words)], requirements: [req('ra5', 'CA5', A), req('rb5', 'CA5', B)] });
  assert.deepEqual(r.links, [{ from: 'sp:p/1', to: 'rb5' }]);
  assert.deepEqual([r.unresolved, r.ambiguous], [[], []]);
  const sure = resolveTrace({ tasks: [task('sp:p/1', ['CA5'], [B], { CA5: ['alp'] })], requirements: [req('ra5', 'CA5', A), req('rb5', 'CA5', B)] });
  assert.deepEqual(sure.links, [{ from: 'sp:p/1', to: 'rb5' }], 'a prefix of a stem the plan does not name');
});

// ---- aliases ----
test('aliasesOf reads ids after an alias marker, not the criterion itself, and stops at the first non-id', () => {
  assert.deepEqual(aliasesOf('The limit applies. Alias: WID-CA13, WID-CA14 y CA15 and more text', 'CA13'), ['CA15', 'WID-CA13', 'WID-CA14']);
  assert.deepEqual(aliasesOf('Alias de WID-CA13.', 'WID-CA13'), []);
  assert.deepEqual(aliasesOf('Also known as AC-4; see AC-9', 'CA1'), ['AC-4']);
  assert.deepEqual(aliasesOf('Alias: nothing here CA3', 'CA1'), []);
  assert.deepEqual(aliasesOf('plain text with CA3', 'CA1'), []);
});
test('an alias resolves only in a plan that names the holder\'s spec, or qualified with its stem', () => {
  const rs = [req('ra90', 'CA90', A, ['WID-CA13'])];
  assert.deepEqual(resolveTrace({ tasks: [task('sp:p/1', ['WID-CA13'], [A])], requirements: rs }).links, [{ from: 'sp:p/1', to: 'ra90' }]);
  const other = resolveTrace({ tasks: [task('sp:p/1', ['WID-CA13'], [B])], requirements: rs });
  assert.deepEqual([other.links, other.unresolved.length], [[], 1], 'a plan that does not name the holder\'s spec is not guessed into it');
  assert.deepEqual(resolveTrace({ tasks: [task('sp:p/1', ['alpha-rules:WID-CA13'], [B])], requirements: rs }).links, [{ from: 'sp:p/1', to: 'ra90' }]);
  assert.deepEqual(resolveTrace({ tasks: [task('sp:p/1', ['CA5'], [A])], requirements: [req('ra', 'CA1', A, ['CA5'])] }).links, [{ from: 'sp:p/1', to: 'ra' }], 'a bare alias in the holder\'s own spec');
});
test('an alias that is a real criterion\'s ref, or that two criteria claim, is an ALIAS_CONFLICT and links nothing', () => {
  const real = resolveTrace({ tasks: [task('sp:p/1', ['WID-CA13'], [A, B])], requirements: [req('ra90', 'CA90', A, ['WID-CA13']), req('rb13', 'WID-CA13', B)] });
  assert.deepEqual(real.aliasConflicts, [{ alias: 'WID-CA13', criteria: ['ra90', 'rb13'] }]);
  assert.deepEqual(real.links, [{ from: 'sp:p/1', to: 'rb13' }], 'the real criterion still resolves as itself');
  const two = resolveTrace({ tasks: [task('sp:p/1', ['WID-CA13'], [A, B])], requirements: [req('r1', 'CA1', A, ['WID-CA13']), req('r2', 'CA2', B, ['WID-CA13'])] });
  assert.deepEqual(two.aliasConflicts, [{ alias: 'WID-CA13', criteria: ['r1', 'r2'] }]);
  assert.deepEqual(two.links, []);
  assert.equal(two.unresolved.length, 1);
});

// ---- mixed mentions ----
test('a ref written bare and spec-qualified is reported only when the two mentions reach different criteria', () => {
  const same = resolveTrace({ tasks: [task('sp:p/1', ['CA5', 'alpha-rules:CA5'], [A])], requirements: [req('ra5', 'CA5', A), req('rb5', 'CA5', B)] });
  assert.deepEqual(same.mixed, [], 'both reach the criterion of alpha-rules');
  const differ = resolveTrace({ tasks: [task('sp:p/1', ['CA5', 'alpha-rules:CA5'], [B])], requirements: [req('ra5', 'CA5', A), req('rb5', 'CA5', B)] });
  assert.deepEqual(differ.mixed, [{ key: 'sp:p/1', ref: 'CA5', stem: 'alpha-rules' }]);
});

// ---- a prefixed range ----
test('the prefix carries to the second end only after an en dash or to/a/through/hasta; a plain hyphen keeps two refs', () => {
  const four = ['WID-CA17', 'WID-CA18', 'WID-CA19', 'WID-CA20'];
  assert.deepEqual(expandCoverage('WID-CA17–CA20').refs, four);
  assert.deepEqual(expandCoverage('WID-CA17 – CA20').refs, four);
  for (const w of ['to', 'a', 'through', 'hasta']) assert.deepEqual(expandCoverage(`WID-CA17 ${w} CA20`).refs, four, w);
  assert.deepEqual(expandCoverage('WID-CA17 - CA20').refs, ['CA20', 'WID-CA17'], 'plain hyphen: two refs as before');
  assert.deepEqual(expandCoverage('WID-CA17-CA20').refs, ['CA20', 'WID-CA17']);
  assert.deepEqual(expandCoverage('SEC-CA1 - CA9').refs, ['CA9', 'SEC-CA1']);
  assert.deepEqual(expandCoverage('CA1 to CA3').refs, ['CA1', 'CA3'], 'the words never make an ordinary range');
  assert.deepEqual(expandCoverage('PIX-CA5–CA5').refs, ['CA5', 'PIX-CA5']);
  assert.deepEqual(expandCoverage('PIX-CA5–CA2').refs, ['CA2', 'PIX-CA5']);
});

// ---- tables ----
const plan = (tables: string, extra = '') => `# Gizmo Plan\n\n**Spec:** \`docs/specs/sprocket-rules.md\`, \`docs/specs/inspect-engine.md\`${extra}\n\n### Task 1: One\n\n**Spec coverage:** CA1\n\n### Task 2: Two\n\n**Spec coverage:** CA2\n\n### Task 3: Three\n\n**Spec coverage:** CA3\n\n## Spec coverage\n\n${tables}\n`;
const rowsOf = (tables: string, extra = '') => parsePlan(plan(tables, extra), 'docs/superpowers/plans/gizmo.md').tableCoverage;
test('spec abbreviations lead each segment of a refs cell: `sprock CA5; inspe CA9` labels per segment', () => {
  const t = rowsOf('| Line | Spec ids | Tasks |\n| --- | --- | --- |\n| L1 | sprock N1, CA5, CA6; inspe rule 2, CA9 | 1, 2 |\n');
  assert.deepEqual(t.rows.filter((r) => r.task === '1'), [{ task: '1', refs: ['CA5', 'CA6'], stem: 'sprocket-rules' }, { task: '1', refs: ['CA9'], stem: 'inspect-engine' }]);
  assert.equal(t.unreadable.length, 0);
});
test('an abbreviation that starts two stems, is shorter than 4 letters, or is an ordinary word names nothing', () => {
  const two = ', `docs/specs/inspection-rules.md`';
  const t = rowsOf('| Line | Spec ids | Tasks |\n| --- | --- | --- |\n| L1 | ins CA5 | 1 |\n| L2 | inspe CA6 | 2 |\n| L3 | inspec CA7 | 3 |\n| L4 | inspect CA8 | 1 |\n| L5 | rule CA9 | 2 |\n| L6 | spr CA4 | 3 |\n| L7 | spro CA3 | 1 |\n', two);
  assert.deepEqual(t.rows.map((r) => `${r.refs[0]}:${r.stem ?? '-'}`), ['CA5:-', 'CA6:-', 'CA7:-', 'CA8:inspect-engine', 'CA9:-', 'CA4:-', 'CA3:sprocket-rules'], 'ins/inspe/inspec start two stems; `inspect` starts one; rule and spr name none');
});
test('`T3`, `Task 1 and Task 2`, and a status cell between the refs and the tasks are read', () => {
  const t = rowsOf('| Criterion | Status | Tasks |\n| --- | --- | --- |\n| CA1 text | Missing | T3 |\n| CA2 text | Built | Task 1 and Task 2 |\n');
  assert.deepEqual(t.rows.map((r) => `${r.task}:${r.refs.join('+')}`).sort(), ['1:CA2', '2:CA2', '3:CA1']);
  assert.equal(t.unreadable.length, 0);
});
test('a title cell, the tasks, then the refs cell is read; two refs cells or two task cells in a row are not guessed', () => {
  const ok = rowsOf('| Story | Tasks | Criteria |\n| --- | --- | --- |\n| H1 title | 1, 2 | CA5 |\n');
  assert.deepEqual(ok.rows.map((r) => r.task), ['1', '2']);
  const bad = rowsOf('| CA | Tasks | CA | Tasks |\n| --- | --- | --- | --- |\n| CA5 | 1 | CA6 | 2 |\n| CA7 | text | 1 | 2 |\n');
  assert.equal(bad.unreadable.length, 1, 'the CA5/CA6 row is read pairwise as before; the row with a text cell and two task cells is not guessed');
  assert.equal(bad.why?.[bad.unreadable[0] as number], 'NOT_ADJACENT');
});
test('an unreadable row carries a reason: SCOPE_LETTER, TASK_PROSE, NO_TASK', () => {
  const t = rowsOf('| Criterion | Tasks |\n| --- | --- |\n| S CA5, R CA6 | 1 |\n| CA7 | see Task 9 of the other plan |\n| CA8 | nothing |\n');
  const why = t.unreadable.map((n) => t.why?.[n]);
  assert.deepEqual(why, ['SCOPE_LETTER', 'TASK_PROSE', 'NO_TASK']);
});
test('a plan with every row readable carries no `why`', () => {
  assert.equal(rowsOf('| Criterion | Tasks |\n| --- | --- |\n| CA1 | 1 |\n').why, undefined);
});

// ---- tables need a task column and a criteria column (2.3.4) ----
test('a table without a task column header links nothing: its rows are NO_HEADER, a number under Priority is never a task', () => {
  const t = rowsOf('| Criterion | Priority |\n| --- | --- |\n| CA4 | 2 |\n| CA5 | 3 |\n\n| X | Y |\n| --- | --- |\n| CA1 | 1 |\n\n| CA2 | 1 |\n');
  assert.deepEqual(t.rows, []);
  assert.deepEqual(t.unreadable.map((n) => t.why?.[n]), ['NO_HEADER', 'NO_HEADER', 'NO_HEADER', 'NO_HEADER'], 'a priority column, unnamed columns and a table with no header row');
});
test('a bare number under Phase, Sprint, Estimate or Points is never read, even next to a task column', () => {
  const t = rowsOf('| Criterion | Phase | Points | Tasks |\n| --- | --- | --- | --- |\n| CA4 | 2 | 3 | 1 |\n');
  assert.deepEqual(t.rows, [{ task: '1', refs: ['CA4'] }]);
  assert.deepEqual(rowsOf('| Criterion | Sprint | Estimate |\n| --- | --- | --- |\n| CA4 | 2 | 3 |\n').rows, []);
});
test('a table inside a task body is never plan-level coverage, even under a mapping sub-heading (a heading that starts with Coverage ends the body)', () => {
  const body = '# Gizmo Plan\n\n**Spec:** `docs/specs/sprocket-rules.md`\n\n### Task 1: One\n\nx\n\n### Task 2: Coverage report screen\n\n| Criterion | Task |\n| --- | --- |\n| CA3 | 1 |\n\n#### Mapping of criteria\n\n| Criterion | Task |\n| --- | --- |\n| CA4 | 1 |\n\n### Task 3: Three\n\nx\n\n## Spec coverage\n\n| Criterion | Task |\n| --- | --- |\n| CA5 | 3 |\n';
  const t = parsePlan(body, 'docs/superpowers/plans/gizmo.md').tableCoverage;
  assert.deepEqual(t.rows, [{ task: '3', refs: ['CA5'] }], 'only the table after the tasks');
  assert.deepEqual(t.unreadable, []);
});
test('header names: a trailing note, Task(s), Spec item, CA, Story, Needs and an arrow column are read', () => {
  const t = rowsOf('| CA (2026-10-30) | Task(s) | Spec item | → task | Story | Plan tasks |\n| --- | --- | --- | --- | --- | --- |\n| CA1 | 1 | CA2 | T2 | CA3 | 3 |\n');
  assert.deepEqual(t.rows.map((r) => `${r.task}:${r.refs.join('+')}`), ['1:CA1', '2:CA2', '3:CA3']);
});

// ---- whole-repository evidence ----
const crit = (id: string, ref: string, stem: string) => ({ id, ref, stem });
const reader = (m: Record<string, string>) => (p: string): string | null => (p in m ? (m[p] as string) : null);
const sized = (m: Record<string, string>) => Object.entries(m).map(([path, t]) => ({ path, bytes: t.length }));
test('files are classed by path into code, test and doc; specs, plans and config are not scanned', () => {
  assert.equal(evidenceClassOf('src/a.ts'), 'code');
  assert.equal(evidenceClassOf('src/a.test.ts'), 'test');
  assert.equal(evidenceClassOf('tests/x.py'), 'test');
  assert.equal(evidenceClassOf('docs/guide.md'), 'doc');
  assert.equal(evidenceClassOf('docs/specs/alpha-rules.md'), null);
  assert.equal(evidenceClassOf('docs/superpowers/plans/p.md'), null);
  assert.equal(evidenceClassOf('package.json'), null);
  assert.equal(evidenceClassOf('node_modules/x/index.js'), null);
});
test('a qualified id cites in code, test and doc; a unique bare ref cites; a shared bare ref needs its stem; a shared prefixed ref does not cite', () => {
  const m = {
    'src/a.ts': '// alpha-rules:CA1 holds\nexport const x = 1;',
    'src/a.test.ts': 'it("CA2 only here", () => {})',
    'docs/guide.md': 'Cites PIX-CA9 and CA5 for alpha-rules.',
    'src/shared.ts': '// CA5 without a spec word',
    'docs/specs/alpha-rules.md': 'CA1 CA2 CA5',
    'src/two.ts': '// PIX-CA7',
  };
  const r = findRepoEvidence({ criteria: [crit('a1', 'CA1', 'alpha-rules'), crit('a2', 'CA2', 'alpha-rules'), crit('a5', 'CA5', 'alpha-rules'), crit('b5', 'CA5', 'beta-engine'), crit('p9', 'PIX-CA9', 'beta-engine'), crit('p7a', 'PIX-CA7', 'alpha-rules'), crit('p7b', 'PIX-CA7', 'beta-engine')], files: sized(m), read: reader(m) });
  assert.deepEqual(r.byCriterion.get('a1')?.code, ['src/a.ts']);
  assert.deepEqual(r.byCriterion.get('a2')?.test, ['src/a.test.ts']);
  assert.deepEqual(r.byCriterion.get('p9')?.doc, ['docs/guide.md']);
  assert.deepEqual(r.byCriterion.get('a5')?.doc, ['docs/guide.md'], 'the shared bare ref is paired with the stem the file names');
  assert.equal(r.byCriterion.get('b5'), undefined);
  assert.equal(r.byCriterion.get('p7a'), undefined, 'a prefixed ref that two criteria hold is not attributed');
  assert.deepEqual(r.byCriterion.get('a5')?.code, [], 'src/shared.ts names no spec');
  assert.equal(r.skipped, 1, 'the spec file is skipped, not read');
});
test('the scan is bounded in files and bytes, in path order, and says what it left out', () => {
  const m = { 'a.ts': 'CA1', 'b.ts': 'CA1', 'c.ts': 'CA1' };
  const one = findRepoEvidence({ criteria: [crit('a1', 'CA1', 's')], files: sized(m), read: reader(m), maxFiles: 2 });
  assert.deepEqual([one.scanned, one.cut.files], [2, 1]);
  assert.deepEqual(one.byCriterion.get('a1')?.code, ['a.ts', 'b.ts']);
  const bytes = findRepoEvidence({ criteria: [crit('a1', 'CA1', 's')], files: sized(m), read: reader(m), maxBytes: 4 });
  assert.deepEqual([bytes.scanned, bytes.cut.files, bytes.cut.bytes], [1, 2, 6]);
});
test('only three paths per class are kept, the count is whole', () => {
  const m: Record<string, string> = {}; for (let i = 0; i < 5; i++) m[`src/f${i}.ts`] = 'CA1';
  const r = findRepoEvidence({ criteria: [crit('a1', 'CA1', 's')], files: sized(m), read: reader(m) });
  assert.deepEqual([r.byCriterion.get('a1')?.code.length, r.byCriterion.get('a1')?.n.code], [3, 5]);
});

// ---- whole-repository evidence: qualifiers, whole words, ambiguity ----
test('a qualifier that names a known stem which does not hold the ref credits nobody, never the bare rule', () => {
  const m = { 'src/a.ts': '// beta-engine:CA1 only' };
  const r = findRepoEvidence({ criteria: [crit('a1', 'CA1', 'alpha-rules'), crit('b9', 'CA9', 'beta-engine')], files: sized(m), read: reader(m) });
  assert.equal(r.byCriterion.get('a1'), undefined, 'only alpha-rules holds CA1, but the file qualified it with another spec');
  const ok = findRepoEvidence({ criteria: [crit('a1', 'CA1', 'alpha-rules'), crit('b1', 'CA1', 'beta-engine')], files: sized(m), read: reader(m) });
  assert.deepEqual([ok.byCriterion.get('b1')?.code, ok.byCriterion.get('a1')], [['src/a.ts'], undefined]);
  const unknown = findRepoEvidence({ criteria: [crit('a1', 'CA1', 'alpha-rules')], files: sized({ 'src/b.ts': '// nothing:CA1' }), read: reader({ 'src/b.ts': '// nothing:CA1' }) });
  assert.deepEqual(unknown.byCriterion.get('a1')?.code, ['src/b.ts'], 'an unknown qualifier is not a stem: the unique bare ref counts');
});
test('a ref is a whole word: not inside CA12, xCA1 or CA1_x', () => {
  const m = { 'src/a.ts': 'CA12 xCA1 CA1_x PCA1', 'src/b.ts': '(CA1)' };
  const r = findRepoEvidence({ criteria: [crit('a1', 'CA1', 's')], files: sized(m), read: reader(m) });
  assert.deepEqual(r.byCriterion.get('a1')?.code, ['src/b.ts']);
});
test('a stem pairs with a shared bare ref as a whole word: `rules` is not in `rulesets`, nor a part of `sprocket-rules`', () => {
  const cs = [crit('a5', 'CA5', 'rules'), crit('b5', 'CA5', 'beta-engine')];
  const none = { 'src/a.ts': '// CA5 in rulesets and sprocket-rules' };
  assert.equal(findRepoEvidence({ criteria: cs, files: sized(none), read: reader(none) }).byCriterion.size, 0);
  const some = { 'src/a.ts': '// CA5 of the rules module' };
  assert.deepEqual(findRepoEvidence({ criteria: cs, files: sized(some), read: reader(some) }).byCriterion.get('a5')?.code, ['src/a.ts']);
});
test('a bare ref shared by a covered and an uncovered criterion is credited to neither without a stem', () => {
  const m = { 'src/a.ts': '// CA5' };
  const r = findRepoEvidence({ criteria: [crit('covered', 'CA5', 'alpha-rules'), crit('uncovered', 'CA5', 'beta-engine')], files: sized(m), read: reader(m) });
  assert.equal(r.byCriterion.size, 0);
});

// ---- reading confined to the repository ----
test('a file under a directory that is a symlink out of the tree is not read', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { readRepoText, repoFileExists } = await import('../lib/ingest/evidence.ts');
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-confine-')));
  try {
    const root = path.join(base, 'repo'), out = path.join(base, 'outside');
    fs.mkdirSync(root); fs.mkdirSync(out); fs.mkdirSync(path.join(root, 'real'));
    fs.writeFileSync(path.join(out, 'secret.txt'), 'CA1'); fs.writeFileSync(path.join(root, 'real', 'ok.txt'), 'CA1');
    fs.symlinkSync(out, path.join(root, 'link'));
    assert.equal(readRepoText(root, 'real/ok.txt'), 'CA1');
    assert.equal(readRepoText(root, 'link/secret.txt'), null);
    assert.equal(repoFileExists(root, 'link/secret.txt'), false);
    assert.equal(repoFileExists(root, 'real/ok.txt'), true);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
test('repoFiles reads a name that is not UTF-8 by its bytes, and nothing through a symlinked directory', async (t) => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), cp = await import('node:child_process');
  const { repoFiles } = await import('../src/commands/evidence-io.ts');
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-raw-')));
  try {
    const root = path.join(base, 'repo'), out = path.join(base, 'outside');
    fs.mkdirSync(root); fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'secret.ts'), '// CA1');
    fs.symlinkSync(out, path.join(root, 'link'));
    fs.writeFileSync(path.join(root, 'plain.ts'), '// CA1');
    let odd = true;
    try { fs.writeFileSync(Buffer.concat([Buffer.from(root + '/odd-'), Buffer.from([0xff]), Buffer.from('.ts')]), '// CA1'); } catch { odd = false; }
    cp.execFileSync('git', ['-C', root, 'init', '-q']);
    const f = repoFiles({ root, dir: path.join(root, '.plangraph') } as never);
    assert.ok(f);
    assert.equal(f.read('plain.ts'), '// CA1');
    assert.equal(f.read('link/secret.ts'), null, 'not listed, never read');
    if (odd) { const name = f.files.map((x) => x.path).find((p) => p.startsWith('odd-')); assert.ok(name, 'listed with an escaped name'); assert.equal(f.read(name as string), '// CA1'); }
    else t.diagnostic('this file system refuses non-UTF-8 names');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
