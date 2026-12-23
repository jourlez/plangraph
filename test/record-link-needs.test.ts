// record link needs CONSUMER PRODUCER [--remove]: one plan edge added or taken out by hand, so a wrong or missing link never needs an edit of a node file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers/world.ts';

const W = () => makeWorld({ tickets: [{ key: 'sp:w/1', sp: 3 }, { key: 'sp:w/2', sp: 2 }] });

test('record link needs adds one edge, and --remove takes it out again', async () => {
  const w = await W();
  const add = await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/1', '--why', 'the plan guard stops without it']);
  assert.equal(add.code, 0, add.err.join('\n'));
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.match(await w.text(['ticket', 'sp:w/2']), /needs \(1\): sp:w\/1/);
  const rm = await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/1', '--remove']);
  assert.equal(rm.code, 0, rm.err.join('\n'));
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.doesNotMatch(await w.text(['ticket', 'sp:w/2']), /needs \(1\)/);
});

test('record link needs refuses a key the plan does not hold, a task that needs itself, and removing a link that is not there', async () => {
  const w = await W();
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:W/1'])).code, 2, 'keys are matched exactly, case included');
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/1', 'sp:w/1'])).code, 2);
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/2', 'sp:w/1', '--remove'])).code, 1);
  assert.equal((await w.run(['record', 'link', 'needs', 'sp:w/2'])).code, 2);
});
