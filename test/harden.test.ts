// `plangraph setup harden` (src/commands/harden.ts, lib/consent/harden.ts): the printed block, the merge, and the one gated write of
// `<account home>/.claude/settings.json`. SAFETY: './helpers/account-home.ts' makes the account home the HOME a test passes in its env, and every HOME here is
// a fresh temporary directory, so the real settings file and the real config directory are never reachable.
import './helpers/account-home.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commands, hardenApplied } from '../src/commands/harden.ts';
import { applySettings, hardenBlock, mergeSettings } from '../lib/consent/harden.ts';
import { consentAction, mintConsentToken } from '../lib/consent/token.ts';
import { assertMode } from './helpers/posix-mode.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-harden-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

/** A fake account: a home with nothing in it, the env of a command run inside Claude Code, and the output the command printed. */
function account(extraEnv: Record<string, string> = {}) {
  const home = tmp(), cwd = tmp(), out: string[] = [], data: unknown[] = [];
  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), CLAUDECODE: '1', ...extraEnv };
  const ctx = { root: cwd, dir: path.join(cwd, '.plangraph'), cwd, flags: {}, env, config: () => ({}), stdin: { isTTY: false, read: () => '' }, io: { out: (s: string) => out.push(s), err: () => undefined, raw: () => undefined, outBlock: () => undefined, data: (d: unknown) => data.push(d) } } as never;
  const settings = path.join(home, '.claude', 'settings.json'), configDir = path.join(home, '.config', 'plangraph');
  const token = (action = consentAction('harden', 'settings')) => mintConsentToken(env, { binding: { action, cwd } });
  const run = (values: Record<string, unknown>) => (commands['setup harden'] as { run: (c: never, a: never) => unknown }).run(ctx, { values, positionals: [] } as never);
  return { home, cwd, env, settings, configDir, out, data, token, run };
}
const exit2 = (e: Error & { exitCode?: number }) => e.exitCode === 2;
const files = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).sort() : []);

test('hardenBlock names the two Edit deny rules, the sandbox, one excluded command and the two denyWrite paths, in the leading // form', () => {
  const b = hardenBlock('/home/u/.config/plangraph', '/home/u/.claude/settings.json');
  assert.deepEqual(b, {
    permissions: { deny: ['Edit(//home/u/.config/plangraph/**)', 'Edit(//home/u/.claude/settings.json)'] },
    sandbox: { enabled: true, allowUnsandboxedCommands: false, excludedCommands: ['plangraph setup trust *', 'plangraph setup doctor --fix --alias *', 'plangraph setup connect *', 'plangraph setup harden --apply', 'plangraph ingest jira pull *', 'plangraph ingest fetch *'], filesystem: { denyWrite: ['//home/u/.config/plangraph', '//home/u/.claude/settings.json'] } },
  });
});

test('only the writing form of setup harden is excluded; the dry run stays sandboxed', () => {
  const b = hardenBlock('/a/b', '/a/c.json');
  assert.deepEqual(b.sandbox.excludedCommands, ['plangraph setup trust *', 'plangraph setup doctor --fix --alias *', 'plangraph setup connect *', 'plangraph setup harden --apply', 'plangraph ingest jira pull *', 'plangraph ingest fetch *']);
  assert.equal(b.sandbox.excludedCommands.includes('plangraph setup harden'), false);
});

test('mergeSettings is idempotent, keeps unrelated keys and existing allow rules, and does not change its input', () => {
  const block = hardenBlock('/a/cfg', '/a/s.json');
  const existing = { model: 'x', permissions: { allow: ['Bash(ls:*)'], deny: ['Edit(//other)'] }, sandbox: { enabled: false, excludedCommands: ['other *'], network: { allowedDomains: ['example.invalid'] } }, hooks: { Stop: [] } };
  const before = JSON.stringify(existing);
  const first = mergeSettings(existing, block);
  assert.equal(JSON.stringify(existing), before);
  assert.ok(first.added > 0);
  const m = first.merged as typeof existing & { sandbox: { allowUnsandboxedCommands: boolean; filesystem: { denyWrite: string[] } } };
  assert.equal(m.model, 'x');
  assert.deepEqual(m.hooks, { Stop: [] });
  assert.deepEqual(m.permissions.allow, ['Bash(ls:*)']);
  assert.deepEqual(m.permissions.deny, ['Edit(//other)', ...block.permissions.deny]);
  assert.deepEqual(m.sandbox.excludedCommands, ['other *', 'plangraph setup trust *', 'plangraph setup doctor --fix --alias *', 'plangraph setup connect *', 'plangraph setup harden --apply', 'plangraph ingest jira pull *', 'plangraph ingest fetch *']);
  assert.deepEqual(m.sandbox.network, { allowedDomains: ['example.invalid'] });
  assert.equal(m.sandbox.enabled, true);
  assert.equal(m.sandbox.allowUnsandboxedCommands, false);
  assert.deepEqual(m.sandbox.filesystem.denyWrite, block.sandbox.filesystem.denyWrite);
  const second = mergeSettings(first.merged, block);
  assert.equal(second.added, 0);
  assert.deepEqual(second.merged, first.merged);
  assert.equal(mergeSettings({}, block).added, 12, 'from nothing: two deny rules, enabled, allowUnsandboxedCommands, six excluded commands, two denyWrite paths');
});

test('mergeSettings refuses a value of the wrong kind instead of replacing it', () => {
  const block = hardenBlock('/a/cfg', '/a/s.json');
  for (const bad of [null, [], 'x', 3, { permissions: 'x' }, { permissions: { deny: 'x' } }, { sandbox: [] }, { sandbox: { filesystem: { denyWrite: {} } } }]) assert.throws(() => mergeSettings(bad, block), /settings:/, JSON.stringify(bad));
});

test('without --apply it prints the file and the block and writes nothing', () => {
  const a = account({ CLAUDE_CONFIG_DIR: '/elsewhere/claude', PLANGRAPH_CONFIG_DIR: '' });
  assert.equal(a.run({}), 0);
  assert.equal(a.out[0], `settings file: ${a.settings}`, 'the account home decides; no environment variable moves the file');
  const json = a.out.slice(a.out.indexOf('{'), a.out.lastIndexOf('}') + 1).join('\n');
  assert.deepEqual(JSON.parse(json), hardenBlock(a.configDir, a.settings));
  assert.deepEqual(files(a.home), [], 'nothing was created under the home');
  assert.equal((a.data[0] as { applied: boolean }).applied, false);
});

test('--apply without a consent token exits 2 inside Claude Code and writes nothing', () => {
  const a = account();
  assert.throws(() => a.run({ apply: true }), exit2);
  assert.deepEqual(files(a.home), []);
});

test('--apply with a token for another action or folder exits 2 and writes nothing', () => {
  const a = account();
  assert.throws(() => a.run({ apply: true, consent: a.token(consentAction('trust', 'jira:site-a.example')) }), exit2);
  assert.throws(() => a.run({ apply: true, consent: '0'.repeat(32) }), exit2);
  assert.throws(() => a.run({ apply: true, consent: mintConsentToken(a.env, { binding: { action: consentAction('harden', 'settings'), cwd: tmp() } }) }), exit2);
  assert.equal(fs.existsSync(path.join(a.home, '.claude')), false);
});

test('--apply with a token merges the block, keeps the old bytes in the backup, and writes at mode 0600', () => {
  const a = account();
  fs.mkdirSync(path.dirname(a.settings), { recursive: true });
  const old = `{\n  "model": "x",\n  "permissions": { "allow": ["Bash(ls:*)"] }\n}\n`;
  fs.writeFileSync(a.settings, old, { mode: 0o644 });
  assert.equal(a.run({ apply: true, consent: a.token() }), 0);
  const backup = `${a.settings}.plangraph-backup`;
  assert.equal(fs.readFileSync(backup, 'utf8'), old);
  assertMode(backup, 0o600);
  assertMode(a.settings, 0o600);
  const got = JSON.parse(fs.readFileSync(a.settings, 'utf8'));
  assert.equal(got.model, 'x');
  assert.deepEqual(got.permissions.allow, ['Bash(ls:*)']);
  assert.deepEqual(got.sandbox, hardenBlock(a.configDir, a.settings).sandbox);
  assert.deepEqual(files(path.dirname(a.settings)), ['settings.json', 'settings.json.plangraph-backup'], 'no temporary file is left');
  assert.match(a.out.join('\n'), /applied \d+ changes to /);
});

test('a second --apply changes nothing and keeps the first backup', () => {
  const a = account();
  fs.mkdirSync(path.dirname(a.settings), { recursive: true });
  fs.writeFileSync(a.settings, '{"model":"x"}');
  a.run({ apply: true, consent: a.token() });
  const after1 = fs.readFileSync(a.settings, 'utf8');
  a.out.length = 0;
  assert.equal(a.run({ apply: true, consent: a.token() }), 0);
  assert.equal(fs.readFileSync(a.settings, 'utf8'), after1);
  assert.equal(fs.readFileSync(`${a.settings}.plangraph-backup`, 'utf8'), '{"model":"x"}');
  assert.match(a.out.join('\n'), /already applied/);
});

test('a later --apply that adds something never overwrites an earlier backup: it writes .2, then .3', () => {
  const a = account();
  fs.mkdirSync(path.dirname(a.settings), { recursive: true });
  fs.writeFileSync(a.settings, '{"model":"x"}');
  a.run({ apply: true, consent: a.token() });
  const first = fs.readFileSync(a.settings, 'utf8');
  const bak = `${a.settings}.plangraph-backup`;
  assert.equal(fs.readFileSync(bak, 'utf8'), '{"model":"x"}');
  // remove one hardening rule so the next apply adds it back and must back up again
  const cut = JSON.parse(first);
  cut.sandbox.filesystem.denyWrite = [];
  const second = JSON.stringify(cut);
  fs.writeFileSync(a.settings, second);
  assert.equal(a.run({ apply: true, consent: a.token() }), 0);
  assert.equal(fs.readFileSync(bak, 'utf8'), '{"model":"x"}', 'the original bytes survive');
  assert.equal(fs.readFileSync(`${bak}.2`, 'utf8'), second);
  assertMode(`${bak}.2`, 0o600);
  const cut2 = JSON.parse(fs.readFileSync(a.settings, 'utf8'));
  cut2.sandbox.filesystem.denyWrite = [];
  const third = JSON.stringify(cut2);
  fs.writeFileSync(a.settings, third);
  assert.equal(a.run({ apply: true, consent: a.token() }), 0);
  assert.equal(fs.readFileSync(bak, 'utf8'), '{"model":"x"}');
  assert.equal(fs.readFileSync(`${bak}.2`, 'utf8'), second);
  assert.equal(fs.readFileSync(`${bak}.3`, 'utf8'), third);
});

test('--apply on an account with no settings file creates it at 0600 and makes no backup', () => {
  const a = account();
  assert.equal(a.run({ apply: true, consent: a.token() }), 0);
  assertMode(a.settings, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(a.settings, 'utf8')), hardenBlock(a.configDir, a.settings));
  assert.equal(fs.existsSync(`${a.settings}.plangraph-backup`), false);
});

test('a symlinked settings file is refused and nothing is written, not even a backup', () => {
  const a = account();
  fs.mkdirSync(path.dirname(a.settings), { recursive: true });
  const real = path.join(tmp(), 'real-settings.json');
  fs.writeFileSync(real, '{"model":"x"}');
  fs.symlinkSync(real, a.settings);
  assert.throws(() => a.run({ apply: true, consent: a.token() }), (e: Error & { exitCode?: number }) => e.exitCode === 2 && /symbolic link/.test(e.message));
  assert.equal(fs.readFileSync(real, 'utf8'), '{"model":"x"}');
  assert.equal(fs.lstatSync(a.settings).isSymbolicLink(), true);
  assert.deepEqual(files(path.dirname(a.settings)), ['settings.json']);
});

test('a settings file that is not a JSON object is refused and left as it was', () => {
  for (const text of ['not json', '[]', '"x"']) {
    const a = account();
    fs.mkdirSync(path.dirname(a.settings), { recursive: true });
    fs.writeFileSync(a.settings, text);
    assert.throws(() => a.run({ apply: true, consent: a.token() }), exit2, text);
    assert.equal(fs.readFileSync(a.settings, 'utf8'), text);
    assert.deepEqual(files(path.dirname(a.settings)), ['settings.json'], text);
  }
});

test('applySettings refuses a file owned by another user (only checkable where this user can see a different owner)', () => {
  const dir = tmp(), f = path.join(dir, 'settings.json');
  fs.writeFileSync(f, '{}');
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const real = fs.lstatSync;
  const spoof = ((p: fs.PathLike, o?: unknown) => { const st = (real as unknown as (p: fs.PathLike, o?: unknown) => fs.Stats)(p, o); return String(p) === f ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: uid + 1 }) : st; }) as unknown as typeof fs.lstatSync;
  (fs as unknown as { lstatSync: typeof fs.lstatSync }).lstatSync = spoof;
  try { assert.throws(() => applySettings(f, hardenBlock('/a', f)), /another user/); } finally { (fs as unknown as { lstatSync: typeof fs.lstatSync }).lstatSync = real; }
  assert.equal(fs.readFileSync(f, 'utf8'), '{}');
  assert.deepEqual(files(dir), ['settings.json']);
});

test('inside Claude Code a config directory the environment moved refuses before anything is written', () => {
  const a = account({ PLANGRAPH_CONFIG_DIR: path.join(tmp(), 'elsewhere') });
  assert.throws(() => a.run({}), exit2);
  assert.throws(() => a.run({ apply: true, consent: '0'.repeat(32) }), exit2);
  assert.deepEqual(files(a.home), []);
});

test('--consent without --apply is a usage error', () => {
  const a = account();
  assert.throws(() => a.run({ consent: '0'.repeat(32) }), exit2);
});

test('setup harden is registered as a file writer taking no operand', () => {
  const c = commands['setup harden'];
  assert.equal(c?.writes, 'file');
  assert.deepEqual(c?.positionals, [0, 0]);
  assert.deepEqual(Object.keys(c?.options ?? {}).sort(), ['apply', 'consent', 'managed', 'otel-endpoint', 'plugin-id']); // --managed and its two options print a document and write nothing (test/harden-managed.test.ts)
});

test('--apply on an account with no settings file creates it and says so (a new file, no backup)', () => {
  const a = account();
  assert.equal(a.run({ apply: true, consent: a.token() }), 0);
  assert.match(a.out.join('\n'), /applied \d+ changes? to .* \(a new file\)/);
  assert.equal(fs.existsSync(`${a.settings}.plangraph-backup`), false);
  assert.equal((a.data[0] as { backup: string | null }).backup, null);
});

test('--apply on a settings file that is not valid JSON exits 2 with the reason and leaves the file as it was', () => {
  const a = account();
  fs.mkdirSync(path.dirname(a.settings), { recursive: true });
  fs.writeFileSync(a.settings, '{ not json');
  assert.throws(() => a.run({ apply: true, consent: a.token() }), (e: Error & { exitCode?: number }) => e.exitCode === 2 && /^setup harden: /.test(e.message));
  assert.equal(fs.readFileSync(a.settings, 'utf8'), '{ not json');
});

test('a relative account home is refused with exit 2 before anything is named or written', () => {
  const a = account({ HOME: 'relative/home' });
  assert.throws(() => a.run({}), (e: Error & { exitCode?: number }) => e.exitCode === 2 && /home directory of your account cannot be determined/.test(e.message));
});

test('a second --apply after one entry was removed by hand restores it and says "1 change" (singular), keeping the first backup', () => {
  const a = account();
  fs.mkdirSync(path.dirname(a.settings), { recursive: true });
  fs.writeFileSync(a.settings, '{"model":"x"}');
  a.run({ apply: true, consent: a.token() });
  const cfg = JSON.parse(fs.readFileSync(a.settings, 'utf8')) as { sandbox: { excludedCommands: string[] } };
  cfg.sandbox.excludedCommands.pop();
  fs.writeFileSync(a.settings, JSON.stringify(cfg));
  a.out.length = 0;
  assert.equal(a.run({ apply: true, consent: a.token() }), 0);
  assert.match(a.out.join('\n'), /applied 1 change to /);
});

test('hardenApplied: null without a usable account home, false before, true after the block is applied', () => {
  const bad = account({ HOME: 'relative/home' });
  assert.equal(hardenApplied({ env: bad.env } as never), null);
  const a = account();
  assert.equal(hardenApplied({ env: a.env } as never), false);
  a.run({ apply: true, consent: a.token() });
  assert.equal(hardenApplied({ env: a.env } as never), true);
});
