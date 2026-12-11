// lib/client-report.ts, every branch of buildClientReport asserted on the text it prints (pure: facts in, markdown out).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClientReport } from '../lib/client-report.ts';
import type { ClientReportInput } from '../lib/client-report.ts';

const base: ClientReportInput = { date: '2026-12-01', tasks: [], person: (o) => `Person ${o}`, currentSprint: null, endSprint: 0, sprintEnd: () => null, previous: null, scope: [], reported: null, decisions: [] };
const t = (key: string, title: string, sprint: number | null, closed = false, owner = 'ana') => ({ key, title, owner, sprint, closed });
const md = (o: Partial<ClientReportInput>): string => buildClientReport({ ...base, ...o }).markdown;

test('no tasks: the empty summary, no end, no earlier plan, nothing new, nothing planned, no scope, no decisions', () => {
  const r = buildClientReport(base);
  assert.match(r.markdown, /## Summary\n\nNo tasks are planned yet\.\n/);
  assert.match(r.markdown, /Delivery ends|No end date is planned yet\. There is no earlier plan version to compare with\./);
  assert.match(r.markdown, /Nothing new is done\./); assert.match(r.markdown, /Nothing is planned\./); assert.match(r.markdown, /No scope changes recorded\./); assert.match(r.markdown, /## Decisions needed\n\nNone\.\n/);
  assert.equal(r.words, r.markdown.split(/\s+/).filter(Boolean).length);
});

test('the summary names the end sprint and its date when known, the current sprint when set', () => {
  const tasks = [t('A', 'one', 1, true), t('B', 'two', 2), t('C', 'three', 2), t('D', 'four', 3)];
  assert.match(md({ tasks, endSprint: 3, sprintEnd: (n) => (n === 3 ? '2026-12-20' : null), currentSprint: 2 }), /1 of 4 tasks are done \(25%\)\. Delivery is planned to end in sprint 3 \(2026-12-20\)\. Current sprint: 2\./);
  assert.match(md({ tasks, endSprint: 3 }), /Delivery is planned to end in sprint 3\.\n/);
  assert.match(md({ tasks }), /1 of 4 tasks are done \(25%\)\.\n/);
});

test('the timeline compares with the previous plan: unmoved, moved, an end now unknown, no end at all', () => {
  const tasks = [t('A', 'one', 1)];
  assert.match(md({ tasks, endSprint: 3, previous: { name: 'v1', day: '2026-11-01', endSprint: 3 } }), /The end has not moved since the plan of 2026-11-01\./);
  assert.match(md({ tasks, endSprint: 4, previous: { name: 'v1', day: '2026-11-01', endSprint: 3 } }), /the end moved from sprint 3 to sprint 4\./);
  const none = md({ tasks, endSprint: 0, previous: { name: 'v1', day: '2026-11-01', endSprint: 3 } });
  assert.match(none, /No end date is planned yet\.\n/); assert.doesNotMatch(none, /no earlier plan|moved/);
  assert.match(md({ tasks, endSprint: 3 }), /There is no earlier plan version to compare with\./);
});

test('done tasks: all of them without an earlier report, only the new ones with one, capped at 10 with a count; titles are quoted, never empty', () => {
  const done = Array.from({ length: 12 }, (_, i) => t(`K${i}`, `task ${String(i).padStart(2, '0')}`, 1, true));
  const all = md({ tasks: done });
  assert.match(all, /All done tasks so far \(no earlier report\):/); assert.match(all, /- "task 00"/); assert.match(all, /- "task 09"/); assert.doesNotMatch(all, /task 10/); assert.match(all, /\(and 2 more\)/);
  const fresh = md({ tasks: done, reported: new Set(done.slice(0, 11).map((d) => d.key)) });
  assert.match(fresh, /Done since the last report:\n\n- "task 11"\n/); assert.doesNotMatch(fresh, /and \d+ more/);
  assert.match(md({ tasks: done, reported: new Set(done.map((d) => d.key)) }), /Nothing new is done\./);
  const odd = md({ tasks: [t('Q', '', 1, true), t('R', 'say "hi"', 1, true)] });
  assert.match(odd, /- "untitled task"/); assert.match(odd, /- "say 'hi'"/);
});

test('next: the current sprint when it has open work, else the first later one, else the first one when no sprint is current; capped at 8', () => {
  const open = (n: number, s: number) => Array.from({ length: n }, (_, i) => t(`S${s}-${i}`, `s${s} item ${String(i).padStart(2, '0')}`, s));
  const tasks = [...open(10, 2), ...open(1, 4)];
  const cur = md({ tasks, currentSprint: 2 }); assert.match(cur, /Planned for sprint 2:/); assert.match(cur, /\(and 2 more\)/); assert.match(cur, /- "s2 item 00" \(Person ana\)/);
  assert.match(md({ tasks, currentSprint: 3 }), /Planned for sprint 4:/);
  assert.match(md({ tasks, currentSprint: null }), /Planned for sprint 2:/);
  assert.match(md({ tasks, currentSprint: 9 }), /Nothing is planned\./);
  assert.match(md({ tasks: [t('X', 'unplaced', null)] }), /Nothing is planned\./);
});

test('scope changes capped at 5 with a count, a blank reason reads plan updated; decisions capped at 8, due sprint or none', () => {
  const scope = Array.from({ length: 6 }, (_, i) => ({ day: `2026-11-0${i + 1}`, reason: i === 0 ? '' : `why ${i}`, added: i, removed: 1, moved: 2 }));
  const r = md({ scope });
  assert.match(r, /- 2026-11-01: plan updated \(0 added, 1 removed, 2 moved\)/); assert.match(r, /- 2026-11-02: why 1 \(1 added, 1 removed, 2 moved\)/); assert.match(r, /\(and 1 more\)/); assert.doesNotMatch(r, /2026-11-06/);
  const decisions = Array.from({ length: 9 }, (_, i) => ({ text: `decide ${i}`, owner: 'bo', dueSprint: i === 0 ? null : i }));
  const d = md({ decisions });
  assert.match(d, /- "decide 0" \(Person bo\)\n/); assert.match(d, /- "decide 1" \(Person bo, before sprint 1\)/); assert.match(d, /\(and 1 more\)/); assert.doesNotMatch(d, /decide 8/);
});
