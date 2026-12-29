// scripts/gates.ts, every local gate in one command.
// Covered: the RAM disk is used only when it is a tmpfs with room, and is handed over empty and private; the list of gates; a bad argument runs nothing;
// with a stand-in for npm: ASSURE_LEVEL never reaches a gate, a directory that cannot be removed does not stop the gates after it, and a hangup removes the RAM disk directory.
// NOT covered: a whole run of the real gates.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { GATES, NEED, ramDir } from '../scripts/gates.ts';

const ROOT = path.join(import.meta.dirname, '..');

test('gates: the RAM disk is optional: only a tmpfs with room, enough memory and programs that run', () => {
  const none = ramDir(os.tmpdir(), 0);
  assert.equal(none.dir, null);
  assert.notEqual(none.why, '');
  assert.equal(ramDir('/nonexistent-ram-disk', Infinity).dir, null);
  const r = ramDir('/dev/shm', Infinity, { disk: 0, memory: 0 });
  if (r.dir === null) { assert.notEqual(r.why, ''); return; } // no usable RAM disk on this machine: that is the fallback
  try { assert.deepEqual(fs.readdirSync(r.dir), []); assert.equal(fs.statSync(r.dir).mode & 0o777, 0o700); } finally { fs.rmSync(r.dir, { recursive: true }); }
  assert.match(ramDir('/dev/shm', Infinity, { disk: Infinity, memory: 0 }).why, /GB free/);
  assert.ok(NEED.disk > 2.2 * 1024 ** 3);
});

test('gates: the whole list, each an npm script', () => {
  assert.deepEqual(GATES, ['lint:check', 'typecheck', 'knip', 'test', 'assure', 'mutate']);
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
  for (const s of GATES) assert.ok(scripts[s], s);
});

test('gates: a bad argument is refused before any gate starts', () => {
  for (const args of [['--quick'], ['--logs'], ['--logs', '--no-ram-disk']]) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/gates.ts'), ...args], { encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout], [2, ''], args.join(' '));
    assert.match(r.stderr, /usage/);
  }
});

/** runs scripts/gates.ts with a stand-in for npm: the shell script `body`, called as `npm run GATE` */
function fakeNpm(t: TestContext, body: string): { dir: string; args: string[]; env: NodeJS.ProcessEnv } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-gatest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'npm'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { dir, args: [path.join(ROOT, 'scripts/gates.ts'), '--logs', path.join(dir, 'logs')], env: { ...process.env, SEEN: dir, PATH: `${dir}${path.delimiter}${process.env.PATH}` } };
}
const POSIX = process.platform === 'win32' ? 'the stand-in for npm is a shell script' : false;
const ramOf = (out: string): string | null => /^fixtures on the RAM disk \((.*)\)$/m.exec(out)?.[1] ?? null;

test('gates: ASSURE_LEVEL of the shell never reaches a gate, and the run says so', { skip: POSIX }, (t) => {
  const f = fakeNpm(t, 'echo "$2 level=${ASSURE_LEVEL-unset}" >> "$SEEN/seen"');
  const r = spawnSync(process.execPath, [...f.args, '--no-ram-disk'], { env: { ...f.env, ASSURE_LEVEL: 'quick' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fs.readFileSync(path.join(f.dir, 'seen'), 'utf8').trim().split('\n'), GATES.map((g) => `${g} level=unset`));
  assert.match(r.stdout, /^ASSURE_LEVEL=quick is ignored: the gates run the full checks$/m);
});

test('gates: a directory that cannot be removed is a warning, and the gates after it still run', { skip: POSIX || process.getuid?.() === 0 }, (t) => {
  const f = fakeNpm(t, 'if [ "$2" = typecheck ]; then mkdir "$TMPDIR/locked"; echo x > "$TMPDIR/locked/x"; chmod 500 "$TMPDIR/locked"; fi');
  const r = spawnSync(process.execPath, f.args, { env: f.env, encoding: 'utf8' }), ram = ramOf(r.stdout);
  if (ram === null) { t.skip('no usable RAM disk on this machine'); return; }
  t.after(() => { fs.chmodSync(path.join(ram, 'typecheck/locked'), 0o700); fs.rmSync(ram, { recursive: true, force: true }); });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual([...r.stdout.matchAll(/^PASS (\S+) \d+ s$/gm)].map((m) => m[1]), GATES);
  assert.match(r.stdout, /^warning: .*typecheck is left behind: EACCES/m);
});

test('gates: a hangup (a closed terminal) removes the RAM disk directory and stops the gate', { skip: POSIX }, async (t) => {
  const f = fakeNpm(t, 'echo x > "$TMPDIR/fixture"; echo $$ > "$SEEN/pid"; exec sleep 60');
  const c = spawn(process.execPath, f.args, { env: f.env, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = ''; c.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  const closed = new Promise<number | null>((resolve) => { c.once('close', (code) => { resolve(code); }); });
  const pidFile = path.join(f.dir, 'pid'), pid = (): number => { try { return Number(fs.readFileSync(pidFile, 'utf8')); } catch { return 0; } };
  for (const end = Date.now() + 30_000; pid() === 0 && Date.now() < end;) await sleep(20);
  c.kill('SIGHUP');
  assert.equal(await closed, 129);
  const ram = ramOf(out);
  if (ram !== null) assert.equal(fs.existsSync(ram), false);
  const alive = (): boolean => { try { process.kill(pid(), 0); return true; } catch { return false; } };
  for (const end = Date.now() + 10_000; alive() && Date.now() < end;) await sleep(20);
  assert.equal(alive(), false, 'the gate was stopped too');
});
