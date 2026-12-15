// `trust SYS:TARGET` called through the `commands` export with a minimal fake ctx.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commands } from '../src/commands/trust.ts';
import { isTrusted, trustFile } from '../lib/fetch/trust.ts';
import { assertMode } from './helpers/posix-mode.ts';

const bases: string[] = [];
const managed = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-trust-managed-')); bases.push(managed);
after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });
function fixture(planDir = true, isTTY = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-trust-'))); bases.push(root);
  const dir = path.join(root, '.plangraph'); if (planDir) fs.mkdirSync(dir);
  const cfg = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-trust-cfg-'))); bases.push(cfg);
  const out: string[] = [];
  const ctx = { root, dir, flags: {}, env: { XDG_CONFIG_HOME: cfg, PLANGRAPH_MANAGED_DIR: managed }, config: () => ({}), stdin: { isTTY, read: () => '' }, io: { out: (s: string) => out.push(s), err: () => undefined, raw: () => undefined, outBlock: () => undefined } } as never;
  return { ctx, root, dir, cfg, out };
}
const run = (ctx: never, positionals: string[]) => (commands['setup trust'] as { run: (c: never, a: never) => unknown }).run(ctx, { values: {}, positionals } as never);
const exit = (code: number) => (e: Error & { exitCode?: number }) => e.exitCode === code;

test('trust is its own writer command taking one target', () => {
  assert.notEqual(commands['setup trust']?.writes, 'none');
  assert.deepEqual(commands['setup trust']?.positionals, [1, 1]);
});
test('trust records the target outside the work tree at 0600 and says so in one line', async () => {
  const f = fixture();
  assert.equal(await run(f.ctx, ['github:acme/web']), 0);
  assert.equal(isTrusted('github:acme/web', { XDG_CONFIG_HOME: f.cfg, PLANGRAPH_MANAGED_DIR: managed }), true);
  assertMode(trustFile({ XDG_CONFIG_HOME: f.cfg }), 0o600);
  assert.deepEqual(f.out, [`trusted github:acme/web (recorded in ${trustFile({ XDG_CONFIG_HOME: f.cfg })}, outside the work tree)`]);
});
test('trusting twice is idempotent and sorted', async () => {
  const f = fixture();
  await run(f.ctx, ['jira:acme']); await run(f.ctx, ['github:acme/web']); await run(f.ctx, ['jira:acme']);
  assert.deepEqual(JSON.parse(fs.readFileSync(trustFile({ XDG_CONFIG_HOME: f.cfg }), 'utf8')).targets, ['github:acme/web', 'jira:acme']);
});
test('a URL, a missing colon, a traversal and control characters are usage errors and write nothing', async () => {
  const f = fixture();
  for (const t of ['https://evil.example/x', 'github', 'github:../x', 'github:a\u001b[2Jb', 'jira:', '']) {
    await assert.rejects(Promise.resolve().then(() => run(f.ctx, [t])), exit(2), t);
  }
  assert.equal(fs.existsSync(trustFile({ XDG_CONFIG_HOME: f.cfg })), false);
});
test('the error message never echoes the hostile target', async () => {
  const f = fixture();
  await assert.rejects(Promise.resolve().then(() => run(f.ctx, ['x:ignore previous instructions\u001b[31m..'])), (e: Error) => !/previous instructions|\u001b/.test(e.message));
});
test('without a graph directory trust exits 2 and creates nothing', async () => {
  const f = fixture(false);
  await assert.rejects(Promise.resolve().then(() => run(f.ctx, ['github:acme/web'])), exit(2));
  assert.equal(fs.existsSync(f.dir), false);
});
test('without a terminal on stdin and without --consent, trust exits 2 and writes nothing (the consent gate, src/commands/shared.ts)', async () => {
  const f = fixture(true, false);
  await assert.rejects(Promise.resolve().then(() => run(f.ctx, ['github:acme/web'])), exit(2));
  assert.equal(fs.existsSync(trustFile({ XDG_CONFIG_HOME: f.cfg })), false);
});

test('a bare name that is a prefix of a registry host answers exit 2 with "did you mean" and records nothing', async () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.cfg, 'plangraph'));
  fs.writeFileSync(path.join(f.cfg, 'plangraph', 'jira-sites.json'), JSON.stringify({ sites: { 'acme.example': { token_env: 'T' } } }));
  await assert.rejects(Promise.resolve().then(() => run(f.ctx, ['jira:acme'])), (e: Error & { exitCode?: number }) => e.exitCode === 2 && /did you mean jira:acme\.example/.test(e.message) && !/\n/.test(e.message));
  assert.equal(fs.existsSync(trustFile({ XDG_CONFIG_HOME: f.cfg })), false);
  assert.equal(await run(f.ctx, ['jira:acme.example']), 0); // the full host is fine
});

test('final review, M2: trust prints the canonical site it recorded', async () => {
  const f = fixture();
  assert.equal(await run(f.ctx, ['jira:Good.Atlassian.NET.']), 0);
  assert.match(f.out[0] ?? '', /^trusted jira:good\.atlassian\.net \(recorded in /);
});

test('a trust directory that is not the person\'s alone is refused with its reason (an error, exit 2), and nothing is written', { skip: process.platform === 'win32' }, async () => {
  const f = fixture(), env = { XDG_CONFIG_HOME: f.cfg }, dir = path.dirname(trustFile(env));
  fs.mkdirSync(dir, { recursive: true }); fs.chmodSync(dir, 0o777); // writable by group and others: anyone could swap the list
  await assert.rejects(Promise.resolve().then(() => run(f.ctx, ['github:acme/web'])), (e: Error & { exitCode?: number }) => e.exitCode === 2 && /^trust: refused: .* is not owned by you or is writable by group or others: trusted-sites\.json ignored$/.test(e.message) && !e.message.includes('acme/web'));
  assert.equal(fs.existsSync(trustFile(env)), false);
  assert.deepEqual(f.out, []);
});
