// `setup connect` and `setup doctor` say whether the sandbox rule of `setup harden` protects the trust file. The consent hook is a courtesy prompt: it cannot stop every way to write
// the trust file (a glob, a symlink, a split string), the sandbox denyWrite can. Every test uses temporary directories (HOME, PLANGRAPH_CONFIG_DIR, CLAUDE_PLUGIN_DATA).
import './helpers/account-home.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import * as harden from '../lib/consent/harden.ts';
import type { ContextOptions, Stdin } from '../src/context.ts';

const made: string[] = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'connect-harden-'))); made.push(d); return d; };
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function repo(): string {
  const d = tmp();
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: d, env: GIT_ENV }).status, 0);
  return d;
}
const envFor = (): Record<string, string> => { const h = tmp(); return { PATH: process.env.PATH as string, HOME: h, PLANGRAPH_CONFIG_DIR: path.join(h, '.config', 'plangraph'), CLAUDE_PLUGIN_DATA: path.join(h, 'data') }; };
const tty = (): Stdin => ({ isTTY: true, read: () => '' });
async function run(argv: string[], cwd: string, env: Record<string, string>, extra: Partial<ContextOptions> = {}) {
  const out: string[] = [], err: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), raw: (t: string) => out.push(t) };
  const code = await main(argv, { io, env, cwd, makeContext: (o) => makeContext({ ...o, ...extra }) });
  return { code, out: out.join('\n').split('\n'), err }; // the shell hands the collected text over as one string: one entry per line here
}
const CONNECT = ['setup', 'connect', 'github', '--repo', 'acme/app'];
const HARDEN_LINE = 'note: run plangraph setup harden --apply: the consent hook cannot stop every way to write the trust file; the sandbox rule can';
const settingsOf = (env: Record<string, string>): string => path.join(env.HOME as string, '.claude', 'settings.json');
const applyHarden = (env: Record<string, string>): void => { const f = settingsOf(env); harden.applySettings(f, harden.hardenBlock(env.PLANGRAPH_CONFIG_DIR as string, f)); };

test('setup connect ends with one line that names setup harden --apply and why, until harden is applied', async () => {
  const root = repo(), env = envFor();
  assert.equal((await run(['setup', 'init'], root, env)).code, 0);
  const first = await run(CONNECT, root, env, { stdin: tty() });
  assert.equal(first.code, 0, first.err.join('\n'));
  assert.equal(first.out.at(-1), HARDEN_LINE);
  assert.equal(first.out.filter((l) => l.includes('setup harden')).length, 1);
  applyHarden(env);
  const second = await run(CONNECT, root, env, { stdin: tty() });
  assert.equal(second.code, 0, second.err.join('\n'));
  assert.ok(!second.out.some((l) => l.includes('setup harden')), second.out.join('\n'));
});

test('setup doctor warns "trust file: not sandbox-protected" until harden is applied, then says it is protected', async () => {
  const root = repo(), env = envFor();
  assert.equal((await run(['setup', 'init'], root, env)).code, 0);
  const before = await run(['setup', 'doctor'], root, env);
  assert.ok(before.out.includes('warning: trust file: not sandbox-protected: the consent hook cannot stop every way to write the trust file, the sandbox rule can; run plangraph setup harden --apply (docs/JIRA.md, "Optional hardening, measured"); a token in the environment stays readable by an agent'), before.out.join('\n'));
  assert.equal(before.code, 0, 'a warning never changes the exit code');
  applyHarden(env);
  const after = await run(['setup', 'doctor'], root, env);
  assert.ok(!after.out.some((l) => l.includes('not sandbox-protected')), after.out.join('\n'));
  assert.ok(after.out.includes('info: trust file: sandbox-protected by setup harden; a token in the environment stays readable by an agent'), after.out.join('\n'));
});

test('isApplied: absent, unreadable, symlinked, partial and complete settings files', () => {
  const env = envFor(), f = settingsOf(env), block = harden.hardenBlock(env.PLANGRAPH_CONFIG_DIR as string, f);
  assert.equal(harden.isApplied(f, block), false, 'no file');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{ not json'); assert.equal(harden.isApplied(f, block), false, 'not JSON');
  fs.writeFileSync(f, JSON.stringify({ sandbox: { enabled: true } })); assert.equal(harden.isApplied(f, block), false, 'partial: no denyWrite');
  fs.writeFileSync(f, JSON.stringify({ sandbox: { enabled: true, allowUnsandboxedCommands: true, filesystem: { denyWrite: block.sandbox.filesystem.denyWrite } }, permissions: { deny: block.permissions.deny } }));
  assert.equal(harden.isApplied(f, block), false, 'the unsandboxed retry is still allowed');
  fs.rmSync(f); applyHarden(env); assert.equal(harden.isApplied(f, block), true, 'what harden writes');
  const real = path.join(path.dirname(f), 'real.json'); fs.renameSync(f, real); fs.symlinkSync(real, f);
  assert.equal(harden.isApplied(f, block), false, 'a symlinked settings file is not read');
});
