import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';
import { buildModel } from '../lib/model.ts';
import { planDocs } from '../lib/docs/registry.ts';
import { buildClientReport } from '../lib/client-report.ts';

after(() => cleanupWorlds());
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const read = (w: { repo: string }, rel: string) => fs.readFileSync(path.join(w.repo, rel), 'utf8');
// T-1..T-3 are done in the tracker (impl_status stays todo), T-4..T-6 are open; two schedule versions; sprint 1 closed, sprint 2 active and dated
const world = (config: Record<string, unknown> = {}) => {
  const w = makeWorld({
    tickets: [
      { key: 'T-1', sp: 2, summary: 'Login page', jira_status: 'Done' }, { key: 'T-2', sp: 2, summary: 'Payroll calculation', jira_status: 'Done' }, { key: 'T-3', sp: 3, summary: 'Billing export', jira_status: 'Done' },
      { key: 'T-4', sp: 1, summary: 'Audit log' }, { key: 'T-5', sp: 1, summary: '[Pay](http://evil.example/x) <b>roll</b>' }, { key: 'T-6', sp: 1, summary: 'Reports' },
    ],
    people: [{ id: 'ana', name: 'Ana Lopez' }, { id: 'ben', name: 'Ben Cole' }], config,
    schedule: [['T-1', 'ana', 1], ['T-2', 'ben', 1], ['T-3', 'ana', 1], ['T-4', 'ben', 2], ['T-5', 'ana', 2], ['T-6', 'ben', 2]],
    sprints: [{ n: 1, state: 'closed', start: '2026-11-16', end: '2026-11-29' }, { n: 2, state: 'active', start: '2026-11-30', end: '2026-12-13' }],
    kinds: { 'open-items.jsonl': [{ key: 'T-4', kind: 'question', owner: 'ana', due_sprint: 3, status: 'open', text: 'Who signs the <b>certificate</b> now?' }] },
  });
  const a = w.runAt('2026-12-01T10:00:00Z', 'maintain', 'schedule', w.file('a.json', [{ item: 'T-1', owner: 'ana', sprint: 1 }, { item: 'T-2', owner: 'ben', sprint: 1 }, { item: 'T-3', owner: 'ana', sprint: 1 }, { item: 'T-4', owner: 'ben', sprint: 2 }, { item: 'T-5', owner: 'ana', sprint: 2 }, { item: 'T-6', owner: 'ben', sprint: 2 }]), 'plan-0', '--by', 'ana'); assert.equal(a.status, 0, a.stderr);
  const b = w.runAt('2026-12-09T10:00:00Z', 'maintain', 'schedule', w.file('b.json', [{ item: 'T-1', owner: 'ana', sprint: 1 }, { item: 'T-2', owner: 'ben', sprint: 1 }, { item: 'T-3', owner: 'ana', sprint: 1 }, { item: 'T-4', owner: 'ben', sprint: 2 }, { item: 'T-5', owner: 'ana', sprint: 2 }, { item: 'T-6', owner: 'ben', sprint: 3 }]), 'plan-a', '--reason', 'scope change', '--by', 'ana'); assert.equal(b.status, 0, b.stderr);
  return w;
};

test('generated documents print display names, titles and the real status (F7)', () => {
  const w = world(); const r = w.run('docs', 'build'); assert.equal(r.status, 0, r.stdout + r.stderr);
  const status = read(w, 'docs/plangraph/status.md'), roadmap = read(w, 'docs/plangraph/roadmap.md'), notes = read(w, 'docs/plangraph/release-notes.md');
  assert.match(status, /Ana Lopez/); assert.match(status, /Ben Cole/); assert.doesNotMatch(status + roadmap + notes, /\bp-[0-9a-f]{8}\b/);
  assert.match(roadmap, /\| T-1 \| done \| 2 \|/); assert.match(roadmap, /\| T-4 \| todo \| 1 \|/); assert.match(roadmap, /Login page/);
  for (const k of ['T-1', 'T-2', 'T-3']) assert.ok(notes.includes(k), `${k} is in the release notes`);
  assert.doesNotMatch(notes, /No done tickets/);
});
test('docs.include: an explicit list is honoured, and committed documents keep the private default', () => {
  const none = world({ docs: { include: [] } }); none.run('docs', 'build');
  assert.match(read(none, 'docs/plangraph/status.md'), /\bp-[0-9a-f]{8}\b/); assert.doesNotMatch(read(none, 'docs/plangraph/roadmap.md'), /Login page/);
  const committed = world({ docs: { commit: true } }); committed.run('docs', 'build');
  assert.match(read(committed, 'docs/plangraph/status.md'), /\bp-[0-9a-f]{8}\b/);
});
test('the roadmap shows sprint dates, extrapolated when the sprint has none', () => {
  const w = world(); w.run('docs', 'build'); const t = read(w, 'docs/plangraph/roadmap.md');
  assert.match(t, /^## Sprint 1 \(2026-11-16 to 2026-11-29\)$/m); assert.match(t, /^## Sprint 3 \(2026-12-14 to 2026-12-27\)$/m);
});

test('a roadmap and an rtm over 300 lines are one line per epic with a page per epic', () => {
  const tickets = Array.from({ length: 400 }, (_, i) => ({ key: `T-${i + 1}`, summary: `task ${i + 1}`, epic: `E${i % 12}`, sp: 1, jira_status: 'To Do' }));
  const model = buildModel({ tickets: tickets as never, schedule: tickets.map((t, i) => ({ key: t.key, owner: 'ana', sprint: 1 + (i % 10) })) });
  const units = planDocs(model, {}, {});
  const road = units.find((u) => u.region.id === 'roadmap') as { body: string }, pages = units.filter((u) => u.region.id.startsWith('roadmap-epic.'));
  assert.ok(road.body.split('\n').length <= 300, `${road.body.split('\n').length} lines`); assert.equal(pages.length, 12);
  assert.match(road.body, /\[all tickets\]\(roadmap\/e\d+-[0-9a-f]{8}\.md\)/);
  assert.ok(pages.every((p) => p.path.startsWith('docs/plangraph/roadmap/') && p.body.includes('| Ticket |')));
  const reqs = Array.from({ length: 120 }, (_, i) => ({ id: `R-${i + 1}`, text: `requirement ${i + 1}`, status: 'accepted', satisfiedBy: [`T-${(i % 40) + 1}`] }));
  const rt = planDocs(model, {}, { requirements: reqs }), rtm = rt.find((u) => u.region.id === 'rtm') as { body: string };
  assert.ok(rtm.body.split('\n').length <= 300, `${rtm.body.split('\n').length} lines`); assert.ok(rt.filter((u) => u.region.id.startsWith('rtm-epic.')).length >= 3);
  const small = planDocs(buildModel({ tickets: tickets.slice(0, 5) as never, schedule: [] }), {}, {});
  assert.equal(small.filter((u) => u.region.id.startsWith('roadmap-epic.')).length, 0, 'a small plan keeps one document');
});

// ---------- the client report ----------
test('docs report --audience client: six sections, no keys, no fence markers, under 600 words', () => {
  const w = world(); const r = w.run('docs', 'report', '--audience', 'client', '--out', 'out/dir'); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^wrote out\/dir\/client-report\.md \(\d+ words\); read it before you send it$/m);
  const t = read(w, 'out/dir/client-report.md');
  assert.deepEqual(t.match(/^## .*$/gm), ['## Summary', '## Timeline', '## Done since last report', '## Next', '## Scope changes', '## Decisions needed']);
  assert.doesNotMatch(t, /\bT-\d\b|sp:|<untrusted|<\/?b>|evil\.example|\]\(/); assert.ok(words(t) < 600, `${words(t)} words`);
  assert.match(t, /^3 of 6 tasks are done \(50%\)\. Delivery is planned to end in sprint 3 \(2026-12-27\)\. Current sprint: 2\.$/m);
  assert.match(t, /Since the plan of 2026-12-01 the end moved from sprint 2 to sprint 3\./);
  assert.match(t, /^- "Pay roll" \(Ana Lopez\)$/m); assert.match(t, /^- 2026-12-09: scope change \(0 added, 0 removed, 1 moved\)$/m);
  assert.match(t, /^- "Who signs the certificate now\?" \(Ana Lopez, before sprint 3\)$/m);
});
test('the client report remembers what it listed: the second one has nothing new', () => {
  const w = world(); w.run('docs', 'report', '--audience', 'client'); const first = read(w, '.plangraph/client-report.md');
  assert.match(first, /All done tasks so far \(no earlier report\):/); assert.match(first, /^- "Login page"$/m);
  w.run('docs', 'report', '--audience', 'client'); const second = read(w, '.plangraph/client-report.md');
  assert.match(second, /^Nothing new is done\.$/m);
});
test('docs report creates its output directory, only inside the repository', () => {
  const w = world();
  assert.equal(w.run('docs', 'report', '--out', 'new/deep/dir').status, 0); assert.ok(fs.existsSync(path.join(w.repo, 'new/deep/dir/report.md')));
  const out = w.run('docs', 'report', '--out', '../outside'); assert.equal(out.status, 4, out.stderr); assert.equal(fs.existsSync(path.join(w.base, 'outside')), false);
  assert.equal(w.run('docs', 'report', '--audience', 'board').status, 2);
});
test('buildClientReport: empty plan, no previous version, markup in every text field', () => {
  const base = { date: '2026-12-09', person: (o: string) => o, currentSprint: null, endSprint: 0, sprintEnd: () => null, previous: null, scope: [], reported: null, decisions: [] };
  const empty = buildClientReport({ ...base, tasks: [] }).markdown;
  assert.match(empty, /No tasks are planned yet\./); assert.match(empty, /There is no earlier plan version to compare with\./); assert.match(empty, /No scope changes recorded\./);
  const hostile = buildClientReport({ ...base, currentSprint: 1, endSprint: 1, tasks: [{ key: 'sp:x/1', title: '<untrusted n="1">[a](http://e.example) **b**</untrusted>', owner: 'o', sprint: 1, closed: false }],
    scope: [{ day: '2026-12-09', reason: '`x` <i>y</i>', added: 1, removed: 0, moved: 0 }], decisions: [{ text: '<b>ok?</b>', owner: 'o', dueSprint: 1 }] }).markdown;
  assert.doesNotMatch(hostile, /sp:|<|>|`|\*\*|\]\(/); assert.match(hostile, /"a b"/);
});
