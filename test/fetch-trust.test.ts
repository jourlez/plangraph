// lib/fetch/trust.ts: the user's list of trusted fetch sites, stored outside the work tree, mode 0600, one file per user.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trust, isTrusted, trustLine, trustFile, canonicalTarget, trustProblems, userConfigDir } from '../lib/fetch/trust.ts';
import { consentDir } from '../lib/consent/token.ts';
import { assertMode } from './helpers/posix-mode.ts';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'pg-trust-'));
const envOf = (): { PLANGRAPH_CONFIG_DIR: string; PLANGRAPH_MANAGED_DIR: string } => ({ PLANGRAPH_CONFIG_DIR: tmp(), PLANGRAPH_MANAGED_DIR: tmp() });

test('nothing is trusted until trust() records it; the file is 0600 and sorted without duplicates', () => {
  const e = envOf();
  assert.equal(isTrusted('jira:abc', e), false);
  trust('jira:abc', e); trust('github:example/widgets', e); trust('jira:abc', e);
  const f = trustFile(e);
  assert.equal(path.basename(f), 'trusted-sites.json');
  assertMode(f, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { targets: ['github:example/widgets', 'jira:abc'] });
  assert.equal(isTrusted('jira:abc', e), true);
  assert.equal(isTrusted('jira:abd', e), false);
  assert.equal(isTrusted('github:Example/widgets', e), false, 'github targets match exactly');
});

test('a site is trusted in its canonical form: case, trailing dot and default port do not matter', () => {
  const e = envOf();
  trust('jira:Acmework.Atlassian.net.', e);
  assert.equal(isTrusted('jira:acmework.atlassian.net', e), true);
  assert.equal(isTrusted('jira:ACMEWORK.atlassian.net:443', e), true);
  assert.equal(isTrusted('jira:other.atlassian.net', e), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(trustFile(e), 'utf8')), { targets: ['jira:acmework.atlassian.net'] });
  trust('confluence:Wiki.Example.net:443/SPACE', e);
  assert.equal(isTrusted('confluence:wiki.example.net/SPACE', e), true);
  assert.equal(isTrusted('confluence:wiki.example.net/space', e), false, 'the space key keeps its case');
});

test('canonicalTarget normalises the host and rejects bad shapes; a bare tenant stays distinct', () => {
  assert.equal(canonicalTarget('jira:Acmework.Atlassian.net.'), 'jira:acmework.atlassian.net');
  assert.equal(canonicalTarget('jira:acmework'), 'jira:acmework');
  assert.equal(canonicalTarget('github:acme/web'), 'github:acme/web');
  for (const t of ['', 'jira', 'https://example.invalid/x', 'jira:a\nb', 'jira:../x', 'jira: ', 'x'.repeat(300)]) assert.equal(canonicalTarget(t), null, t);
});

test('trust recorded from one repository is honoured from another: the list is the user\'s', () => {
  const e = envOf();
  trust('jira:acmework.atlassian.net', e);
  const prev = process.cwd();
  try { process.chdir(tmp()); assert.equal(isTrusted('jira:acmework.atlassian.net', e), true); } finally { process.chdir(prev); }
});

test('a malformed target is refused and never matches', () => {
  const e = envOf();
  for (const t of ['', 'jira', 'https://example.invalid/x', 'jira:a\nb', 'jira:../x', 'jira: ', 'x'.repeat(300)]) {
    assert.throws(() => trust(t, e), /target/, t);
    assert.equal(isTrusted(t, e), false);
  }
});

test('a corrupt, hostile, symlinked or oversized file trusts nothing and does not throw', () => {
  const e = envOf(), f = trustFile(e);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  for (const body of ['{nope', '[]', '{"targets":"x"}', '{"targets":"jira:abc"}', '{"targets":[5,"jira:abc"]}', '{"__proto__":{"targets":["jira:abc"]}}']) {
    fs.writeFileSync(f, body);
    assert.equal(isTrusted('jira:abc', e), false, body);
  }
  for (const bad of [5, 'https://example.invalid/x', 'jira:../x', 'jira:a\nb', ' jira:abc']) {
    fs.writeFileSync(f, JSON.stringify({ targets: ['jira:abc', bad] }));
    assert.equal(isTrusted('jira:abc', e), false, `one bad target (${JSON.stringify(bad)}) untrusts the whole list`);
  }
  fs.writeFileSync(f, JSON.stringify({ targets: ['jira:abc'] }));
  assert.equal(isTrusted('jira:abc', e), true, 'the same file without the bad target is read');
  fs.writeFileSync(f, JSON.stringify({ targets: ['jira:abc'], pad: 'x'.repeat(1024 * 1024) }));
  assert.equal(isTrusted('jira:abc', e), false, 'a file over 1 MiB');
  fs.writeFileSync(f, JSON.stringify({ targets: ['jira:abc'] }));
  const real = `${f}.real`; fs.renameSync(f, real); fs.symlinkSync(real, f);
  assert.equal(isTrusted('jira:abc', e), false, 'a symlinked file');
  fs.rmSync(f); fs.renameSync(real, f);
  trust('jira:zed', e);
  assert.equal(isTrusted('jira:zed', e), true);
});

test('trustLine prints the exact command the user must run', () => {
  assert.equal(trustLine('jira:ABC'), 'plangraph setup trust jira:ABC');
});

test('canonicalTarget validates the host of jira: and confluence: targets', () => {
  for (const t of ['jira:./x', 'jira:/x', 'jira:u@Host.net', 'jira:a b.net', 'jira:a..b', 'jira:.a.net', 'jira:a_b.net', 'confluence:u@h.net/S', 'confluence:/S', 'jira:a.net:', 'jira:-.net', 'jira:a-.net', 'github:acme/web --consent X', 'github:a;b/c', 'github:a b/c', 'github:acme']) assert.equal(canonicalTarget(t), null, t);
  assert.equal(canonicalTarget('jira:Acme.Example:443'), 'jira:acme.example');
  assert.equal(canonicalTarget('confluence:Acme.Example/ENG'), 'confluence:acme.example/ENG');
  assert.equal(canonicalTarget('github:acme/web.js'), 'github:acme/web.js');
});

test('final review, M1: a trust file or directory that is not yours alone trusts nothing, with a problem line naming the path only', { skip: process.platform === 'win32' }, () => {
  const e = envOf(), f = trustFile(e), d = path.dirname(f);
  trust('jira:abc', e);
  assert.equal(isTrusted('jira:abc', e), true);
  assert.deepEqual(trustProblems(e), []);
  fs.chmodSync(f, 0o666);
  assert.equal(isTrusted('jira:abc', e), false, 'a group or world writable file');
  assert.ok(trustProblems(e).some((p) => p.includes(f) && /writable/.test(p) && !p.includes('jira:abc')), trustProblems(e).join('|'));
  assert.throws(() => trust('jira:new', e), /writable/, 'trust() refuses to rewrite a file it does not read');
  fs.chmodSync(f, 0o600); fs.chmodSync(d, 0o777);
  assert.equal(isTrusted('jira:abc', e), false, 'a group or world writable directory');
  assert.ok(trustProblems(e).some((p) => p.includes(d) && /writable/.test(p)), trustProblems(e).join('|'));
  fs.chmodSync(d, 0o700);
  assert.equal(isTrusted('jira:abc', e), true);
  fs.writeFileSync(f, JSON.stringify({ targets: ['jira:abc', 'https://evil'] }));
  assert.ok(trustProblems(e).some((p) => p.includes(f) && /entry 2\b/.test(p) && !p.includes('evil')), trustProblems(e).join('|'));
});

test('final review, M4: a relative XDG_CONFIG_HOME resolves the same way for the trust list and the consent tokens', () => {
  const t = trustFile({ XDG_CONFIG_HOME: 'rel-xdg' });
  assert.ok(path.isAbsolute(t), t);
  assert.equal(path.dirname(path.dirname(t)), path.dirname(consentDir({ XDG_CONFIG_HOME: 'rel-xdg' })));
  assert.equal(userConfigDir({ XDG_CONFIG_HOME: 'rel-xdg' }), path.resolve('rel-xdg', 'plangraph'));
});
