// plangraph record tracker sync (preview) and the tracker writer: the change set, the preview, and every refusal. A fake tracker on 127.0.0.1 with test
// credentials; no real site and no real credential is ever used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fakeTracker, obsRow, repoWith, seedIssue } from './helpers/tracker-world.ts';
import { openStore } from '../lib/planstore.ts';
import { diffToTracker, ChangeError, taskLabel } from '../lib/tracker-changes.ts';
import type { DiffCfg, PlanTicket } from '../lib/tracker-changes.ts';
import { makeWriter, parseAuthorize } from '../lib/jira/write.ts';
import { makeClient } from '../lib/jira/client.ts';
import { writeCredentialFrom } from '../lib/jira/credentials.ts';

const USERS = { ana: 'acct-ana' };
const sprintObs = (xid: string, sprint: number, id: number, extra: Record<string, unknown> = {}) => obsRow(xid, { status: 'To Do', summary: xid, title: xid, assignee: 'Ana', story_points: 5, sprint: String(id), sprint_name: `Sprint ${sprint}`, updated: '2026-12-01T10:00:00.000Z', ...extra });

test('a tracker with none of the plan: preview sends no request, creates the epic first and prints a preview id', async () => {
  const r = repoWith({ users: USERS }), fake = await fakeTracker();
  try {
    const p = await r.run(['record', 'tracker', 'sync', '--preview'], fake);
    assert.equal(p.code, 0, p.out);
    assert.deepEqual(fake.log, [], 'preview sends nothing');
    const lines = p.out.split('\n').filter((l) => l.startsWith('create'));
    assert.equal(lines.length, 3);
    assert.match(lines[0] as string, /^create sp:a new/);
    assert.match(p.out, /parent sp:a/);
    assert.match(p.out, /sprint 3 of sp:a\/1 left out: no fetched tracker issue is in that sprint/);
    assert.match(p.out, /preview id: [0-9a-f]{16}/);
    assert.equal((await r.run(['record', 'tracker', 'sync'], fake)).out.includes('preview id'), true, 'preview is the default');
  } finally { await fake.close(); }
});

test('the owner and sprint come from the schedule when the ticket rows hold none (data format 6): sprint and assignee are pushed, an epic gets no assignee, a person is matched by the identity map', async () => {
  const r = repoWith({
    users: USERS, tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/1', summary: 'Reports', epic: 'sp:a', sp: 5 }],
    xrefs: [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'ACME-1' }, { type: 'ticket', id: 'sp:a', sys: 'jira', xid: 'ACME-9' }],
    obs: [sprintObs('ACME-1', 2, 102, { assignee: 'Bob Stone' }), sprintObs('ACME-2', 3, 103), obsRow('ACME-9', { status: 'To Do', summary: 'Epic A', updated: '2026-12-01T10:00:00.000Z' })],
  });
  openStore({ dir: r.plan, root: r.dir, now: () => new Date(1795305600 * 1000) }).writeKind('schedule', [{ version: 'current', key: 'sp:a', owner: 'Ana', sprint: 3 }, { version: 'current', key: 'sp:a/1', owner: 'Ana', sprint: 3 }] as never); // the schedule holds the owner and sprint; the ticket rows hold none
  assert.equal((await r.run(['maintain', 'build'], null)).code, 0);
  const fake = await fakeTracker();
  try {
    const p = await r.run(['record', 'tracker', 'sync', '--preview'], fake);
    assert.equal(p.code, 0, p.out);
    assert.match(p.out, /update sp:a\/1 ACME-1 .*sprint 2 to 3/);
    assert.match(p.out, /update sp:a\/1 ACME-1 .*assignee Bob Stone to Ana/);
    assert.doesNotMatch(p.out, /sp:a ACME-9/, 'an epic is not given an assignee or a sprint');
  } finally { await fake.close(); }
});

test('a linked task with a different sprint is an update with its before; status is never in a diff', async () => {
  const r = repoWith({
    users: USERS, xrefs: [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'ACME-1' }, { type: 'ticket', id: 'sp:a/2', sys: 'jira', xid: 'ACME-2' }, { type: 'ticket', id: 'sp:a', sys: 'jira', xid: 'ACME-9' }],
    obs: [sprintObs('ACME-1', 2, 102), sprintObs('ACME-2', 3, 103, { story_points: 2 }), obsRow('ACME-9', { status: 'To Do', summary: 'Epic A', updated: '2026-12-01T10:00:00.000Z' })],
  });
  const fake = await fakeTracker();
  try {
    const p = await r.run(['record', 'tracker', 'sync', '--preview'], fake);
    assert.equal(p.code, 0, p.out);
    assert.match(p.out, /update sp:a\/1 ACME-1 sprint 2 to 3/);
    assert.doesNotMatch(p.out, /sp:a\/2 ACME-2 /, 'the task that agrees has no change');
    assert.doesNotMatch(p.out, /status/);
    assert.deepEqual(fake.log, []);
  } finally { await fake.close(); }
});

test('a delete needs a named key and --allow-delete, and says it cannot be reverted', async () => {
  const r = repoWith({ users: USERS, obs: [sprintObs('ACME-5', 3, 103)] });
  const a = await r.run(['record', 'tracker', 'sync', '--delete'], null).catch((e: Error) => ({ code: 2, out: e.message }));
  assert.notEqual(a.code, 0);
  const b = await r.run(['record', 'tracker', 'sync', '--delete', 'ACME-5'], null);
  assert.notEqual(b.code, 0, b.out);
  assert.match(b.out, /--allow-delete/);
  const c = await r.run(['record', 'tracker', 'sync', '--delete', 'ACME-5', '--allow-delete'], null);
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /delete no plan task ACME-5 cannot be reverted/);
  assert.match(c.out, /cannot be reverted; use a tracker account without the delete permission/);
});

test('a task with a reopen proof and a Done tracker status yields a transition in the preview', async () => {
  const r = repoWith({ users: USERS, xrefs: [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'ACME-1' }], obs: [sprintObs('ACME-1', 3, 103, { status: 'Done' })], tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/1', summary: 'Reports', epic: 'sp:a', sp: 5, owner: 'Ana', sprint: 3 }] });
  const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, '../bin/plangraph'), 'record', 'reopen', 'sp:a/1', '--reason', 'code searched, not found'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null' } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(spawnSync(process.execPath, [path.join(import.meta.dirname, '../bin/plangraph'), 'maintain', 'build'], { cwd: r.dir, env: { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null' } }).status, 0);
  const p = await r.run(['record', 'tracker', 'sync', '--preview'], null);
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /transition sp:a\/1 ACME-1 status Done to To Do/);
});

test('--close-violators moves the issues check --links lists to close; --set-status names its own target', async () => {
  const r = repoWith({
    users: USERS, links: { strip: '\\(part \\d+ of \\d+\\)' }, xrefs: [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'ACME-1' }], tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/1', summary: 'Reports', epic: 'sp:a', sp: 5, owner: 'Ana', sprint: 3 }],
    obs: [sprintObs('ACME-1', 3, 103, { summary: 'Reports (part 1 of 2)', title: 'Reports (part 1 of 2)' }), sprintObs('ACME-2', 3, 103, { summary: 'Reports (part 2 of 2)', title: 'Reports (part 2 of 2)' })],
  });
  const p = await r.run(['record', 'tracker', 'sync', '--close-violators'], null);
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /transition no plan task ACME-2 status To Do to Done/);
  const s = await r.run(['record', 'tracker', 'sync', '--set-status', 'ACME-2', '--to', 'In Review'], null);
  assert.match(s.out, /status To Do to In Review/);
});

test('an operation outside tracker.authorize is refused: no preview id is printed', async () => {
  const r = repoWith({ users: USERS, tracker: { authorize: { operations: ['update'], projects: ['ACME'], max_changes: 5 } } });
  const p = await r.run(['record', 'tracker', 'sync', '--preview'], null);
  assert.equal(p.code, 1);
  assert.match(p.out, /refused: create is not in tracker.authorize operations/);
  assert.doesNotMatch(p.out, /preview id/);
  for (const [authorize, want] of [[{ operations: ['create'], projects: ['OTHER'], max_changes: 5 }, /project ACME is not in tracker.authorize projects/], [{ operations: ['create'], projects: ['ACME'], max_changes: 1 }, /max_changes 1/]] as const) {
    const q = repoWith({ users: USERS, tracker: { authorize } });
    assert.match((await q.run(['record', 'tracker', 'sync', '--preview'], null)).out, want);
  }
});

test('an absent or empty tracker.authorize refuses everything, whatever the flags', async () => {
  for (const tracker of [{ authorize: undefined }, { authorize: {} }, { authorize: { operations: [], projects: ['ACME'], max_changes: 5 } }, { authorize: { operations: ['create'], projects: ['ACME'] } }]) {
    const r = repoWith({ users: USERS, tracker }), fake = await fakeTracker();
    try {
      const p = await r.run(['record', 'tracker', 'sync', '--preview'], fake);
      assert.equal(p.code, 1, p.out);
      assert.match(p.out, /tracker.authorize is absent or empty/);
      const a = await r.run(['record', 'tracker', 'sync', '--apply', '--preview-id', 'whatever'], fake).catch((e: Error) => ({ code: 3, out: String(e.message) }));
      assert.notEqual(a.code, 0);
      assert.deepEqual(fake.log, [], 'no request at all');
    } finally { await fake.close(); }
  }
});

test('an assignee without a mapped tracker id is refused, never guessed', async () => {
  const r = repoWith({});
  const p = await r.run(['record', 'tracker', 'sync', '--preview'], null);
  assert.notEqual(p.code, 0, p.out);
  assert.match(p.out, /no tracker id/);
});

test('--map-users maps an exact, unique display name through a read-only search and refuses a doubled one', async () => {
  const r = repoWith({ tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/1', summary: 'Reports', epic: 'sp:a', sp: 5, owner: 'Ana' }, { key: 'sp:a/2', summary: 'Billing', epic: 'sp:a', sp: 2, owner: 'Dup' }] }), fake = await fakeTracker();
  try {
    const m = await r.run(['record', 'tracker', 'sync', '--map-users'], fake);
    assert.equal(m.code, 0, m.out);
    assert.match(m.out, /mapped 1 owner/);
    assert.match(m.out, /not mapped, never guessed: Dup/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.plan, 'cache/tracker-users.json'), 'utf8')), { ana: 'acct-ana' });
    assert.ok(fake.log.every((l) => l.startsWith('GET ')), fake.log.join(','));
    assert.match(fs.readFileSync(path.join(r.plan, '.gitignore'), 'utf8'), /cache\//);
  } finally { await fake.close(); }
});

test('the preview refuses while check --links has an unresolved match a create could duplicate', async () => {
  const r = repoWith({ users: USERS, obs: [sprintObs('ACME-7', 3, 103, { summary: 'Reports', title: 'Reports' })] });
  const p = await r.run(['record', 'tracker', 'sync', '--preview'], null);
  assert.notEqual(p.code, 0);
  assert.match(p.out, /not creating while check --links has unresolved matches/);
  const ok = repoWith({ users: USERS, links: { ignore: ['ACME-7'] }, obs: [sprintObs('ACME-7', 3, 103, { summary: 'Reports', title: 'Reports' })] });
  assert.equal((await ok.run(['record', 'tracker', 'sync', '--preview'], null)).code, 0);
});

// ---- the pure diff and the writer module
const T = (o: Partial<PlanTicket> & { key: string }): PlanTicket => ({ summary: o.key, epic: null, sp: null, owner: null, sprint: null, isEpic: !o.key.includes('/'), linked: null, ...o });
const CFG: DiffCfg = { push: ['sprint', 'assignee', 'points', 'parent'], project: 'ACME', issueType: 'Task', epicType: 'Epic', closed: new Set(['Done']), closeTo: 'Done', reopenTo: 'To Do', named: { close: [], setStatus: null, violators: [], closeViolators: false, deleteKeys: [], allowDelete: false } };
test('diffToTracker: tracker.push narrows the fields, an unknown tracker value is never diffed, a delete is refused without --allow-delete', () => {
  const plan = { tickets: [T({ key: 'sp:a', linked: 'ACME-9' }), T({ key: 'sp:a/1', epic: 'sp:a', sprint: 3, sp: 5, owner: 'Ana', linked: 'ACME-1' })], reopened: new Set<string>() };
  const states = new Map([['ACME-1', { key: 'ACME-1', summary: 's', status: 'To Do', assignee: 'Bob', points: 3, sprint: 2, updated: 'x' }]]);
  assert.deepEqual(diffToTracker(plan, states, { ...CFG, push: ['points'] }).map((c) => Object.keys(c.fields)), [['points']]);
  assert.deepEqual(diffToTracker(plan, new Map([['ACME-1', { key: 'ACME-1', summary: 's', status: 'To Do', assignee: 'Ana', points: undefined, sprint: undefined, updated: 'x' }]]), CFG), []);
  assert.throws(() => diffToTracker(plan, states, { ...CFG, named: { ...CFG.named, deleteKeys: ['ACME-1'] } }), ChangeError);
  assert.throws(() => diffToTracker(plan, states, { ...CFG, named: { ...CFG.named, close: ['not a key'] } }), ChangeError);
  assert.match(taskLabel('sp:a/1'), /^plangraph-id-[0-9a-f]{12}$/);
});

test('diffToTracker: closing the extra issues of a split task first zeroes their points; a closed extra is left alone; it needs points in tracker.push', () => {
  const plan = { tickets: [T({ key: 'sp:a/1', sp: 5, linked: 'ACME-1' })], reopened: new Set<string>() };
  const st = (key: string, status: string, points: number) => [key, { key, summary: 's', status, assignee: '', points, sprint: undefined, updated: 'x' }] as const;
  const states = new Map([st('ACME-1', 'Done', 5), st('ACME-2', 'To Do', 3), st('ACME-3', 'Done', 2)]);
  const named = { ...CFG.named, violators: ['ACME-2', 'ACME-3'], closeViolators: true, zeroExtraPoints: true, extraTask: new Map([['ACME-2', 'sp:a/1'], ['ACME-3', 'sp:a/1']]) };
  const out = diffToTracker(plan, states, { ...CFG, named });
  assert.deepEqual(out.map((c) => [c.op, c.key, JSON.stringify(c.fields), c.task]), [['update', 'ACME-2', '{"points":0}', 'sp:a/1'], ['transition', 'ACME-2', '{"status":"Done"}', '']]);
  assert.deepEqual(out[0]?.before, { points: 3, updated: 'x' });
  assert.ok(out.findIndex((c) => c.op === 'update') < out.findIndex((c) => c.op === 'transition'), 'the points are zeroed before the issue is closed');
  assert.throws(() => diffToTracker(plan, states, { ...CFG, push: ['sprint'], named }), ChangeError);
  assert.equal(diffToTracker(plan, states, { ...CFG, named: { ...named, zeroExtraPoints: false } }).filter((c) => c.op === 'update').length, 0);
});

test('the writer refuses by itself: no authorize, no credential, an operation or a project outside the grant, and a path off its allowlist', async () => {
  const fake = await fakeTracker();
  const base = { baseConfig: { auth: { mode: 'site-token' }, baseUrl: fake.url }, allowInsecureLocalhostForTests: true, fetchImpl: globalThis.fetch as never };
  try {
    const creds = writeCredentialFrom({ PLANGRAPH_TRACKER_WRITE_TOKEN: 'test-write-token', PLANGRAPH_TRACKER_WRITE_EMAIL: 'ana@acme.example' });
    assert.equal(writeCredentialFrom({ JIRA_API_TOKEN: 'test-read-token' }), null, 'the read token is never a write credential');
    assert.throws(() => makeWriter({ ...base, creds: undefined }), { code: 'no_credentials' });
    const none = makeWriter({ ...base, creds: creds as never, authorize: null });
    await assert.rejects(none.update('ACME-1', {}), { code: 'not_authorized' });
    const auth = parseAuthorize({ operations: ['update'], projects: ['ACME'], max_changes: 1 });
    const w = makeWriter({ ...base, creds: creds as never, authorize: auth });
    await assert.rejects(w.remove('ACME-1'), { code: 'not_authorized' });
    await assert.rejects(w.update('OTHER-1', {}), { code: 'not_authorized' });
    fake.issues.set('ACME-1', seedIssue('ACME-1'));
    await w.update('ACME-1', {});
    await assert.rejects(w.update('ACME-1', {}), /max_changes/);
    assert.equal(parseAuthorize({ operations: ['update'], projects: ['acme'], max_changes: 1 }), null);
    assert.equal(parseAuthorize({ operations: ['bogus'], projects: ['ACME'], max_changes: 1 }), null);
    assert.equal(parseAuthorize(undefined), null);
    assert.deepEqual(fake.log, ['PUT /rest/api/3/issue/ACME-1']);
  } finally { await fake.close(); }
});

test('the read-only client stays read-only: its writes are still blocked', async () => {
  const c = makeClient({ baseConfig: { auth: { mode: 'site-token' }, baseUrl: 'http://127.0.0.1:9' }, allowInsecureLocalhostForTests: true, creds: { email: 'ana@acme.example', token: 'test-read-token' } });
  for (const [m, p] of [['POST', '/rest/api/3/issue'], ['PUT', '/rest/api/3/issue/ACME-1'], ['DELETE', '/rest/api/3/issue/ACME-1'], ['POST', '/rest/api/3/issue/ACME-1/transitions']] as const) await assert.rejects(c.request(m, p, { body: {} }), { code: 'read_only' }, `${m} ${p}`);
});
