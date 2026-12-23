// A table cell keeps its column whatever it holds, and stripped markup does not come back together.
import test from 'node:test';
import assert from 'node:assert/strict';
import { escapePipes } from '../lib/sanitize.ts';
import { toPlainText } from '../lib/fetch/confluence.ts';

test('a pipe is escaped, also after backslashes, so it never splits a table cell', () => {
  assert.equal(escapePipes('a|b'), 'a\\|b');
  assert.equal(escapePipes('a\\|b'), 'a\\\\\\|b');
  assert.equal(escapePipes('C:\\tools\\x'), 'C:\\tools\\x', 'a backslash not before a pipe is left alone');
});

test('a comment that only closes up after an inner one is removed is removed too', () => {
  assert.equal(toPlainText('a <!<!-- x -->-- hidden --> b', 200), 'a b');
});
