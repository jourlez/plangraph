// 2.1.1 wave B and C: defects found by running 2.1.0 on other repositories and on a workspace of several clones, plus the traceability
// research items. Every name here is invented. Each test runs the real CLI in a fresh temporary git repository.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { parsePlan, expandCoverage } from '../lib/integrations/superpowers.ts';
import { parseRequirementsDoc } from '../lib/ingest/requirements.ts';
import { resolveTrace } from '../lib/ingest/trace.ts';
import { requirementState, verifies } from '../lib/flow/rtm.ts';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const roots: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-211-'))); roots.push(d); return d; };
const DATA = tmp();
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const cli = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, PLANGRAPH_DIR: '', CLAUDE_PLUGIN_DATA: DATA } });
const ok = (cwd: string, ...args: string[]): string => { const r = cli(cwd, ...args); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stdout}${r.stderr}`); return r.stdout; };
const put = (root: string, rel: string, text: string): void => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
function repo(config: object = {}): string {
  const root = tmp();
  execFileSync('git', ['init', '-q'], { cwd: root });
  ok(root, 'setup', 'init');
  const f = path.join(root, '.plangraph/config.json'), cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, `${JSON.stringify({ ...cfg, ...config }, null, 2)}\n`);
  return root;
}
const walk = (dir: string, out: Record<string, string> = {}): Record<string, string> => {
  if (!fs.existsSync(dir)) return out;
  for (const n of fs.readdirSync(dir)) { const f = path.join(dir, n), st = fs.lstatSync(f); if (st.isDirectory()) walk(f, out); else out[f] = `${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}:${st.mtimeMs}`; }
  return out;
};
const SPEC = (h1: string, rows: string[]) => `# ${h1}\n\n## Acceptance criteria\n\n${rows.map((r) => `- ${r}`).join('\n')}\n`;
const PLAN = (title: string, spec: string, tasks: string[]) => `# ${title} Implementation Plan\n\n**Spec:** ${spec}\n\n${tasks.map((c, i) => `### Task ${i + 1}: step ${i + 1}\n\n**Spec coverage:** ${c}\n`).join('\n')}`;

// ---- B1: a banner above the H1 ----
test('B1: the epic summary is the first H1 before the first task, even below a banner; docs build succeeds', () => {
  const p = parsePlan('> **Note:** superseded.\n\n# Widget Plan\n\n### Task 1: Build widget\n\nDo it.\n', 'docs/plans/widget-plan.md');
  assert.equal(p.header.title, 'Widget Plan');
  const fm = parsePlan('<!-- draft -->\n---\nowner: x\n---\n\n# Gadget Plan\n\n### Task 1: a\n\n# Not The Title\n', 'docs/plans/g.md');
  assert.equal(fm.header.title, 'Gadget Plan');
  assert.equal(parsePlan('### Task 1: a\n\n# Late H1\n', 'docs/plans/late.md').header.title, '', 'an H1 after the first task is not the title');
  const root = repo();
  put(root, 'docs/plans/widget-plan.md', '> **Note:** superseded.\n\n# Widget Plan\n\n### Task 1: Build widget\n\nDo it.\n');
  ok(root, 'ingest', 'plan', 'docs/plans/widget-plan.md');
  ok(root, 'maintain', 'build');
  const r = cli(root, 'docs', 'build');
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
test('B1: a summary equal to the plan slug or a ticket key is never tracker text; a violation names the ticket', async () => {
  const { knownOf, scanDocs } = await import('../lib/docs/policy.ts');
  const { buildModel } = await import('../lib/model.ts');
  const model = buildModel({ tickets: [{ key: 'sp:widget-plan', summary: 'widget-plan' }, { key: 'sp:widget-plan/1', summary: 'sp:widget-plan/1' }, { key: 'sp:widget-plan/2', summary: 'Secret roadmap words' }] });
  const known = knownOf(model, {});
  assert.deepEqual(known.texts, ['Secret roadmap words']);
  const v = scanDocs('| sp:widget-plan/1 | x |\nSecret roadmap words here', { include: new Set() }, known);
  assert.deepEqual(v, [{ code: 'DATA_CLASS_VIOLATION', kind: 'tracker_text', line: 2, key: 'sp:widget-plan/2' }]);
});

// ---- B2: a criteria heading that ends in "Requirements" ----
const FR = { criteria_heading: '(?:\\d+\\.\\s+)?functional requirements', id_pattern: 'FR-\\d{1,3}' };
test('B2: a configured criteria heading that ends in Requirements reads its rows as criteria', () => {
  const r = parseRequirementsDoc('# Gadget SRS\n\n## 3. Functional Requirements\n\n- FR-1. The gadget exports CSV.\n- FR-2. The gadget imports CSV.\n', 'docs/srs.md', { headingPattern: FR.criteria_heading, idPattern: FR.id_pattern });
  assert.deepEqual(r.nodes.map((n) => n.ref), ['FR-1', 'FR-2']);
  assert.deepEqual(r.problems, []);
});
test('B2: a criteria heading nested under a Requirements heading keeps the old reading and says so (CRITERIA_TAKEN)', () => {
  const r = parseRequirementsDoc('# Gadget\n\n## Requirements\n\n### Acceptance criteria\n\n- CA1: The gadget exports CSV.\n', 'docs/g.md');
  assert.deepEqual(r.nodes.map((n) => [n.kind, n.ref]), [['free', undefined]]);
  assert.deepEqual(r.problems.map((p) => p.code), ['CRITERIA_TAKEN']);
  const mixed = parseRequirementsDoc('# Gadget\n\n## Requirements\n\n### Acceptance criteria\n\n- CA1: The gadget exports CSV.\n\n## Acceptance criteria\n\n- CA2: x y.\n', 'docs/g.md');
  assert.deepEqual(mixed.problems.map((p) => p.code), ['CRITERIA_TAKEN'], 'per section: the second section has criteria');
});

// ---- B3: ranges and shorthands on a criteria row ----
test('B3: a criteria row with a range or shorthand after its id is skipped and reported (RANGE_ROW), never mangled', () => {
  const rows = ['AC-1: Lists widgets.', 'AC-2–AC-4: as originally specified.', 'AC-5/6: Import and export JSON.', 'AC-7 - AC-8: both.', 'AC-9,10: two.', 'AC-12 (see AC-3): kept.', 'AC-13 - 3 retries are allowed.'];
  const r = parseRequirementsDoc(SPEC('Widget', rows), 'docs/w.md');
  assert.deepEqual(r.nodes.map((n) => [n.ref, n.text]), [['AC-1', 'Lists widgets.'], ['AC-12', 'kept.'], ['AC-13', '3 retries are allowed.']]);
  assert.deepEqual(r.problems.map((p) => [p.code, p.ref]), [['RANGE_ROW', 'AC-2'], ['RANGE_ROW', 'AC-5'], ['RANGE_ROW', 'AC-7'], ['RANGE_ROW', 'AC-9']]);
  const t = parseRequirementsDoc('# T\n\n## Acceptance criteria\n\n| Id | Text |\n|---|---|\n| AC-2–AC-4 | x |\n| AC-5 | y |\n', 'docs/t.md');
  assert.deepEqual([t.nodes.map((n) => n.ref), t.problems.map((p) => [p.code, p.ref])], [['AC-5'], [['RANGE_ROW', 'AC-2']]]);
});

// ---- B4 and C2: coverage tokens ----
test('B4: a shorthand after a coverage ref is reported whole as an unresolved ref, the first ref still links', () => {
  assert.deepEqual(expandCoverage('FR-2.2/2.3', 'FR-\\d+(?:\\.\\d+)*').refs, ['FR-2.2', 'FR-2.2/2.3']);
  assert.deepEqual(expandCoverage('CA5/6, CA7,8, CA9/CA10').refs, ['CA10', 'CA5', 'CA5/6', 'CA7', 'CA7,8', 'CA9']);
  assert.deepEqual(expandCoverage('CA1, CA2, CA3/H4').refs, ['CA1', 'CA2', 'CA3']);
});
test('C2: a ref never starts inside a longer id-shaped token; such a token is one unresolved ref', () => {
  assert.deepEqual(expandCoverage('GAD-413-AC-3').refs, ['GAD-413-AC-3']);
  assert.deepEqual(expandCoverage('GAD413-AC-2, WID-AC-4, LUX-AC-7, PIX-CA1').refs, ['GAD413-AC-2', 'LUX-AC-7', 'PIX-CA1', 'WID-AC-4']);
  assert.deepEqual(expandCoverage('AC-5-7, CA7–CA9, widget-ledger:CA12, x_CA4.').refs, ['AC-5', 'AC-6', 'AC-7', 'CA7', 'CA8', 'CA9', 'widget-ledger:CA12', 'x_CA4']);
  assert.deepEqual(expandCoverage('FR-1.1-3, FR-1.4–FR-1.5', 'FR-\\d+(?:\\.\\d+)*').refs, ['FR-1.1', 'FR-1.2', 'FR-1.3', 'FR-1.4', 'FR-1.5']);
  assert.deepEqual(expandCoverage('H26, 6.12, v2.1, ab-12').refs, [], 'id-shaped tokens without a ref inside are not refs');
  const spec = SPEC('Epic Spec', ['AC-3: x.', 'GAD-413-AC-3: y.']);
  const r = resolveTrace({ tasks: [{ key: 'sp:p/1', plan: 'p', coverage: expandCoverage('GAD-413-AC-3').refs, enabling: false, specPaths: ['docs/e.md'] }], requirements: parseRequirementsDoc(spec, 'docs/e.md').nodes.map((n) => ({ id: String(n.id), ...(n.ref ? { ref: String(n.ref) } : {}), source: String(n.source) })) });
  assert.deepEqual([r.links, r.unresolved], [[], [{ key: 'sp:p/1', ref: 'GAD-413-AC-3' }]], 'never the wrong AC-3');
});
test('C2: a long hostile token is read in linear time', () => {
  const t = (n: number) => { const s = `${'A-'.repeat(n)}AC-1 `.repeat(4); const a = performance.now(); expandCoverage(s); return performance.now() - a; };
  t(500);
  const small = Math.max(t(500), 0.5), big = t(4000 / 2);
  assert.ok(big < small * 40, `${small} ${big}`);
});

// ---- C3: id-shaped rows the pattern does not accept ----
test('C3: an id-shaped first token the pattern refuses is reported as BAD_REF with the token; prose bullets are not', () => {
  const r = parseRequirementsDoc(SPEC('Epic', ['GAD-413-AC-3: x.', '**QAX-007**: y.', 'AC-1: z.', 'Plain words: here.', '2FA is required.', 'MP3 files play.']), 'docs/e.md');
  assert.deepEqual(r.nodes.map((n) => n.ref), ['AC-1']);
  assert.deepEqual(r.problems.map((p) => [p.code, p.ref]), [['BAD_REF', 'GAD-413-AC-3'], ['BAD_REF', 'QAX-007']]);
  assert.match(r.problems[0]?.message ?? '', /requirements\.id_pattern/);
});

// ---- B6, C6: plan parse messages ----
test('B6: the duplicate task id error names the plan file', () => {
  assert.throws(() => parsePlan('# P\n\n### Task 1: a\n\n### Task 1: b\n', 'docs/plans/dup-plan.md'), /^.*dup-plan\.md: duplicate task id 1 \(lines 3 and 5\)/);
});
test('C6: a task-shaped heading without a digit (`Task <id>:`) is warned about, never dropped silently; prose headings are not', () => {
  const p = parsePlan('# P\n\n### Task 1: a\n\n### Task A: b\n\n## Task B.c-d : e\n\n## Task Two\n\n## Task overview\n\n## Task list\n\n### Task notes: later\n', 'docs/plans/p.md');
  assert.deepEqual(p.tasks.map((t) => t.id), ['1']);
  assert.deepEqual(p.warnings, ['heading "Task A" is not a task id (an id needs a digit); the task is not ingested', 'heading "Task B.c-d" is not a task id (an id needs a digit); the task is not ingested', 'heading "Task notes" is not a task id (an id needs a digit); the task is not ingested']);
});

// ---- the command: requirements ----
test('B5: several documents print each summary with its path and one hint when no document has a criteria heading', () => {
  const root = repo();
  put(root, 'docs/a.md', '# A\n\nprose\n'); put(root, 'docs/b.md', '# B\n\nprose\n');
  const out = ok(root, 'ingest', 'requirements', 'docs/a.md', 'docs/b.md').split('\n').filter(Boolean);
  assert.deepEqual(out, ['docs/a.md: ingested 0 requirement(s) (created 0, changed 0, same 0)', 'docs/b.md: ingested 0 requirement(s) (created 0, changed 0, same 0)',
    'hint: no document has a criteria heading (default: "Acceptance criteria" or "Criterios de aceptación", optionally numbered); set requirements.criteria_heading in .plangraph/config.json for another heading']);
  assert.deepEqual(ok(root, 'ingest', 'requirements', 'docs/a.md').split('\n').filter(Boolean), ['ingested 0 requirement(s) (created 0, changed 0, same 0)'], 'one document prints as before');
});
test('R2 and R8: a re-ingest that shifts criteria prints REF_SHIFTED (capped); an H1 change says what to run', () => {
  const root = repo(), rows = Array.from({ length: 8 }, (_, i) => `CA${i + 1}: Rule number ${i + 1} holds.`);
  put(root, 'docs/s.md', SPEC('Shift', rows));
  ok(root, 'ingest', 'requirements', 'docs/s.md');
  put(root, 'docs/s.md', SPEC('Shift', ['CA1: A new first rule.', ...rows.map((r, i) => r.replace(/^CA\d+/, `CA${i + 2}`))]));
  const out = ok(root, 'ingest', 'requirements', 'docs/s.md');
  assert.match(out, /REF_SHIFTED docs\/s\.md CA2 CA1\nREF_SHIFTED docs\/s\.md CA3 CA2\n/);
  assert.equal((out.match(/^REF_SHIFTED /gm) ?? []).length, 5);
  assert.match(out, /^\.\.\. 3 more REF_SHIFTED$/m);
  put(root, 'docs/s.md', SPEC('Shift Renamed', rows));
  assert.match(ok(root, 'ingest', 'requirements', 'docs/s.md'), /ID_CHANGED docs\/s\.md 8: run ingest requirements docs\/s\.md --prune, then ingest trace/);
});

// ---- the command: trace ----
function traceRepo(config: object = {}) {
  const root = repo(config);
  put(root, 'docs/specs/widget-ledger.md', SPEC('Widget Ledger', ['CA1: Count.', 'CA2: Keep.', 'CA3: Show.']));
  put(root, 'docs/specs/gadget-rules.md', SPEC('Gadget Rules', ['CA1: Rule.', 'CA12: Check.', 'CA36: Report.']));
  put(root, 'docs/specs/notes.md', '# Notes\n\nNo criteria here.\n');
  return root;
}
const traceOut = (root: string, ...flags: string[]) => ok(root, 'ingest', 'trace', ...flags).split('\n').filter(Boolean);
test('R3, R6, R4, C4: hints for typos and dropped refs, MIXED_REF, the criteria denominator, orphans by spec, SPEC_UNKNOWN', () => {
  const root = traceRepo();
  ok(root, 'ingest', 'requirements', 'docs/specs/widget-ledger.md', 'docs/specs/gadget-rules.md');
  put(root, 'docs/specs/free.md', '# Free\n\n## Requirements\n\n- The widget shall be blue.\n');
  ok(root, 'ingest', 'requirements', 'docs/specs/free.md');
  put(root, 'docs/specs/widget-ledger.md', SPEC('Widget Ledger', ['CA1: Count.', 'CA2: Keep.']));
  ok(root, 'ingest', 'requirements', 'docs/specs/widget-ledger.md', '--prune');
  put(root, 'docs/plans/ledger-plan.md', PLAN('Ledger', 'docs/specs/widget-ledger.md, docs/specs/notes.md', ['CA1, CA12', 'CA3', 'gadget-rules CA36: the report; later CA36\'s total']));
  ok(root, 'ingest', 'plan', 'docs/plans/ledger-plan.md');
  const out = traceOut(root);
  assert.equal(out[0], 'traced 2 link(s), 3 unresolved, 0 ambiguous; covered 2 of 5 requirement(s)', 'the free requirement is not counted; DROPPED_REF counts as unresolved');
  assert.ok(out.includes('orphans by spec: gadget-rules 2, widget-ledger 1'), out.join('\n'));
  assert.ok(out.includes('UNRESOLVED sp:ledger-plan/1 CA12 (also in gadget-rules: write gadget-rules:CA12)'), out.join('\n'));
  assert.ok(out.includes('DROPPED_REF sp:ledger-plan/2 CA3'), out.join('\n'));
  assert.ok(out.includes('MIXED_REF sp:ledger-plan/3 CA36 gadget-rules'), out.join('\n'));
  assert.ok(out.includes('SPEC_UNKNOWN sp:ledger-plan docs/specs/notes.md'), out.join('\n'));
  const body = out.slice(out.findIndex((l) => l.startsWith('<untrusted')) + 1, out.indexOf('</untrusted>')).map((l) => l.split(' ')[0]);
  assert.deepEqual([...new Set(body)], ['UNRESOLVED', 'DROPPED_REF', 'MIXED_REF', 'SPEC_UNKNOWN', 'ORPHAN']);
});
test('B5: trace hints at ingest requirements when no named spec holds criteria', () => {
  const root = traceRepo();
  put(root, 'docs/plans/p.md', PLAN('P', 'docs/specs/widget-ledger.md', ['CA1']));
  ok(root, 'ingest', 'plan', 'docs/plans/p.md');
  const out = traceOut(root);
  assert.equal(out[0], 'traced 0 link(s), 1 unresolved, 0 ambiguous; covered 0 of 0 requirement(s)');
  assert.equal(out[1], 'hint: no criteria are stored for the specs the plans name: run plangraph ingest requirements on those specs first');
});

// ---- C1: one plan file name from two clones ----
test('C1: the same plan file name from two live paths is refused; a moved plan and a re-ingest are accepted', () => {
  const root = repo(), a = 'svc/docs/plans/net-plan.md', b = 'svc-copy/docs/plans/net-plan.md';
  put(root, a, PLAN('Net', 'docs/specs/x.md', ['CA1', 'CA2', 'CA3'])); put(root, b, PLAN('Net', 'docs/specs/x.md', ['CA1', 'CA2']));
  ok(root, 'ingest', 'plan', a);
  ok(root, 'ingest', 'plan', a);
  const before = walk(path.join(root, '.plangraph'));
  const r = cli(root, 'ingest', 'plan', b);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /svc-copy\/docs\/plans\/net-plan\.md.*svc\/docs\/plans\/net-plan\.md|svc\/docs\/plans\/net-plan\.md.*svc-copy\/docs\/plans\/net-plan\.md/);
  assert.deepEqual(walk(path.join(root, '.plangraph')), before, 'nothing written');
  fs.rmSync(path.join(root, a));
  ok(root, 'ingest', 'plan', b);
});
test('C1: a problem line repeated by a key with two plan paths is printed once', () => {
  const root = traceRepo();
  const text = PLAN('P', 'docs/specs/widget-ledger.md', ['CA9']);
  put(root, 'docs/old/p.md', text);
  ok(root, 'ingest', 'requirements', 'docs/specs/widget-ledger.md');
  ok(root, 'ingest', 'plan', 'docs/old/p.md');
  fs.rmSync(path.join(root, 'docs/old/p.md'));
  put(root, 'docs/plans/p.md', text);
  ok(root, 'ingest', 'plan', 'docs/plans/p.md'); // a moved plan: its key now names both paths
  put(root, 'docs/old/p.md', text); // the old copy is back: both are read
  const out = traceOut(root);
  assert.equal(out.filter((l) => l === 'UNRESOLVED sp:p/1 CA9').length, 1);
});

// ---- B8: setup init prints the docs line it adds ----
test('B8: setup init prints the root .gitignore line it wrote, and only then', () => {
  const root = tmp();
  execFileSync('git', ['init', '-q'], { cwd: root });
  assert.match(ok(root, 'setup', 'init'), /^added \/docs\/plangraph\/ to \.gitignore$/m);
  assert.doesNotMatch(ok(root, 'setup', 'init'), /added \/docs\/plangraph\//);
});

// ---- C7: a tracked key ----
test('C7: ticket KEY resolves a tracked key through the xref; an unknown key keeps its message', () => {
  const root = repo();
  put(root, 'docs/plans/p.md', '# P Implementation Plan\n\n**Ticket:** GAD-413\n\n### Task 1: a\n\n**Ticket:** GAD-414\n');
  ok(root, 'ingest', 'plan', 'docs/plans/p.md');
  ok(root, 'maintain', 'build');
  const t = ok(root, 'ticket', 'GAD-414');
  assert.match(t, /^GAD-414 is tracked by sp:p\/1$/m);
  assert.match(t, /^sp:p\/1 \|/m);
  assert.match(t, /^== ready\nREADY TO START sp:p\/1$/m, 'every section reads the plan ticket');
  assert.match(t, /^== links\nsp:p\/1 needs \(0\):$/m);
  assert.match(t, /^== chain\nlongest chain behind sp:p\/1:/m);
  assert.match(t, /^== context\ncontext sp:p\/1 /m);
  assert.doesNotMatch(t, /not an open plan ticket|no ticket GAD-414/);
  const j = JSON.parse(ok(root, 'ticket', 'GAD-414', '--json')).data;
  assert.equal(j.found, true);
  assert.deepEqual(j.tracked, { key: 'GAD-414', by: 'sp:p/1' });
  assert.notEqual(j.ready?.found, false);
  assert.notEqual(j.context?.none, true);
  const gone = cli(root, 'ticket', 'GAD-999'); // an unknown key is a negative answer (exit 1), as graph and try give
  assert.equal(gone.status, 1);
  assert.equal(gone.stdout.trim(), 'not in the plan');
  put(root, 'docs/plans/p.md', '# P Implementation Plan\n\n**Ticket:** GAD-413\n\n### Task 1: a\n\n**Ticket:** GAD-415\n');
  assert.match(ok(root, 'ingest', 'plan', 'docs/plans/p.md'), /XREF_DUPLICATE sp:p\/1: already tracks GAD-414, not GAD-415 \(one work item is one Jira ticket; no xref written: remove the tracked_by xref of sp:p\/1 in the plan store to change it\)/);
});

// ---- C8: the plan warning fence and the meta count ----
test('C8: plan warnings carry a nonce; refused meta lines are always shown, with the task and the value', () => {
  const root = repo();
  put(root, 'docs/plans/p.md', '# P Implementation Plan\n\n### Task 1: a\n\n**Repo:** /abs/path\n**Ticket:** gad-413\n');
  const plain = ok(root, 'ingest', 'plan', 'docs/plans/p.md');
  assert.match(plain, /task 1: Repo value not recorded \(not a valid repo: \/abs\/path\)/);
  assert.match(plain, /task 1: Ticket value not recorded \(not a valid ticket: gad-413\)/);
  assert.doesNotMatch(plain, /n=""/);
  const v = ok(root, 'ingest', 'plan', 'docs/plans/p.md', '-v');
  assert.doesNotMatch(v, /n=""/);
  assert.doesNotMatch(v, /plan meta line\(s\) refused/);
  put(root, 'docs/plans/q.md', '# Q Implementation Plan\n\n### Task 1: a\n');
  assert.doesNotMatch(ok(root, 'ingest', 'plan', 'docs/plans/q.md'), /refused/);
});

// ---- R5: one verified definition ----
test('R5: one requirement state definition: verified needs test:, human: or pr: evidence on every done task', () => {
  assert.deepEqual(['pr:o/r#1', 'test:unit', 'human:qa', 'note:x', 'commit:abc'].map(verifies), [true, true, true, false, false]);
  assert.equal(requirementState([]), 'orphan');
  assert.equal(requirementState([{ done: false, proven: false }]), 'open');
  assert.equal(requirementState([{ done: true, proven: true }, { done: true, proven: false }]), 'implemented');
  assert.equal(requirementState([{ done: true, proven: true }, { done: false, proven: false, ignored: true }]), 'verified');
});

// ---- review fixes ----
test('2a: a ref right after a consumed ref and `-` or `.` is read as in 2.1.0; an epic-prefixed token stays one unresolved ref', () => {
  assert.deepEqual(expandCoverage('CA3-CA1').refs, ['CA1', 'CA3']);
  assert.deepEqual(expandCoverage('CA4-CA2, CA9').refs, ['CA2', 'CA4', 'CA9']);
  assert.deepEqual(expandCoverage('CA3.CA4').refs, ['CA3', 'CA4']);
  assert.deepEqual(expandCoverage('CA1-CA3-CA5').refs, ['CA1', 'CA3', 'CA4', 'CA5'], 'as 2.1.0 read it');
  assert.deepEqual(expandCoverage('GAD-413-AC-3').refs, ['GAD-413-AC-3']);
  assert.deepEqual(expandCoverage('(CA1), CA2; CA3/CA4, PIX-CA1, LUX-AC-7, AC-5-7, CA7–CA9, gadget-rules:CA12').refs, ['AC-5', 'AC-6', 'AC-7', 'CA2', 'CA3', 'CA4', 'CA7', 'CA8', 'CA9', 'LUX-AC-7', 'PIX-CA1', 'gadget-rules:CA12']);
  assert.deepEqual(expandCoverage('FR-1.1-3', 'FR-\\d+(?:\\.\\d+)*').refs, ['FR-1.1', 'FR-1.2', 'FR-1.3']);
});
test('2a: a prefixed ref and an en dash to the same id without the prefix is a range over the prefix; with a hyphen both ends stay refs', () => {
  assert.deepEqual(expandCoverage('PIX-CA1–CA3').refs, ['PIX-CA1', 'PIX-CA2', 'PIX-CA3'], 'the bare end is not a ref of its own');
  assert.deepEqual(expandCoverage('PIX-CA1-CA3').refs, ['CA3', 'PIX-CA1'], 'a hyphen: two refs, as 2.1.0 read it');
  assert.deepEqual(expandCoverage('PIX-CA1 - CA3').refs, ['CA3', 'PIX-CA1']);
});
test('2a: differential: over generated lines of valid refs, every written ref is still read (2.1.0 read them all), except the bare end of a prefixed en-dash range', () => {
  let x = 7; const r = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  const REFS = ['CA1', 'CA2', 'CA7', 'CA12', 'AC-3', 'AC-9', 'PIX-CA1', 'LUX-AC-7', 'CA24a'], SEP = [', ', '; ', ' ', '-', '.', '–', ' - ', ' / '];
  for (let n = 0; n < 400; n++) {
    const parts = Array.from({ length: 2 + Math.floor(r() * 5) }, () => REFS[Math.floor(r() * REFS.length)] as string);
    let line = parts[0] as string; const inherits = new Set<number>();
    parts.slice(1).forEach((p, i) => {
      const sep = SEP[Math.floor(r() * SEP.length)] as string, prev = parts[i] as string, pn = Number(/\d+$/.exec(prev)?.[0]), n = Number(/\d+$/.exec(p)?.[0]);
      // `PIX-CA1–CA12`: a prefixed ref, an en dash and a ref with a higher number and the same id without the project prefix is one range (the second end drops the prefix), so that ref is not its own ref
      const pre = (x: string): string => x.replace(/\d+$/, '');
      if (sep === '–' && n > pn && pre(prev).length > pre(p).length && pre(prev).endsWith(`-${pre(p)}`)) inherits.add(i + 1);
      line += `${sep}${p}`;
    });
    const got = new Set(expandCoverage(line).refs);
    parts.forEach((p, i) => { if (!inherits.has(i)) assert.ok(got.has(p), `${line}: ${p} missing from ${[...got].join(',')}`); });
  }
});
test('M1: an attached shorthand is one unresolved token as written; the first ref still counts', () => {
  assert.deepEqual(expandCoverage('CA1/2/3').refs, ['CA1', 'CA1/2/3']);
  assert.deepEqual(expandCoverage('CA10,11,12 and CA20').refs, ['CA10', 'CA10,11,12', 'CA20']);
});
test('2b: a criteria row is a range row only when the second side has the same prefix, a greater number and ends the id part', () => {
  const r = parseRequirementsDoc(SPEC('Widget', ['CA5 - CA4 also applies to exports.', 'CA6 – CA4 applies when exporting', 'AC-2–AC-4: as specified.', 'AC-5/6: both.', 'CA8 - CA9 is related.', 'AC-7 - AC-8.']), 'docs/w.md');
  assert.deepEqual(r.nodes.map((n) => [n.ref, n.text]), [['CA5', 'CA4 also applies to exports.'], ['CA6', 'CA4 applies when exporting'], ['CA8', 'CA9 is related.']]);
  assert.deepEqual(r.problems.map((p) => [p.code, p.ref]), [['RANGE_ROW', 'AC-2'], ['RANGE_ROW', 'AC-5'], ['RANGE_ROW', 'AC-7']]);
});
test('M2: technical words in a criteria section are not reported as refused ids', () => {
  const r = parseRequirementsDoc(SPEC('Epic', ['OAuth2: login.', 'COVID-19: rules.', 'UTF-8: text.', 'ISO-8601: dates.', 'SHA-256: hashes.', 'HTTP-2: transport.', 'QAX-007: kept.']), 'docs/e.md');
  assert.deepEqual(r.problems.filter((p) => p.code === 'BAD_REF').map((p) => p.ref), ['QAX-007']);
});
test('M3: a colon-less label followed by a bare integer is prose', () => {
  const p = parsePlan(NOCOLON2('Covers 3 edge cases.', 'Spec 6.12, H20, CA49, CA50, C4: the report.', 'Covers N3, CA1.'), 'docs/plans/p.md', { coverageLabels: ['Covers', 'Spec'] });
  assert.deepEqual(p.tasks.map((t) => [t.coverage, t.noRefs ?? false]), [[[], false], [['CA49', 'CA50'], false], [['CA1'], false]]);
});
const NOCOLON2 = (...lines: string[]) => `# P\n\n**Spec:** docs/specs/a.md\n\n${lines.map((l, i) => `### Task ${i + 1}: t\n\n${l}\n`).join('\n')}`;
test('M4: the plan refusal also says to remove the other copy', () => {
  const root = repo(), a = 'svc/docs/plans/net-plan.md', b = 'svc-copy/docs/plans/net-plan.md';
  put(root, a, PLAN('Net', 'docs/specs/x.md', ['CA1'])); put(root, b, PLAN('Net', 'docs/specs/x.md', ['CA1']));
  ok(root, 'ingest', 'plan', a);
  assert.match(cli(root, 'ingest', 'plan', b).stderr, /or remove the other copy/);
});
test('M6 and M8: orphans by spec leaves out requirements without a source; a repeated placeholder text shifts nothing', () => {
  const root = traceRepo();
  put(root, 'docs/s.md', SPEC('Holder', ['CA1: TBD', 'CA2: TBD', 'CA3: Real text.']));
  ok(root, 'ingest', 'requirements', 'docs/s.md');
  put(root, 'docs/s.md', SPEC('Holder', ['CA1: Real text.', 'CA2: Other.', 'CA3: TBD']));
  const out = ok(root, 'ingest', 'requirements', 'docs/s.md');
  assert.match(out, /REF_SHIFTED docs\/s\.md CA1 CA3/);
  assert.doesNotMatch(out, /REF_SHIFTED docs\/s\.md CA3 /, 'TBD was the old text of two refs: ambiguous, not reported');
  const reqDir = path.join(root, '.plangraph/nodes/requirement'), f = fs.readdirSync(reqDir, { recursive: true }).map(String).find((n) => n.endsWith('.pg')) as string;
  const file = path.join(reqDir, f); fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^source .*\n/m, ''));
  put(root, 'docs/plans/p.md', PLAN('P', 'docs/s.md', ['CA9']));
  ok(root, 'ingest', 'plan', 'docs/plans/p.md');
  const line = traceOut(root).find((l) => l.startsWith('orphans by spec: ')) as string;
  assert.doesNotMatch(line, /(?:: |, )- \d/, line);
});
test('M9: flow status and rtm.md agree for tasks done through impl_status, with pr:, test:, human: or no evidence', async () => {
  const { buildModel } = await import('../lib/model.ts');
  const { rtm } = await import('../lib/flow/rtm.ts');
  const { buildDocs } = await import('../lib/docs/registry.ts');
  const { memfs } = await import('./helpers/docsfs.ts');
  const keys = ['T-1', 'T-2', 'T-3', 'T-4'], ev = ['pr:o/r#1', 'test:unit', 'human:qa', null];
  const model = buildModel({ tickets: keys.map((key) => ({ key, epic: 'E', sp: 1, impl_status: 'done' as const })) });
  const events = keys.flatMap((task, i) => [{ task, to: 'in_progress', at: '2026-01-01T00:00:00Z', seq: 1, actor: 'a', by: 'a' }, { task, to: 'in_review', at: '2026-01-01T00:00:00Z', seq: 2, actor: 'a', by: 'a', evidence: ev[i] ? [ev[i] as string] : [] }]);
  const reqs = keys.map((k, i) => ({ id: `R-${i + 1}`, text: `r ${i + 1}`, status: 'accepted', satisfiedBy: [k] }));
  const flow = Object.fromEntries(rtm(model, events as never, { requirements: reqs, links: reqs.map((r) => ({ from: r.satisfiedBy[0] as string, rel: 'satisfies', to: r.id, to_type: 'requirement' })) }).map((r) => [r.requirement, r.status === 'proposed' ? 'open' : r.status]));
  const fsx = memfs(); buildDocs(model, {}, fsx, { requirements: reqs, events: events as never });
  const doc = fsx.files.get('docs/plangraph/rtm.md') as string;
  const docState = Object.fromEntries([...doc.matchAll(/^\| (R-\d) \| [^|]*\| [^|]*\| (\w+) \|/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(flow, { 'R-1': 'verified', 'R-2': 'verified', 'R-3': 'verified', 'R-4': 'implemented' });
  assert.deepEqual(docState, flow);
});
