// lib/fetch/allowlist.ts: the organisation allowlist (managed directory file and PLANGRAPH_ALLOWED_SITES). Ownership is checked through an injected stat.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readAllowlist, ALLOWLIST_FILE } from '../lib/fetch/allowlist.ts';
import { isTrusted } from '../lib/fetch/trust.ts';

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

test('a root-owned file allows its sites, each through canonicalTarget; bad entries are dropped with a problem', () => {
  const e = withFile(JSON.stringify({ sites: ['jira:Acme.Atlassian.net.', 'github:acme/web', 'https://evil', 7] }));
  const r = readAllowlist(e, stat({ uid: 0 }));
  assert.deepEqual(r.sites.sort(), ['github:acme/web', 'jira:acme.atlassian.net']);
  assert.equal(r.problems.length, 2);
  assert.equal(isTrusted('jira:ACME.atlassian.net', e, stat({ uid: 0 })), true);
  assert.equal(isTrusted('jira:other.atlassian.net', e, stat({ uid: 0 })), false);
});

test('a file the current user owns is ignored with a problem, writable or not', () => {
  const e = withFile(JSON.stringify({ sites: ['jira:acme'] }));
  for (const mode of [0o100644, 0o100444]) {
    const r = readAllowlist(e, stat({ uid: me === 0 ? 1 : me, mode }));
    assert.deepEqual(r.sites, [], mode.toString(8));
    assert.match(r.problems.join('\n'), /not owned by root/);
  }
});

test('a file owned by another non-root user is ignored with a problem', () => {
  const e = withFile(JSON.stringify({ sites: ['jira:acme'] }));
  const r = readAllowlist(e, stat({ uid: me + 1, mode: 0o100644 }));
  assert.deepEqual(r.sites, []);
  assert.match(r.problems.join('\n'), /not owned by root/);
});

test('a root-owned file that group or others can write is ignored', () => {
  const e = withFile(JSON.stringify({ sites: ['jira:acme'] }));
  const r = readAllowlist(e, stat({ uid: 0, mode: 0o100666 }));
  assert.deepEqual(r.sites, []);
  assert.equal(r.problems.length, 1);
});

test('a managed directory the user owns or that group or others can write ignores the file', () => {
  const e = withFile(JSON.stringify({ sites: ['jira:acme'] }));
  for (const o of [{ dirUid: me === 0 ? 1 : me }, { dirUid: 0, dirMode: 0o40775 }, { dirUid: 0, dirMode: 0o40777 }]) {
    const r = readAllowlist(e, stat(o));
    assert.deepEqual(r.sites, [], JSON.stringify(o));
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0] as string, /ignored/);
  }
  assert.deepEqual(readAllowlist(e, stat()).sites, ['jira:acme'], 'root-owned 0755 directory is fine');
});

test('a symlink is ignored with a problem', () => {
  const d = dir(), real = path.join(dir(), 'x.json');
  fs.writeFileSync(real, JSON.stringify({ sites: ['jira:acme'] }));
  fs.symlinkSync(real, path.join(d, ALLOWLIST_FILE));
  const r = readAllowlist({ PLANGRAPH_MANAGED_DIR: d }, stat({ uid: 0 }));
  assert.deepEqual(r.sites, []);
  assert.equal(r.problems.length, 1);
});

test('an oversized, malformed or wrongly shaped file is ignored with a problem; a missing one is silent', () => {
  for (const body of ['x'.repeat(64 * 1024 + 1), '{nope', '[]', JSON.stringify({ sites: 'jira:a' })]) {
    const r = readAllowlist(withFile(body), stat());
    assert.deepEqual(r.sites, [], body.slice(0, 10));
    assert.equal(r.problems.length, 1, body.slice(0, 10));
  }
  assert.deepEqual(readAllowlist({ PLANGRAPH_MANAGED_DIR: dir() }, stat()), { sites: [], problems: [] });
});

test('PLANGRAPH_ALLOWED_SITES allows, merges with the file, and drops bad entries', () => {
  const e = { ...withFile(JSON.stringify({ sites: ['jira:acme'] })), PLANGRAPH_ALLOWED_SITES: ' github:acme/web, Jira:x ,confluence:Wiki.Example.net:443/S,,jira:acme' };
  const r = readAllowlist(e, stat());
  assert.deepEqual(r.sites.sort(), ['confluence:wiki.example.net/S', 'github:acme/web', 'jira:acme']);
  assert.equal(r.problems.length, 1, 'Jira:x has a bad system name');
  assert.equal(isTrusted('github:acme/web', { PLANGRAPH_ALLOWED_SITES: 'github:acme/web', PLANGRAPH_MANAGED_DIR: dir(), PLANGRAPH_CONFIG_DIR: dir() }), true);
});
