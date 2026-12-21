// scripts/baseline.ts bench: the timing harness runs one untimed warm-up and N timed runs on a copy of the plan fixture and prints a positive median. It reads a clock and builds the fixture twice,
// so it is a timing test: it runs serially in the slow job, not in the parallel coverage group where machine load made it take half an hour.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { bench } from '../scripts/baseline.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('bench prints a positive number of milliseconds and runs N times', { timeout: 120000 }, async () => {
  const cwds: string[] = [];
  const r = await bench({ runs: 3, runOnce: (cwd) => { cwds.push(cwd); return { code: 0 }; } });
  assert.equal(cwds.length, 4, 'one untimed warm-up run, then N timed runs');
  assert.equal(new Set(cwds).size, 1, 'every run uses the same fixture copy');
  assert.equal(r.samples.length, 3);
  assert.ok(r.samples.every((ms) => Number.isFinite(ms) && ms >= 0));
  await assert.rejects(bench({ runs: 0 }), /at least 1/);
  await assert.rejects(bench({ runs: 2, runOnce: () => ({ code: 3 }) }), /exited 3/);
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'scripts/baseline.ts'), 'bench', '--runs', '2'], { encoding: 'utf8', timeout: 110000 });
  assert.equal(cli.status, 0, cli.stderr);
  const m = /^median_ms: (\d+\.\d)\nruns: 2\n$/.exec(cli.stdout);
  assert.ok(m, cli.stdout);
  assert.ok(Number(m[1]) > 0, `median ${m[1]} ms`);
  assert.equal(spawnSync(process.execPath, [path.join(ROOT, 'scripts/baseline.ts'), 'bench', '--runs', 'x'], { encoding: 'utf8' }).status, 2);
});
