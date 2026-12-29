// Every local gate in one command, one after the other, with one result line each: lint, typecheck, knip, the tests, the exhaustive checks and the mutation run.
// It runs the same npm scripts a person runs by hand; it only decides where the fixtures go. A failing gate does not stop the others.
//   Fixtures go to a RAM disk when there is a usable one (Linux /dev/shm): the tests write and flush many small files. Anywhere else, or when it is too small, the normal
//   temp directory is used. A flush to a RAM disk does nothing, so the runs on a real disk (CI) stay the check of that path.
// Usage: node scripts/gates.ts [--no-ram-disk] [--logs DIR]   (default logs: plangraph-gates-logs in the temp directory). Exit 0 when every gate passed, 1 otherwise, 2 on a bad argument.
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const GB = 1024 ** 3;
const TMPFS = 0x01021994; // statfs type of tmpfs (linux/magic.h)
/** the least free space on the RAM disk and free memory to use it: the tests peaked at 2.2 GB of fixtures, and the test processes need memory of their own */
export const NEED = { disk: 6 * GB, memory: 12 * GB };

/** A new private directory on the RAM disk, or null with the reason. It must be a tmpfs with room, and programs must run from it (some systems mount it noexec, and tests start scripts they write). */
export function ramDir(base = '/dev/shm', free = os.freemem(), need = NEED): { dir: string | null; why: string } {
  if (process.platform !== 'linux') return { dir: null, why: `none on ${process.platform}` };
  let dir: string | null = null;
  try {
    const s = fs.statfsSync(base), room = s.bavail * s.bsize;
    if (s.type !== TMPFS) return { dir: null, why: `${base} is not a tmpfs` };
    if (room < need.disk || free < need.memory) return { dir: null, why: `${base} has ${(room / GB).toFixed(1)} GB free and the machine ${(free / GB).toFixed(1)} GB of memory` };
    dir = fs.mkdtempSync(path.join(base, 'plangraph-gates-'));
    const probe = path.join(dir, 'probe.sh');
    fs.writeFileSync(probe, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const ok = spawnSync(probe).status === 0;
    fs.rmSync(probe);
    if (ok) return { dir, why: '' };
    fs.rmSync(dir, { recursive: true, force: true });
    return { dir: null, why: `programs cannot run from ${base}` };
  } catch (e) {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    return { dir: null, why: String((e as Error).message) };
  }
}

/** The gates in order, one at a time. The timing tests read a clock, and assure already fills every processor: started beside mutate, the two took 294 s together and 285 s one after the other. */
export const GATES: readonly string[] = ['lint:check', 'typecheck', 'knip', 'test', 'assure', 'mutate'];

async function main(argv: string[]): Promise<number> {
  const at = argv.indexOf('--logs'), logs = path.resolve(at >= 0 ? (argv[at + 1] ?? '') : path.join(os.tmpdir(), 'plangraph-gates-logs'));
  const rest = argv.filter((a, k) => a !== '--no-ram-disk' && k !== at && (at < 0 || k !== at + 1));
  if (rest.length || (at >= 0 && (argv[at + 1] === undefined || argv[at + 1]?.startsWith('--')))) { console.error('usage: node scripts/gates.ts [--no-ram-disk] [--logs DIR]'); return 2; }
  fs.mkdirSync(logs, { recursive: true });
  const ram = argv.includes('--no-ram-disk') ? { dir: null, why: 'switched off' } : ramDir();
  console.log(ram.dir ? `fixtures on the RAM disk (${ram.dir})` : `fixtures in ${os.tmpdir()} (RAM disk: ${ram.why})`);
  const live = new Set<ChildProcess>(), t0 = performance.now(), secs = (t: number): string => `${Math.round((performance.now() - t) / 1000)} s`;
  // a directory that cannot be removed is said and left: it is no reason to skip the gates that follow
  const remove = (dir: string): void => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (e) { console.log(`warning: ${dir} is left behind: ${(e as Error).message}`); } };
  const clean = (): void => { if (ram.dir) remove(ram.dir); };
  // a closed terminal (SIGHUP) too: npm hands SIGTERM on to its script, but not SIGHUP
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) process.on(sig, () => { for (const c of live) c.kill(sig === 'SIGHUP' ? 'SIGTERM' : sig); clean(); process.exit(code); });
  // ASSURE_LEVEL=quick in the shell would run the reduced checks and still print PASS assure: a gate is always the full one
  const { ASSURE_LEVEL: level, ...base } = process.env;
  if (level !== undefined) console.log(`ASSURE_LEVEL=${level} is ignored: the gates run the full checks`);
  const gate = (name: string): Promise<boolean> => new Promise((resolve) => {
    const log = path.join(logs, `${name.replace(':', '-')}.log`), fd = fs.openSync(log, 'w'), t = performance.now();
    // each gate gets its own directory, removed when it ends, so the fixtures of one do not fill the disk for the next
    const own = ram.dir && path.join(ram.dir, name.replace(':', '-'));
    if (own) fs.mkdirSync(own, { recursive: true });
    const c = spawn('npm', ['run', name], { cwd: ROOT, env: { ...base, ...(own ? { TMPDIR: own } : {}) }, stdio: ['ignore', fd, fd], shell: process.platform === 'win32' });
    live.add(c);
    let ended = false;
    const end = (ok: boolean, how: string): void => {
      if (ended) return;
      ended = true; live.delete(c); fs.closeSync(fd);
      if (own) remove(own);
      console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${secs(t)}${ok ? '' : ` (${how}; ${log})`}`);
      resolve(ok);
    };
    c.on('error', (e) => end(false, e.message));
    c.on('close', (code, signal) => end(code === 0, `exit ${code ?? signal}`));
  });
  let ok = true;
  try { for (const name of GATES) if (!await gate(name)) ok = false; } finally { clean(); }
  console.log(`${ok ? 'PASS' : 'FAIL'} all gates ${secs(t0)}; logs in ${logs}`);
  return ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
