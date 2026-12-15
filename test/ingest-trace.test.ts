// `ingest trace`: plan task coverage resolved against requirement criteria (resolveTrace, pure) and the command that writes the satisfies links.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveTrace } from '../lib/ingest/trace.ts';
import { commands } from '../src/commands/ingest.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { openStore } from '../lib/planstore.ts';
import { loadExtras, docsExtras } from '../lib/extras.ts';
import { loadModel } from '../lib/model.ts';
import { buildDocs } from '../lib/docs/registry.ts';
import { memfs } from './helpers/docsfs.ts';

// ---- resolveTrace ----
const req = (id: string, ref: string, spec: string) => ({ id, ref, source: `${spec}#acceptance-criteria` });
const task = (key: string, coverage: string[], specPaths: string[], enabling = false) => ({ key, plan: 'docs/superpowers/plans/p.md', coverage, enabling, specPaths });
const A = 'docs/specs/a.md', B = 'docs/specs/b.md';

test('a bare ref resolves inside the specs the plan names', () => {
  const r = resolveTrace({ tasks: [task('sp:p/1', ['CA1'], [A])], requirements: [req('ra1', 'CA1', A), req('ra2', 'CA2', A)] });
  assert.deepEqual(r.links, [{ from: 'sp:p/1', to: 'ra1' }]);
  assert.deepEqual([r.unresolved, r.ambiguous], [[], []]);
  assert.deepEqual([r.coveredRequirements, r.totalRequirements], [1, 2]);
});
test('the same bare ref in another spec is not linked', () => {
  const r = resolveTrace({ tasks: [task('sp:p/1', ['CA1'], [A])], requirements: [req('ra1', 'CA1', A), req('rb1', 'CA1', B)] });
  assert.deepEqual(r.links, [{ from: 'sp:p/1', to: 'ra1' }]);
  const none = resolveTrace({ tasks: [task('sp:p/1', ['CA1'], [A])], requirements: [req('rb1', 'CA1', B)] });
  assert.deepEqual(none.links, []);
  assert.deepEqual(none.unresolved, [{ key: 'sp:p/1', ref: 'CA1', also: ['b'] }], 'the spec that holds it is named as a hint, never linked');
});
test('a prefixed ref resolves to the unique criterion with that ref', () => {
  const r = resolveTrace({ tasks: [task('sp:p/1', ['PIX-CA1'], [A])], requirements: [req('ra1', 'CA1', A), req('rb9', 'PIX-CA1', B)] });
  assert.deepEqual(r.links, [{ from: 'sp:p/1', to: 'rb9' }]);
});
test('two criteria with one ref are ambiguous and write no link', () => {
  const r = resolveTrace({ tasks: [task('sp:p/1', ['PIX-CA1'], [])], requirements: [req('rb9', 'PIX-CA1', B), req('rc9', 'PIX-CA1', 'docs/specs/c.md')] });
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.ambiguous, [{ key: 'sp:p/1', ref: 'PIX-CA1', candidates: ['rb9', 'rc9'] }]);
  assert.deepEqual(r.unresolved, []);
});
test('an unknown ref is unresolved', () => {
  const r = resolveTrace({ tasks: [task('sp:p/1', ['CA7', 'PIX-CA7'], [A])], requirements: [req('ra1', 'CA1', A)] });
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.unresolved, [{ key: 'sp:p/1', ref: 'CA7' }, { key: 'sp:p/1', ref: 'PIX-CA7' }]);
});
test('an enabling task is counted, not unresolved', () => {
  const r = resolveTrace({ tasks: [task('sp:p/2', [], [A], true), task('sp:p/3', [], [A])], requirements: [req('ra1', 'CA1', A)] });
  assert.equal(r.enablingTasks, 1);
  assert.deepEqual([r.links, r.unresolved, r.ambiguous], [[], [], []]);
  assert.deepEqual([r.coveredRequirements, r.totalRequirements], [0, 1]);
});
test('a task with a ref in two named specs is ambiguous', () => {
  const r = resolveTrace({ tasks: [task('sp:p/1', ['CA1'], [A, B])], requirements: [req('ra1', 'CA1', A), req('rb1', 'CA1', B)] });
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.ambiguous, [{ key: 'sp:p/1', ref: 'CA1', candidates: ['ra1', 'rb1'] }]);
});

// ---- spec-qualified refs ----
const G = 'docs/specs/gadget-rules.md';
test('a qualified ref resolves only in the spec whose file stem is the qualifier', () => {
  const reqs = [req('ra66', 'CA66', A), req('rg66', 'CA66', G), req('rg1', 'PIX-CA1', G), req('rb1', 'PIX-CA1', B)];
  const r = resolveTrace({ tasks: [task('sp:p/1', ['gadget-rules:CA66', 'Gadget-Rules:PIX-CA1'], [A])], requirements: reqs });
  assert.deepEqual(r.links, [{ from: 'sp:p/1', to: 'rg66' }, { from: 'sp:p/1', to: 'rg1' }], 'the plan names a.md, which also has CA66: not linked');
  assert.deepEqual([r.unresolved, r.ambiguous], [[], []]);
});
test('a qualified ref that its spec does not have is unresolved, never looked up in the plan\'s own spec', () => {
  const r = resolveTrace({ tasks: [task('sp:p/1', ['gadget-rules:CA7', 'no-such-spec:CA1'], [A])], requirements: [req('ra7', 'CA7', A), req('ra1', 'CA1', A), req('rg1', 'CA1', G)] });
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.unresolved, [{ key: 'sp:p/1', ref: 'gadget-rules:CA7' }, { key: 'sp:p/1', ref: 'no-such-spec:CA1' }]);
});
test('a qualified ref that two specs with the same file stem have is ambiguous', () => {
  const r = resolveTrace({ tasks: [task('sp:p/1', ['gadget-rules:CA1'], [])], requirements: [req('rg1', 'CA1', G), req('ro1', 'CA1', 'docs/old/gadget-rules.md')] });
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.ambiguous, [{ key: 'sp:p/1', ref: 'gadget-rules:CA1', candidates: ['rg1', 'ro1'] }]);
});

// ---- the command ----
const bases: string[] = [];
after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });
const SPEC_A = '# Widget Sync\n\n## Acceptance criteria\n\n- CA1: A widget is copied to the second store.\n- CA2: A deleted widget is removed there too.\n- CA3: A conflict is reported.\n';
const SPEC_B = '# Widget Audit\n\n## Acceptance criteria\n\n- CA1: Every copy is logged.\n- PIX-CA9: The log is kept for a year.\n';
const PLAN = (t1: string) => `# Widget Sync Implementation Plan\n\n**Goal:** Sync widgets.\n\n**Spec:** docs/specs/a.md\n\n---\n\n### Task 1: Copy\n\n**Spec coverage:** ${t1}\n\n- [ ] **Step 1: Copy**\n\n### Task 2: Plumbing\n\n**Spec coverage:** none directly (enabling: H2)\n\n- [ ] **Step 1: Wire**\n\n### Task 3: Later\n\n**Spec coverage:** CA7\n\n- [ ] **Step 1: Later**\n\n### Task 4: Audit\n\n**Spec coverage:** PIX-CA9\n\n- [ ] **Step 1: Audit**\n`;
const PLAN_REL = 'docs/superpowers/plans/widget-sync.md';
type LinkRow = { from: string; from_type: string; rel: string; to: string; to_type: string; attrs?: Record<string, unknown> };
const run = (ctx: never, positionals: string[], values: object = {}) => (commands.ingest as { run: (c: never, a: never) => unknown }).run(ctx, { values, positionals } as never);

async function fixture(opts: { extraPlan?: string; config?: object } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-trace-'))); bases.push(root);
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir);
  adoptPlanDir(dir);
  const out: string[] = [], err: string[] = [];
  const ctx = { root, cwd: root, dir, flags: {}, env: {}, config: () => opts.config ?? {}, now: () => new Date('2026-11-29T00:00:00Z'),
    io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(s), outBlock: (l: string[]) => out.push(...l) } } as never;
  const put = (rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  put('docs/specs/a.md', SPEC_A); put('docs/specs/b.md', SPEC_B); put(PLAN_REL, PLAN('CA1, CA2'));
  assert.equal(await run(ctx, ['requirements', 'docs/specs/a.md']), 0);
  assert.equal(await run(ctx, ['requirements', 'docs/specs/b.md']), 0);
  const store = openStore({ dir, root }), keys = ['1', '2', '3', '4'].map((id) => `sp:widget-sync/${id}`);
  store.addRows('ticket', [{ key: 'sp:widget-sync', summary: 'Widget Sync', epic: '', sp: 0 }, ...keys.map((key, i) => ({ key, summary: ['Copy', 'Plumbing', 'Later', 'Audit'][i], epic: 'sp:widget-sync', sp: 1 }))]);
  store.addRows('ref', keys.map((key) => ({ key, plans: [{ plan: PLAN_REL, task: key.split('/')[1] }], files: {} })));
  if (opts.extraPlan) {
    store.addRows('ticket', [{ key: 'sp:gone/1', summary: 'gone', epic: '', sp: 1 }]);
    store.addRows('ref', [{ key: 'sp:gone/1', plans: [{ plan: opts.extraPlan, task: '1' }], files: {} }]);
  }
  out.length = 0;
  const links = (): LinkRow[] => (openStore({ dir, root }).readKind('link', { defaults: false }) as LinkRow[]);
  const snapshot = (): string => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => { const f = path.join(e.parentPath, e.name); return `${f}\0${fs.statSync(f).mtimeMs}\0${fs.readFileSync(f, 'utf8')}`; }).sort().join('\n');
  return { ctx, dir, root, out, err, put, links, snapshot };
}
const SUMMARY = 'traced 3 link(s), 1 unresolved, 0 ambiguous; covered 3 of 5 requirement(s)';

test('--prune is a usage error for trace and writes nothing', async () => {
  const f = await fixture(), before = f.snapshot();
  await assert.rejects(async () => run(f.ctx, ['trace'], { prune: true }), (e: { code?: string; exitCode?: number }) => e.code === 'USAGE' && e.exitCode === 2);
  assert.equal(f.snapshot(), before);
});

test('--dry-run writes nothing and prints the same summary', async () => {
  const f = await fixture(), before = f.snapshot();
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  assert.equal(f.snapshot(), before);
  assert.equal(f.out[0], SUMMARY);
  assert.ok(f.out.some((l) => l === 'UNRESOLVED sp:widget-sync/3 CA7'), f.out.join('\n'));
  assert.ok(f.out.some((l) => /^<untrusted /.test(l)), 'problem lines are fenced');
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], SUMMARY);
});

test('a real run writes satisfies links with why coverage and a second run writes none', async () => {
  const f = await fixture();
  assert.equal(await run(f.ctx, ['trace']), 0);
  const reqs = openStore({ dir: f.dir, root: f.root }).readKind('requirement', { defaults: false });
  const idOf = (ref: string, spec: string) => String(reqs.find((r) => r.ref === ref && String(r.source).startsWith(`${spec}#`))?.id);
  const got = f.links().filter((l) => l.rel === 'satisfies').map((l) => [l.from, l.from_type, l.to, l.to_type, l.attrs?.why]).sort();
  assert.deepEqual(got, [
    ['sp:widget-sync/1', 'ticket', idOf('CA1', 'docs/specs/a.md'), 'requirement', 'coverage'],
    ['sp:widget-sync/1', 'ticket', idOf('CA2', 'docs/specs/a.md'), 'requirement', 'coverage'],
    ['sp:widget-sync/4', 'ticket', idOf('PIX-CA9', 'docs/specs/b.md'), 'requirement', 'coverage'],
  ].sort());
  const before = f.snapshot();
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.snapshot(), before, 'unchanged input writes nothing');
  assert.equal(f.out[0], SUMMARY);
  // a changed plan drops the stale link in the same run
  f.put(PLAN_REL, PLAN('CA1'));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 2 link(s), 1 unresolved, 0 ambiguous; covered 2 of 5 requirement(s)');
  assert.deepEqual(f.links().filter((l) => l.rel === 'satisfies' && l.from === 'sp:widget-sync/1').map((l) => l.to), [idOf('CA1', 'docs/specs/a.md')]);
});

// The real `docs build` goes through the stub lib/docs/extras.ts (TODO(task 12)) and lists no requirements yet: this checks the rtm generator over lib/extras.ts data.
test('the rtm generator over lib/extras data shows covered and orphan counts that match the summary', async () => {
  const f = await fixture();
  assert.equal(await run(f.ctx, ['trace']), 0);
  const m = /covered (\d+) of (\d+) requirement/.exec(f.out[0] ?? '');
  assert.ok(m, f.out[0]);
  const ctx = { dir: f.dir, root: f.root }, model = loadModel(f.dir);
  const mem = memfs();
  buildDocs(model, {}, mem, docsExtras(loadExtras(ctx, { model })));
  const md = mem.files.get('docs/plangraph/rtm.md') ?? '';
  assert.ok(md, 'rtm.md written');
  const rows = md.split('\n').filter((l) => /^\| R-/.test(l));
  const state = (r: string) => r.split('|').map((c) => c.trim())[4];
  assert.equal(rows.length, Number(m[2]));
  assert.equal(rows.filter((r) => state(r) === 'orphan').length, Number(m[2]) - Number(m[1]));
  assert.equal(rows.filter((r) => state(r) !== 'orphan').length, Number(m[1]));
});

test('a missing plan file prints PLAN_MISSING and continues', async () => {
  const f = await fixture({ extraPlan: 'docs/superpowers/plans/gone.md' });
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.ok(f.out.includes('PLAN_MISSING docs/superpowers/plans/gone.md'), f.out.join('\n'));
  assert.ok(f.out.includes(SUMMARY), f.out.join('\n'));
  assert.equal(f.links().filter((l) => l.rel === 'satisfies').length, 3);
});

test('a configured requirements.id_pattern is used for coverage lines: the links are written', async () => {
  const f = await fixture({ config: { requirements: { id_pattern: 'R-\\d+' } } });
  f.put('docs/specs/c.md', '# Gadget Rules\n\n## Acceptance criteria\n\n- R-1: A gadget is weighed.\n- R-2: A heavy gadget is flagged.\n');
  assert.equal(await run(f.ctx, ['requirements', 'docs/specs/c.md']), 0);
  f.put('docs/superpowers/plans/gadget.md', '# Gadget Implementation Plan\n\n**Goal:** Weigh.\n\n**Spec:** docs/specs/c.md\n\n---\n\n### Task 1: Weigh\n\n**Spec coverage:** R-1, R-2\n\n- [ ] **Step 1: Weigh**\n');
  const store = openStore({ dir: f.dir, root: f.root });
  store.addRows('ticket', [{ key: 'sp:gadget/1', summary: 'Weigh', epic: '', sp: 1 }]);
  store.addRows('ref', [{ key: 'sp:gadget/1', plans: [{ plan: 'docs/superpowers/plans/gadget.md', task: '1' }], files: {} }]);
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace']), 0);
  const reqs = openStore({ dir: f.dir, root: f.root }).readKind('requirement', { defaults: false });
  const ids = ['R-1', 'R-2'].map((r) => String(reqs.find((x) => x.ref === r)?.id));
  assert.deepEqual(f.links().filter((l) => l.rel === 'satisfies' && l.from === 'sp:gadget/1').map((l) => l.to).sort(), ids.sort());
});

test('a coverage line that names no criteria prints NO_REFS; the summary wording is unchanged', async () => {
  const f = await fixture();
  f.put(PLAN_REL, PLAN('H1, H2'));
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 1 link(s), 1 unresolved, 0 ambiguous; covered 1 of 5 requirement(s)');
  assert.ok(f.out.includes('NO_REFS sp:widget-sync/1'), f.out.join('\n'));
  assert.ok(!f.out.some((l) => /^NO_REFS sp:widget-sync\/[234]$/.test(l)), 'enabling and resolving tasks are not NO_REFS');
});

test('a ticket with two plans, one of them missing, keeps its earlier coverage links', async () => {
  const f = await fixture();
  assert.equal(await run(f.ctx, ['trace']), 0);
  const mine = () => f.links().filter((l) => l.rel === 'satisfies' && l.from === 'sp:widget-sync/1').map((l) => String(l.to)).sort();
  const before = mine();
  assert.equal(before.length, 2);
  const store = openStore({ dir: f.dir, root: f.root });
  store.writeKind('ref', (store.readKind('ref', { defaults: false }) as Array<{ key: string; plans: unknown[] }>).map((r) => (r.key === 'sp:widget-sync/1' ? { ...r, plans: [...r.plans, { plan: 'docs/superpowers/plans/gone.md', task: '1' }] } : r)) as never);
  f.put(PLAN_REL, PLAN('CA1'));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.ok(f.out.includes('PLAN_MISSING docs/superpowers/plans/gone.md'), f.out.join('\n'));
  assert.deepEqual(mine(), before);
});

test('a ref only inside a parenthetical note is not linked and prints NOTE_REF; a qualified unresolved ref is shown whole', async () => {
  const f = await fixture();
  f.put(PLAN_REL, PLAN('CA1 (CA2 removed; widget-audit:CA9 not built here), CA3, (CA3 unchanged), widget-audit:CA1, widget-audit:CA5'));
  f.put('docs/specs/widget-audit.md', '# Widget Ledger\n\n## Acceptance criteria\n\n- CA1: Every copy is counted.\n- CA9: The count is kept.\n');
  assert.equal(await run(f.ctx, ['requirements', 'docs/specs/widget-audit.md']), 0);
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 4 link(s), 2 unresolved, 0 ambiguous; covered 4 of 7 requirement(s)');
  assert.ok(f.out.includes('UNRESOLVED sp:widget-sync/1 widget-audit:CA5'), f.out.join('\n'));
  assert.ok(f.out.includes('NOTE_REF sp:widget-sync/1 CA2'), f.out.join('\n'));
  assert.ok(f.out.includes('NOTE_REF sp:widget-sync/1 widget-audit:CA9'), f.out.join('\n'));
  assert.ok(!f.out.some((l) => /^NOTE_REF .* CA3$/.test(l)), 'a ref also outside the note is linked, not a note');
  const reqs = openStore({ dir: f.dir, root: f.root }).readKind('requirement', { defaults: false });
  const idOf = (ref: string, spec: string) => String(reqs.find((r) => r.ref === ref && String(r.source).startsWith(`${spec}#`))?.id);
  assert.deepEqual(f.links().filter((l) => l.from === 'sp:widget-sync/1').map((l) => l.to).sort(), [idOf('CA1', 'docs/specs/a.md'), idOf('CA3', 'docs/specs/a.md'), idOf('CA1', 'docs/specs/widget-audit.md')].sort());
  const fenced = f.out.indexOf('NOTE_REF sp:widget-sync/1 CA2');
  assert.ok(f.out.slice(0, fenced).some((l) => /^<untrusted /.test(l)), 'NOTE_REF lines are inside the fence');
});

test('requirements.coverage_labels adds task-line labels; a bad label prints BAD_LABEL once', async () => {
  const plan = '# Widget Sync Implementation Plan\n\n**Goal:** Sync widgets.\n\n**Spec:** docs/specs/a.md\n\n---\n\n### Task 1: Copy\n\n**Covers:** CA1\n\n### Task 2: Plumbing\n\n**Spec:** CA2\n\n### Task 3: Later\n\n**Serves (part one):** CA3\n\n### Task 4: Audit\n\n**Spec coverage:** PIX-CA9\n';
  const plain = await fixture({ config: { requirements: { coverage_labels: [] } } });
  plain.put(PLAN_REL, plan);
  assert.equal(await run(plain.ctx, ['trace']), 0);
  assert.equal(plain.out[0], 'traced 1 link(s), 0 unresolved, 0 ambiguous; covered 1 of 5 requirement(s)', 'an empty list keeps only Spec coverage');
  assert.ok(!plain.out.some((l) => /^BAD_LABEL/.test(l)));
  const f = await fixture({ config: { requirements: { coverage_labels: ['Covers', 'Serves', 'Spec', 'Cov*', 'covers'] } } });
  f.put(PLAN_REL, plan);
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 4 link(s), 0 unresolved, 0 ambiguous; covered 4 of 5 requirement(s)');
  assert.deepEqual(f.out.filter((l) => /^BAD_LABEL/.test(l)), ['BAD_LABEL #4'], 'the entry position, not its text');
});

test('with no coverage_labels in config the Covers, Serves and Spec lines link their criteria', async () => {
  const plan = '# Widget Sync Implementation Plan\n\n**Goal:** Sync widgets.\n\n**Spec:** docs/specs/a.md\n\n---\n\n### Task 1: Copy\n\n**Covers:** CA1\n\n### Task 2: Plumbing\n\n**Spec:** CA2\n\n### Task 3: Later\n\n**Serves (part one):** CA3\n';
  const f = await fixture();
  f.put(PLAN_REL, plan);
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 3 link(s), 0 unresolved, 0 ambiguous; covered 3 of 5 requirement(s)');
});
test('an explicit coverage_labels list replaces the defaults', async () => {
  const plan = '# Widget Sync Implementation Plan\n\n**Spec:** docs/specs/a.md\n\n---\n\n### Task 1: Copy\n\n**Covers:** CA1\n\n### Task 2: Later\n\n**Serves:** CA3\n';
  const f = await fixture({ config: { requirements: { coverage_labels: ['Serves'] } } });
  f.put(PLAN_REL, plan);
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 1 link(s), 0 unresolved, 0 ambiguous; covered 1 of 5 requirement(s)', 'Covers is not read when the list names only Serves');
});

// ---- wave 3 ----
test('a qualifier given as a spec path or file name with .md is reduced to the file stem; a URL qualifier stays unresolved', () => {
  const reqs = [req('ra3', 'CA3', A), req('rg3', 'CA3', G), req('rg4', 'CA4', G), req('rg5', 'CA5', G)];
  const r = resolveTrace({ tasks: [task('sp:p/1', ['gadget-rules.md:CA3', 'docs/specs/gadget-rules:CA4', 'docs/specs/Gadget-Rules.MD:CA5', 'http://gadget-rules:CA3', '//gadget-rules:CA4'], [A])], requirements: reqs });
  assert.deepEqual(r.links, [{ from: 'sp:p/1', to: 'rg3' }, { from: 'sp:p/1', to: 'rg4' }, { from: 'sp:p/1', to: 'rg5' }]);
  assert.deepEqual(r.unresolved, [{ key: 'sp:p/1', ref: 'http://gadget-rules:CA3' }, { key: 'sp:p/1', ref: '//gadget-rules:CA4' }], 'never the plan\'s own spec, never a stem guessed from a URL');
});
test('ingest trace resolves path and .md qualifiers from a plan; a URL one is printed whole as unresolved', async () => {
  const f = await fixture();
  f.put('docs/specs/widget-audit.md', '# Widget Ledger\n\n## Acceptance criteria\n\n- CA1: Every copy is counted.\n- CA9: The count is kept.\n');
  assert.equal(await run(f.ctx, ['requirements', 'docs/specs/widget-audit.md']), 0);
  f.put(PLAN_REL, PLAN('widget-audit.md:CA1, docs/specs/widget-audit:CA9, http://widget-audit:CA3'));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 3 link(s), 2 unresolved, 0 ambiguous; covered 3 of 7 requirement(s)');
  assert.ok(f.out.includes('UNRESOLVED sp:widget-sync/1 http://widget-audit:CA3'), f.out.join('\n'));
  const reqs = openStore({ dir: f.dir, root: f.root }).readKind('requirement', { defaults: false });
  const idOf = (ref: string) => String(reqs.find((r) => r.ref === ref && String(r.source).startsWith('docs/specs/widget-audit.md#'))?.id);
  assert.deepEqual(f.links().filter((l) => l.from === 'sp:widget-sync/1').map((l) => l.to).sort(), [idOf('CA1'), idOf('CA9')].sort());
});
test('a bad requirements.id_pattern prints BAD_PATTERN once and falls back to the default', async () => {
  for (const id_pattern of ['CA(', 'x'.repeat(201)]) {
    const f = await fixture({ config: { requirements: { id_pattern } } });
    f.put('docs/superpowers/plans/other.md', PLAN('CA1'));
    const store = openStore({ dir: f.dir, root: f.root });
    store.addRows('ticket', [{ key: 'sp:other/1', summary: 'Copy', epic: '', sp: 1 }]);
    store.addRows('ref', [{ key: 'sp:other/1', plans: [{ plan: 'docs/superpowers/plans/other.md', task: '1' }], files: {} }]);
    f.out.length = 0;
    assert.equal(await run(f.ctx, ['trace']), 0);
    assert.equal(f.out[0], 'traced 4 link(s), 1 unresolved, 0 ambiguous; covered 3 of 5 requirement(s)', 'the default pattern is used');
    assert.deepEqual(f.out.filter((l) => /BAD_PATTERN/.test(l)), ['BAD_PATTERN requirements.id_pattern'], 'once, never the config text');
  }
  const ok = await fixture({ config: { requirements: { id_pattern: 'CA\\d+' } } });
  assert.equal(await run(ok.ctx, ['trace']), 0);
  assert.ok(!ok.out.some((l) => /BAD_PATTERN/.test(l)));
});

// ---- wave 4: labels from a plan that names several specs (rule R-b1) ----
const W = 'docs/specs/widget-ledger.md', R = 'docs/specs/gadget-rules.md';
const ltask = (coverage: string[], labels: Record<string, string[]>, specPaths = [W, R]) => ({ ...task('sp:p/1', coverage, specPaths), labels });
test('a label picks the one criterion of its spec among the ambiguous candidates', () => {
  const reqs = [req('rw1', 'CA1', W), req('rr1', 'CA1', R), req('rw2', 'CA2', W), req('rr2', 'CA2', R)];
  const r = resolveTrace({ tasks: [ltask(['CA1', 'CA2'], { CA1: ['widget-ledger'], CA2: ['gadget-rules', 'widget-ledger'] })], requirements: reqs });
  assert.deepEqual(r.links, [{ from: 'sp:p/1', to: 'rw1' }, { from: 'sp:p/1', to: 'rr2' }, { from: 'sp:p/1', to: 'rw2' }]);
  assert.deepEqual(r.ambiguous, []);
});
test('a label never changes a ref that resolves without it, and a label with no unique hit stays ambiguous', () => {
  const once = resolveTrace({ tasks: [ltask(['CA1'], { CA1: ['gadget-rules'] })], requirements: [req('rw1', 'CA1', W)] });
  assert.deepEqual(once.links, [{ from: 'sp:p/1', to: 'rw1' }]);
  const miss = resolveTrace({ tasks: [ltask(['CA1'], { CA1: ['other-spec'] })], requirements: [req('rw1', 'CA1', W), req('rr1', 'CA1', R)] });
  assert.deepEqual([miss.links, miss.ambiguous.length], [[], 1]);
  const twoPaths = resolveTrace({ tasks: [ltask(['CA1'], { CA1: ['widget-ledger'] }, [W, 'docs/other/widget-ledger.md', R])], requirements: [req('rw1', 'CA1', W), req('ro1', 'CA1', 'docs/other/widget-ledger.md'), req('rr1', 'CA1', R)] });
  assert.deepEqual([twoPaths.links, twoPaths.ambiguous.length], [[], 1], 'one stem, two candidates');
  const partial = resolveTrace({ tasks: [ltask(['CA1'], { CA1: ['widget-ledger', 'other-spec'] })], requirements: [req('rw1', 'CA1', W), req('rr1', 'CA1', R)] });
  assert.deepEqual([partial.links, partial.ambiguous.length], [[], 1], 'every labelled stem must leave exactly one hit');
});
test('ingest trace links refs labelled by a leading spec word in a plan that names several specs', async () => {
  const f = await fixture();
  f.put(W, '# Widget Ledger\n\n## Acceptance criteria\n\n- CA1: Every copy is counted.\n- CA2: The count is kept.\n');
  f.put(R, '# Gadget Rules\n\n## Acceptance criteria\n\n- CA1: A gadget has a rule.\n- CA2: A rule is checked.\n');
  for (const s of [W, R]) assert.equal(await run(f.ctx, ['requirements', s]), 0);
  f.put(PLAN_REL, `# Widget Sync Implementation Plan\n\n**Spec:** ${W}, ${R}\n\n### Task 1: Copy\n\n**Spec coverage:** ledger H1; CA1; rules CA2\n\n### Task 2: Plumbing\n\n**Spec coverage:** none directly (enabling: H2)\n\n### Task 3: Later\n\n**Spec coverage:** CA1, CA2 (ledger)\n\n### Task 4: Audit\n\n**Spec coverage:** gadget H4; CA1\n`);
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 5 link(s), 0 unresolved, 0 ambiguous; covered 4 of 9 requirement(s)');
  const reqs = openStore({ dir: f.dir, root: f.root }).readKind('requirement', { defaults: false });
  const idOf = (ref: string, spec: string) => String(reqs.find((r) => r.ref === ref && String(r.source).startsWith(`${spec}#`))?.id);
  assert.deepEqual(f.links().filter((l) => l.from === 'sp:widget-sync/1').map((l) => l.to).sort(), [idOf('CA1', W), idOf('CA2', R)].sort());
  assert.deepEqual(f.links().filter((l) => l.from === 'sp:widget-sync/4').map((l) => l.to), [idOf('CA1', R)], 'the label carries to the next segment');
  assert.deepEqual(f.links().filter((l) => l.from === 'sp:widget-sync/3').map((l) => l.to).sort(), [idOf('CA1', W), idOf('CA2', W)].sort(), '2.1.1: a parenthesised spec word labels the refs before it');
});

// ---- 2.1.1: every problem type stays visible (G1), parenthesised spec labels (G2), a spec stem before a ref (G4) ----
async function manyProblems(f: Awaited<ReturnType<typeof fixture>>) {
  // 15 NO_REFS, 15 UNRESOLVED, 2 AMBIGUOUS (CA1 is in a.md and b.md), 2 NOTE_REF: in 2.1.0 the first 20 lines hid both of the last types
  const rows: string[] = [];
  for (let i = 1; i <= 34; i++) {
    const cov = i <= 15 ? 'H1' : i <= 30 ? `CA${70 + i}` : i <= 32 ? 'CA1' : `CA2 (CA${i} later)`;
    rows.push(`### Task ${i}: t${i}\n\n**Spec coverage:** ${cov}\n`);
  }
  const rel = 'docs/superpowers/plans/many.md';
  f.put(rel, `# Many Implementation Plan\n\n**Spec:** docs/specs/a.md, docs/specs/b.md\n\n${rows.join('\n')}`);
  const store = openStore({ dir: f.dir, root: f.root }), keys = Array.from({ length: 34 }, (_, i) => `sp:many/${i + 1}`);
  store.addRows('ticket', keys.map((key) => ({ key, summary: 'x', epic: '', sp: 1 })));
  store.addRows('ref', keys.map((key) => ({ key, plans: [{ plan: rel, task: key.split('/')[1] }], files: {} })));
  f.out.length = 0;
}
const TYPES = ['AMBIGUOUS', 'UNRESOLVED', 'NOTE_REF', 'NO_REFS', 'ORPHAN'];
test('the default output shows every problem type that occurs, at most 10 lines each with a `... N more TYPE` line, inside the output bound', async () => {
  const { OUTPUT_LIMIT } = await import('../src/cli.ts');
  const f = await fixture();
  await manyProblems(f);
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  assert.equal(f.out[0], 'traced 5 link(s), 16 unresolved, 2 ambiguous; covered 3 of 5 requirement(s)', 'the summary wording is unchanged');
  for (const t of TYPES) assert.ok(f.out.some((l) => l.startsWith(`${t} `)), `${t} is shown:\n${f.out.join('\n')}`);
  const open = f.out.findIndex((l) => /^<untrusted /.test(l)), close = f.out.indexOf('</untrusted>');
  const body = f.out.slice(open + 1, close);
  assert.deepEqual([...new Set(body.map((l) => l.split(' ')[0]))], TYPES, 'grouped by type, in a stable order');
  for (const t of TYPES) assert.ok(body.filter((l) => l.startsWith(`${t} `)).length <= 10, t);
  assert.deepEqual(f.out.slice(close + 1), ['... 6 more UNRESOLVED (-v prints all)', '... 5 more NO_REFS (-v prints all)'], 'one line per cut type, after the fence');
  assert.ok(f.out.length <= OUTPUT_LIMIT, `${f.out.length} lines fit the ${OUTPUT_LIMIT}-line bound`);
  assert.ok(!f.out.some((l) => /^truncated/.test(l)));
});
test('-v and --json print every problem line of every type, still fenced', async () => {
  for (const flag of ['verbose', 'json']) {
    const f = await fixture();
    await manyProblems(f);
    assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true, [flag]: true }), 0);
    assert.equal(f.out[0], 'traced 5 link(s), 16 unresolved, 2 ambiguous; covered 3 of 5 requirement(s)');
    const open = f.out.findIndex((l) => /^<untrusted /.test(l)), close = f.out.indexOf('</untrusted>');
    const body = f.out.slice(open + 1, close);
    assert.deepEqual(TYPES.map((t) => body.filter((l) => l.startsWith(`${t} `)).length), [2, 16, 2, 15, 2], flag);
    assert.equal(close, f.out.length - 1, 'nothing is cut');
  }
});
test('a parenthesised spec word after the refs labels them (shape C): both shapes link, nothing is ambiguous', async () => {
  const f = await fixture();
  f.put(W, '# Widget Ledger\n\n## Acceptance criteria\n\n- CA1: Every copy is counted.\n- CA2: The count is kept.\n- CA3: A count is shown.\n');
  f.put(R, '# Gadget Rules\n\n## Acceptance criteria\n\n- CA1: A gadget has a rule.\n- CA2: A rule is checked.\n- CA3: A rule is shown.\n');
  for (const s of [W, R]) assert.equal(await run(f.ctx, ['requirements', s]), 0);
  f.put(PLAN_REL, `# Widget Sync Implementation Plan\n\n**Spec:** ${W}, ${R}\n\n### Task 1: Copy\n\n**Spec coverage:** CA1, CA2 (ledger); CA2, CA3 (rules).\n\n### Task 2: Plumbing\n\n**Spec coverage:** CA3 (ledger), CA1, CA2 (rules).\n\n### Task 3: Later\n\n**Spec coverage:** CA1 (moved from ledger)\n\n### Task 4: Audit\n\n**Spec coverage:** CA1 (later)\n`);
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 7 link(s), 0 unresolved, 2 ambiguous; covered 6 of 11 requirement(s)');
  const reqs = openStore({ dir: f.dir, root: f.root }).readKind('requirement', { defaults: false });
  const idOf = (ref: string, spec: string) => String(reqs.find((r) => r.ref === ref && String(r.source).startsWith(`${spec}#`))?.id);
  const of = (k: string) => f.links().filter((l) => l.from === k).map((l) => l.to).sort();
  assert.deepEqual(of('sp:widget-sync/1'), [idOf('CA1', W), idOf('CA2', W), idOf('CA2', R), idOf('CA3', R)].sort(), 'a ref labelled for both specs links both');
  assert.deepEqual(of('sp:widget-sync/2'), [idOf('CA3', W), idOf('CA1', R), idOf('CA2', R)].sort());
  assert.deepEqual(of('sp:widget-sync/3'), [], 'a note whose first word is not a spec word labels nothing');
  assert.ok(f.out.some((l) => l.startsWith('AMBIGUOUS sp:widget-sync/3 CA1')), f.out.join('\n'));
  assert.deepEqual(of('sp:widget-sync/4'), [], 'a note that names no spec labels nothing');
});
const stask = (coverage: string[], stems: Record<string, string[]>, specPaths = [A]) => ({ ...task('sp:p/1', coverage, specPaths), stems });
test('a spec file stem right before a ref resolves the ref in that spec only, never in the plan\'s own spec', () => {
  const reqs = [req('ra36', 'CA36', A), req('rw36', 'CA36', W), req('rr2', 'LUX-CA2', R), req('rb2', 'LUX-CA2', B)];
  const r = resolveTrace({ tasks: [stask(['CA36', 'LUX-CA2'], { CA36: ['widget-ledger'], 'LUX-CA2': ['gadget-rules'] })], requirements: reqs });
  assert.deepEqual(r.links, [{ from: 'sp:p/1', to: 'rw36' }, { from: 'sp:p/1', to: 'rr2' }], 'the own spec a.md also has CA36: the stem wins');
  assert.deepEqual([r.unresolved, r.ambiguous], [[], []]);
  const unknown = resolveTrace({ tasks: [stask(['CA36'], { CA36: ['read-only-mode'] })], requirements: reqs });
  assert.deepEqual(unknown.links, [{ from: 'sp:p/1', to: 'ra36' }], 'a word that is not a known stem is ignored');
  const both = resolveTrace({ tasks: [stask(['CA36'], { CA36: ['', 'widget-ledger'] })], requirements: reqs });
  assert.deepEqual(both.links, [{ from: 'sp:p/1', to: 'rw36' }, { from: 'sp:p/1', to: 'ra36' }], 'a bare mention as well: both');
  const missing = resolveTrace({ tasks: [stask(['CA9'], { CA9: ['widget-ledger'] })], requirements: [...reqs, req('ra9', 'CA9', A)] });
  assert.deepEqual([missing.links, missing.unresolved], [[], [{ key: 'sp:p/1', ref: 'widget-ledger:CA9' }]], 'a known stem without the ref: unresolved, no fallback');
  const noCriteria = resolveTrace({ tasks: [stask(['CA36'], { CA36: ['widget-sync'] })], requirements: [...reqs, { id: 'rx', source: 'docs/specs/widget-sync.md' }] });
  assert.deepEqual(noCriteria.links, [{ from: 'sp:p/1', to: 'ra36' }], 'a stem whose spec has no criteria is not known');
});
test('ingest trace corrects a link: `<stem> CA36` on a coverage line links the other spec\'s criterion', async () => {
  const f = await fixture();
  f.put(W, '# Widget Ledger\n\n## Acceptance criteria\n\n- CA1: Every copy is counted.\n- CA3: The count is kept.\n');
  assert.equal(await run(f.ctx, ['requirements', W]), 0);
  f.put(PLAN_REL, PLAN('CA1, widget-ledger CA3: the count from the ledger is shown'));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 3 link(s), 1 unresolved, 0 ambiguous; covered 3 of 7 requirement(s)');
  const reqs = openStore({ dir: f.dir, root: f.root }).readKind('requirement', { defaults: false });
  const idOf = (ref: string, spec: string) => String(reqs.find((r) => r.ref === ref && String(r.source).startsWith(`${spec}#`))?.id);
  assert.deepEqual(f.links().filter((l) => l.from === 'sp:widget-sync/1').map((l) => l.to).sort(), [idOf('CA1', 'docs/specs/a.md'), idOf('CA3', W)].sort(), 'a.md also has CA3: not linked');
});

// ---- ORPHAN lines: where an uncovered criterion is mentioned (report only) ----
const orphanPlan = (extra: string) => `# Widget Sync Implementation Plan\n\n**Spec:** docs/specs/a.md\n\n---\n\n### Task 1: Copy\n\n**Spec coverage:** CA1, CA2\n\n${extra}\n`;

test('an uncovered criterion cited only in a prose line prints ORPHAN with the plan line', async () => {
  const f = await fixture();
  f.put(PLAN_REL, orphanPlan('Task 1 also touches CA3 in passing.'));
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  assert.ok(f.out.some((l) => /^ORPHAN CA3 a \(mentioned widget-sync\.md:\d+\)$/.test(l)), f.out.join('\n'));
});

test('an uncovered criterion no plan mentions says so', async () => {
  const f = await fixture();
  f.put(PLAN_REL, orphanPlan('Nothing else.'));
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  assert.ok(f.out.includes('ORPHAN CA3 a (no plan mentions it)'), f.out.join('\n'));
  assert.ok(f.out.includes('ORPHAN PIX-CA9 b (no plan mentions it)'), f.out.join('\n'));
});

test('CA3 does not match inside CA33 or CA3x', async () => {
  const f = await fixture();
  f.put(PLAN_REL, orphanPlan('See CA33 and CA3x and xCA3 and CA3_y.'));
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  assert.ok(f.out.includes('ORPHAN CA3 a (no plan mentions it)'), f.out.join('\n'));
});

test('ORPHAN lines write no link', async () => {
  const f = await fixture();
  f.put(PLAN_REL, orphanPlan('Task 1 also touches CA3 in passing.'));
  assert.equal(await run(f.ctx, ['trace']), 0);
  const n = Number(/^traced (\d+) link/.exec(f.out[0] as string)?.[1]);
  assert.equal(f.links().filter((l) => l.rel === 'satisfies').length, n, 'only coverage lines make links');
});

test('the default shows at most 10 ORPHAN lines and -v shows every one', async () => {
  const f = await fixture();
  const many = `# Big\n\n## Acceptance criteria\n\n${Array.from({ length: 30 }, (_, i) => `- CA${i + 100}: Criterion ${i}.`).join('\n')}\n`;
  f.put('docs/specs/big.md', many);
  assert.equal(await run(f.ctx, ['requirements', 'docs/specs/big.md']), 0);
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  const body = f.out.filter((l) => l.startsWith('ORPHAN big ') || /^ORPHAN CA1\d\d big /.test(l));
  assert.ok(body.length <= 10, `${body.length} shown`);
  assert.ok(f.out.some((l) => /^\.\.\. \d+ more ORPHAN \(-v prints all\)$/.test(l)), f.out.join('\n'));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true, verbose: true }), 0);
  assert.equal(f.out.filter((l) => /^ORPHAN CA1\d\d big /.test(l)).length, 30);
});

// ---- coverage tables feed the trace ----
test('trace links a criterion cited only in a coverage table, and reports a row it cannot read', async () => {
  const f = await fixture();
  const plan = '# Widget Sync Implementation Plan\n\n**Spec:** docs/specs/a.md\n\n---\n\n### Task 1: Copy\n\n**Spec coverage:** CA1\n\n### Task 2: Plumbing\n\nx\n\n## Spec coverage\n\n| Criterion | Tasks |\n| --- | --- |\n| CA3 | 2 |\n| CA2 | CA1 | words |\n';
  f.put(PLAN_REL, plan);
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.ok(/^traced 2 link\(s\)/.test(f.out[0] as string), f.out[0]);
  assert.ok(f.links().some((l) => l.from === 'sp:widget-sync/2' && l.rel === 'satisfies'), 'CA3 is linked to task 2 by the table');
  assert.ok(f.out.some((l) => /^TABLE_ROW widget-sync\.md:\d+ NO_TASK$/.test(l)), f.out.join('\n'));
});

// a spec with CA1 to CA5 in place of a.md: 5 criteria there plus the 2 of b.md
async function fiveFixture(opts: { config?: object } = {}) {
  const f = await fixture(opts);
  f.put('docs/specs/a.md', '# Widget Sync\n\n## Acceptance criteria\n\n- CA1: One.\n- CA2: Two.\n- CA3: Three.\n- CA4: Four.\n- CA5: Five.\n');
  assert.equal(await run(f.ctx, ['requirements', 'docs/specs/a.md']), 0);
  f.out.length = 0;
  const reqs = openStore({ dir: f.dir, root: f.root }).readKind('requirement', { defaults: false });
  const idOf = (ref: string) => String(reqs.find((r) => r.ref === ref && String(r.source).startsWith(`${A}#`))?.id);
  return { ...f, idOf };
}
test('a priority table and a table inside a task body link nothing; a Criterion/Task table after the tasks still links (2.3.4)', async () => {
  const f = await fiveFixture(), idOf = (ref: string, _s?: string) => f.idOf(ref);
  const plan = '# Widget Sync Implementation Plan\n\n**Spec:** docs/specs/a.md\n\n---\n\n## Acceptance criteria by priority\n\n| Criterion | Priority |\n| --- | --- |\n| CA4 | 2 |\n| CA5 | 3 |\n\n'
    + '### Task 1: Copy\n\n**Spec coverage:** CA1\n\n### Task 2: Coverage report screen\n\n**Spec coverage:** CA2\n\nThe screen shows:\n\n| Criterion | Task |\n| --- | --- |\n| CA3 | 1 |\n\n'
    + '### Task 3: Later\n\n**Spec coverage:** CA3\n\n## Spec coverage\n\n| Criterion | Task |\n| --- | --- |\n| CA2 | 3 |\n';
  f.put(PLAN_REL, plan);
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 4 link(s), 0 unresolved, 0 ambiguous; covered 3 of 7 requirement(s)', f.out.join('\n'));
  const sat = f.links().filter((l) => l.rel === 'satisfies').map((l) => `${l.from}>${l.to}`).sort();
  assert.deepEqual(sat, [`sp:widget-sync/1>${idOf('CA1', A)}`, `sp:widget-sync/2>${idOf('CA2', A)}`, `sp:widget-sync/3>${idOf('CA2', A)}`, `sp:widget-sync/3>${idOf('CA3', A)}`].sort(), 'no CA4, CA5 from priorities; no task 1 > CA3 from the task body table');
  assert.ok(f.out.some((l) => /^TABLE_ROW widget-sync\.md:\d+ NO_HEADER$/.test(l)), 'the priority rows are reported, not linked');
});

test('without coverage_labels only the bold labels are read: a plain `Spec CA1 ...` sentence or `Covers: CA4` is prose (2.3.4)', async () => {
  const plan = '# Widget Sync Implementation Plan\n\n**Spec:** docs/specs/a.md\n\n---\n\n### Task 1: Copy\n\n**Covers:** CA1\n\n### Task 2: Plumbing\n\n**Serves:** CA2\n\n### Task 3: Later\n\n**Spec:** CA3\n\n- Spec CA5 wording is ambiguous; ask the owner.\n\n### Task 4: Audit\n\nCovers: CA4\n';
  const f = await fiveFixture();
  f.put(PLAN_REL, plan);
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.out[0], 'traced 3 link(s), 0 unresolved, 0 ambiguous; covered 3 of 7 requirement(s)', f.out.join('\n'));
  assert.ok(!f.links().some((l) => l.rel === 'satisfies' && (l.to === f.idOf('CA5') || l.to === f.idOf('CA4'))), 'the plain forms are read only for configured labels');
  const c = await fiveFixture({ config: { requirements: { coverage_labels: ['Covers', 'Serves', 'Spec'] } } });
  c.put(PLAN_REL, plan);
  assert.equal(await run(c.ctx, ['trace']), 0);
  assert.equal(c.out[0], 'traced 4 link(s), 0 unresolved, 0 ambiguous; covered 4 of 7 requirement(s)', 'configured labels keep the plain forms (with and without a colon)');
  assert.ok(!c.links().some((l) => l.rel === 'satisfies' && l.to === c.idOf('CA5')), 'the prose line `Spec CA5 wording is ambiguous` is not coverage even with the labels configured (2.4.0: its ref list does not end by structure)');
});

// ---- code evidence ----
test('trace reports which covered criteria are cited in the files their tasks list and marks the link', async () => {
  const f = await fixture();
  f.put(PLAN_REL, PLAN('CA1, CA2'));
  f.put('src/copy.test.ts', 'it("copies a widget (CA1)", () => {});\n');
  f.put('src/plumb.ts', 'export const x = 1;\n');
  const store = openStore({ dir: f.dir, root: f.root });
  store.writeKind('ref', ['1', '2', '3', '4'].map((id) => ({ key: `sp:widget-sync/${id}`, plans: [{ plan: PLAN_REL, task: id }], files: id === '1' ? { 'src/copy.test.ts': true } : id === '2' ? { 'src/plumb.ts': true } : {} })));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.ok(f.out.some((l) => /^evidence: 1 of 3 covered criteria are cited in files their tasks list \(1 not cited, 0 not built yet, 1 with no files listed\)$/.test(l)), f.out.join('\n'));
  const sat = f.links().filter((l) => l.rel === 'satisfies');
  assert.ok(sat.some((l) => l.attrs?.evidence === true), 'the evidenced link carries evidence: true');
  assert.ok(sat.some((l) => l.attrs?.evidence !== true), 'a link with no citing file does not');
});

test('a second trace writes nothing, and a file that starts citing a criterion flips its link', async () => {
  const f = await fixture();
  f.put(PLAN_REL, PLAN('CA1'));
  f.put('src/copy.ts', 'export const a = 1;\n');
  const store = openStore({ dir: f.dir, root: f.root });
  store.writeKind('ref', ['1', '2', '3', '4'].map((id) => ({ key: `sp:widget-sync/${id}`, plans: [{ plan: PLAN_REL, task: id }], files: id === '1' ? { 'src/copy.ts': true } : {} })));
  assert.equal(await run(f.ctx, ['trace']), 0);
  const before = f.snapshot();
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.equal(f.snapshot(), before, 'an unchanged run writes nothing');
  assert.ok(f.links().filter((l) => l.rel === 'satisfies').every((l) => l.attrs?.evidence !== true));
  f.put('src/copy.ts', '// covers CA1\n');
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.ok(f.links().filter((l) => l.rel === 'satisfies').some((l) => l.attrs?.evidence === true), 'the link is now evidenced');
});

test('a criterion whose tasks list files that never cite it prints NO_EVIDENCE', async () => {
  const f = await fixture();
  f.put(PLAN_REL, PLAN('CA1'));
  f.put('src/copy.ts', 'export const a = 1;\n');
  const store = openStore({ dir: f.dir, root: f.root });
  store.writeKind('ref', ['1', '2', '3', '4'].map((id) => ({ key: `sp:widget-sync/${id}`, plans: [{ plan: PLAN_REL, task: id }], files: id === '1' ? { 'src/copy.ts': true } : {} })));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  assert.ok(f.out.some((l) => /^NO_EVIDENCE CA1 a \(tasks sp:widget-sync\/1\)$/.test(l)), f.out.join('\n'));
});

test('a table row naming its spec resolves a ref that two specs of the plan share', async () => {
  const f = await fixture();
  const plan = '# Widget Sync Implementation Plan\n\n**Spec:** `docs/specs/a.md` and `docs/specs/b.md`\n\n---\n\n### Task 1: Copy\n\nx\n\n## Spec ids → tasks\n\n| Spec | Criteria | Tasks |\n| --- | --- | --- |\n| a | CA1 | 1 |\n';
  f.put(PLAN_REL, plan);
  assert.equal(await run(f.ctx, ['trace']), 0);
  assert.ok(/^traced 1 link\(s\), 0 unresolved, 0 ambiguous/.test(f.out[0] as string), f.out[0]);
  assert.deepEqual(f.links().filter((l) => l.rel === 'satisfies').map((l) => l.from), ['sp:widget-sync/1']);
});

test('a criterion whose tasks list only files that do not exist yet prints UNBUILT, not NO_EVIDENCE', async () => {
  const f = await fixture();
  f.put(PLAN_REL, PLAN('CA1'));
  const store = openStore({ dir: f.dir, root: f.root });
  store.writeKind('ref', ['1', '2', '3', '4'].map((id) => ({ key: `sp:widget-sync/${id}`, plans: [{ plan: PLAN_REL, task: id }], files: id === '1' ? { 'src/not-yet.ts': true } : {} })));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  assert.ok(f.out.some((l) => /^UNBUILT CA1 a \(tasks sp:widget-sync\/1\)$/.test(l)), f.out.join('\n'));
  assert.ok(!f.out.some((l) => /^NO_EVIDENCE /.test(l)));
  assert.ok(f.out.some((l) => /^evidence: 0 of 2 covered criteria are cited in files their tasks list \(0 not cited, 1 not built yet, 1 with no files listed\)$/.test(l)), f.out.join('\n'));
});

test('an ORPHAN mention in a plan that does not name the criterion\'s spec is listed apart as maybe another spec\'s id', async () => {
  const f = await fixture();
  // b.md has CA1 and PIX-CA9; the plan names only a.md and mentions CA1 in prose, so b's CA1 is only mentioned elsewhere
  f.put(PLAN_REL, orphanPlan('Also see CA1 and CA3 here.'));
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  assert.ok(f.out.some((l) => /^ORPHAN CA1 b \(no plan naming this spec mentions it; other plans, maybe another spec's id: widget-sync\.md:\d+/.test(l)), f.out.join('\n'));
  assert.ok(f.out.some((l) => /^ORPHAN CA3 a \(mentioned widget-sync\.md:\d+\)$/.test(l)), f.out.join('\n'));
});

test('a link only a coverage table gives is marked via table, and the tables line counts the criteria only tables cover', async () => {
  const f = await fixture();
  const plan = '# Widget Sync Implementation Plan\n\n**Spec:** docs/specs/a.md\n\n---\n\n### Task 1: Copy\n\n**Spec coverage:** CA1\n\n### Task 2: Plumbing\n\nx\n\n## Spec coverage\n\n| Criterion | Tasks |\n| --- | --- |\n| CA1 | 2 |\n| CA3 | 2 |\n';
  f.put(PLAN_REL, plan);
  assert.equal(await run(f.ctx, ['trace']), 0);
  const sat = f.links().filter((l) => l.rel === 'satisfies');
  assert.equal(sat.length, 3);
  assert.equal(sat.filter((l) => l.attrs?.via === 'table').length, 2, 'task 1 CA1 is its own claim; the two links of task 2 come from the table');
  assert.ok(f.out.includes('tables: 2 link(s) come only from coverage tables (marked via: table), 1 of them to criteria no task line covers'), f.out.join('\n'));
});

// ---- strict cases and whole-repository evidence ----
test('a criterion row that says `Alias: X` is reached only by a plan that names its spec; a clash with a real criterion is an ALIAS_CONFLICT', async () => {
  const f = await fixture();
  f.put('docs/specs/c.md', '# Widget Rules\n\n## Acceptance criteria\n\n- CA1: Rule one. Alias: ZED-CA4\n- CA2: Rule two. Alias: PIX-CA9\n');
  assert.equal(await run(f.ctx, ['requirements', 'docs/specs/c.md']), 0);
  f.put(PLAN_REL, PLAN('CA1, ZED-CA4, ZED-CA5').replace('docs/specs/a.md', 'docs/specs/c.md'));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  assert.ok(!f.out.some((l) => /^UNRESOLVED sp:widget-sync\/1 ZED-CA4/.test(l)), f.out.join('\n'));
  assert.ok(f.out.some((l) => /^UNRESOLVED sp:widget-sync\/1 ZED-CA5/.test(l)), 'a prefixed ref no criterion or alias holds is still unresolved');
  assert.ok(f.out.some((l) => /^ALIAS_CONFLICT PIX-CA9 \(criteria .*\): not used/.test(l)), f.out.join('\n'));
  f.put(PLAN_REL, PLAN('CA1, ZED-CA4'));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  assert.ok(f.out.some((l) => /^UNRESOLVED sp:widget-sync\/1 ZED-CA4/.test(l)), 'the plan names a.md, not the holder\'s spec: the alias is not guessed');
});

const git = (root: string, ...a: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
test('the evidence line splits whole-repository citations into code, test and doc, and shows files inferred from commits apart from listed ones', async () => {
  const f = await fixture();
  const store = openStore({ dir: f.dir, root: f.root });
  store.addRows('ticket', [{ key: 'PRJ-12', summary: 'Audit', epic: 'sp:widget-sync', sp: 1 }]);
  store.addRows('ref', [{ key: 'PRJ-12', plans: [{ plan: PLAN_REL, task: '4' }], files: {} }]);
  f.put('src/copy.ts', '// a:CA1\nexport const a = 1;\n');
  f.put('src/copy.test.ts', 'it("CA1 in a.md copy", () => {});\n');
  f.put('docs/guide.md', 'The guide cites PIX-CA9.\n');
  f.put('src/audit.ts', '// PIX-CA9\nexport const b = 1;\n');
  git(f.root, 'init', '-q'); git(f.root, 'add', '-A'); git(f.root, 'commit', '-q', '-m', 'feat: copy and audit. Refs PRJ-12');
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true, verbose: true }), 0);
  const line = f.out.find((l) => l.startsWith('evidence:')) as string;
  assert.ok(/; repository: \d+ of \d+ covered criteria are cited in files \(code \d+, test \d+, doc \d+; \d+ files scanned\)/.test(line), line);
  const m = /code (\d+), test (\d+), doc (\d+)/.exec(line);
  assert.ok(m && Number(m[1]) >= 1 && Number(m[2]) >= 1 && Number(m[3]) >= 1, line);
  assert.ok(/inferred from commits, not listed: 1 of \d+ task\(s\) without listed files, 1 criteria cited there/.test(line), line);
  assert.ok(f.out.some((l) => /^INFERRED PRJ-12 \d+ file\(s\) from commits that name it, listed none/.test(l)), f.out.join('\n'));
  assert.ok(f.out.some((l) => /^CITED PIX-CA9 .* code 1, test 0, doc 1/.test(l)), f.out.join('\n'));
  assert.ok(f.out.some((l) => /^evidence:.*with no files listed/.test(l)), 'listed counts stay in the line');
});
test('a repository without git still traces, with no repository part in the evidence line', async () => {
  const f = await fixture();
  f.put(PLAN_REL, PLAN('CA1'));
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  assert.ok(!f.out.some((l) => l.includes('; repository:')), f.out.join('\n'));
});

test('the repository part of the evidence line is printed when no task lists a file; a bare ref two specs hold is not credited to the covered one', async () => {
  const f = await fixture();
  f.put(PLAN_REL, PLAN('CA1'));
  f.put('src/shared.ts', '// CA1 holds here\n');
  f.put('src/qualified.ts', '// a:CA1 holds here\n');
  git(f.root, 'init', '-q'); git(f.root, 'add', '-A'); git(f.root, 'commit', '-q', '-m', 'init');
  f.out.length = 0;
  assert.equal(await run(f.ctx, ['trace'], { 'dry-run': true }), 0);
  const line = f.out.find((l) => l.startsWith('evidence:')) as string;
  assert.ok(/with no files listed\); repository: 1 of \d+ covered criteria are cited in files \(code 1, test 0, doc 0;/.test(line), line);
});
