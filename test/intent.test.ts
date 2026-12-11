// lib/intent.ts: the deterministic matcher behind intent-gated injection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { intentOf } from '../lib/intent.ts';

test('the five intents and the null cases', () => {
  assert.equal(intentOf('how long until we finish', false), 'eta');
  assert.equal(intentOf('what percent is done per module', false), 'progress');
  assert.equal(intentOf('what changed in scope since sprint 3', false), 'scope');
  assert.equal(intentOf('how far along is the billing module', false), 'module');
  assert.equal(intentOf('fix the failing login test', false), null);
  assert.equal(intentOf('refactor the parser', false), null);
  assert.equal(intentOf('', false), null);
});

test('a prompt that merely contains done in code is null; a key alone is a ticket', () => {
  assert.equal(intentOf('const done = true; return done', false), null);
  assert.equal(intentOf('who owns T-7', true), 'ticket');
  assert.equal(intentOf('who owns T-7', false), null);
});

test('a 100,000-character prompt returns null in under 50 ms and the function never returns prompt text', () => {
  const t = process.hrtime.bigint();
  assert.equal(intentOf('how long '.repeat(12000), true), null);
  assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 50);
  for (const x of ['how long until we finish', 'percent done', 'scope creep', 'T-7']) { const r = intentOf(x, true); assert.ok(r === null || ['progress', 'eta', 'scope', 'module', 'ticket'].includes(r)); }
});
