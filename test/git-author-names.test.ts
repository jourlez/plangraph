// git author names: the log parser also reads the author name (%aN) so git authors can be paired with tracker people. The name is kept only
// beside its email hash, one line, control characters dropped, capped; the email itself is still never kept.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LogParser, LOG_FORMAT, emailRef } from '../lib/history/parse.ts';
import { KEY } from './helpers/git-key.ts';

const SHA = 'a'.repeat(40);
const run = (...toks: string[]) => { const p = new LogParser(KEY); for (const t of toks) p.push(t); return p; };

test('LOG_FORMAT asks git for the author name after the email', () => {
  assert.equal(LOG_FORMAT, '%x01%H%x09%at%x09%aE%x09%aN');
});

test('the header name is kept beside the email hash and the commit still has only the hash', () => {
  const p = run(`\x01${SHA}\t1700000000\tJordan@Example.com\tJordán Rivas`, '1\t0\ta.ts');
  assert.equal(p.names.get(emailRef('jordan@example.com', KEY)), 'Jordán Rivas');
  assert.equal(p.commits[0]?.author, emailRef('jordan@example.com', KEY));
  assert.ok(!JSON.stringify(p.commits).includes('example.com'), 'the email is never kept');
});

test('a header without a name (older output) still parses and records no name', () => {
  const p = run(`\x01${SHA}\t1700000000\tx@y.z`, '1\t0\ta.ts');
  assert.equal(p.commits.length, 1);
  assert.equal(p.names.size, 0);
});

test('a name is one line, control characters dropped, at most 80 characters; a blank name is not recorded', () => {
  const long = 'x'.repeat(200);
  const p = run(`\x01${SHA}\t1700000000\tlong@y.z\t${long}`, `\x01${'b'.repeat(40)}\t1700000001\tbad@y.z\ta\u202eb\u0007c`, `\x01${'c'.repeat(40)}\t1700000002\tblank@y.z\t   `);
  assert.equal(p.names.get(emailRef('long@y.z', KEY))?.length, 80);
  assert.equal(p.names.get(emailRef('bad@y.z', KEY)), 'abc');
  assert.equal(p.names.has(emailRef('blank@y.z', KEY)), false);
});

test('the first name seen for an email hash wins within one run (git lists newest first)', () => {
  const p = run(`\x01${SHA}\t1700000000\tm@y.z\tNew Name`, `\x01${'b'.repeat(40)}\t1600000000\tm@y.z\tOld Name`);
  assert.equal(p.names.get(emailRef('m@y.z', KEY)), 'New Name');
});
