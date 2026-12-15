// Git author refs are a keyed hash (HMAC-SHA256) of the email, not a plain hash: ENISA, Pseudonymisation techniques and best practices (Nov 2019),
// section 7.2 calls a plain cryptographic hash of an email address "a weak technique for pseudonymisation" (a dictionary attack is trivial) and
// section 7.3 gives the MAC with a securely stored key as the answer. The key lives in the user config directory, never in the repository.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emailRef } from '../lib/history/parse.ts';
import { pseudonymKey } from '../lib/history/key.ts';
import { ingestGit } from '../lib/history/git.ts';
import { readIdentityMap, writeIdentityMap } from '../lib/identity.ts';
import { readGitPeople } from '../lib/history/people.ts';
import { makeGit } from '../lib/gitsafe.ts';
import { makeRepo, ANA, T0 } from './helpers/gitrepo.ts';
import { outsideClaudeCode } from './helpers/outside-claude.ts';
import { KEY, OTHER_KEY } from './helpers/git-key.ts';
import type { Repo } from './helpers/gitrepo.ts';
import { assertMode, NO_POSIX } from './helpers/posix-mode.ts';

const tmps: string[] = [], repos: Repo[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); for (const r of repos) r.cleanup(); });
const tmp = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-pseudo-'))); tmps.push(d); return d; };
const NOW = new Date((T0 + 400 * 3600) * 1000);

test('emailRef is HMAC-SHA256 under the key, over the lowercased trimmed email, 16 hex; another key gives another ref', () => {
  const want = `git:${crypto.createHmac('sha256', KEY).update('ana@example.test').digest('hex').slice(0, 16)}`;
  assert.equal(emailRef('  Ana@Example.TEST ', KEY), want);
  assert.match(want, /^git:[0-9a-f]{16}$/);
  assert.notEqual(emailRef('ana@example.test', OTHER_KEY), want);
  assert.notEqual(want, plainRef('ana@example.test'), 'not the plain hash a dictionary can test');
});

const plainRef = (email: string): string => `git:${crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 16)}`; // the plain hash no file may hold

test('the key is created once in the config directory, 64 hex, mode 0600, and read back unchanged', () => {
  const home = tmp(), env = { ...outsideClaudeCode(), XDG_CONFIG_HOME: home, HOME: home };
  const a = pseudonymKey(env);
  assert.equal(a.note, null); assert.equal(a.key.length, 32);
  const f = path.join(home, 'plangraph', 'pseudonym.key');
  assertMode(f, 0o600);
  assert.match(fs.readFileSync(f, 'utf8').trim(), /^[0-9a-f]{64}$/);
  assert.deepEqual(pseudonymKey(env).key, a.key);
});

test('a malformed key file, a symlink and a config directory that cannot be used give a one-run key and say so; the bad file is never overwritten', () => {
  const home = tmp(), env = { ...outsideClaudeCode(), XDG_CONFIG_HOME: home, HOME: home }, dir = path.join(home, 'plangraph'), f = path.join(dir, 'pseudonym.key');
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, 'not a key', { mode: 0o600 });
  const bad = pseudonymKey(env);
  assert.match(bad.note ?? '', /pseudonym\.key.*not a 64 hex/); assert.equal(bad.key.length, 32);
  assert.equal(fs.readFileSync(f, 'utf8'), 'not a key');
  fs.rmSync(f); fs.writeFileSync(path.join(home, 'elsewhere'), 'a'.repeat(64)); fs.symlinkSync(path.join(home, 'elsewhere'), f);
  assert.match(pseudonymKey(env).note ?? '', /symbolic link|not a regular file/);
  const inside = pseudonymKey({ ...env, CLAUDECODE: '1', HOME: tmp() }); // inside Claude Code only the account's own directory is used: this one is not it
  assert.match(inside.note ?? '', /not stable|one run/i); assert.equal(inside.key.length, 32);
});

test('ingestGit stores no plain hash of an email anywhere, and keeps identity entries under the keyed ref', async () => {
  const r = makeRepo(); repos.push(r);
  r.commit({ files: { 'a.ts': '1\n' }, who: ANA });
  const dir = path.join(r.dir, '.plangraph'); fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  const old = plainRef(ANA.email), fresh = emailRef(ANA.email, KEY);
  writeIdentityMap(dir, { version: 1, byRef: { [fresh]: 'ana', 'jira:eco:Someone': 'someone' } });
  const ctx = { root: r.dir, dir, git: makeGit(r.dir), now: () => NOW, config: () => ({}), io: { out: () => {}, err: () => {} } } as never;
  await ingestGit(ctx, { key: KEY, identity: readIdentityMap(dir) });
  assert.deepEqual(readIdentityMap(dir).byRef, { [fresh]: 'ana', 'jira:eco:Someone': 'someone' });
  const rows = fs.readFileSync(path.join(dir, 'cache/git.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows[0].authors, [{ person: 'ana', share: 1 }]);
  for (const f of ['cache/git.jsonl', 'cache/git.cursor', 'cache/git-people.json', 'cache/identities.json']) assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes(old.slice(4)), `${f} holds the plain hash`);
  assert.deepEqual(Object.keys(readGitPeople(dir, KEY)), [fresh]);
  const again = await ingestGit(ctx, { key: KEY, identity: readIdentityMap(dir) });
  assert.equal(again.incremental, true);
  assert.deepEqual(readIdentityMap(dir).byRef, { [fresh]: 'ana', 'jira:eco:Someone': 'someone' });
});

test('a different key, or a cursor from before keys, makes the next run read the whole log and keeps no name from the old key', async () => {
  const r = makeRepo(); repos.push(r);
  r.commit({ files: { 'a.ts': '1\n' }, who: ANA });
  const dir = path.join(r.dir, '.plangraph'); fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  const ctx = { root: r.dir, dir, git: makeGit(r.dir), now: () => NOW, config: () => ({}), io: { out: () => {}, err: () => {} } } as never;
  await ingestGit(ctx, { key: KEY });
  const second = await ingestGit(ctx, { key: OTHER_KEY });
  assert.equal(second.incremental, false);
  assert.deepEqual(Object.keys(readGitPeople(dir, OTHER_KEY)), [emailRef(ANA.email, OTHER_KEY)]);
  assert.deepEqual(readGitPeople(dir, KEY), {}, 'a names file made under another key reads as empty');
});

test('a key path that is a directory, a file over 1 KiB, an unreadable file and a lost creation race each give a one-run key or the winner\'s key', { skip: NO_POSIX }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-key-')), env = { ...outsideClaudeCode(), XDG_CONFIG_HOME: home, HOME: home };
  try {
    const f = path.join(home, 'plangraph', 'pseudonym.key');
    fs.mkdirSync(f, { recursive: true });
    assert.match(pseudonymKey(env).note ?? '', /not a regular file/); // a directory
    fs.rmSync(f, { recursive: true });
    fs.writeFileSync(f, 'a'.repeat(2000), { mode: 0o600 });
    assert.match(pseudonymKey(env).note ?? '', /not a regular file of the expected size/); // too large
    fs.rmSync(f); fs.writeFileSync(f, 'a'.repeat(64), { mode: 0o000 });
    if (process.getuid?.() !== 0) assert.match(pseudonymKey(env).note ?? '', /cannot be read/); // unreadable
    fs.chmodSync(f, 0o600); fs.rmSync(f);
    // another run created the key between the check and the write: its key is used; and when it is gone again, a one-run key
    const real = fs.writeFileSync;
    const won = mock.method(fs, 'writeFileSync', (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => { real(file, data, { mode: 0o600 }); throw Object.assign(new Error('exists'), { code: 'EEXIST' }); });
    try { const k = pseudonymKey(env); assert.equal(k.note, null); assert.match(fs.readFileSync(f, 'utf8'), /^[0-9a-f]{64}\n$/); } finally { won.mock.restore(); }
    fs.rmSync(f);
    const lost = mock.method(fs, 'writeFileSync', () => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }); });
    try { assert.match(pseudonymKey(env).note ?? '', /could not be created/); } finally { lost.mock.restore(); }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
