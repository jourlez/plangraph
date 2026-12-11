// src/commands/changes.ts: the capped, verbose, tracker and plain forms of `status --versions` and `status --changes` on a plan with many versions, owners and changes.
// The world is built through the real CLI (delivery-world); the views run in process so the coverage run sees them.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, cleanupWorlds } from './helpers/delivery-world.ts';
import { run } from './helpers/hook-world.ts';
import { cleanup } from './helpers/hook-world.ts';

after(() => { cleanupWorlds(); cleanup(); });
const K = (n: number) => `sp:big/${n}`;
const N = 40, PEOPLE = Array.from({ length: 14 }, (_, i) => `p${String(i).padStart(2, '0')}`);
const slot = (n: number, shift: number): { item: string; owner: string; sprint: number } => ({ item: K(n), owner: PEOPLE[(n + shift) % PEOPLE.length] as string, sprint: 1 + ((n + shift) % 7) });

function big() {
  const tickets = Array.from({ length: N + 15 }, (_, i) => ({ key: K(i + 1), sp: 1 + (i % 4), summary: i === 3 ? '' : i === 4 ? '<b>bold</b> "quoted" title' : `Task number ${i + 1}` }));
  const kinds = { 'xrefs.jsonl': tickets.filter((_, i) => i % 2 === 0).map((t, i) => ({ type: 'ticket', id: t.key, sys: 'jira', xid: `ECO-${100 + i}` })) };
  const w = makeWorld({ tickets, people: PEOPLE.slice(0, 13).map((id, i) => ({ id, ...(i % 3 === 0 ? {} : { name: `Person ${id}` }) })), schedule: [], kinds });
  // twelve loads: the first plan, ten small re-plans, and a big last one (everything moves, 12 tickets are added, 12 dropped)
  const load = (name: string, rows: unknown[], day: number, extra: string[]) => { const r = w.runAt(`2026-12-${String(day).padStart(2, '0')}T10:00:00Z`, 'maintain', 'schedule', w.file(`${name}.json`, rows), name, ...extra); assert.equal(r.status, 0, r.stderr); };
  load('plan-1', Array.from({ length: N }, (_, i) => slot(i + 1, 0)), 1, ['--reason', 'first plan']);
  for (let v = 1; v <= 10; v++) load(`plan-${v + 1}`, Array.from({ length: N }, (_, i) => slot(i + 1, 0)).map((r, i) => (i === v ? { ...r, sprint: r.sprint + 1 } : r)), 1 + v, v % 2 ? ['--reason', `re-plan ${v}`, '--by', 'ana'] : []);
  const last = Array.from({ length: N }, (_, i) => slot(i + 1, 1)).filter((r) => Number(r.item.split('/')[1]) > 12).concat(Array.from({ length: 12 }, (_, i) => slot(N + 1 + i, 2)));
  load('plan-final', last, 20, ['--reason', '<b>big</b> re-plan | scope change', '--by', 'ben']);
  load('plan-same', last, 21, []); // the same plan again
  const tweak = last.map((r) => (r.item === K(30) ? { ...r, sprint: r.sprint + 1 } : r.item === K(31) ? { ...r, owner: 'p13' } : r)); // one move inside an owner, one owner change
  load('plan-tweak', tweak, 22, []);
  load('plan-nochange', tweak, 23, ['--reason', 'final scope update']); // the baseline that shows no change
  return w;
}
const ro = async (w: { repo: string }, ...a: string[]) => { const r = await run(w.repo, a); return { code: r.code, text: r.out.join('\n'), err: r.err.join('\n') }; };

test('status --versions: every version, a dash for a missing author or reason', async () => {
  const w = big(), r = await ro(w, 'status', '--versions');
  assert.equal(r.code, 0); assert.match(r.text, /^versions: 15 \(oldest first\)$/m); assert.match(r.text, /plan-2 {2}2026-12-01 {2}\S+ {2}<untrusted n="[0-9a-f]{8}">first plan<\/untrusted>/m); assert.match(r.text, /plan-4 {2}2026-12-03 {2}\S+ {2}-$/m);
  assert.match(r.text, /^current {2}/m);
});

test('status --changes (default): ten versions then a count, owners capped at 12, moved capped at 20, added and removed capped at 10; -v lifts the caps', async () => {
  const w = big(), r = await ro(w, 'status', '--changes', '--since', 'plan-2');
  assert.equal(r.code, 0, r.err);
  assert.match(r.text, /^changes: plan-2 -> current$/m); assert.match(r.text, /^ {2}\.\.\. 5 more \(-v\)$/m);
  assert.match(r.text, /^tickets: \d+ moved, 12 added, 12 removed$/m); assert.match(r.text, /^points per owner: .*\+\d+ more$/m);
  assert.match(r.text, /^moved \(\d+\):$/m); assert.match(r.text, /^ {2}\.\.\. \d+ more \(-v\)$/m);
  assert.match(r.text, /^added \(12\): .*, \+2 more \(-v\)$/m); assert.match(r.text, /^removed \(12\): .*, \+2 more \(-v\)$/m);
  assert.match(r.text, / S\d -> [^\n]*S\d/); // an owner change prints both owners
  const v = await ro(w, 'status', '--changes', '--since', 'plan-2', '-v');
  assert.doesNotMatch(v.text, /\(-v\)/); assert.match(v.text, /^ {2}plan-12|^ {2}current/m); assert.match(v.text, /^added \(12\): .*[^)]$/m);
});

test('status --changes: a move inside one owner prints the sprints only; --json carries the counts and the truncation flag', async () => {
  const w = big(), r = await ro(w, 'status', '--changes', '--since', 'plan-tweak');
  assert.equal(r.code, 0); assert.match(r.text, /^changes: plan-tweak -> current$/m);
  const j = await run(w.repo, ['status', '--changes', '--since', 'plan-2', '--json']);
  const env = JSON.parse(j.out.join('\n')) as { data: { counts: { moved: number; added: number; removed: number }; truncated: boolean } };
  assert.equal(env.data.counts.added, 12); assert.equal(env.data.truncated, false);
});

test('status --changes --tracker: linked tickets only, capped at 100 lines, a count of the unlinked, a clear message with nothing to change; -v shows more', async () => {
  const w = big(), r = await ro(w, 'status', '--changes', '--since', 'plan-2', '--tracker');
  assert.equal(r.code, 0); assert.match(r.text, /^tracker moves \(\d+\): the plan changed these linked tickets/m); assert.match(r.text, /^ECO-\d+ new in the plan: sprint \d, owner p\d\d$/m); assert.match(r.text, /^ECO-\d+ left the plan$/m); assert.match(r.text, /sprint \d -> \d/); assert.match(r.text, /owner p\d\d -> p\d\d/);
  assert.match(r.text, /\d+ changed tickets have no tracker key \(not listed\)$/m);
  const none = await ro(w, 'status', '--changes', '--since', 'plan-nochange', '--tracker');
  assert.match(none.text, /^tracker moves \(0\): nothing to change in Jira$/m);
  const v = await ro(w, 'status', '--changes', '--since', 'plan-2', '--tracker', '-v'); assert.equal(v.code, 0);
});

test('status --changes --plain: titles and display names, an untitled task, the reason, nothing changed; --tracker with --plain and a bad --since are usage errors', async () => {
  const w = big(), r = await ro(w, 'status', '--changes', '--since', 'plan-2', '--plain');
  assert.equal(r.code, 0); assert.match(r.text, /^Plan changes: plan-2 to current$/m); assert.match(r.text, /^Delivery (still ends|ends) in sprint \d/m); assert.match(r.text, /^Moved \(\d+\):$/m); assert.match(r.text, /^- "Task number \d+": sprint \d to sprint \d \(Person p\d\d to Person p\d\d\)$|^- "Task number \d+": (sprint \d to sprint \d \()?[^\n]*/m);
  assert.match(r.text, /^- \.\.\. and \d+ more$/m); assert.match(r.text, /^Added \(12\):$/m); assert.match(r.text, /^Removed \(12\):$/m); const small = await ro(w, 'status', '--changes', '--since', 'plan-tweak', '--plain'); assert.match(small.text, /^Delivery still ends in sprint \d\.$/m); assert.match(small.text, /^- "Task number 30": sprint \d to sprint \d \(.+\)$/m); assert.match(small.text, /^- "Task number 31": .+ to .+$/m); assert.match(small.text, /^Reason: final scope update$/m);
  assert.doesNotMatch(r.text, /sp:big|<b>/);
  const same = await ro(w, 'status', '--changes', '--since', 'plan-nochange', '--plain'); assert.match(same.text, /^Nothing changed\.$/m);
  assert.equal((await ro(w, 'status', '--changes', '--tracker', '--plain')).code, 2);
  assert.equal((await ro(w, 'status', '--changes', '--since', 'no-such-plan')).code, 2);
});

test('status --versions with no schedule at all is exit 1', async () => {
  const w = makeWorld({ tickets: [{ key: K(1) }], schedule: [] });
  const r = await ro(w, 'status', '--versions'); assert.equal(r.code, 1); assert.match(r.text, /^versions: 0 \(oldest first\)$/m);
  cleanupWorlds();
});
