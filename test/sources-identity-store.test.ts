// The identity side of a source run (lib/sources/identity-store.ts) and the rewrite of person ids in rows (lib/sources/rewrite.ts): ids an adapter gets before the grouping is
// known, the pass that groups them, the renames that follow a merge, and the rows that change with them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readHistory } from '../lib/history/index.ts';
import { historySink } from '../lib/sources/history-sink.ts';
import { UNATTRIBUTED, emptyIdentityState, identityStore, readIdentityState } from '../lib/sources/identity-store.ts';
import type { IdentityPolicy } from '../lib/sources/config.ts';
import { applyRenames } from '../lib/sources/rewrite.ts';
import { personRow, scrubber, unattributedRow } from '../lib/sources/insight-rows.ts';
import { SAMPLES } from './helpers/history-gen.ts';

const POLICY: IdentityPolicy = { storeIdentifiers: false, config: { domains: ['acme.example'] }, overrides: {} };
const ANA_GIT = { system: 'git', name: 'Ana Torres', email: 'ana.torres@acme.example' } as const;
const ANA_JIRA = { system: 'tracker', name: 'Ana Torres', id: 'acct-1', email: 'ana.torres@acme.example' } as const;
const BEN = { system: 'git', name: 'Ben Okafor', email: 'ben.okafor@acme.example' } as const;
const T1 = '2026-12-15T10:00:00.000Z', T2 = '2026-12-15T11:00:00.000Z';

test('person: an id per identity, stable for the same identity, a suffix for a second person of the same name', () => {
  const s = identityStore();
  const a = s.person(ANA_GIT), b = s.person(BEN), a2 = s.person({ system: 'git', name: 'Ana Torres', email: 'ANA.TORRES@acme.example' });
  assert.equal(a, 'person:ana-torres');
  assert.equal(b, 'person:ben-okafor');
  assert.equal(a2, a, 'the same identity (the email is compared without case) is the same person');
  const other = s.person({ system: 'git', name: 'Ana Torres', email: 'a.torres@elsewhere.example' });
  assert.equal(other, 'person:ana-torres-2', 'a different identity with the same name is not guessed to be the same person');
  assert.equal(s.person({ system: 'tracker', id: 'acct-9' }), 'person:acct-9', 'no name: the id, login or email local part names the slug');
  assert.equal(s.person({ system: 'git', email: 'dev+tag@acme.example' }), 'person:dev');
  for (const junk of [{ system: 'git' as const }, { system: 'git' as const, name: 'unknown' }, { system: 'git' as const, name: '  ' }]) assert.equal(s.person(junk), UNATTRIBUTED);
  assert.equal(s.state().unattributed, true);
});

test('pass: identities that are one person get one person; the ids that changed are renames; a second pass renames nothing', () => {
  const s = identityStore();
  const p1 = s.person(ANA_GIT), p2 = s.person(ANA_JIRA), pb = s.person(BEN);
  assert.deepEqual([p1, p2, pb], ['person:ana-torres', 'person:ana-torres-2', 'person:ben-okafor']);
  const pass = s.pass(POLICY);
  assert.equal(pass.persons.size, 2);
  assert.deepEqual([...pass.persons.keys()].sort(), ['person:ana-torres', 'person:ben-okafor']);
  assert.deepEqual([...pass.renames], [['person:ana-torres-2', 'person:ana-torres']]);
  assert.deepEqual(pass.split, []);
  // the grouping is remembered: the next run's adapters get the final ids at once
  const again = identityStore(readIdentityState(JSON.parse(JSON.stringify(s.state()))));
  assert.equal(again.person(ANA_JIRA), 'person:ana-torres');
  assert.equal(again.person(ANA_GIT), 'person:ana-torres');
  const second = again.pass(POLICY);
  assert.equal(second.renames.size, 0);
  assert.deepEqual([...second.persons.keys()], [...pass.persons.keys()]);
});

test('pass: a later observation can join two people who were apart (their old ids are renames); a human override that parts one person leaves the shared id alone and says so', () => {
  const s = identityStore();
  assert.equal(s.person({ system: 'git', name: 'A. Torres', email: 'atorres@acme.example' }), 'person:a-torres');
  assert.equal(s.person({ system: 'tracker', name: 'Zed Other', id: 'z' }), 'person:zed-other');
  assert.equal(s.pass(POLICY).persons.size, 2);
  // a directory account has the address of the first and the name of the second: all three are one person
  const joined = identityStore(readIdentityState(s.state()));
  assert.equal(joined.person({ system: 'directory', name: 'Zed Other', email: 'atorres@acme.example', id: 'z' }), 'person:zed-other-2');
  const pass = joined.pass(POLICY);
  assert.deepEqual([...pass.persons.keys()], ['person:zed-other']);
  assert.deepEqual([...pass.renames].sort(), [['person:a-torres', 'person:zed-other'], ['person:zed-other-2', 'person:zed-other']]);
  assert.deepEqual(pass.split, []);
  // one person, then a human says two of the identities are different people: the shared id cannot be told apart in the rows
  const one = identityStore();
  one.person({ system: 'git', name: 'Ana Torres', email: 'ana@acme.example' });
  one.person({ system: 'tracker', name: 'Ana Torres', id: 't1' });
  assert.equal(one.pass(POLICY).persons.size, 1);
  const apart = identityStore(readIdentityState(one.state())).pass({ ...POLICY, overrides: { keepSeparate: [['ana@acme.example', 't1']] } });
  assert.equal(apart.persons.size, 2);
  assert.deepEqual(apart.split, ['person:ana-torres']);
  assert.equal(apart.renames.size, 0, 'rows that name a shared id are not rewritten for either person');
});

test('a state that is not ours reads as empty; a good one survives a round trip with every field cleaned', () => {
  for (const junk of [null, 5, 'x', [], {}, { v: 2, observations: [] }, { v: 1 }, { v: 1, observations: 'x' }]) assert.deepEqual(readIdentityState(junk), emptyIdentityState());
  const s = readIdentityState({ v: 1, observations: [{ system: 'git', name: 'N', email: 7 }, { system: 'nope', name: 'x' }, null, { system: 'directory', login: 'l' }], resolved: { 'git:n': 'n', 'x': 'Bad Slug', y: 5 } });
  assert.deepEqual(s.observations, [{ system: 'git', name: 'N' }, { system: 'directory', login: 'l' }]);
  assert.deepEqual({ ...s.resolved }, { 'git:n': 'n' });
});

test('person rows: identifiers only under the policy; the default policy replaces every identifier in names, aliases and refs by a hash', () => {
  const s = identityStore();
  s.person({ system: 'git', email: 'zed@acme.example' }); // no name: the display name falls back to the identity key, which holds the address
  s.person(ANA_GIT); s.person(ANA_JIRA);
  const pass = s.pass(POLICY), scrub = scrubber(s.state().observations);
  const rows = [...pass.persons].map(([id, p]) => personRow(id, p, POLICY, scrub));
  assert.doesNotMatch(JSON.stringify(rows), /@acme\.example|acct-1/);
  const ana = rows.find((r) => r.display_name === 'Ana Torres');
  assert.equal(ana?.identifiers, undefined);
  assert.deepEqual(((ana as unknown as { x: Record<string, unknown> }).x)['identity.systems'], ['git', 'tracker']);
  const open = personRow('person:ana-torres', pass.persons.get('person:ana-torres') as never, { ...POLICY, storeIdentifiers: true }, scrub);
  assert.ok((open.identifiers as unknown[]).length >= 2);
  assert.equal(scrub('see ana.torres@acme.example and ANA.TORRES@ACME.EXAMPLE'), scrub('see ana.torres@acme.example and ana.torres@acme.example'), 'case does not change the token');
  assert.equal(unattributedRow(UNATTRIBUTED).display_name, 'Unattributed');
});

test('pass: a person with no name gets an id made of a hash when identifiers are not stored; an id that exists already stays, whatever its form', () => {
  const zed = { system: 'git', email: 'zed@acme.example' } as const, KEY = 'git:zed@acme.example', OLD = 'git-zed-acme-example';
  const ids = (s: ReturnType<typeof identityStore>, policy = POLICY, stored?: ReadonlySet<string>): string[] => [...s.pass(policy, stored).persons.keys()];
  const fresh = identityStore(); fresh.person(zed);
  const [hashed] = ids(fresh);
  assert.match(hashed as string, /^person:git-[0-9a-f]{8}$/);
  assert.equal(fresh.person(zed), hashed, 'rows of the next run name the same id');
  assert.deepEqual(ids(identityStore(readIdentityState(fresh.state()))), [hashed]);
  const open = identityStore(); open.person(zed);
  assert.deepEqual(ids(open, { ...POLICY, storeIdentifiers: true }), [`person:${OLD}`], 'with identifiers stored the id is as before');
  // an id from before: known from the cache, or only from the graph
  const cached = identityStore({ v: 1, observations: [zed], resolved: { [KEY]: OLD } });
  assert.deepEqual([cached.person(zed), ids(cached)], [`person:${OLD}`, [`person:${OLD}`]]);
  const lost = identityStore(); lost.person(zed);
  assert.deepEqual(ids(lost, POLICY, new Set([`person:${OLD}`])), [`person:${OLD}`]);
  // another address of the same spelling is a new person: it never takes the id of the first
  const second = { system: 'git', email: 'zed.acme@example' } as const;
  const two = identityStore({ v: 1, observations: [zed], resolved: { [KEY]: OLD } }); two.person(second);
  const pass = two.pass(POLICY, new Set([`person:${OLD}`]));
  assert.equal(pass.persons.get(`person:${OLD}`)?.refs[0], KEY);
  assert.equal([...pass.persons.keys()].filter((i) => /^person:git-[0-9a-f]{8}$/.test(i)).length, 1);
  // two from before with one spelling keep their numbers
  const pair = identityStore({ v: 1, observations: [zed, second], resolved: { [KEY]: `${OLD}-2`, 'git:zed.acme@example': OLD } });
  assert.deepEqual([...pair.pass(POLICY).persons].map(([i, p]) => [i, p.refs[0]]), [[`person:${OLD}`, 'git:zed.acme@example'], [`person:${OLD}-2`, KEY]]);
  // the same address seen by a second system joins the person and does not move the id; a name does, as for everybody
  const joined = identityStore(readIdentityState(fresh.state())); joined.person({ system: 'directory', email: 'zed@acme.example' });
  assert.deepEqual(ids(joined), [hashed]);
  joined.person({ system: 'git', name: 'Zed Moss', email: 'zed@acme.example' });
  const named = joined.pass(POLICY);
  assert.deepEqual([[...named.persons.keys()], named.renames.get(hashed as string)], [['person:zed-moss'], 'person:zed-moss']);
});

// ---------------------------------------------------------------------------------------------------------------- rewrite
const graph = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-rewrite-')); fs.writeFileSync(path.join(d, 'format.json'), '{}'); return d; };
const draft = (kind: string, over: Record<string, unknown> = {}): never => { const { seen: _s, first_seen: _f, h: _h, ...rest } = SAMPLES[kind] as Record<string, unknown>; return { ...rest, ...over } as never; };
const put = (dir: string, kind: string, rows: unknown[]) => historySink(dir, { mergeKinds: [] }).put(kind, rows as never, { seen: T1, source: 's', unit: 'u', complete: false });

test('applyRenames: every place a person id stands is rewritten, lists are folded, an edge moves to its new id, gone rows and people are left alone', async () => {
  const dir = graph(), sink = historySink(dir, { mergeKinds: [] });
  const repo = { ...(draft('repo') as Record<string, unknown>), contributors: [{ person: 'person:a', commits: 3, first: '2020-01-01T00:00:00.000Z', last: '2020-02-01T00:00:00.000Z' }, { person: 'person:b', commits: 4, first: '2019-01-01T00:00:00.000Z', last: '2020-03-01T00:00:00.000Z' }, { person: 'person:c', commits: 1 }] };
  await put(dir, 'repo', [repo]);
  await put(dir, 'commit_ref', [draft('commit_ref', { author: 'person:b', x: { 'git.committer': 'person:b', 'git.note': 'person:b is a string, not a reference' } })]);
  await put(dir, 'work_item', [draft('work_item', { assignee: 'person:b', reporter: 'person:c', watchers: ['person:a', 'person:b', 'person:c'] })]);
  const owns = draft('edge', { id: 'owns|person:b|repo-x', type: 'owns', from: 'person:b', to: 'repo-x' });
  await put(dir, 'edge', [owns]);
  await put(dir, 'person', [draft('person', { id: 'person:b' })]);
  const goneItem = draft('work_item', { id: 'jira:ST-1', key: 'ST-1', assignee: 'person:b' });
  await put(dir, 'work_item', [goneItem]);
  await sink.markGone('work_item', ['jira:ST-1'], T2);

  const res = await applyRenames(dir, sink, new Map([['person:b', 'person:a']]), T2);
  assert.deepEqual(res, { rows: 4, edges: 1 });
  const row = (kind: string, id?: string): Record<string, any> => readHistory(dir, kind).find((r) => id === undefined || r.id === id) as Record<string, any>;
  assert.deepEqual(row('repo').contributors, [{ person: 'person:a', commits: 7, first: '2019-01-01T00:00:00.000Z', last: '2020-03-01T00:00:00.000Z' }, { person: 'person:c', commits: 1 }]);
  assert.equal(row('commit_ref').author, 'person:a');
  assert.equal(row('commit_ref').x['git.committer'], 'person:a');
  assert.equal(row('commit_ref').x['git.note'], 'person:b is a string, not a reference', 'only a value that IS a person id is replaced');
  assert.equal(row('work_item', 'jira:ST-5469').assignee, 'person:a');
  assert.deepEqual(row('work_item', 'jira:ST-5469').watchers, ['person:a', 'person:c']);
  const edges = readHistory(dir, 'edge') as Array<Record<string, any>>;
  assert.equal(edges.find((e) => e.id === 'owns|person:a|repo-x')?.from, 'person:a');
  assert.equal(typeof edges.find((e) => e.id === 'owns|person:b|repo-x')?.gone, 'string', 'the old edge is marked gone, not deleted');
  assert.equal(row('person', 'person:b').gone, undefined, 'the person rows are the caller\'s');
  assert.equal(row('work_item', 'jira:ST-1').assignee, 'person:b', 'a gone row is history and stays as it was');
  assert.deepEqual(await applyRenames(dir, sink, new Map([['person:b', 'person:a']]), T2), { rows: 0, edges: 0 }, 'a second application finds nothing to change');
  assert.deepEqual(await applyRenames(dir, sink, new Map(), T2), { rows: 0, edges: 0 });
});

test('applyRenames: renames apply at once, so two ids may swap', async () => {
  const dir = graph(), sink = historySink(dir, { mergeKinds: [] });
  await put(dir, 'work_item', [draft('work_item', { assignee: 'person:x', reporter: 'person:y' })]);
  await applyRenames(dir, sink, new Map([['person:x', 'person:y'], ['person:y', 'person:x']]), T2);
  const wi = readHistory(dir, 'work_item')[0] as Record<string, any>;
  assert.equal(wi.assignee, 'person:y');
  assert.equal(wi.reporter, 'person:x');
});

test('a person with no name is named by the first identifier that has a usable value: login, then the local part of the address (without a tag), then the id', () => {
  const s = identityStore();
  assert.equal(s.person({ system: 'tracker', name: 'n/a', login: 'Ana-L', email: 'x@acme.example' }), 'person:ana-l', 'a junk name falls back to the login');
  assert.equal(s.person({ system: 'git', name: 'none', email: 'ben+work@acme.example' }), 'person:ben');
  assert.equal(s.person({ system: 'tracker', name: 'null', email: 'not-an-address', id: 'acct-42' }), 'person:acct-42', 'an address with no @ is skipped for the id');
  assert.equal(s.person({ system: 'tracker', name: 'undefined', login: 'Ana-L' }), 'person:ana-l', 'the login is compared without case: the same identity');
  assert.equal(s.person({ system: 'directory', login: 'Dir-1', id: 'obj-1' }), 'person:dir-1');
  assert.match(s.person({ system: 'git', name: 'none', email: '+tag@acme.example' }), /^person:[a-z0-9-]+$/, 'nothing usable to name the person: still a valid id');
});

test('the state keeps the unattributed mark and the observations in a fixed order, whatever the order they were seen in', () => {
  const s = identityStore();
  s.person({ system: 'git', name: 'Zed Last', email: 'zed@acme.example' });
  s.person({ system: 'git', name: 'Ana First', email: 'ana@acme.example' });
  s.person({ system: 'git', name: 'unknown' });
  const state = s.state();
  assert.equal(state.unattributed, true);
  const again = identityStore(readIdentityState(JSON.parse(JSON.stringify(state))));
  assert.equal(again.state().unattributed, true, 'the mark survives a round trip');
  assert.deepEqual(again.state(), state);
  const reversed = identityStore();
  reversed.person({ system: 'git', name: 'unknown' });
  reversed.person({ system: 'git', name: 'Ana First', email: 'ana@acme.example' });
  reversed.person({ system: 'git', name: 'Zed Last', email: 'zed@acme.example' });
  assert.deepEqual(reversed.state().observations, state.observations, 'the same observations give the same state in any order');
});

test('pass: an observation that was kept from an earlier run but never asked for in this one has no old id, so it is no rename', () => {
  const stored = identityStore();
  stored.person({ system: 'directory', name: 'Dana Reyes', login: 'dreyes', id: 'obj-7', email: 'dana.reyes@acme.example' });
  const resumed = identityStore({ v: 1, observations: stored.state().observations, resolved: {} });
  const pass = resumed.pass(POLICY);
  assert.deepEqual([...pass.persons.keys()], ['person:dana-reyes']);
  assert.equal(pass.renames.size, 0);
  assert.deepEqual(pass.split, []);
  assert.equal(pass.unattributed, false);
  // and the identifiers it kept are what the next run hands out
  assert.equal(identityStore(readIdentityState(resumed.state())).person({ system: 'directory', name: 'Dana Reyes', login: 'dreyes', id: 'obj-7', email: 'dana.reyes@acme.example' }), 'person:dana-reyes');
});

test('a blank or oversized field counts as absent in the stored observation', () => {
  const s = identityStore();
  assert.equal(s.person({ system: 'git', name: 'Sam Lee', email: '   ', login: '', id: 'x'.repeat(301) }), 'person:sam-lee');
  assert.deepEqual(s.state().observations, [{ system: 'git', name: 'Sam Lee' }]);
});

test('applyRenames: when two contributor entries fold into one, a date the first lacks is taken from the entry that has it', async () => {
  const dir = graph(), sink = historySink(dir, { mergeKinds: [] });
  const repo = { ...(draft('repo') as Record<string, unknown>), contributors: [{ person: 'person:a', commits: 1 }, { person: 'person:b', commits: 2, first: '2020-01-01T00:00:00.000Z', last: '2020-02-01T00:00:00.000Z' }, { person: 'person:b', commits: 3, first: '2021-01-01T00:00:00.000Z', last: '2019-01-01T00:00:00.000Z' }, { person: 'person:c', commits: 4 }, { person: 'person:d', commits: 5, last: '2018-01-01T00:00:00.000Z' }, { person: 'person:d', commits: 5, first: '2017-01-01T00:00:00.000Z' }] };
  await put(dir, 'repo', [repo]);
  const res = await applyRenames(dir, sink, new Map([['person:b', 'person:a'], ['person:d', 'person:c']]), T2);
  assert.deepEqual(res, { rows: 1, edges: 0 });
  const [row] = readHistory(dir, 'repo') as Array<Record<string, any>>;
  assert.deepEqual(row?.contributors, [
    { person: 'person:a', commits: 6, first: '2020-01-01T00:00:00.000Z', last: '2020-02-01T00:00:00.000Z' },
    { person: 'person:c', commits: 14, first: '2017-01-01T00:00:00.000Z', last: '2018-01-01T00:00:00.000Z' },
  ], 'counts add up; the earliest first and the latest last win; a date the first entry lacked is the other\'s');
});

test('applyRenames: an edge that would collide with an existing edge under its new id is written once, and the rows that name nobody renamed are untouched', async () => {
  const dir = graph(), sink = historySink(dir, { mergeKinds: [] });
  await put(dir, 'edge', [draft('edge', { id: 'owns|person:a|repo-x', type: 'owns', from: 'person:a', to: 'repo-x' }), draft('edge', { id: 'owns|person:b|repo-x', type: 'owns', from: 'person:b', to: 'repo-x' }), draft('edge', { id: 'owns|person:q|repo-y', type: 'owns', from: 'person:q', to: 'repo-y' })]);
  const res = await applyRenames(dir, sink, new Map([['person:b', 'person:a']]), T2);
  assert.deepEqual(res, { rows: 1, edges: 1 });
  const edges = readHistory(dir, 'edge') as Array<Record<string, any>>;
  assert.equal(edges.filter((e) => e.gone === undefined).length, 2, 'the live edges are the merged one and the untouched one');
  assert.equal(typeof edges.find((e) => e.id === 'owns|person:b|repo-x')?.gone, 'string');
});
