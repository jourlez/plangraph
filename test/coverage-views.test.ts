// The daily and schedule-change views on larger plans: the row caps and their "more" lines, the tracker and plain forms, the refused option mixes, and the
// today view for a day with no placed ticket. Asserted on the printed lines and exit codes.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld as deliveryWorld, cleanupWorlds } from './helpers/delivery-world.ts';
import { makeWorld } from './helpers/world.ts';

after(() => cleanupWorlds());
const K = (n: number) => `sp:big/${n}`;
const text = (r: { out: string[]; err: string[] }): string => [...r.out, ...r.err].join('\n');

test('status --changes: a long diff is capped, -v lifts the cap, tracker and plain forms differ, bad mixes are refused', () => {
  const keys = Array.from({ length: 30 }, (_, i) => i + 1);
  const w = deliveryWorld({
    tickets: keys.map((n) => ({ key: K(n), sp: 1, summary: `T${n}` })), people: [{ id: 'ana', name: 'Ana' }, { id: 'ben', name: 'Ben' }],
    schedule: keys.map((n) => [K(n), 'ana', 1]) as never, kinds: { 'xrefs.jsonl': [{ type: 'ticket', id: K(1), sys: 'jira', xid: 'ECO-1' }] },
  });
  const first = keys.map((n) => ({ item: K(n), owner: 'ana', sprint: 1 })), second = keys.map((n) => ({ item: K(n), owner: n % 2 ? 'ben' : 'ana', sprint: 2 })).slice(0, 28);
  assert.equal(w.runAt('2026-12-01T10:00:00Z', 'maintain', 'schedule', w.file('a.json', first), 'p0', '--reason', 'r0', '--by', 'ana').status, 0);
  assert.equal(w.runAt('2026-12-09T10:00:00Z', 'maintain', 'schedule', w.file('b.json', second), 'pa', '--reason', 'r1', '--by', 'ana').status, 0);
  const short = w.run('status', '--changes');
  assert.match(short.stdout, /^tickets: 28 moved, 0 added, 2 removed$/m);
  assert.match(short.stdout, /^end sprint: 1 -> 2$/m);
  assert.match(short.stdout, /^points per owner: ana 30 -> 14, ben 0 -> 14$/m);
  assert.match(short.stdout, /^ {2}sp:big\/1 ana S1 -> ben S2$/m);
  const movedShort = short.stdout.split('\n').filter((l) => /^ {2}sp:big\/\d+ /.test(l)).length;
  const full = w.run('status', '--changes', '-v');
  const movedFull = full.stdout.split('\n').filter((l) => /^ {2}sp:big\/\d+ /.test(l)).length;
  assert.ok(movedShort < movedFull, `the default view lists fewer moves (${movedShort}) than -v (${movedFull})`);
  const tracker = w.run('status', '--changes', '--tracker');
  assert.match(tracker.stdout, /^ECO-1 sprint 1 -> 2, owner ana -> ben$/m);
  assert.match(tracker.stdout, /^29 changed tickets have no tracker key \(not listed\)$/m);
  const plain = w.run('status', '--changes', '--plain');
  assert.match(plain.stdout, /^Delivery ends in sprint 2 \(was sprint 1\)\.$/m);
  assert.match(plain.stdout, /^- "T1": sprint 1 to sprint 2 \(Ana to Ben\)$/m);
  assert.match(plain.stdout, /^- "T10": sprint 1 to sprint 2 \(Ana\)$/m);
  const both = w.run('status', '--changes', '--tracker', '--plain');
  assert.equal(both.status, 2);
  assert.match(both.stderr, /two forms of one view/);
  const unknown = w.run('status', '--changes', '--since', 'nope');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no schedule version has that name/);
});

test('status --person --sprint and --today: caps with a "more" line, in-progress marks, one person, no placed ticket', async () => {
  const tickets = Array.from({ length: 60 }, (_, i) => ({ key: `sp:p/${i}`, sp: 1, owner: i % 2 ? 'Ana' : 'Ben', sprint: 1, ...(i === 0 ? { jira_status: 'Done' } : {}) }));
  const w = await makeWorld({ tickets, config: { current_sprint: 1 } });
  assert.equal((await w.run(['flow', 'claim', 'sp:p/1', '--by', 'ana'])).code, 0);
  const person = await w.run(['status', '--person', 'Ana', '--sprint', '1']);
  assert.match(person.out.join('\n'), /^Ana S1: 30 SP \/ cap 1000 \(30 tickets\)$/m);
  assert.match(person.out.join('\n'), /^ {2}sp:p\/1 {2}in progress {2}1 SP$/m);
  assert.match(person.out.join('\n'), /^ {2}\.\.\. 5 more \(-v\)$/m);
  assert.doesNotMatch((await w.run(['status', '--person', 'Ana', '--sprint', '1', '-v'])).out.join('\n'), /more \(-v\)/);
  const today = await w.run(['status', '--today']);
  assert.match(today.out.join('\n'), /^Ana: 1 in progress, 29 can start, 0 blocked$/m);
  assert.match(today.out.join('\n'), /^ {2}can start: .* \+24 more$/m);
  assert.doesNotMatch((await w.run(['status', '--today', '-v'])).out.join('\n'), /\+\d+ more/);
  const one = await w.run(['status', '--today', '--person', 'Ana']);
  assert.doesNotMatch(one.out.join('\n'), /^Ben:/m);
  const nobody = await w.run(['status', '--person', 'Nobody', '--sprint', '1']);
  assert.equal(nobody.code, 2);
  assert.match(text(nobody), /--person matches no single person/);
  const empty = await makeWorld({ tickets: [{ key: 'sp:p/0', sp: 1, sprint: 2 }], config: { current_sprint: 1 } });
  const none = await empty.run(['status', '--today']);
  assert.equal(none.code, 1);
  assert.match(none.out.join('\n'), /^today: sprint 1: no tickets placed$/m);
  const noCurrent = await (await makeWorld({ tickets: [{ key: 'sp:p/0', sp: 1 }] })).run(['status', '--today']);
  assert.equal(noCurrent.code, 2);
  assert.match(text(noCurrent), /no current sprint: record sprint N --state active/);
});
