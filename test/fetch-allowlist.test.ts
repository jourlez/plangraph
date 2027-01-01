// lib/fetch/allowlist.ts: the organisation allowlist (managed directory file and PLANGRAPH_ALLOWED_SITES). Ownership is checked through an injected stat.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readAllowlist, ALLOWLIST_FILE } from '../lib/fetch/allowlist.ts';
import { isTrusted } from '../lib/fetch/trust.ts';
import { NO_POSIX } from './helpers/posix-mode.ts';

const dir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'pg-allow-'));
const withFile = (body: string): { PLANGRAPH_MANAGED_DIR: string; PLANGRAPH_CONFIG_DIR: string } => {
  const d = dir();
  fs.writeFileSync(path.join(d, ALLOWLIST_FILE), body);
  return { PLANGRAPH_MANAGED_DIR: d, PLANGRAPH_CONFIG_DIR: dir() };
};
const me = process.getuid?.() ?? 1000;
// Simulated ownership: the file and its directory each get a uid and mode (default root, 0644 / 0755); type checks stay real.
const stat = (o: { uid?: number; mode?: number; dirUid?: number; dirMode?: number } = {}) => (f: string): fs.Stats => {
  const real = fs.lstatSync(f), isDir = real.isDirectory();
  return Object.assign(Object.create(real) as fs.Stats, { uid: (isDir ? o.dirUid : o.uid) ?? 0, mode: (isDir ? o.dirMode : o.mode) ?? (isDir ? 0o40755 : 0o100644),
    isSymbolicLink: () => real.isSymbolicLink(), isFile: () => real.isFile(), isDirectory: () => isDir });
};

test('a root-owned file allows its sites, each through canonicalTarget; bad entries are dropped with a problem', { skip: NO_POSIX }, () => {
  const e = withFile(JSON.stringify({ sites: ['jira:Acme.Atlassian.net.', 'github:acme/web', 'https://evil', 7] }));
  const r = readAllowlist(e, stat({ uid: 0 }));
  assert.deepEqual(r.sites.sort(), ['github:acme/web', 'jira:acme.atlassian.net']);
  assert.equal(r.problems.length, 2);
  assert.equal(isTrusted('jira:ACME.atlassian.net', e, stat({ uid: 0 })), true);
  assert.equal(isTrusted('jira:other.atlassian.net', e, stat({ uid: 0 })), false);
});

test('a file the current user owns is ignored with a problem, writable or not', { skip: NO_POSIX }, () => {
  const e = withFile(JSON.stringify({ sites: ['jira:acme'] }));
  for (const mode of [0o100644, 0o100444]) {
    const r = readAllowlist(e, stat({ uid: me === 0 ? 1 : me, mode }));
    assert.deepEqual(r.sites, [], mode.toString(8));
    assert.match(r.problems.join('\n'), /not owned by root/);
  }
});

test('a file owned by another non-root user is ignored with a problem', { skip: NO_POSIX }, () => {
  const e = withFile(JSON.stringify({ sites: ['jira:acme'] }));
  const r = readAllowlist(e, stat({ uid: me + 1, mode: 0o100644 }));
  assert.deepEqual(r.sites, []);
  assert.match(r.problems.join('\n'), /not owned by root/);
});

test('a root-owned file that group or others can write is ignored', { skip: NO_POSIX }, () => {
  const e = withFile(JSON.stringify({ sites: ['jira:acme'] }));
  const r = readAllowlist(e, stat({ uid: 0, mode: 0o100666 }));
  assert.deepEqual(r.sites, []);
  assert.equal(r.problems.length, 1);
});

test('a managed directory the user owns or that group or others can write ignores the file', { skip: NO_POSIX }, () => {
  const e = withFile(JSON.stringify({ sites: ['jira:acme'] }));
  for (const o of [{ dirUid: me === 0 ? 1 : me }, { dirUid: 0, dirMode: 0o40775 }, { dirUid: 0, dirMode: 0o40777 }]) {
    const r = readAllowlist(e, stat(o));
    assert.deepEqual(r.sites, [], JSON.stringify(o));
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0] as string, /ignored/);
  }
  assert.deepEqual(readAllowlist(e, stat()).sites, ['jira:acme'], 'root-owned 0755 directory is fine');
});

test('a symlink is ignored with a problem', { skip: NO_POSIX }, () => {
  const d = dir(), real = path.join(dir(), 'x.json');
  fs.writeFileSync(real, JSON.stringify({ sites: ['jira:acme'] }));
  fs.symlinkSync(real, path.join(d, ALLOWLIST_FILE));
  const r = readAllowlist({ PLANGRAPH_MANAGED_DIR: d }, stat({ uid: 0 }));
  assert.deepEqual(r.sites, []);
  assert.equal(r.problems.length, 1);
});

test('an oversized, malformed or wrongly shaped file is ignored with a problem; a missing one is silent', { skip: NO_POSIX }, () => {
  for (const body of ['x'.repeat(64 * 1024 + 1), '{nope', '[]', JSON.stringify({ sites: 'jira:a' })]) {
    const r = readAllowlist(withFile(body), stat());
    assert.deepEqual(r.sites, [], body.slice(0, 10));
    assert.equal(r.problems.length, 1, body.slice(0, 10));
  }
  assert.deepEqual(readAllowlist({ PLANGRAPH_MANAGED_DIR: dir() }, stat()), { sites: [], problems: [] });
});

test('PLANGRAPH_ALLOWED_SITES allows, merges with the file, and drops bad entries', { skip: NO_POSIX }, () => {
  const e = { ...withFile(JSON.stringify({ sites: ['jira:acme'] })), PLANGRAPH_ALLOWED_SITES: ' github:acme/web, Jira:x ,confluence:Wiki.Example.net:443/S,,jira:acme' };
  const r = readAllowlist(e, stat());
  assert.deepEqual(r.sites.sort(), ['confluence:wiki.example.net/S', 'github:acme/web', 'jira:acme']);
  assert.equal(r.problems.length, 1, 'Jira:x has a bad system name');
  assert.equal(isTrusted('github:acme/web', { PLANGRAPH_ALLOWED_SITES: 'github:acme/web', PLANGRAPH_MANAGED_DIR: dir(), PLANGRAPH_CONFIG_DIR: dir() }), true);
});

test('final review, I3: an ignored entry names its index, never its value', { skip: NO_POSIX }, () => {
  const e = { ...withFile(JSON.stringify({ sites: ['jira:ok.example', 'https://evil.example'] })), PLANGRAPH_ALLOWED_SITES: 'github:a/b,https://alert.example' };
  const r = readAllowlist(e, stat());
  assert.ok(r.problems.some((p) => /entry 2\b/.test(p) && p.includes(ALLOWLIST_FILE)), r.problems.join('|'));
  assert.ok(r.problems.some((p) => /^PLANGRAPH_ALLOWED_SITES: ignored entry 2\b/.test(p)), r.problems.join('|'));
  for (const p of r.problems) assert.ok(!/evil|alert/.test(p), p);
});

test('final review, I3: setup doctor reports a user-owned allowlist file and a refused personal trust file, one line each, paths only', { skip: NO_POSIX }, async () => {
  const { main } = await import('../src/cli.ts');
  const root = fs.realpathSync.native(dir()); fs.mkdirSync(path.join(root, '.plangraph')); fs.writeFileSync(path.join(root, '.plangraph', 'config.json'), '{}');
  const managed = dir(), cfg = dir();
  fs.writeFileSync(path.join(managed, ALLOWLIST_FILE), JSON.stringify({ sites: ['jira:secret-site.example'] }));
  fs.mkdirSync(path.join(cfg, 'trust'), { mode: 0o700 }); fs.writeFileSync(path.join(cfg, 'trust', 'trusted-sites.json'), JSON.stringify({ targets: ['jira:secret-two.example'] })); fs.chmodSync(path.join(cfg, 'trust', 'trusted-sites.json'), 0o666);
  const env = { PATH: process.env.PATH as string, HOME: dir(), PLANGRAPH_MANAGED_DIR: managed, PLANGRAPH_CONFIG_DIR: cfg, PLANGRAPH_ALLOWED_SITES: 'github:a/b,https://secret.example' };
  const out: string[] = [];
  await main(['setup', 'doctor'], { io: { out: (l: string) => out.push(l), err: (l: string) => out.push(l), raw: (t: string) => out.push(t) }, env, cwd: root });
  const lines = out.join('\n').split('\n').filter((l) => l.startsWith('warning: trust source ignored: '));
  assert.ok(lines.some((l) => l.includes(managed) && /not owned by root/.test(l) && l.includes(ALLOWLIST_FILE)), out.join('\n'));
  if (process.platform !== 'win32') assert.ok(lines.some((l) => l.includes(path.join(cfg, 'trust', 'trusted-sites.json')) && /writable by group or others/.test(l)), out.join('\n'));
  assert.ok(lines.some((l) => /PLANGRAPH_ALLOWED_SITES: ignored entry 2\b/.test(l)), out.join('\n'));
  for (const l of lines) assert.ok(!/secret-site|secret-two|secret\.example/.test(l) && !l.includes('\n'), l); // the planted site names, not the word: a temp or home path may hold it
});

// Windows: no uid or mode; the managed directory counts only inside Program Files (default ACL: administrators write). `platform` is injected so POSIX runners cover it too.
const pf = (): { env: { ProgramFiles: string; PLANGRAPH_MANAGED_DIR: string; PLANGRAPH_CONFIG_DIR: string }; managed: string } => {
  const root = fs.realpathSync.native(dir()), managed = path.join(root, 'ClaudeCode'); fs.mkdirSync(managed);
  fs.writeFileSync(path.join(managed, ALLOWLIST_FILE), JSON.stringify({ sites: ['github:acme/web'] }));
  return { env: { ProgramFiles: root, PLANGRAPH_MANAGED_DIR: managed, PLANGRAPH_CONFIG_DIR: dir() }, managed };
};
test('windows: a file inside Program Files counts, whatever the uid and mode say', () => {
  const { env } = pf(), r = readAllowlist(env, fs.lstatSync, 'win32');
  assert.deepEqual(r.sites, ['github:acme/web']); assert.deepEqual(r.problems, []);
});
test('windows: a managed directory outside Program Files is ignored with a named problem', () => {
  const { env } = pf(), other = fs.realpathSync.native(dir()); fs.writeFileSync(path.join(other, ALLOWLIST_FILE), JSON.stringify({ sites: ['github:evil/x'] }));
  const r = readAllowlist({ ...env, PLANGRAPH_MANAGED_DIR: other }, fs.lstatSync, 'win32');
  assert.deepEqual(r.sites, []); assert.match(r.problems.join('\n'), /not inside Program Files/);
});
test('windows: a directory that only looks like Program Files (a sibling with the same prefix) is ignored', () => {
  const { env } = pf(), sib = `${env.ProgramFiles}-evil`; fs.mkdirSync(sib); fs.writeFileSync(path.join(sib, ALLOWLIST_FILE), JSON.stringify({ sites: ['github:evil/x'] }));
  assert.deepEqual(readAllowlist({ ...env, PLANGRAPH_MANAGED_DIR: sib }, fs.lstatSync, 'win32').sites, []);
});
test('windows: a symlinked file inside Program Files is refused', { skip: NO_POSIX }, () => {
  const { env, managed } = pf(), real = path.join(managed, 'real.json'); fs.renameSync(path.join(managed, ALLOWLIST_FILE), real); fs.symlinkSync(real, path.join(managed, ALLOWLIST_FILE));
  assert.deepEqual(readAllowlist(env, fs.lstatSync, 'win32').sites, []);
});
