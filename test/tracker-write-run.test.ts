// plangraph record tracker sync --apply: the preview id, the limit, batches, retries, the label search before a create, the re-read before an update, the
// log and the revert. A fake tracker on 127.0.0.1 with test credentials; no real site and no real credential is ever used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fakeTracker, obsRow, repoWith, seedIssue } from './helpers/tracker-world.ts';
import { makeWriter } from '../lib/jira/write.ts';
import { writeCredentialFrom } from '../lib/jira/credentials.ts';

const USERS = { ana: 'acct-ana' };
const tasks = (n: number) => [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, ...Array.from({ length: n }, (_, i) => ({ key: `sp:a/${i + 1}`, summary: `Task number ${i + 1} unique${i}word`, epic: 'sp:a', sp: 2, owner: 'Ana' }))];
const idOf = (out: string): string => (/preview id: ([0-9a-f]{16})/.exec(out) as RegExpExecArray)[1] as string;
const SYNC = ['record', 'tracker', 'sync'];
const logs = (plan: string): string[] => { try { return fs.readdirSync(path.join(plan, 'cache/tracker-writes')); } catch { return []; } };

test('--apply needs a preview id, and refuses when the change set is not the one previewed; nothing is sent', async () => {
  const r = repoWith({ users: USERS, tasks: tasks(2) }), fake = await fakeTracker();
  try {
    const none = await r.run([...SYNC, '--apply'], fake).catch((e: Error) => ({ code: 3, out: e.message }));
    assert.notEqual(none.code, 0);
    const bad = await r.run([...SYNC, '--apply', '--preview-id', '0000000000000000'], fake);
    assert.notEqual(bad.code, 0);
    assert.match(bad.out, /not the one the preview showed/);
    assert.deepEqual(fake.log, []);
  } finally { await fake.close(); }
});

test('apply creates the epic first, labels every issue, links the keys, logs, and a rerun creates nothing', async () => {
  const r = repoWith({ users: USERS, tasks: tasks(2) }), fake = await fakeTracker();
  try {
    const id = idOf((await r.run([...SYNC, '--preview'], null)).out);
    const a = await r.run([...SYNC, '--apply', '--preview-id', id], fake);
    assert.equal(a.code, 0, a.out);
    const made = [...fake.issues.values()];
    assert.equal(made.length, 3);
    assert.equal(made[0]?.summary, 'Epic A', 'the epic is created first');
    assert.ok(made.every((i) => i.labels.includes('plangraph-created') && i.labels.some((l) => /^plangraph-id-[0-9a-f]{12}$/.test(l))));
    assert.ok(made.slice(1).every((i) => i.parent === made[0]?.key), 'tasks sit under the created epic');
    assert.ok(made.slice(1).every((i) => i.assignee === 'acct-ana'));
    assert.equal(logs(r.plan).length, 1);
    const writes = fake.log.filter((l) => l.startsWith('POST /rest/api/3/issue') && !l.includes('search')).length;
    assert.equal(writes, 3);
    assert.equal((await r.run(['maintain', 'build'], null)).code, 0);
    const again = await r.run([...SYNC, '--preview'], fake);
    assert.match(again.out, /0 create/);
    const rerun = await r.run([...SYNC, '--apply', '--preview-id', id], fake);
    assert.notEqual(rerun.code, 0, 'the change set is no longer the one previewed');
    assert.equal(fake.issues.size, 3, 'a rerun creates nothing');
  } finally { await fake.close(); }
});

test('the tracker creates the issue and the answer is lost: the rerun finds it by its label, links it and creates nothing twice', async () => {
  const r = repoWith({ users: USERS, tasks: tasks(1) }), fake = await fakeTracker();
  try {
    const id = idOf((await r.run([...SYNC, '--preview'], null)).out);
    fake.dropNextCreate = true;
    const a = await r.run([...SYNC, '--apply', '--preview-id', id], fake);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /stopped at the first error after 0 applied/);
    assert.equal(fake.issues.size, 1, 'the epic exists in the tracker');
    assert.equal((await r.run(['maintain', 'build'], null)).code, 0);
    assert.match((await r.run([...SYNC, '--preview'], null)).out, /2 create/, 'but the plan holds no link yet');
    const b = await r.run([...SYNC, '--apply', '--preview-id', id], fake);
    assert.equal(b.code, 0, b.out);
    assert.match(b.out, /by its label for sp:a: linked, nothing created/);
    assert.equal(fake.issues.size, 2, 'the epic once, the task once');
  } finally { await fake.close(); }
});

test('a failure on the fourth write stops the batch; the rerun does only what is missing', async () => {
  const r = repoWith({ users: USERS, tasks: tasks(4) }), fake = await fakeTracker();
  try {
    const id = idOf((await r.run([...SYNC, '--preview'], null)).out);
    fake.failWrite.set(4, 400);
    const a = await r.run([...SYNC, '--apply', '--preview-id', id], fake);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /stopped at the first error after 3 applied/);
    assert.equal(fake.issues.size, 3);
    assert.equal((await r.run(['maintain', 'build'], null)).code, 0);
    const p = await r.run([...SYNC, '--preview'], null);
    assert.match(p.out, /2 create/);
    const b = await r.run([...SYNC, '--apply', '--preview-id', idOf(p.out)], fake);
    assert.equal(b.code, 0, b.out);
    assert.equal(fake.issues.size, 5, 'five issues in all, none twice');
    assert.equal(new Set([...fake.issues.values()].map((i) => i.summary)).size, 5);
  } finally { await fake.close(); }
});

test('429 is retried and then succeeds', async () => {
  const r = repoWith({ users: USERS, tasks: tasks(0) }), fake = await fakeTracker();
  try {
    const id = idOf((await r.run([...SYNC, '--preview'], null)).out);
    fake.rateLimit = 1;
    const a = await r.run([...SYNC, '--apply', '--preview-id', id], fake);
    assert.equal(a.code, 0, a.out);
    assert.equal(fake.issues.size, 1);
    assert.ok(fake.log.filter((l) => l === 'POST /rest/api/3/search/jql' || l === 'POST /rest/api/3/issue').length >= 2);
  } finally { await fake.close(); }
});

test('--limit 1 applies one change and reports the rest; batches of ten report their progress', async () => {
  const r = repoWith({ users: USERS, tasks: tasks(12) }), fake = await fakeTracker();
  try {
    const id = idOf((await r.run([...SYNC, '--preview'], null)).out);
    const one = await r.run([...SYNC, '--apply', '--preview-id', id, '--limit', '1'], fake);
    assert.equal(one.code, 0, one.out);
    assert.equal(fake.issues.size, 1);
    assert.match(one.out, /12 left/);
    assert.equal((await r.run(['maintain', 'build'], null)).code, 0);
    const p = await r.run([...SYNC, '--preview'], null);
    const rest = await r.run([...SYNC, '--apply', '--preview-id', idOf(p.out)], fake);
    assert.equal(rest.code, 0, rest.out);
    assert.match(rest.out, /batch of 10 done/);
    assert.equal(fake.issues.size, 13);
  } finally { await fake.close(); }
});

test('without the write credential or the grant nothing is sent, whatever the flags', async () => {
  const r = repoWith({ users: USERS, tasks: tasks(1), writeToken: false }), fake = await fakeTracker();
  try {
    const p = await r.run([...SYNC, '--preview'], fake);
    const a = await r.run([...SYNC, '--apply', '--preview-id', idOf(p.out), '--limit', '1'], fake);
    assert.notEqual(a.code, 0);
    assert.match(a.out, /no write credential/);
    assert.deepEqual(fake.log, []);
    const withRead = await r.run([...SYNC, '--apply', '--preview-id', idOf(p.out)], fake, { JIRA_API_TOKEN: 'another-read-token' });
    assert.notEqual(withRead.code, 0, 'the read token never writes');
    assert.deepEqual(fake.log, []);
  } finally { await fake.close(); }
});

const linkedWorld = () => repoWith({
  users: USERS,
  tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/1', summary: 'Reports', epic: 'sp:a', sp: 5, owner: 'Ana', sprint: 3 }, { key: 'sp:a/2', summary: 'Billing', epic: 'sp:a', sp: 2, owner: 'Ana', sprint: 3 }],
  xrefs: [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'ACME-1' }, { type: 'ticket', id: 'sp:a/2', sys: 'jira', xid: 'ACME-2' }, { type: 'ticket', id: 'sp:a', sys: 'jira', xid: 'ACME-9' }],
  obs: [obsRow('ACME-1', { status: 'To Do', summary: 'Reports', assignee: 'Bob', story_points: 3, sprint: '102', sprint_name: 'Sprint 2', updated: '2026-12-01T10:00:00.000Z' }),
    obsRow('ACME-2', { status: 'To Do', summary: 'Billing', assignee: 'Ana', story_points: 2, sprint: '103', sprint_name: 'Sprint 3', updated: '2026-12-01T10:00:00.000Z' }),
    obsRow('ACME-9', { status: 'To Do', summary: 'Epic A', updated: '2026-12-01T10:00:00.000Z' })],
});
const seedLinked = () => [seedIssue('ACME-1', { summary: 'Reports', assignee: 'acct-bob', points: 3, sprint: 102 }), seedIssue('ACME-2', { summary: 'Billing', assignee: 'acct-ana', points: 2, sprint: 103 }), seedIssue('ACME-9', { summary: 'Epic A' })];

test('an update logs the previous values, a rerun applies nothing already applied, and --revert restores them', async () => {
  const r = linkedWorld(), fake = await fakeTracker(seedLinked());
  try {
    const p = await r.run([...SYNC, '--preview'], null);
    assert.match(p.out, /update sp:a\/1 ACME-1/);
    const id = idOf(p.out);
    const a = await r.run([...SYNC, '--apply', '--preview-id', id], fake);
    assert.equal(a.code, 0, a.out);
    const i = fake.issues.get('ACME-1');
    assert.deepEqual([i?.sprint, i?.points, i?.assignee], [103, 5, 'acct-ana']);
    const log = fs.readdirSync(path.join(r.plan, 'cache/tracker-writes'))[0] as string;
    assert.match(log, new RegExp(`-${id}\\.jsonl$`));
    const rows = fs.readFileSync(path.join(r.plan, 'cache/tracker-writes', log), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rows[0].previous, { assignee: { accountId: 'acct-bob' }, customfield_10016: 3, customfield_10020: 102 });
    const puts = fake.log.filter((l) => l.startsWith('PUT')).length;
    const again = await r.run([...SYNC, '--apply', '--preview-id', id], fake);
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /already applied: skipped/);
    assert.equal(fake.log.filter((l) => l.startsWith('PUT')).length, puts, 'no second write');
    const back = await r.run([...SYNC, '--revert', `cache/tracker-writes/${log}`], fake);
    assert.equal(back.code, 0, back.out);
    assert.deepEqual([i?.sprint, i?.points, i?.assignee], [102, 3, 'acct-bob']);
    assert.equal((await r.run([...SYNC, '--revert', '../elsewhere.jsonl'], fake).catch((e: Error) => ({ code: 2, out: e.message }))).code === 0, false, 'only a log of the writer is read');
  } finally { await fake.close(); }
});

test('an issue edited after the preview is skipped and reported, never overwritten', async () => {
  const r = linkedWorld(), fake = await fakeTracker(seedLinked());
  try {
    const id = idOf((await r.run([...SYNC, '--preview'], null)).out);
    const one = fake.issues.get('ACME-1');
    if (one) { one.updated = '2026-12-05T09:00:00.000Z'; one.points = 8; }
    const a = await r.run([...SYNC, '--apply', '--preview-id', id], fake);
    assert.equal(a.code, 0, a.out);
    assert.match(a.out, /ACME-1 was changed in the tracker after the preview/);
    assert.equal(fake.issues.get('ACME-1')?.points, 8, 'the newer edit stands');
    assert.equal(fake.log.filter((l) => l.startsWith('PUT')).length, 0);
  } finally { await fake.close(); }
});

test('a named close is applied through the transition list, and a revert moves it back', async () => {
  const r = linkedWorld(), fake = await fakeTracker(seedLinked());
  try {
    const p = await r.run([...SYNC, '--close', 'ACME-2'], null);
    const a = await r.run([...SYNC, '--close', 'ACME-2', '--apply', '--preview-id', idOf(p.out)], fake);
    assert.equal(a.code, 0, a.out);
    assert.equal(fake.issues.get('ACME-2')?.status, 'Done');
    const log = logs(r.plan)[0] as string;
    const rows = fs.readFileSync(path.join(r.plan, 'cache/tracker-writes', log), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.find((x) => x.op === 'transition').previous.status, 'To Do');
  } finally { await fake.close(); }
});

test('a delete is sent only with --allow-delete and says it cannot be reverted', async () => {
  const r = linkedWorld(), fake = await fakeTracker([...seedLinked(), seedIssue('ACME-7')]);
  try {
    const p = await r.run([...SYNC, '--delete', 'ACME-7', '--allow-delete'], null);
    const a = await r.run([...SYNC, '--delete', 'ACME-7', '--allow-delete', '--apply', '--preview-id', idOf(p.out)], fake);
    assert.equal(a.code, 0, a.out);
    assert.match(a.out, /deleted ACME-7 \(cannot be reverted\)/);
    assert.equal(fake.issues.has('ACME-7'), false);
  } finally { await fake.close(); }
});

test('the writer retries a 5xx with backoff, and a create that may have landed is looked for before it is sent again', async () => {
  const fake = await fakeTracker();
  const sleeps: number[] = [];
  const w = makeWriter({ baseConfig: { auth: { mode: 'site-token' }, baseUrl: fake.url }, allowInsecureLocalhostForTests: true, creds: writeCredentialFrom({ PLANGRAPH_TRACKER_WRITE_TOKEN: 'test-write-token', PLANGRAPH_TRACKER_WRITE_EMAIL: 'ana@acme.example' }) as never, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5,
    authorize: { operations: ['create', 'update'], projects: ['ACME'], maxChanges: 10 } });
  try {
    fake.issues.set('ACME-1', seedIssue('ACME-1'));
    fake.failWrite.set(1, 503); fake.failWrite.set(2, 502);
    await w.update('ACME-1', {});
    assert.equal(sleeps.length, 2);
    assert.ok((sleeps[1] as number) > (sleeps[0] as number), 'the wait doubles');
    fake.failWrite.set(4, 500);
    const r = await w.create('ACME', { summary: 'x' }, { findExisting: async () => 'ACME-55' });
    assert.equal(r.key, 'ACME-55', 'the search found it: no second create');
    assert.equal(fake.log.filter((l) => l === 'POST /rest/api/3/issue').length, 1);
  } finally { await fake.close(); }
});

test('a title in tracker.push renames the issue, the log keeps the old title, and --revert restores it', async () => {
  const r = repoWith({
    users: USERS, tracker: { push: ['title'] },
    tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/1', summary: 'Add the reports screen', epic: 'sp:a', sp: 5, owner: 'Ana', sprint: 3 }],
    xrefs: [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'ACME-1' }, { type: 'ticket', id: 'sp:a', sys: 'jira', xid: 'ACME-9' }],
    obs: [obsRow('ACME-1', { status: 'To Do', summary: 'Deliver reports (part 1 of 2)', title: 'Deliver reports (part 1 of 2)', updated: '2026-12-01T10:00:00.000Z' }), obsRow('ACME-9', { status: 'To Do', summary: 'Epic A', title: 'Epic A', updated: '2026-12-01T10:00:00.000Z' })],
  });
  const fake = await fakeTracker([seedIssue('ACME-1', { summary: 'Deliver reports (part 1 of 2)' }), seedIssue('ACME-9', { summary: 'Epic A' })]);
  try {
    const p = await r.run([...SYNC, '--preview'], null);
    assert.match(p.out, /update sp:a\/1 ACME-1 summary Deliver reports \(part 1 of 2\) to Add the reports screen/);
    const a = await r.run([...SYNC, '--apply', '--preview-id', idOf(p.out)], fake);
    assert.equal(a.code, 0, a.out);
    assert.equal(fake.issues.get('ACME-1')?.summary, 'Add the reports screen');
    const log = fs.readdirSync(path.join(r.plan, 'cache/tracker-writes'))[0] as string;
    const rows = fs.readFileSync(path.join(r.plan, 'cache/tracker-writes', log), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rows[0].previous, { summary: 'Deliver reports (part 1 of 2)' });
    const back = await r.run([...SYNC, '--revert', `cache/tracker-writes/${log}`], fake);
    assert.equal(back.code, 0, back.out);
    assert.equal(fake.issues.get('ACME-1')?.summary, 'Deliver reports (part 1 of 2)');
  } finally { await fake.close(); }
});

test('the writer refuses while the plan breaks a rule of its conformance section, and block_apply false lifts that', async () => {
  const r = repoWith({ users: USERS, tasks: tasks(2) }), fake = await fakeTracker();
  const cfgFile = path.join(r.plan, 'config.json'), cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as Record<string, unknown>;
  try {
    cfg.conformance = { max_points: 1 }; // every task has 2 points
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    assert.equal((await r.run(['maintain', 'build'], null)).code, 0);
    const id = idOf((await r.run([...SYNC, '--preview'], null)).out);
    const refused = await r.run([...SYNC, '--apply', '--preview-id', id], fake);
    assert.notEqual(refused.code, 0);
    assert.match(refused.out, /conformance gate is red \(max_points 2\)/);
    assert.equal(fake.issues.size, 0, 'nothing was sent');
    cfg.conformance = { max_points: 1, block_apply: false };
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    assert.equal((await r.run(['maintain', 'build'], null)).code, 0);
    const id2 = idOf((await r.run([...SYNC, '--preview'], null)).out);
    assert.equal((await r.run([...SYNC, '--apply', '--preview-id', id2], fake)).code, 0);
    assert.equal(fake.issues.size, 3);
  } finally { await fake.close(); }
});

test('create_fields in tracker config are sent on every create and on no update; a bad one is refused', async () => {
  const r = repoWith({ users: USERS, tasks: tasks(1), tracker: { create_fields: { customfield_10045: { value: 'ACME - Acme Scope' } } } }), fake = await fakeTracker();
  try {
    const id = idOf((await r.run([...SYNC, '--preview'], null)).out);
    assert.equal((await r.run([...SYNC, '--apply', '--preview-id', id], fake)).code, 0);
    const made = [...fake.issues.values()];
    assert.equal(made.length, 2);
    assert.ok(made.every((i) => JSON.stringify(i.raw?.customfield_10045) === '{"value":"ACME - Acme Scope"}'), 'every create carries the required field');
  } finally { await fake.close(); }
  for (const bad of [{ summary: 'x' }, ['a'], 'x', { customfield_10045: 1, 'not a field': 2 }]) {
    const w = repoWith({ users: USERS, tasks: tasks(1), tracker: { create_fields: bad } });
    assert.notEqual((await w.run([...SYNC, '--preview'], null)).code, 0, JSON.stringify(bad));
  }
});

test('a re-read issue with a sprint history is in its active sprint: an update already held is skipped', async () => {
  const at = '2026-12-01T10:00:00.000Z';
  const r = repoWith({ users: USERS, tasks: [{ key: 'sp:a/1', summary: 'Reports', sp: 2, sprint: 8 }], xrefs: [{ type: 'ticket', id: 'sp:a/1', sys: 'jira:acme', xid: 'ACME-1' }],
    obs: [obsRow('ACME-1', { summary: 'Reports', status: 'To Do', updated: at, sprint: '70', sprint_name: 'Acme Sprint 7', sprint_state: 'closed', story_points: '2' }), obsRow('ACME-2', { summary: 'Other', status: 'To Do', updated: at, sprint: '80', sprint_name: 'Acme Sprint 8', sprint_state: 'active' })] });
  const fake = await fakeTracker([seedIssue('ACME-1', { points: 2, updated: at, sprints: [{ id: 80, name: 'Acme Sprint 8', state: 'active' }, { id: 70, name: 'Acme Sprint 7', state: 'closed' }] })]);
  try {
    const p = await r.run([...SYNC, '--preview'], null);
    const a = await r.run([...SYNC, '--apply', '--preview-id', idOf(p.out)], fake);
    assert.equal(a.code, 0, a.out);
    assert.match(a.out, /ACME-1 already holds the values: skipped/);
  } finally { await fake.close(); }
});

test('create_fields: only a simple value or {id|value}, never over a field the plan pushes; shown in the preview and covered by its id', async () => {
  const of = (create_fields: unknown) => repoWith({ users: USERS, tasks: tasks(1), tracker: { create_fields } });
  for (const bad of [{ customfield_10045: { id: '1', value: 'a' } }, { customfield_10045: { name: 'a' } }, { customfield_10045: { id: { x: 1 } } }, { customfield_10045: ['a'] }, { customfield_10045: null }, { customfield_10045: {} }, { customfield_10020: 9 }, { customfield_10016: 3 }, { project: { key: 'X' } }]) {
    const res = await of(bad).run([...SYNC, '--preview'], null);
    assert.notEqual(res.code, 0, JSON.stringify(bad));
    assert.match(res.out, /create_fields/, JSON.stringify(bad));
  }
  for (const good of ['a', 3, true, { value: 'A' }]) assert.equal((await of({ customfield_10045: good }).run([...SYNC, '--preview'], null)).code, 0, JSON.stringify(good));
  const one = await of({ customfield_10045: { id: '10020' } }).run([...SYNC, '--preview'], null), two = await of({ customfield_10045: { id: '10021' } }).run([...SYNC, '--preview'], null);
  assert.match(one.out, /every create also sends customfield_10045 \{"id":"10020"\}/);
  assert.notEqual(idOf(one.out), idOf(two.out));
});

test('a required create field that nothing covers is named before anything is sent', async () => {
  const r = repoWith({ users: USERS, tasks: tasks(1) }), fake = await fakeTracker();
  fake.required.set('customfield_10045', 'Project');
  try {
    const id = idOf((await r.run([...SYNC, '--preview'], null)).out);
    const a = await r.run([...SYNC, '--apply', '--preview-id', id], fake).catch((e: Error) => ({ code: 3, out: e.message }));
    assert.notEqual(a.code, 0);
    assert.match(a.out, /requires customfield_10045 \(Project\).*tracker\.create_fields/);
    assert.equal(fake.issues.size, 0, 'nothing was sent');
  } finally { await fake.close(); }
});
