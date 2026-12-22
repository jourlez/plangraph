import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeLcov, totalsOf } from '../scripts/lcov-merge.ts';

const A = ['TN:', 'SF:lib/a.ts', 'FN:1,f', 'FN:5,g', 'FNDA:2,f', 'FNDA:0,g', 'FNF:2', 'FNH:1', 'BRDA:2,0,0,1', 'BRDA:2,0,1,0', 'BRDA:7,1,0,-', 'BRF:3', 'BRH:1', 'DA:1,2', 'DA:2,1', 'DA:6,0', 'LF:3', 'LH:2', 'end_of_record', ''].join('\n');
const B = ['TN:', 'SF:lib/a.ts', 'FN:1,f', 'FN:5,g', 'FNDA:0,f', 'FNDA:3,g', 'FNF:2', 'FNH:1', 'BRDA:2,0,0,0', 'BRDA:2,0,1,4', 'BRDA:7,1,0,-', 'BRF:3', 'BRH:1', 'DA:1,0', 'DA:2,0', 'DA:6,5', 'LF:3', 'LH:1', 'end_of_record', 'TN:', 'SF:lib/b.ts', 'FNF:0', 'FNH:0', 'BRF:0', 'BRH:0', 'DA:1,1', 'LF:1', 'LH:1', 'end_of_record', ''].join('\n');

test('mergeLcov adds line, function and branch hits per file and recomputes the totals', () => {
  const m = mergeLcov([A, B]);
  assert.match(m, /SF:lib\/a\.ts[\s\S]*FNDA:2,f\nFNDA:3,g\nFNF:2\nFNH:2/);
  assert.match(m, /BRDA:2,0,0,1\nBRDA:2,0,1,4\nBRDA:7,1,0,-\nBRF:3\nBRH:2/);
  assert.match(m, /DA:1,2\nDA:2,1\nDA:6,5\nLF:3\nLH:3/);
  assert.match(m, /SF:lib\/b\.ts/);
});

test('mergeLcov is order-independent and deterministic; one report merges to itself in content', () => {
  assert.equal(mergeLcov([A, B]), mergeLcov([B, A]));
  assert.equal(mergeLcov([mergeLcov([A]), B]), mergeLcov([A, B]));
  assert.deepEqual(totalsOf(mergeLcov([A])), totalsOf(A));
});

test('totalsOf: percentages over every file, an empty report is fully covered', () => {
  const t = totalsOf(mergeLcov([A, B]));
  assert.ok(Math.abs(t.lines - 100) < 1e-9);
  assert.ok(Math.abs(t.functions - 100) < 1e-9);
  assert.ok(Math.abs(t.branches - 66.666666) < 1e-3);
  assert.deepEqual(totalsOf(''), { lines: 100, functions: 100, branches: 100 });
});
