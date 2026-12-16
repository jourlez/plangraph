import test from 'node:test';
import assert from 'node:assert/strict';

// lib/sources/port.ts is the contract every source and sink is written against: types only, nothing to run. Loading it here keeps it in the
// coverage report (a type-only import is erased, so no other test loads it) and fails if a runtime export ever slips into the contract file.
test('the source port holds types only: it loads and exports no runtime value', async () => {
  const mod = await import('../lib/sources/port.ts');
  assert.deepEqual(Object.keys(mod), []);
});
