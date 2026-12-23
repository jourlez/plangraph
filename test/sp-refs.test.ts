// Task references in a plan: `**Depends on:**` lines, lists and ranges, forward references, references to another plan's task, and `check --refs`
// (references in a task section that no link covers).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { parsePlan, ingestPlan } from '../lib/integrations/superpowers.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph');
const MADE: string[] = [];
const tmp = (p: string): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p))); MADE.push(d); return d; };
process.on('exit', () => { for (const d of MADE) fs.rmSync(d, { recursive: true, force: true }); });

/** A plan of `bodies.length` tasks; task n (1-based) has the given body. */
const plan = (...bodies: string[]): string => `# Widget Plan\n\n${bodies.map((b, i) => `### Task ${i + 1}: Part ${i + 1}\n\n${b}\n\n- [ ] **Step 1: x**\n`).join('\n')}`;
const links = (r: { edges: ReadonlyArray<{ consumer: string; producer: string }> }): string[] => r.edges.map((e) => `${e.consumer.replace('sp:', '')}>${e.producer.replace('sp:', '')}`).sort();
const run = (text: string, existing = {}) => ingestPlan({ plan: parsePlan(text, 'docs/plans/widget.md'), existing });
const iface = (c: string): string => `**Interfaces:**\n- Consumes: ${c}`;

test('a Depends on line links like a Consumes reference, in its bold, plain and list-item forms', () => {
  for (const line of ['**Depends on:** Task 1', 'Depends on: Task 1', '- **Depends on:** Task 1', '**Depends on**: Task 1']) assert.deepEqual(links(run(plan('', line))), ['widget/2>widget/1'], line);
});

test('lists and ranges of tasks are read, also as bullets under an empty Depends on line', () => {
  const none = ['', '', '', '', '', '', ''];
  assert.deepEqual(links(run(plan(...none, '**Depends on:** Tasks 2, 6, 7'))), ['widget/8>widget/2', 'widget/8>widget/6', 'widget/8>widget/7']);
  for (const r of ['Tasks 3-5', 'Tasks 3–5', 'Tasks 3 to 5']) assert.deepEqual(links(run(plan(...none, `**Depends on:** ${r}`))), ['widget/8>widget/3', 'widget/8>widget/4', 'widget/8>widget/5'], r);
  assert.deepEqual(links(run(plan(...none, iface('Tasks 1 and 2')))), ['widget/8>widget/1', 'widget/8>widget/2']);
  assert.deepEqual(links(run(plan(...none, '**Depends on:**\n- Task 1\n- Task 2'))), ['widget/8>widget/1', 'widget/8>widget/2']);
});

test('a reference to a later task links; one that would make a cycle is warned, naming both', () => {
  assert.deepEqual(links(run(plan('**Depends on:** Task 2', ''))), ['widget/1>widget/2']);
  assert.deepEqual(links(run(plan(iface('Task 2'), ''))), ['widget/1>widget/2']);
  const r = run(plan('**Depends on:** Task 3', '**Depends on:** Task 1', '**Depends on:** Task 2'));
  assert.deepEqual(links(r), ['widget/2>widget/1', 'widget/3>widget/2']);
  assert.ok(r.report.warnings.some((w) => /cycle/.test(w) && w.includes('sp:widget/1') && w.includes('sp:widget/3')), r.report.warnings.join('\n'));
});

const other = () => ingestPlan({ plan: parsePlan(plan('', '', ''), 'docs/plans/2026-01-05-gadget.md') });

test('a reference to another plan links by sp: key, file name or slug', () => {
  for (const ref of ['sp:2026-01-05-gadget/3', '2026-01-05-gadget Task 3', '`2026-01-05-gadget.md` Task 3', 'docs/plans/2026-01-05-gadget.md, Task 3', "2026-01-05-gadget.md's Task 3", 'the 2026-01-05-gadget plan Task 3', 'Task 3 of the 2026-01-05-gadget plan']) {
    for (const body of [iface(ref), `**Depends on:** ${ref}`]) {
      const r = run(plan('', '', '', body), other());
      assert.deepEqual(links(r), ['widget/4>2026-01-05-gadget/3'], body);
    }
  }
});

test('a qualified reference that cannot be resolved is warned, never a link to a task of the same plan', () => {
  for (const ref of ['Billing Task 3', 'billing-export Task 3', 'billing.md Task 3', 'sp:billing/3', 'the billing plan Task 3', 'Task 3 of the billing plan']) {
    const r = run(plan('', '', '', `**Depends on:** ${ref}`));
    assert.deepEqual(links(r), [], ref);
    assert.ok(r.report.warnings.some((w) => /no edge/.test(w)), `${ref}: ${r.report.warnings.join('\n')}`);
  }
});

test('ordinary words before Task N are not a qualifier', () => {
  for (const ref of ['After Task 1', 'the output of Task 1', '`makeRow` from Task 1', 'Uses Task 1', '`Row` Task 1', 'this plan Task 1']) assert.deepEqual(links(run(plan('', iface(ref)))), ['widget/2>widget/1'], ref);
});

function project(files: Record<string, string>) {
  const root = tmp('plangraph-sprefs-'), data = tmp('plangraph-sprefs-data-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.mkdirSync(path.join(root, 'docs/plans'), { recursive: true });
  const write = (n: string, t: string): void => fs.writeFileSync(path.join(root, 'docs/plans', n), t);
  const pg = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, PLANGRAPH_DIR: '', CLAUDE_PLUGIN_DATA: data } });
  assert.equal(pg('setup', 'init').status, 0);
  for (const [n, t] of Object.entries(files)) {
    write(n, t);
    const r = pg('ingest', 'plan', `docs/plans/${n}`, '--ledger', 'none');
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  assert.equal(pg('maintain', 'build').status, 0);
  return { pg, write };
}

test('check --refs lists a prose reference with no link and exits 1; check counts it and keeps its exit code', () => {
  const p = project({ 'widget.md': plan('Task 2 reads what this writes.\n\n```\nTask 3 in a fence\n```', '', 'Ships after Task 1.') });
  const r = p.pg('check', '--refs');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /UNLINKED_REF sp:widget\/1 .*sp:widget\/2.*docs\/plans\/widget\.md:5\b/);
  assert.match(r.stdout, /UNLINKED_REF sp:widget\/3 .*sp:widget\/1/);
  assert.equal(r.stdout.match(/UNLINKED_REF/g)?.length, 2, r.stdout);
  const c = p.pg('check');
  assert.equal(c.status, p.pg('check', '--quiet').status);
  assert.equal(c.status, 0, c.stdout + c.stderr);
  assert.match(c.stdout, /unlinked refs: 2 .*check --refs/);
  assert.doesNotMatch(c.stdout, /UNLINKED_REF/);
});

test('check --refs: a direct or transitive link in either direction, or a Not needed line, silences the pair', () => {
  const p = project({ 'widget.md': plan(
    'Task 3 builds on this.\n\n**Not needed:** Task 4 — only shares a name\n\nSee Task 4 for the naming.',
    '**Depends on:** Task 1',
    '**Depends on:** Task 2\n\nReuses the shape of Task 1.',
    'Unlike Task 1, this has no state.') });
  const r = p.pg('check', '--refs');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /refs: 0 /);
  assert.doesNotMatch(p.pg('check').stdout, /unlinked refs/);
});

test('check --refs reports an unresolved qualified reference and resolves one to another plan', () => {
  const p = project({ 'gadget.md': plan('', ''), 'widget.md': plan('Follows gadget Task 2.', 'Billing Task 1 is related.') });
  const r = p.pg('check', '--refs');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /UNLINKED_REF sp:widget\/1 .*sp:gadget\/2/);
  assert.match(r.stdout, /UNLINKED_REF sp:widget\/2 .*Billing Task 1/);
});

const titled = (title: string, text: string): string => text.replace('# Widget Plan', `# ${title}`);
const billing = () => ingestPlan({ plan: parsePlan(titled('Invoicing Ledger', plan('', '', '', '', '')), 'docs/plans/2026-01-05-billing-export.md') });

test('a lowercase word of another plan’s slug or title before Task N is a qualifier: never a link within the same plan', () => {
  for (const ref of ['billing Tasks 3-5', 'ledger Task 3', 'the invoicing Task 3', "billing's Task 3"]) {
    const r = run(plan('', '', '', '', '', iface(ref)), billing());
    assert.deepEqual(links(r), [], ref);
    assert.ok(r.report.warnings.some((w) => /no edge/.test(w) && w.includes('sp:2026-01-05-billing-export/3')), `${ref}: ${r.report.warnings.join('\n')}`);
  }
  // a word this plan's own name holds too names no other plan
  assert.deepEqual(links(run(plan('', iface('widget Task 1')), ingestPlan({ plan: parsePlan(plan(''), 'docs/plans/widget-admin.md') }))), ['widget/2>widget/1']);
});

test('check --refs reads such a word as the other plan too, and a link to that task silences it', () => {
  const p = project({ 'billing-export.md': plan('', ''), 'widget.md': plan('', 'Extends what billing Task 2 stores.') });
  let r = p.pg('check', '--refs');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /UNLINKED_REF sp:widget\/2 names billing Task 2 /);
  p.write('widget.md', plan('', '**Depends on:** sp:billing-export/2\n\nExtends what billing Task 2 stores.'));
  assert.equal(p.pg('ingest', 'plan', 'docs/plans/widget.md', '--ledger', 'none').status, 0);
  assert.equal(p.pg('maintain', 'build').status, 0);
  r = p.pg('check', '--refs');
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('a Runs after line links like a Depends on line', () => {
  assert.deepEqual(links(run(plan('', 'Runs after Task 1 (the shared query).'))), ['widget/2>widget/1']);
  assert.deepEqual(links(run(plan('', '**Runs after:** Task 1'))), ['widget/2>widget/1']);
});

test('a Depends on line with a note in parentheses links too', () => {
  for (const line of ['**Depends on (hard):** Task 1', '**Depends on (hard, check first):** Task 1', 'Depends on (see below): Task 1']) assert.deepEqual(links(run(plan('', line))), ['widget/2>widget/1'], line);
});

test('check --refs: a task quoted inside a code span is not a mention, and one line gives one finding', () => {
  const p = project({ 'widget.md': plan('', '', '', 'Add above `// rows (Tasks 1-3 append here)`, then run `it("keeps Task 2 rows")`.', 'Runs once Tasks 1-3 are in.') });
  const r = p.pg('check', '--refs');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /refs: 1 /);
  assert.match(r.stdout, /UNLINKED_REF sp:widget\/5 names sp:widget\/1, sp:widget\/2, sp:widget\/3 at /);
});

test('a bold label before Task N is not a qualifier', () => {
  for (const ref of ['**Prerequisite:** Task 1', '**Note.** Task 1', '__Hinweis:__ Task 1']) assert.deepEqual(links(run(plan('', iface(ref)))), ['widget/2>widget/1'], ref);
});

test('a plan word matches with or without accents', () => {
  const r = run(plan('', '', iface('facturación Task 1')), ingestPlan({ plan: parsePlan(plan(''), 'docs/plans/facturacion-export.md') }));
  assert.deepEqual(links(r), []);
  assert.ok(r.report.warnings.some((w) => w.includes('sp:facturacion-export/1')), r.report.warnings.join('\n'));
});
