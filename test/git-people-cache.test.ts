// ingestGit also writes cache/git-people.json: `git:<email hash>` -> author name, mode 0600, never committed. The facts and the cursor stay free of names.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { emailRef } from '../lib/history/parse.ts';
import { ingestGit } from '../lib/history/git.ts';
import { readGitPeople } from '../lib/history/people.ts';
import { makeGit } from '../lib/gitsafe.ts';
import { makeRepo, ANA, BEN, T0 } from './helpers/gitrepo.ts';
import type { Repo } from './helpers/gitrepo.ts';
import { KEY } from './helpers/git-key.ts';
import { assertMode } from './helpers/posix-mode.ts';

const keep: Repo[] = [];
after(() => { for (const r of keep) r.cleanup(); });
const NOW = new Date((T0 + 400 * 3600) * 1000);
function ctxFor(repo: Repo) {
  const dir = path.join(repo.dir, '.plangraph'); fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  return { dir, ctx: { root: repo.dir, dir, git: makeGit(repo.dir), now: () => NOW, config: () => ({}), io: { out: () => {}, err: () => {} } } as never };
}
const mk = () => { const r = makeRepo(); keep.push(r); return r; };

test('the authors seen are written to git-people.json (0600) and no name reaches git.jsonl or git.cursor', async () => {
  const r = mk();
  r.commit({ files: { 'a.ts': '1\n' }, who: ANA });
  r.commit({ files: { 'a.ts': '2\n' }, who: BEN });
  const c = ctxFor(r);
  await ingestGit(c.ctx, { key: KEY });
  const f = path.join(c.dir, 'cache/git-people.json');
  assertMode(f, 0o600);
  assert.deepEqual(readGitPeople(c.dir), { [emailRef(ANA.email, KEY)]: 'Ana Lopez', [emailRef(BEN.email, KEY)]: 'Ben Ito' });
  const rest = fs.readFileSync(path.join(c.dir, 'cache/git.jsonl'), 'utf8') + fs.readFileSync(path.join(c.dir, 'cache/git.cursor'), 'utf8') + fs.readFileSync(f, 'utf8');
  assert.doesNotMatch(rest, /example\.test/, 'no email anywhere');
  assert.doesNotMatch(fs.readFileSync(path.join(c.dir, 'cache/git.jsonl'), 'utf8') + fs.readFileSync(path.join(c.dir, 'cache/git.cursor'), 'utf8'), /Ana|Ben/);
});

test('an incremental run keeps the earlier names, and a run on a cursor made before names existed re-reads the whole log', async () => {
  const r = mk();
  r.commit({ files: { 'a.ts': '1\n' }, who: ANA });
  const c = ctxFor(r);
  await ingestGit(c.ctx, { key: KEY });
  r.commit({ files: { 'a.ts': '2\n' }, who: BEN });
  const res = await ingestGit(c.ctx, { key: KEY });
  assert.equal(res.incremental, true);
  assert.deepEqual(Object.values(readGitPeople(c.dir)).sort(), ['Ana Lopez', 'Ben Ito']);
  fs.rmSync(path.join(c.dir, 'cache/git-people.json'));
  const again = await ingestGit(c.ctx, { key: KEY });
  assert.equal(again.incremental, false, 'no names file: the whole log is read again');
  assert.deepEqual(Object.values(readGitPeople(c.dir)).sort(), ['Ana Lopez', 'Ben Ito']);
});

test('a missing or malformed git-people.json reads as no names', () => {
  const r = mk(); const c = ctxFor(r);
  assert.deepEqual(readGitPeople(c.dir), {});
  fs.writeFileSync(path.join(c.dir, 'cache/git-people.json'), '{not json');
  assert.deepEqual(readGitPeople(c.dir), {});
  fs.writeFileSync(path.join(c.dir, 'cache/git-people.json'), JSON.stringify({ v: 1, names: { 'git:aaaaaaaaaaaaaaaa': 'Ok', 'not-a-ref': 'Bad', 'git:bbbbbbbbbbbbbbbb': 5 } }));
  assert.deepEqual(readGitPeople(c.dir), { 'git:aaaaaaaaaaaaaaaa': 'Ok' });
});
