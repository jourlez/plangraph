// scripts/timing-reporter.ts and scripts/refresh-timings.ts: per-file seconds and how runs are merged into scripts/test-timings.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collect } from '../scripts/timing-reporter.ts';
import { isWindows, mergeTimings } from '../scripts/refresh-timings.ts';

test('collect takes the duration of each per-file summary, in whole seconds, keys sorted and relative', () => {
  const ev = [
    { type: 'test:summary', data: { file: '/r/test/b.test.ts', duration_ms: 2100 } },
    { type: 'test:summary', data: { file: '/r/test/a.test.ts', duration_ms: 10 } },
    { type: 'test:pass', data: { file: '/r/test/b.test.ts' } },
    { type: 'test:summary', data: { duration_ms: 9000 } },
  ];
  assert.deepEqual(collect(ev, '/r'), { 'test/a.test.ts': 1, 'test/b.test.ts': 3 });
  assert.deepEqual(Object.keys(collect(ev, '/r')), ['test/a.test.ts', 'test/b.test.ts']);
});

test('mergeTimings takes the largest value of the runs, keeps a file no run reported, drops a file that is gone', () => {
  const exists = (f: string): boolean => f !== 'test/gone.test.ts';
  assert.deepEqual(
    mergeTimings({ 'test/a.test.ts': 5, 'test/crashed.test.ts': 40, 'test/gone.test.ts': 9 }, [{ 'test/a.test.ts': 7 }, { 'test/a.test.ts': 6, 'test/new.test.ts': 2 }], exists),
    { 'test/a.test.ts': 7, 'test/crashed.test.ts': 40, 'test/new.test.ts': 2 });
});

test('a Windows timings file is told from a Linux one by the artifact folder, so the two scales are never merged', () => {
  assert.deepEqual(['wintimings-3/timings.json', 'wintimings-10\\timings.json', 'x/wintimings-1/timings.json'].map(isWindows), [true, true, true]);
  assert.deepEqual(['timings-linux-unit-1/timings.json', 'timings.json', 'mywintimings-1.json'].map(isWindows), [false, false, false]);
});
