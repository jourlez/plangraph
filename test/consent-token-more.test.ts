// The consent token (lib/consent/token.ts) on the paths its main test does not reach: a config directory Claude Code refuses, the sweep of old
// entries, a write that fails, hand-made token files that are damaged, in the future, oversized or linked twice, and file-system errors on the
// claim. Temporary config directories only; the real one is never touched. No network.
import './helpers/account-home.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consentAction, consentDir, consumeConsentToken, mintConsentToken, TOKEN_TTL_MS } from '../lib/consent/token.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'consent-more-'))); made.push(d); return d; };
const envOf = (home = tmp()) => ({ HOME: home, PLANGRAPH_CONFIG_DIR: path.join(home, '.config', 'plangraph'), PATH: process.env.PATH ?? '' });
type Env = ReturnType<typeof envOf>;
const hex = (n: number): string => n.toString(16).padStart(32, '0');
/** A token file written by hand (what a script or an old version could leave), valid JSON or not. */
function plant(env: Env, id: string, content: unknown, mtime?: number): string {
  const dir = consentDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = path.join(dir, id);
  fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 });
  if (mtime !== undefined) fs.utimesSync(f, mtime / 1000, mtime / 1000);
  return f;
}
const why = (token: string, env: Env, expect?: { action: string; cwd: string }, now?: number): { ok: boolean; reason: string } => {
  const w: { reason?: string } = {};
  const ok = consumeConsentToken(token, env, { ...(expect ? { expect } : {}), ...(now !== undefined ? { now } : {}), why: w });
  return { ok, reason: w.reason ?? '' };
};

test('inside Claude Code a config directory the environment moved gets no token and accepts none, and says why', () => {
  const home = tmp(), elsewhere = tmp();
  const env = { ...envOf(home), CLAUDECODE: '1', PLANGRAPH_CONFIG_DIR: path.join(elsewhere, 'cfg') };
  assert.throws(() => consentDir(env), /consent: inside Claude Code plangraph reads and writes its trust files only in/);
  assert.throws(() => mintConsentToken(env), /inside Claude Code/);
  const r = why(hex(1), env);
  assert.equal(r.ok, false);
  assert.match(r.reason, /^inside Claude Code plangraph reads and writes/);
  assert.equal(fs.existsSync(path.join(elsewhere, 'cfg')), false, 'nothing was created in the moved directory');
});

test('a token minted with a binding is refused without an expectation, and one without a binding is accepted without one', () => {
  const env = envOf(), cwd = tmp();
  const bound = mintConsentToken(env, { binding: { action: consentAction('trust', 'jira:example.test'), cwd } });
  assert.deepEqual(why(bound, env), { ok: false, reason: 'it was approved for a specific command' });
  const plain = mintConsentToken(env);
  assert.equal(why(plain, env).ok, true);
});

test('a mismatch names what differs: another query digest, another command, another folder; and the token is spent either way', () => {
  const env = envOf(), cwd = tmp();
  const base = consentAction('connect', 'jira:example.test');
  const mint = (action: string): string => mintConsentToken(env, { binding: { action, cwd } });
  const q = (d: string): string => `${base} jql:${d}`;
  const a = why(mint(q('aaaaaaaa11112222')), env, { action: q('bbbbbbbb33334444'), cwd });
  assert.equal(a.ok, false); assert.match(a.reason, /another query \(digest aaaaaaaa, this command's is bbbbbbbb\)/);
  const b = why(mint(base), env, { action: consentAction('trust', 'github:o/r'), cwd });
  assert.match(b.reason, /approved for "connect jira:example.test" but this command is "trust github:o\/r"/);
  const c = why(mint(base), env, { action: base, cwd: path.join(cwd, 'other') });
  assert.match(c.reason, /approved for the folder .* but this command runs in /);
  const spent = mint(base);
  assert.equal(why(spent, env, { action: 'x y', cwd }).ok, false);
  assert.equal(why(spent, env, { action: base, cwd }).ok, false, 'spent by the failed attempt');
  assert.equal(why(mint(base), env, { action: base, cwd }).ok, true);
});

test('hand-made token files: damaged JSON, wrong version, no or non-finite time, an oversized file and one with a second link are refused', () => {
  const env = envOf(), now = Date.now();
  const check = (id: number, content: unknown, re: RegExp): void => {
    plant(env, hex(id), content);
    const r = why(hex(id), env, undefined, now);
    assert.equal(r.ok, false, String(id)); assert.match(r.reason, re, String(id));
    assert.equal(fs.existsSync(path.join(consentDir(env), hex(id))), false, 'spent');
  };
  check(10, '{not json', /its file could not be read/);
  check(11, { v: 2, created: now }, /its file is damaged/);
  check(12, { v: 1 }, /its file is damaged/);
  check(13, { v: 1, created: 'now' }, /its file is damaged/);
  check(14, { v: 1, created: now, pad: 'x'.repeat(9 * 1024) }, /not a private file/);
  const f = plant(env, hex(15), { v: 1, created: now });
  fs.linkSync(f, `${f}.twin`);
  const r = why(hex(15), env, undefined, now);
  assert.equal(r.ok, false); assert.match(r.reason, /not a private file/);
});

test('a token from the future beyond the skew and one older than 30 seconds are refused with different reasons; the edges are accepted', () => {
  const env = envOf(), now = 2_000_000_000_000;
  plant(env, hex(20), { v: 1, created: now + 10_000 });
  assert.match(why(hex(20), env, undefined, now).reason, /minted 10 seconds in the future.*different clocks/);
  plant(env, hex(21), { v: 1, created: now - TOKEN_TTL_MS - 5_000 });
  assert.match(why(hex(21), env, undefined, now).reason, /35 seconds old and a token lives 30/);
  plant(env, hex(22), { v: 1, created: now + 5_000 });
  assert.equal(why(hex(22), env, undefined, now).ok, true, 'five seconds of clock step is allowed');
  plant(env, hex(23), { v: 1, created: now - TOKEN_TTL_MS });
  assert.equal(why(hex(23), env, undefined, now).ok, true, 'exactly 30 seconds is still valid');
});

test('a malformed token is refused before any path is built; an unknown one and a missing directory say what to check', () => {
  const env = envOf();
  for (const bad of ['', 'ABC', hex(10).toUpperCase(), `${hex(1)}0`, '../../etc', 5 as never]) assert.match(why(bad, env).reason, /32-character lowercase hex/);
  assert.match(why(hex(1), env).reason, /does not exist: the consent hook has not minted a token there/);
  mintConsentToken(env);
  assert.match(why(hex(2), env).reason, /unknown or was already used/);
  assert.equal(consumeConsentToken(hex(2), env), false, 'no `why` object is fine');
});

test('minting sweeps what is expired or unreadable and keeps what is fresh; an entry it cannot remove does not stop it', () => {
  const env = envOf(), now = Date.now(), old = now - 5 * TOKEN_TTL_MS;
  plant(env, hex(30), { v: 1, created: now });
  plant(env, hex(31), { v: 1, created: now - 2 * TOKEN_TTL_MS });
  plant(env, hex(32), 'garbage');
  plant(env, hex(33), { v: 1 });
  plant(env, 'stranger.txt', 'old file of someone else', old);
  plant(env, 'fresh-stranger.txt', 'young file', now);
  fs.mkdirSync(path.join(consentDir(env), 'a-folder'));
  const t = mintConsentToken(env, { now });
  const left = fs.readdirSync(consentDir(env)).sort();
  assert.deepEqual(left, [hex(30), 'a-folder', 'fresh-stranger.txt', t].sort(), 'a folder cannot be unlinked, and failing to is swallowed');
});

test('minting works when the directory cannot be listed (the sweep is best effort)', (ctx) => {
  const env = envOf();
  fs.mkdirSync(consentDir(env), { recursive: true, mode: 0o700 });
  ctx.mock.method(fs, 'readdirSync', () => { throw new Error('denied'); });
  const t = mintConsentToken(env);
  ctx.mock.restoreAll();
  assert.equal(consumeConsentToken(t, env), true);
});

test('a token directory that is not a real directory is refused when minting and when consuming', (ctx) => {
  const env = envOf();
  const t = mintConsentToken(env);
  const real = fs.lstatSync.bind(fs);
  ctx.mock.method(fs, 'lstatSync', (p: fs.PathLike, o?: unknown): unknown => (String(p) === consentDir(env) ? { isDirectory: () => false, uid: 0, mode: 0 } : real(p, o as never)));
  assert.throws(() => mintConsentToken(env), /not a private directory of this user/);
  assert.match(why(t, env).reason, /is not a private directory of this user/);
});

test('a failed write leaves no token file and the error reaches the caller; a file that cannot be removed after use is not an error', (ctx) => {
  const env = envOf();
  ctx.mock.method(fs, 'writeSync', () => { throw new Error('disk full'); });
  assert.throws(() => mintConsentToken(env), /disk full/);
  ctx.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(consentDir(env)), []);
  const t = mintConsentToken(env);
  ctx.mock.method(fs, 'unlinkSync', () => { throw new Error('locked'); });
  assert.equal(consumeConsentToken(t, env), true, 'the claim succeeded; cleanup failing changes nothing');
});

test('a claim the file system refuses names a sandbox or read-only mount; other failures mean unknown or used', (ctx) => {
  const env = envOf();
  const t = mintConsentToken(env);
  for (const code of ['EPERM', 'EACCES', 'EROFS']) {
    ctx.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('x'), { code }); });
    const r = why(t, env);
    assert.match(r.reason, new RegExp(`is not writable here \\(${code}\\).*sandbox\\.excludedCommands`), code);
    ctx.mock.restoreAll();
  }
  ctx.mock.method(fs, 'renameSync', () => { throw new Error('plain'); });
  assert.match(why(t, env).reason, /unknown or was already used/);
  ctx.mock.restoreAll();
  assert.equal(consumeConsentToken(t, env), true, 'a refused claim did not spend the token');
});

test('an error without a message while reading the claimed file is still a clean refusal', (ctx) => {
  const env = envOf();
  const t = mintConsentToken(env);
  const real = fs.lstatSync.bind(fs);
  ctx.mock.method(fs, 'lstatSync', (p: fs.PathLike, o?: unknown) => { if (String(p).includes('.used-')) throw null; return real(p, o as never); });
  assert.deepEqual(why(t, env), { ok: false, reason: 'its file could not be read' });
});
