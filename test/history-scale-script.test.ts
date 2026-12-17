// scripts/history-scale.ts at a tiny size: every step runs in its own process and reports; the counts agree with each other (the whole-kind read and the
// streamed scan see the same rows, an unchanged rerun writes no shard, the sink finds nothing to mark gone in unchanged data, markGone rewrites at most one
// shard per id, the build after it reloads exactly those shards, a changed ticket is patched in).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

test('the scale script runs every step on a tiny dataset and its numbers agree', () => {
  const out = execFileSync(process.execPath, [path.join(import.meta.dirname, '..', 'scripts', 'history-scale.ts'), '--rows', '100', '--units', '3', '--json'], { encoding: 'utf8', timeout: 600_000 });
  const steps = new Map(out.trim().split('\n').map((l) => { const o = JSON.parse(l) as Record<string, unknown>; return [o.step as string, o] as const; }));
  assert.deepEqual([...steps.keys()], ['gen', 'build-full', 'build-noop', 'rerun', 'read', 'scan', 'coverage', 'sink', 'gone', 'build-gone', 'node-build']);
  for (const o of steps.values()) assert.ok(typeof o.ms === 'number' && typeof o.peakRssMb === 'number' && (o.peakRssMb as number) > 0, String(o.step));
  const s = (name: string): Record<string, unknown> => steps.get(name) as Record<string, unknown>;
  assert.equal(s('gen').rows, 100);
  assert.equal(s('build-full').rows, 100);
  assert.equal(s('build-full').shards, s('gen').shards);
  assert.equal(s('build-noop').shards, 0);
  assert.equal(s('rerun').shardsWritten, 0);
  assert.deepEqual({ ...s('read'), step: 0, ms: 0, peakRssMb: 0 }, { ...s('scan'), step: 0, ms: 0, peakRssMb: 0 });
  assert.equal((s('read').commit_ref as number) + (s('read').work_item as number) + (s('read').doc as number), 100);
  assert.equal(s('coverage').path, 'lookup');
  assert.equal(s('sink').gone, 0);
  assert.ok((s('sink').idsListed as number) > 0);
  assert.ok((s('gone').gone as number) > 0 && (s('gone').shardsWritten as number) <= (s('gone').gone as number));
  assert.equal(s('build-gone').shards, s('gone').shardsWritten);
  assert.ok((s('node-build').patched as number) >= 1);
});
