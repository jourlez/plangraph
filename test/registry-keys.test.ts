import test from 'node:test';
import assert from 'node:assert/strict';
import { createRegistry, defineCommand, resolveCommand } from '../src/registry.ts';

const run = () => 0;
const spec = (extra: object = {}) => ({ run, summary: 's', positionals: [0, 0], ...extra });
const reg = createRegistry();
for (const n of ['flow', 'flow done', 'ingest', 'ingest jira pull', 'ingest jira']) defineCommand(reg, n, spec());

test('resolveCommand takes the longest registered key and returns the rest as arguments', () => {
  assert.deepEqual(resolveCommand(reg, ['flow', 'done', 'K'])?.name, 'flow done');
  assert.deepEqual(resolveCommand(reg, ['flow', 'done', 'K'])?.rest, ['K']);
  assert.equal(resolveCommand(reg, ['flow', 'next'])?.name, 'flow');
  assert.deepEqual(resolveCommand(reg, ['flow', 'next'])?.rest, ['next']);
  assert.equal(resolveCommand(reg, ['ingest', 'jira', 'pull', '--x'])?.name, 'ingest jira pull');
  assert.equal(resolveCommand(reg, ['ingest', 'jira', 'zzz'])?.name, 'ingest jira');
  assert.equal(resolveCommand(reg, ['nope', 'flow']), undefined);
  assert.equal(resolveCommand(reg, []), undefined);
  assert.equal(resolveCommand(reg, [undefined as never, 'x']), undefined);
});

test('defineCommand accepts one to three tokens and refuses anything else', () => {
  const r = createRegistry();
  for (const bad of ['a  b', 'A b', 'a b c d', `${'x'.repeat(41)}`, 'a ', ' a', '', 'a_b', 'a 1b']) assert.throws(() => defineCommand(r, bad, spec()), TypeError, bad);
  assert.ok(defineCommand(r, 'a b c', spec()));
});

test('risk is read for a command that writes nothing, write for one that writes, destructive when declared', () => {
  const r = createRegistry();
  assert.equal(defineCommand(r, 'a', spec()).risk, 'read');
  assert.equal(defineCommand(r, 'b', spec({ writes: 'text' })).risk, 'write');
  assert.equal(defineCommand(r, 'c', spec({ writes: 'file' })).risk, 'write');
  assert.equal(defineCommand(r, 'd', spec({ writes: 'text', destructive: true })).risk, 'destructive');
});
