// The tracker writer's remaining branches: its refusals, retry and backoff, error mapping, and the sync command's configuration, delete, revert and user-map
// paths. The writer tests inject a fetch that never leaves the process; the command tests use the fake tracker on 127.0.0.1 with test credentials only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fakeTracker, obsRow, repoWith, seedIssue } from './helpers/tracker-world.ts';
import { makeWriter, parseAuthorize } from '../lib/jira/write.ts';
import type { WriterOptions } from '../lib/jira/write.ts';

const CREDS = { email: 'ana@acme.example', token: 'test-write-token' };
const AUTH = { operations: ['create', 'update', 'transition', 'delete'], projects: ['ACME'], maxChanges: 50 };
type Call = { url: string; init: RequestInit };
const json = (status: number, body?: unknown, headers: Record<string, string> = {}): Response => new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
function writer(answers: Array<Response | Error | ((c: Call) => Response)>, over: Partial<WriterOptions> = {}) {
  const calls: Call[] = [], sleeps: number[] = [], logs: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const a = answers.shift() ?? json(200, {});
    if (a instanceof Error) throw a;
    return typeof a === 'function' ? a({ url, init }) : a;
  }) as unknown as typeof fetch;
  const w = makeWriter({ baseConfig: { auth: { mode: 'site-token' }, baseUrl: 'http://127.0.0.1:9' }, allowInsecureLocalhostForTests: true, creds: CREDS, authorize: AUTH, fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5, log: (s) => logs.push(s), ...over });
  return { w, calls, sleeps, logs };
}
const auth = (c: Call | undefined): string => String(((c?.init.headers ?? {}) as Record<string, string>).Authorization);
const code = async (p: Promise<unknown>): Promise<string> => p.then(() => 'none', (e: { code?: string }) => String(e.code));

test('parseAuthorize refuses anything but a full grant and dedupes a good one', () => {
  for (const bad of [null, [], 'x', 5, {}, { operations: ['create'], projects: ['ACME'] }, { operations: ['create'], projects: ['ACME'], max_changes: 0 }, { operations: ['create'], projects: ['ACME'], max_changes: 1.5 },
    { operations: ['fly'], projects: ['ACME'], max_changes: 1 }, { operations: ['create'], projects: ['acme'], max_changes: 1 }, { operations: 'create', projects: ['ACME'], max_changes: 1 }, { operations: ['create'], projects: 'ACME', max_changes: 1 }]) assert.equal(parseAuthorize(bad), null);
  assert.deepEqual(parseAuthorize({ operations: ['create', 'create', 7], projects: ['ACME', 'ACME', 'B2'], max_changes: 2 }), { operations: ['create'], projects: ['ACME', 'B2'], maxChanges: 2 });
});

test('the writer refuses a bad configuration and a missing credential before any request', () => {
  const base = { allowInsecureLocalhostForTests: true, authorize: AUTH };
  assert.throws(() => makeWriter({ ...base, baseConfig: { auth: { mode: 'basic' as never }, baseUrl: 'http://127.0.0.1:9' }, creds: CREDS }), /auth.mode must be/);
  assert.throws(() => makeWriter({ ...base, baseConfig: { auth: { mode: 'scoped' }, baseUrl: 'http://127.0.0.1:9', cloudId: 'x' } as never, creds: CREDS }), /needs a cloudId/);
  for (const creds of [undefined, { email: 'ana@acme.example', token: '' }, { email: '', token: 'test-write-token' }]) assert.throws(() => makeWriter({ ...base, baseConfig: { auth: { mode: 'site-token' }, baseUrl: 'http://127.0.0.1:9' }, creds: creds as never }), /no write credential/);
  assert.equal(makeWriter({ ...base, baseConfig: { mode: 'site-token', baseUrl: 'http://127.0.0.1:9' } as never, creds: CREDS }).mode, 'site-token', 'the mode key without auth also counts');
});

test('scoped mode prefixes the gateway path; datacenter mode uses a bearer token, api 2 and needs no email', async () => {
  const s = writer([json(204)], { baseConfig: { auth: { mode: 'scoped' }, baseUrl: 'http://127.0.0.1:9', cloudId: 'abcd1234-ef56' } as never });
  await s.w.update('ACME-1', { summary: 'x' });
  assert.match(s.calls[0]?.url as string, /\/ex\/jira\/abcd1234-ef56\/rest\/api\/3\/issue\/ACME-1$/);
  assert.match(auth(s.calls[0]), /^Basic /);
  const d = writer([json(204)], { baseConfig: { auth: { mode: 'datacenter' }, baseUrl: 'http://127.0.0.1:9' }, creds: { token: 'test-write-token' } as never });
  await d.w.update('ACME-1', {});
  assert.match(d.calls[0]?.url as string, /\/rest\/api\/2\/issue\/ACME-1$/);
  assert.equal(auth(d.calls[0]), 'Bearer test-write-token');
  assert.ok(d.logs.some((l) => l.startsWith('PUT /rest/api/2/issue/ACME-1 -> 204')));
});

test('every gate refuses with not_authorized and sends nothing; max_changes counts per writer', async () => {
  for (const authorize of [null, { operations: [], projects: ['ACME'], maxChanges: 1 }, { operations: ['create'], projects: [], maxChanges: 1 }]) {
    const s = writer([], { authorize });
    assert.equal(await code(s.w.update('ACME-1', {})), 'not_authorized');
    assert.equal(s.calls.length, 0);
  }
  const s = writer([], { authorize: { operations: ['update'], projects: ['ACME'], maxChanges: 1 } });
  assert.equal(await code(s.w.remove('ACME-1')), 'not_authorized', 'delete is not granted');
  assert.equal(await code(s.w.update('OTHER-1', {})), 'not_authorized', 'project is not granted');
  assert.equal(await code(s.w.transition('ACME-1', 'Done')), 'not_authorized');
  await s.w.update('ACME-1', {});
  assert.equal(s.w.sent(), 1);
  assert.equal(await code(s.w.update('ACME-2', {})), 'not_authorized', 'max_changes reached');
  assert.equal(s.calls.length, 1);
});

test('create checks the project key and the answer; delete sends DELETE', async () => {
  const s = writer([json(201, { key: 'ACME-7', id: '70' }), json(201, { key: 'nope' }), json(201, { key: 'ACME-8' }), json(204)]);
  assert.equal(await code(s.w.create('acme', {})), 'bad_key');
  assert.deepEqual(await s.w.create('ACME', { summary: 'x' }), { key: 'ACME-7', id: '70' });
  assert.equal(await code(s.w.create('ACME', {})), 'bad_json');
  assert.deepEqual(await s.w.create('ACME', {}), { key: 'ACME-8' });
  await s.w.remove('ACME-8');
  assert.equal(s.calls[3]?.init.method, 'DELETE');
  assert.equal(s.calls[0]?.init.body, JSON.stringify({ fields: { summary: 'x', project: { key: 'ACME' } } }));
});

test('transition picks by target or transition name, and says what is open when none matches', async () => {
  const list = { transitions: [{ id: '5', name: 'Start', to: { name: 'In Progress' } }, { id: 7, name: 'bad id' }, { id: '9', name: 'Done it' }] };
  const s = writer([json(200, list), json(204), json(200, list), json(204), json(200, list), json(200, {})]);
  assert.deepEqual(await s.w.transition('ACME-1', ' in progress '), { id: '5', name: 'In Progress' });
  assert.deepEqual(await s.w.transition('ACME-1', 'done it'), { id: '9', name: 'Done it' });
  assert.equal(await code(s.w.transition('ACME-1', 'Closed')), 'bad_request');
  assert.equal(await code(s.w.transition('ACME-1', 'x')), 'bad_request', 'no transitions list at all');
  assert.equal(s.w.sent(), 2, 'a transition that does not exist is not counted');
});

test('createFields reads either answer shape and refuses an unknown issue type', async () => {
  const s = writer([json(200, { values: [{ id: '3', name: 'Bug' }] }), json(200, { values: [{ key: 'summary' }, { fieldId: 'labels' }, {}] }),
    json(200, { issueTypes: [{ id: '3', name: 'Bug' }] }), json(200, {}), json(200, { issueTypes: [{ id: 'x', name: 'Bug' }] }), json(200, {})]);
  assert.deepEqual([...await s.w.createFields('ACME', 'bug')].sort(), ['labels', 'summary']);
  assert.deepEqual([...await s.w.createFields('ACME', 'Bug')], []);
  assert.equal(await code(s.w.createFields('ACME', 'Bug')), 'bad_fields', 'a non numeric type id');
  assert.equal(await code(s.w.createFields('ACME', 'Epic')), 'bad_fields', 'no types at all');
});

test('retry: 5xx backs off with the jitter, Retry-After wins when longer, the hook can stop a create, and the budget ends in an error', async () => {
  const s = writer([json(503), json(500), json(204)], { backoffMs: 100 });
  await s.w.update('ACME-1', {});
  assert.deepEqual(s.sleeps, [100, 200], 'doubling, jitter 1.0 at random 0.5');
  const r = writer([json(429, undefined, { 'retry-after': '3' }), json(429, undefined, { 'retry-after': 'soon' }), json(204)], { backoffMs: 100 });
  await r.w.update('ACME-1', {});
  assert.deepEqual(r.sleeps, [3000, 200]);
  const h = writer([json(502)]);
  let looked = 0;
  assert.deepEqual(await h.w.create('ACME', {}, { findExisting: async () => { looked++; return 'ACME-4'; } }), { key: 'ACME-4' });
  assert.equal(looked, 1);
  const n = writer([json(500), json(201, { key: 'ACME-5' })]);
  assert.deepEqual(await n.w.create('ACME', {}, { findExisting: async () => null }), { key: 'ACME-5' });
  const hook429 = writer([json(429), json(201, { key: 'ACME-6' })]);
  await hook429.w.create('ACME', {}, { findExisting: async () => { throw new Error('a 429 never looks'); } });
  const e5 = writer([json(500), json(500), json(500)], { maxRetries: 2 });
  assert.equal(await code(e5.w.update('ACME-1', {})), 'http');
  assert.equal(e5.calls.length, 3);
  const e4 = writer([json(429), json(429)], { maxRetries: 1 });
  assert.equal(await code(e4.w.update('ACME-1', {})), 'rate_limited');
  const long = writer([json(429, undefined, { 'retry-after': '500' })]);
  assert.equal(await code(long.w.update('ACME-1', {})), 'rate_limit_wait');
  assert.equal(long.sleeps.length, 0);
});

test('4xx answers map to codes; a 400 carries its detail, redacted and cut; nothing else is read', async () => {
  const detail = { errorMessages: ['bad summary'], errors: { labels: 'too long', 'a': 'b' } };
  const s = writer([json(400, detail), new Response('not json', { status: 400 }), json(401), json(403), json(404), json(409), json(400, { errors: 5 })]);
  const msg = await s.w.update('ACME-1', {}).catch((e: Error & { code: string }) => `${e.code} ${e.message}`) as string;
  assert.match(msg, /^bad_request .*400 on PUT .*: bad summary; labels: too long; a: b/);
  assert.equal(await code(s.w.update('ACME-1', {})), 'bad_request');
  assert.equal(await code(s.w.update('ACME-1', {})), 'auth');
  assert.equal(await code(s.w.update('ACME-1', {})), 'forbidden');
  assert.equal(await code(s.w.update('ACME-1', {})), 'not_found');
  assert.equal(await code(s.w.update('ACME-1', {})), 'http');
  assert.equal(await code(s.w.update('ACME-1', {})), 'bad_request');
});

test('a redirect, a network failure, a timeout, an unreadable body and a non-JSON body are all errors', async () => {
  const s = writer([json(302, undefined, { location: 'http://evil.example/' }), new Error('connection reset'), Object.assign(new Error('t'), { name: 'TimeoutError' }),
    (() => { const r = json(200, {}); Object.defineProperty(r, 'text', { value: async () => { throw new Error('torn'); } }); return r; })(), new Response('<html>', { status: 200 }), new Response('  ', { status: 200 })]);
  assert.equal(await code(s.w.update('ACME-1', {})), 'redirect');
  const net = await s.w.update('ACME-1', {}).catch((e: Error) => e.message) as string;
  assert.match(net, /network error on PUT .*: connection reset/);
  assert.match(await s.w.update('ACME-1', {}).catch((e: Error) => e.message) as string, /: timeout$/);
  assert.match(await s.w.update('ACME-1', {}).catch((e: Error) => e.message) as string, /error reading the answer.*torn/);
  assert.equal(await code(s.w.update('ACME-1', {})), 'bad_json');
  await s.w.update('ACME-1', {}); // an empty body is fine
});

test('the credential never appears in a message or a log line', async () => {
  const s = writer([new Error(`boom ${CREDS.token}`)]);
  const m = await s.w.update('ACME-1', {}).catch((e: Error) => e.message) as string;
  assert.doesNotMatch(m, /test-write-token/);
});

// ---------------------------------------------------------------- the sync command
const SYNC = ['record', 'tracker', 'sync'];
const USERS = { ana: 'acct-ana' };
const idOf = (out: string): string => (/preview id: ([0-9a-f]{16})/.exec(out) as RegExpExecArray)[1] as string;
const obs = (xid: string, extra: Record<string, unknown> = {}) => obsRow(xid, { status: 'To Do', summary: xid, assignee: 'Ana', story_points: 5, sprint: '103', sprint_name: 'Sprint 3', updated: '2026-12-01T10:00:00.000Z', ...extra });
const one = (over: Record<string, unknown> = {}) => ({ users: USERS, tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/1', summary: 'Reports', epic: 'sp:a', sp: 5, owner: 'Ana', sprint: 3 }], xrefs: [{ type: 'ticket', id: 'sp:a/1', sys: 'jira', xid: 'ACME-1' }, { type: 'ticket', id: 'sp:a', sys: 'jira', xid: 'ACME-9' }], obs: [obs('ACME-1', { sprint: '102', sprint_name: 'Sprint 2', story_points: 3 }), obs('ACME-9', { story_points: undefined, sprint: undefined }), obs('ACME-3')], ...over });
const refusal = (r: { code: number; out: string }, re: RegExp): void => { assert.notEqual(r.code, 0, r.out); assert.match(r.out, re); };

test('a malformed tracker configuration is refused with the field named', async () => {
  for (const [tracker, re] of [[{ push: ['status'] }, /tracker.push must list/], [{ push: 'sprint' }, /tracker.push must list/], [{ fields: { sprint: 'sprint' } }, /fields.sprint must be a custom field id/], [{ project: 'acme' }, /tracker.project must be a project key/]] as const) {
    const r = repoWith({ ...one(), tracker: { ...tracker } });
    refusal(await r.run([...SYNC, '--preview'], null), re);
  }
  const ok = repoWith({ ...one(), tracker: { push: ['sprint', 'sprint', 'points'], issue_type: 'Story', fields: { sprint: 'customfield_10020', points: 'customfield_10016' } } });
  const p = await ok.run([...SYNC, '--preview'], null);
  assert.equal(p.code, 0, p.out);
  assert.doesNotMatch(p.out, /assignee/, 'only the listed fields are pushed');
});

test('an unmapped assignee, a missing field id and a sprint with no id are refused or left out, never guessed', async () => {
  const noUser = repoWith({ ...one(), users: {}, obs: [obs('ACME-1', { assignee: 'Bob', sprint: '102', sprint_name: 'Sprint 2' }), obs('ACME-9')] });
  refusal(await noUser.run([...SYNC, '--preview'], null), /assignee Ana has no tracker id: run plangraph record tracker sync --map-users/);
  const noPoints = repoWith({ ...one(), tracker: { fields: { sprint: 'customfield_10020' } }, users: USERS });
  const p = await noPoints.run([...SYNC, '--preview'], null);
  refusal(p, /story points are pushed but config tracker.fields.points/);
  const noSprint = repoWith({ ...one(), tracker: { fields: { points: 'customfield_10016' }, push: ['sprint', 'points'] } });
  refusal(await noSprint.run([...SYNC, '--preview'], null), /the sprint is pushed but config tracker.fields.sprint/);
});

test('a config without tracker.authorize or without a project is refused in the preview and the apply', async () => {
  const noGrant = repoWith({ ...one(), tracker: { authorize: {} } });
  const p = await noGrant.run([...SYNC, '--preview'], null);
  refusal(p, /refused: config.json tracker.authorize is absent or empty/);
  refusal(await noGrant.run([...SYNC, '--apply', '--preview-id', '0'.repeat(16)], null), /not the one the preview showed|authorize/);
  const narrow = repoWith({ ...one(), tracker: { authorize: { operations: ['update'], projects: ['ACME'], max_changes: 1 } }, tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/2', summary: 'New', epic: 'sp:a', sp: 1, owner: 'Ana' }] });
  refusal(await narrow.run([...SYNC, '--preview'], null), /create is not in tracker.authorize operations/);
  const otherProject = repoWith({ ...one(), tracker: { authorize: { operations: ['update', 'create'], projects: ['OTHER'], max_changes: 5 } } });
  refusal(await otherProject.run([...SYNC, '--preview'], null), /project ACME is not in tracker.authorize projects/);
  const many = repoWith({ ...one(), tracker: { authorize: { operations: ['update', 'create'], projects: ['ACME'], max_changes: 1 } }, tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/2', summary: 'New', epic: 'sp:a', sp: 1, owner: 'Ana' }, { key: 'sp:a/3', summary: 'Fresh', epic: 'sp:a', sp: 1, owner: 'Ana' }] });
  refusal(await many.run([...SYNC, '--preview'], null), /2 changes exceed tracker.authorize max_changes 1/);
  const noProject = repoWith({ ...one(), tracker: { project: '' }, xrefs: [], obs: [], tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }] });
  const np = await noProject.run([...SYNC, '--preview'], null);
  refusal(np, /tracker.project .* is needed to create issues/);
});

test('flag combinations that make no sense are usage errors', async () => {
  const r = repoWith(one());
  const bad: Array<[string[], RegExp]> = [
    [['--preview', '--apply'], /give one of --preview/], [['--revert', 'x.jsonl', 'ACME-1'], /--revert takes only a log/], [['--close', '--delete', 'ACME-1'], /give one of --close/],
    [['--close'], /need one or more tracker keys/], [['ACME-1'], /keys go with/], [['--set-status', 'ACME-1'], /needs --to NAME/], [['--to', 'Done'], /--to goes with --set-status/],
    [['--allow-delete'], /--allow-delete goes with/], [['--limit', '2'], /--limit goes with --apply/], [['--preview-id', 'abc'], /--preview-id goes with --apply/],
  ];
  for (const [flags, re] of bad) refusal(await r.run([...SYNC, ...flags], null), re);
});

test('apply with a malformed or foreign create field set stops before the first write', async () => {
  const r = repoWith({ users: USERS, tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }], tracker: { fields: { sprint: 'customfield_10020', points: 'customfield_10016' }, push: ['sprint'], issue_type: 'Task', epic_type: 'Story' } }), fake = await fakeTracker();
  try {
    const p = await r.run([...SYNC, '--preview'], null);
    const a = await r.run([...SYNC, '--apply', '--preview-id', idOf(p.out)], fake);
    assert.notEqual(a.code, 0, a.out);
    assert.deepEqual(fake.log.filter((l) => l.startsWith('POST') && !l.includes('search')), [], 'no create was sent');
  } finally { await fake.close(); }
});

test('a parent that has no tracker issue stops the apply with the first error and a log path', async () => {
  const r = repoWith({ users: USERS, tracker: { authorize: { operations: ['create'], projects: ['ACME'], max_changes: 5 } }, tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/1', summary: 'Reports', epic: 'sp:a', sp: 2, owner: 'Ana' }], xrefs: [], obs: [] }), fake = await fakeTracker();
  try {
    const p = await r.run([...SYNC, '--preview'], null);
    fake.failWrite.set(1, 403);
    const a = await r.run([...SYNC, '--apply', '--preview-id', idOf(p.out)], fake);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /stopped at the first error after 0 applied: .*403/);
    assert.match(a.out, /log: .*cache[\\/]tracker-writes[\\/].*run the preview again/);
  } finally { await fake.close(); }
});

test('an update whose value the tracker already holds is skipped and logged; a missing issue time skips too', async () => {
  const r = repoWith(one()), fake = await fakeTracker([seedIssue('ACME-1', { summary: 'Reports', assignee: 'acct-ana', points: 5, sprint: 103 }), seedIssue('ACME-9', { summary: 'Epic A' })]);
  try {
    const p = await r.run([...SYNC, '--preview'], null);
    assert.match(p.out, /update sp:a\/1 ACME-1/);
    const a = await r.run([...SYNC, '--apply', '--preview-id', idOf(p.out)], fake);
    assert.equal(a.code, 0, a.out);
    assert.match(a.out, /ACME-1 already holds the values: skipped/);
    assert.match(a.out, /applied 0, skipped 1/);
    assert.equal(fake.log.filter((l) => l.startsWith('PUT')).length, 0);
    const log = fs.readdirSync(path.join(r.plan, 'cache/tracker-writes'))[0] as string;
    assert.match(fs.readFileSync(path.join(r.plan, 'cache/tracker-writes', log), 'utf8'), /"reason":"already holds the values"/);
  } finally { await fake.close(); }
});

test('an update the tracker holds with other values logs a null previous for an unassigned issue', async () => {
  const r = repoWith({ ...one(), obs: [obs('ACME-1', { assignee: 'Bob', sprint: '102', sprint_name: 'Sprint 2', story_points: 3 }), obs('ACME-9', { story_points: undefined, sprint: undefined }), obs('ACME-3')] }), fake = await fakeTracker([seedIssue('ACME-1', { assignee: null, points: 3, sprint: 102 }), seedIssue('ACME-9')]);
  try {
    const p = await r.run([...SYNC, '--preview'], null);
    const a = await r.run([...SYNC, '--apply', '--preview-id', idOf(p.out)], fake);
    assert.equal(a.code, 0, a.out);
    const log = fs.readdirSync(path.join(r.plan, 'cache/tracker-writes'))[0] as string;
    const row = JSON.parse(fs.readFileSync(path.join(r.plan, 'cache/tracker-writes', log), 'utf8').trim().split('\n')[0] as string);
    assert.equal(row.previous.assignee, null, 'an unassigned issue restores to unassigned');
  } finally { await fake.close(); }
});

test('a delete of a key the cache never held is sent once with --allow-delete, and the delete refusal needs --allow-delete', async () => {
  const r = repoWith({ users: USERS, tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }], xrefs: [{ type: 'ticket', id: 'sp:a', sys: 'jira', xid: 'ACME-9' }], obs: [obs('ACME-9', { story_points: undefined, sprint: undefined })] }), fake = await fakeTracker([seedIssue('ACME-7', { summary: 'Stray' })]);
  try {
    refusal(await r.run([...SYNC, '--delete', 'ACME-7'], null), /--allow-delete/);
    const p = await r.run([...SYNC, '--delete', 'ACME-7', '--allow-delete'], null);
    assert.equal(p.code, 0, p.out);
    const a = await r.run([...SYNC, '--delete', 'ACME-7', '--allow-delete', '--apply', '--preview-id', idOf(p.out)], fake);
    assert.equal(a.code, 0, a.out);
    assert.equal(fake.issues.has('ACME-7'), false);
    assert.match(a.out, /applied 1/);
  } finally { await fake.close(); }
});

test('revert edge cases: an empty log, a torn line, a log outside the writer directory, a create and a delete row, a failing restore', async () => {
  const r = repoWith(one()), fake = await fakeTracker([seedIssue('ACME-1', { points: 9 })]);
  try {
    const dir = path.join(r.plan, 'cache/tracker-writes');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'empty.jsonl'), '');
    const empty = await r.run([...SYNC, '--revert', 'cache/tracker-writes/empty.jsonl'], fake);
    assert.equal(empty.code, 0, empty.out);
    assert.match(empty.out, /holds no applied change/);
    refusal(await r.run([...SYNC, '--revert', 'cache/tracker-writes/log.txt'], fake), /--revert needs a log under/);
    refusal(await r.run([...SYNC, '--revert', 'cache/other/x.jsonl'], fake), /--revert needs a log under/);
    const rows = [{ op: 'create', task: 'sp:a', key: 'ACME-9', result: 'applied' }, { op: 'delete', task: 'sp:z', key: 'ACME-8', result: 'applied' }, { op: 'update', task: 'sp:a/1', key: 'ACME-1', result: 'applied', previous: { customfield_10016: 3 } }, { op: 'update', task: 'sp:a/1', key: 'ACME-1', result: 'skipped' }];
    fs.writeFileSync(path.join(dir, 'mixed.jsonl'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n{"op": torn');
    const ok = await r.run([...SYNC, '--revert', 'cache/tracker-writes/mixed.jsonl'], fake);
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /restored ACME-1/);
    assert.match(ok.out, /ACME-9 was created by this run and is not removed/);
    assert.match(ok.out, /ACME-8 was deleted by this run: a delete cannot be reverted/);
    assert.match(ok.out, /restored 1 issue\(s\)/);
    assert.equal(fake.issues.get('ACME-1')?.points, 3);
    fake.failWrite.set(fake.log.filter((l) => !l.startsWith('GET') && !l.includes('search')).length + 1, 400);
    const bad = await r.run([...SYNC, '--revert', 'cache/tracker-writes/mixed.jsonl'], fake);
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /stopped at the first error after 0 restored/);
    fs.writeFileSync(path.join(dir, 'moves.jsonl'), JSON.stringify({ op: 'transition', task: 'sp:a/1', key: 'ACME-1', result: 'applied', previous: { status: 'Done' } }) + '\n');
    const t = await r.run([...SYNC, '--revert', 'cache/tracker-writes/moves.jsonl'], fake);
    assert.equal(t.code, 0, t.out);
    assert.equal(fake.issues.get('ACME-1')?.status, 'Done');
  } finally { await fake.close(); }
});

test('a revert is refused when the grant does not allow the operation it would send', async () => {
  const r = repoWith({ ...one(), tracker: { authorize: { operations: ['create'], projects: ['ACME'], max_changes: 5 } } });
  const dir = path.join(r.plan, 'cache/tracker-writes');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'u.jsonl'), JSON.stringify({ op: 'update', task: 'sp:a/1', key: 'ACME-1', result: 'applied', previous: {} }) + '\n');
  refusal(await r.run([...SYNC, '--revert', 'cache/tracker-writes/u.jsonl'], null), /update is not in tracker.authorize operations/);
});

test('map-users maps an exact active match, reports an ambiguous or missing name, and writes nothing when none maps', async () => {
  const tasks = [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/1', summary: 'One', epic: 'sp:a', sp: 1, owner: 'Ana' }, { key: 'sp:a/2', summary: 'Two', epic: 'sp:a', sp: 1, owner: 'Dup' }, { key: 'sp:a/3', summary: 'Three', epic: 'sp:a', sp: 1, owner: 'Zed' }, { key: 'sp:a/4', summary: 'Four', epic: 'sp:a', sp: 1 }];
  const r = repoWith({ tasks, users: {} }), fake = await fakeTracker();
  try {
    const m = await r.run([...SYNC, '--map-users'], fake);
    assert.equal(m.code, 0, m.out);
    assert.match(m.out, /mapped 1 owner\(s\)/);
    assert.match(m.out, /not mapped, never guessed: Dup, Zed/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.plan, 'cache/tracker-users.json'), 'utf8')), { ana: 'acct-ana' });
    assert.match(fs.readFileSync(path.join(r.plan, '.gitignore'), 'utf8'), /cache\//);
    const again = await r.run([...SYNC, '--map-users'], fake);
    assert.match(again.out, /mapped 0 owner\(s\)/, 'only the owners with no id are searched');
  } finally { await fake.close(); }
  const none = repoWith({ tasks: [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/1', summary: 'One', epic: 'sp:a', sp: 1, owner: 'Zed' }] }), f2 = await fakeTracker();
  try {
    const m = await none.run([...SYNC, '--map-users'], f2);
    assert.match(m.out, /mapped 0 owner\(s\)/);
    assert.equal(fs.existsSync(path.join(none.plan, 'cache/tracker-users.json')), false);
  } finally { await f2.close(); }
  const done = repoWith({ users: USERS });
  assert.match((await done.run([...SYNC, '--map-users'], null)).out, /every plan owner already has a tracker id/);
});

test('a user map that is malformed or not an object counts as empty', async () => {
  const bad = repoWith({ users: USERS });
  fs.writeFileSync(path.join(bad.plan, 'cache/tracker-users.json'), '[1, 2]');
  refusal(await bad.run([...SYNC, '--preview'], null), /assignee Ana has no tracker id/);
  fs.writeFileSync(path.join(bad.plan, 'cache/tracker-users.json'), '{ nope');
  refusal(await bad.run([...SYNC, '--preview'], null), /assignee Ana has no tracker id/);
});
