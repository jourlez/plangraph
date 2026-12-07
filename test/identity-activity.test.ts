// Pairing by what people did: a git author whose commits name the tickets one Jira assignee holds is that assignee. No name and no email is needed,
// so it works when git shows handles. Thresholds: at least 5 hits, at least 60% of the author's hits, at least twice the runner-up.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pairByActivity, deriveGroups } from '../lib/identity.ts';
import { readGitActivity, keysOf } from '../lib/history/people.ts';
import { emailRef } from '../lib/history/parse.ts';
import { ingestGit } from '../lib/history/git.ts';
import { makeGit } from '../lib/gitsafe.ts';
import { makeRepo, ANA, BEN, T0 } from './helpers/gitrepo.ts';
import type { Repo } from './helpers/gitrepo.ts';
import { KEY } from './helpers/git-key.ts';

const G1 = 'git:1111111111111111', G2 = 'git:2222222222222222', G3 = 'git:3333333333333333';
const asg = new Map([['PRJ-1', 'jira:eco:Ann'], ['PRJ-2', 'jira:eco:Ann'], ['PRJ-3', 'jira:eco:Bob'], ['PRJ-4', 'jira:eco:Bob']]);

test('keysOf finds ticket keys in a message, once each, ignoring lowercase and version-like text', () => {
  assert.deepEqual(keysOf('PRJ-12 fix; refs PRJ-12, AB-7 and x-1 and v2-3 and PRJ-0099'), ['AB-7', 'PRJ-0099', 'PRJ-12']);
  assert.deepEqual(keysOf(''), []);
});

test('an author whose hits are mostly one assignee pairs with that assignee', () => {
  const l = pairByActivity({ [G1]: { 'PRJ-1': 4, 'PRJ-2': 4, 'PRJ-3': 1 }, [G2]: { 'PRJ-3': 3, 'PRJ-4': 3 } }, asg);
  assert.deepEqual(l.map((x) => [x.git, x.jira]), [[G1, 'jira:eco:Ann'], [G2, 'jira:eco:Bob']]);
});

test('too few hits, a weak share or a close runner-up pair nobody', () => {
  assert.deepEqual(pairByActivity({ [G1]: { 'PRJ-1': 4 } }, asg), []); // 4 < 5
  assert.deepEqual(pairByActivity({ [G1]: { 'PRJ-1': 3, 'PRJ-3': 3, 'PRJ-4': 1 } }, asg), []); // 3 vs 4: share 3/7 < 0.6
  assert.deepEqual(pairByActivity({ [G1]: { 'PRJ-1': 5, 'PRJ-3': 3 } }, asg), []); // share 5/8 = 0.625 but under twice the runner-up
  assert.deepEqual(pairByActivity({ [G1]: { 'ZZ-1': 9 } }, asg), []); // keys held by nobody known
});

test('deriveGroups: names pair first, then activity joins a git handle to the assignee, several handles to one person', () => {
  const obs = [{ ref: 'jira:eco:Ann Lee', display: 'Ann Lee' }, { ref: G1, display: 'annl' }, { ref: G2, display: 'annlee-work' }, { ref: G3, display: 'Bob Ray' }, { ref: 'jira:eco:Bob Ray', display: 'Bob Ray' }];
  const g = deriveGroups(obs, [{ git: G1, jira: 'jira:eco:Ann Lee', hits: 9, share: 1 }, { git: G2, jira: 'jira:eco:Ann Lee', hits: 7, share: 1 }]);
  const ann = g.find((x) => x.refs.includes('jira:eco:Ann Lee'));
  assert.deepEqual(ann?.refs, [G1, G2, 'jira:eco:Ann Lee']);
  assert.equal(ann?.conf, 'activity');
  assert.equal(ann?.name, 'Ann Lee');
  assert.equal(g.find((x) => x.refs.includes(G3))?.conf, 'name');
});

test('deriveGroups leaves a git handle alone when the activity points at a person who already has a different git name pairing conflict', () => {
  const obs = [{ ref: 'jira:eco:Ann Lee', display: 'Ann Lee' }, { ref: 'jira:eco:Bob Ray', display: 'Bob Ray' }, { ref: G1, display: 'Bob Ray' }];
  const g = deriveGroups(obs, [{ git: G1, jira: 'jira:eco:Ann Lee', hits: 9, share: 1 }]); // the name says Bob, the activity says Ann: no guess
  assert.ok(g.find((x) => x.refs.includes(G1))?.refs.includes('jira:eco:Bob Ray'));
  assert.equal(g.find((x) => x.refs.includes('jira:eco:Ann Lee'))?.refs.length, 1);
});

// ---- the git side: ingestGit counts the ticket keys each author hash names, and keeps no message text ----
const keep: Repo[] = [];
after(() => { for (const r of keep) r.cleanup(); });
test('ingestGit writes the ticket keys per author hash, no message text and no email', async () => {
  const r = makeRepo(); keep.push(r);
  r.commit({ files: { 'a.ts': '1\n' }, who: ANA, message: 'PRJ-1 first, secret words here' });
  r.commit({ files: { 'a.ts': '2\n' }, who: ANA, message: 'PRJ-1 and PRJ-2' });
  r.commit({ files: { 'a.ts': '3\n' }, who: BEN, message: 'no key in this one' });
  const dir = path.join(r.dir, '.plangraph'); fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  await ingestGit({ root: r.dir, dir, git: makeGit(r.dir), now: () => new Date((T0 + 400 * 3600) * 1000), config: () => ({}), io: { out: () => {}, err: () => {} } } as never, { key: KEY });
  assert.deepEqual(readGitActivity(dir), { [emailRef(ANA.email, KEY)]: { 'PRJ-1': 2, 'PRJ-2': 1 } });
  const text = fs.readFileSync(path.join(dir, 'cache/git-people.json'), 'utf8');
  assert.doesNotMatch(text, /secret|example\.test|no key/);
});
